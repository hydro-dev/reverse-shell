import fs from 'fs';
import { EventEmitter } from 'events';
import type { Stats } from 'fs';
import path from 'path';
import { homedir } from 'os';
import { ParsedKey, utils } from 'ssh2';

export type AccountConfig = {
    keys: ParsedKey[];
    // Connection ids / aliases this account may access. '*' grants all.
    // The root account always has access and is not listed here.
    servers: string[];
};

// ~/.ssh/accounts.json format:
// {
//   "alice": { "keys": ["ssh-ed25519 AAAA... comment"], "servers": ["web01", "client-id"] }
// }
// root is implicit: its keys come from authorized_keys (plus any "root" entry here).
export class AccountsStore extends EventEmitter {
    private accounts = new Map<string, AccountConfig>();
    private reloadTimer: NodeJS.Timeout | null = null;
    private watching = false;

    constructor(
        public readonly filePath: string,
        private readonly watchInterval = 500,
    ) { super(); }

    isEnabled(username: string): boolean {
        return username === 'root' || this.keysOf(username).length > 0;
    }

    keysOf(username: string): ParsedKey[] {
        return this.accounts.get(username)?.keys ?? [];
    }

    canAccess(username: string, connectionId: string, alias: string): boolean {
        if (username === 'root') return true;
        const servers = this.accounts.get(username)?.servers ?? [];
        return servers.includes('*')
            || servers.includes(connectionId)
            || (!!alias && servers.includes(alias));
    }

    reload(initial = false) {
        let raw = '{}';
        try {
            raw = fs.readFileSync(this.filePath, 'utf-8');
        } catch (e: any) {
            if (e?.code !== 'ENOENT') {
                console.error(`[!] Failed to reload accounts from ${this.filePath}: ${e.message}`);
                return;
            }
        }

        const next = new Map<string, AccountConfig>();
        let invalidCount = 0;
        try {
            const obj = JSON.parse(raw);
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Expected an accounts object');
            for (const [name, cfg] of Object.entries(obj as Record<string, any>)) {
                if (!name || !cfg || typeof cfg !== 'object' || name === 'guest') continue;
                const keys: ParsedKey[] = [];
                for (const keyText of Array.isArray(cfg.keys) ? cfg.keys : []) {
                    if (typeof keyText !== 'string') { invalidCount++; continue; }
                    const parsed = utils.parseKey(keyText.trim());
                    if (parsed instanceof Error) { invalidCount++; continue; }
                    keys.push(parsed);
                }
                const servers = Array.isArray(cfg.servers)
                    ? cfg.servers.filter((s: unknown): s is string => typeof s === 'string' && !!s)
                    : [];
                next.set(name, { keys, servers });
            }
        } catch (e: any) {
            console.error(`[!] Failed to parse ${this.filePath}: ${e.message}`);
            return;
        }

        this.accounts = next;
        const action = initial ? 'Loaded' : 'Reloaded';
        console.log(`[*] ${action} ${next.size} account(s) from ${this.filePath}`);
        if (invalidCount > 0) {
            console.error(`[!] Ignored ${invalidCount} invalid key line(s) in ${this.filePath}`);
        }
        this.emit('reload');
    }

    startWatching() {
        if (this.watching) return;
        this.watching = true;
        this.reload(true);
        fs.watchFile(this.filePath, { interval: this.watchInterval }, this.handleFileChange);
    }

    stopWatching() {
        if (!this.watching) return;
        this.watching = false;
        if (this.reloadTimer) {
            clearTimeout(this.reloadTimer);
            this.reloadTimer = null;
        }
        fs.unwatchFile(this.filePath, this.handleFileChange);
    }

    private handleFileChange = (current: Stats, previous: Stats) => {
        const changed = current.mtimeMs !== previous.mtimeMs
            || current.ctimeMs !== previous.ctimeMs
            || current.size !== previous.size
            || current.ino !== previous.ino
            || current.nlink !== previous.nlink;
        if (!changed) return;

        if (this.reloadTimer) clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => {
            this.reloadTimer = null;
            this.reload();
        }, 100);
    };
}

export const accounts = new AccountsStore(path.join(homedir(), '.ssh', 'accounts.json'));
accounts.startWatching();
