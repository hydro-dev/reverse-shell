import type { SSHConnection } from './state';
import { renameWebTunnel, webTunnelStatsFor, webTunnelLogFor, type ForwardClient, type WebTunnelStats } from './webtunnel';

// Interactive UI for an ssh -R forwarding session (localhost.run-style): tunnel list
// with live connection counts and bandwidth, a request log, click-a-URL-to-rename,
// Ctrl-C quits. Kept out of state.ts/ssh.tsx — this screen grows independently of
// the management TUI. Hand-rolled (not Ink) because mouse clicks are a hard
// requirement and Ink has no mouse support; the SGR hit-area pattern mirrors the
// management TUI in state.ts.

type EditState = { sub: string; buffer: string; error: string };
const editStates = new WeakMap<SSHConnection, EditState | null>();
// Row (1-based) -> subdomain of the tunnel rendered on that row.
const hitAreas = new WeakMap<SSHConnection, Map<number, string>>();

const humanBytes = (n: number): string => {
    if (n < 1024) return `${n}B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
    return `${(n / 1024 / 1024).toFixed(1)}M`;
};

export function renderTunnelSession(state: SSHConnection, stats: WebTunnelStats[], logLines: string[]) {
    if (!state.stream) return;
    const width = state.cols ?? 80;
    const rows = state.rows ?? 24;
    const areas = new Map<number, string>();
    hitAreas.set(state, areas);

    const lines: string[] = ['Tunnels (click a URL to rename, Ctrl-C quits):'];
    stats.forEach((s) => {
        const line = `  ${s.url} -> localhost:${s.bindPort}  conns=${s.activeConns} in=${humanBytes(s.bytesIn)} out=${humanBytes(s.bytesOut)}`;
        lines.push(line.slice(0, width));
        areas.set(lines.length, s.sub);
    });
    if (stats.length === 0) lines.push('  (none)');

    const edit = editStates.get(state) ?? null;
    const reserved = edit ? 2 : 0;
    lines.push('', 'Requests:');
    const logStart = Math.max(0, logLines.length - (rows - lines.length - 1 - reserved));
    lines.push(...logLines.slice(logStart).map((l) => `  ${l}`.slice(0, width)));

    if (edit) {
        lines.push('', `Rename to: ${edit.buffer || ''}_`.slice(0, width));
        if (edit.error) lines.push(edit.error.slice(0, width));
    }

    state.stream.write('\x1b[2J\x1b[H\x1b[r');
    state.stream.write(lines.join('\r\n') + '\r\n');
}

// Attach the interactive session to the shell stream. Returns nothing; cleanup is
// self-contained on stream close.
export function startTunnelSession(state: SSHConnection, stream: any, client: ForwardClient) {
    console.log('[*] Tunnel-only shell session started');
    stream.write('\x1b[?1000h\x1b[?1006h'); // SGR mouse, click-only
    renderTunnelSession(state, webTunnelStatsFor(client), webTunnelLogFor(client));

    const rerender = () => renderTunnelSession(state, webTunnelStatsFor(client), webTunnelLogFor(client));
    const edit = () => editStates.get(state) ?? null;

    const commitRename = () => {
        const e = edit();
        if (!e) return;
        if (!e.buffer) { editStates.set(state, null); rerender(); return; }
        const result = renameWebTunnel(e.sub, e.buffer);
        editStates.set(state, null);
        rerender();
        if (result instanceof Error && state.stream) {
            editStates.set(state, { sub: e.sub, buffer: e.buffer, error: `Error: ${result.message}` });
            rerender();
        }
    };

    stream.on('data', (data: Buffer) => {
        const s = data.toString('binary');
        // Ctrl-C ends the session (client exit then tears the tunnels down).
        if (s.includes('\x03')) {
            try { stream.close(); } catch {}
            try { stream.end(); } catch {}
            return;
        }
        const e = edit();
        if (e) {
            if (s.includes('\r') || s.includes('\n')) return commitRename();
            if (s.includes('\x1b')) { editStates.set(state, null); return rerender(); }
            if (s.includes('\x7f') || s.includes('\x08')) {
                e.buffer = e.buffer.slice(0, -1);
                e.error = '';
                return rerender();
            }
            for (const ch of s) {
                if (/[a-z0-9-]/.test(ch) && e.buffer.length < 32) { e.buffer += ch; e.error = ''; }
            }
            return rerender();
        }
        // SGR mouse press, button 0: ESC [ < 0 ; col ; row M (1-based).
        const m = /\x1b\[<0;(\d+);(\d+)M/.exec(s);
        if (m) {
            const sub = hitAreas.get(state)?.get(parseInt(m[2], 10));
            if (sub) {
                editStates.set(state, { sub, buffer: '', error: '' });
                rerender();
            }
        }
    });

    stream.on('close', () => {
        state.stream = null;
        editStates.set(state, null);
        try { stream.write('\x1b[?1000l\x1b[?1006l'); } catch {}
    });
    stream.on('error', () => { try { stream.destroy(); } catch {} });
}
