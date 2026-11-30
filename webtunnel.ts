import * as net from 'net';
import { randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import { HTTPParser } from 'http-parser-js';
import { audit } from './audit';

// localhost.run-style HTTP entry: Caddy terminates TLS for *.DOMAIN and proxies plain
// HTTP here; we route by the first label of the Host header to an ssh -R forward.
// The connection is then raw byte-piped to a forwarded-tcpip channel, so HTTP/1.1,
// websockets and upgrades all work without parsing them.

export const WEB_TUNNEL_PORT = process.env.WEB_TUNNEL_PORT ? parseInt(process.env.WEB_TUNNEL_PORT, 10) : 13338;
export const WEB_TUNNEL_DOMAIN = process.env.WEB_TUNNEL_DOMAIN ?? 'tunn.example.com';

// Minimal shape of an authenticated ssh2 server-side client: enough to deliver an
// incoming connection to the port the client bound via -R, as a forwarded-tcpip
// channel. ssh2 requires boundAddr/boundPort to match the client's tcpip-forward
// request exactly, so we store what the client sent.
export interface ForwardClient {
    forwardOut(boundAddr: string, boundPort: number, remoteAddr: string, remotePort: number,
        cb: (err?: Error, channel?: any) => void): unknown;
}

const SUB_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
const SUB_MAX_BYTE = Math.floor(256 / SUB_ALPHABET.length) * SUB_ALPHABET.length;

export interface WebTunnelEntry {
    client: ForwardClient;
    sub: string;
    bindAddr: string;
    bindPort: number;
    activeConns: number;
    bytesIn: number;
    bytesOut: number;
}

export interface WebTunnelStats {
    sub: string;
    url: string;
    bindPort: number;
    activeConns: number;
    bytesIn: number;
    bytesOut: number;
}

const entries = new Map<string, WebTunnelEntry>();
const LOG_LIMIT = 200;

// One structured log entry per request; `status` is filled in when the response
// header arrives. Consumers (console, session UI) format via formatLogLine.
export interface WebTunnelLogEntry {
    time: string; // HH:MM:SS
    sub: string;
    text: string;
    status?: string;
}
const logs = new WeakMap<ForwardClient, WebTunnelLogEntry[]>();

// Emits (client) whenever a tunnel is added/removed or a request is logged, so the
// owning SSH session screen can re-render.
export const webTunnelEvents = new EventEmitter();

// Byte/conn counters change on every chunk; re-render at most this often.
const STATS_EMIT_INTERVAL = 500;
let lastStatsEmit = 0;

function touchStats(entry: WebTunnelEntry) {
    const now = Date.now();
    if (now - lastStatsEmit >= STATS_EMIT_INTERVAL) {
        lastStatsEmit = now;
        webTunnelEvents.emit('activity', entry.client);
    }
}

function newSubdomain(): string {
    let sub = '';
    while (sub.length < 8) {
        for (const byte of randomBytes(8)) {
            if (byte >= SUB_MAX_BYTE) continue;
            sub += SUB_ALPHABET[byte % SUB_ALPHABET.length];
            if (sub.length === 8) break;
        }
    }
    return sub;
}

export function webTunnelUrl(sub: string): string {
    return `https://${sub}.${WEB_TUNNEL_DOMAIN}`;
}

function logFor(client: ForwardClient): WebTunnelLogEntry[] {
    let arr = logs.get(client);
    if (!arr) logs.set(client, (arr = []));
    return arr;
}

export function formatLogLine(l: WebTunnelLogEntry): string {
    return `${l.time} ${l.sub} ${l.text}${l.status ? ` -> ${l.status}` : ''}`;
}

function logLine(entry: WebTunnelEntry, text: string): WebTunnelLogEntry {
    // Strip control chars: the URL comes from remote visitors and would otherwise
    // inject terminal escape sequences into the operator's TUI / console.
    text = text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
    const line: WebTunnelLogEntry = { time: new Date().toISOString().slice(11, 19), sub: entry.sub, text };
    console.log(`[web] ${formatLogLine(line)}`);
    audit('web', 'request', { sub: entry.sub, bindPort: entry.bindPort, text, time: line.time });
    const arr = logFor(entry.client);
    arr.push(line);
    if (arr.length > LOG_LIMIT) arr.shift();
    webTunnelEvents.emit('activity', entry.client);
    return line;
}

// Attach the response status to its request entry. Holds the object reference,
// not an index — a LOG_LIMIT shift can no longer make it land on the wrong line.
function appendLog(entry: WebTunnelEntry, line: WebTunnelLogEntry, status: string) {
    line.status = status;
    audit('web', 'response', { sub: entry.sub, text: line.text, status, time: line.time });
    webTunnelEvents.emit('activity', entry.client);
}

export function webTunnelLogFor(client: ForwardClient): WebTunnelLogEntry[] {
    return [...logFor(client)];
}

export function registerWebTunnel(client: ForwardClient, bindAddr: string, bindPort: number): string {
    // Re-registering the same (client, addr, port) (e.g. client retry) keeps one subdomain.
    for (const [sub, e] of entries) {
        if (e.client === client && e.bindAddr === bindAddr && e.bindPort === bindPort) return sub;
    }
    let sub = newSubdomain();
    while (entries.has(sub)) sub = newSubdomain();
    entries.set(sub, { client, sub, bindAddr, bindPort, activeConns: 0, bytesIn: 0, bytesOut: 0 });
    console.log(`[web] ${webTunnelUrl(sub)} -> ssh client localhost:${bindPort}`);
    audit('web', 'registered', { sub, bindAddr, bindPort });
    webTunnelEvents.emit('activity', client);
    return sub;
}

export function unregisterWebTunnels(client: ForwardClient, bindPort?: number) {
    for (const [sub, e] of entries) {
        if (e.client === client && (bindPort === undefined || e.bindPort === bindPort)) {
            entries.delete(sub);
            console.log(`[web] removed ${webTunnelUrl(sub)}`);
            audit('web', 'unregistered', { sub, bindPort: e.bindPort });
        }
    }
    webTunnelEvents.emit('activity', client);
}

export function webTunnelSubdomains(): string[] {
    return [...entries.keys()];
}

export function webTunnelUrlsFor(client: ForwardClient): string[] {
    return [...entries.values()]
        .filter((e) => e.client === client)
        .map((e) => `${webTunnelUrl(e.sub)} -> localhost:${e.bindPort}`);
}

const toStats = (e: WebTunnelEntry): WebTunnelStats =>
    ({ sub: e.sub, url: webTunnelUrl(e.sub), bindPort: e.bindPort, activeConns: e.activeConns, bytesIn: e.bytesIn, bytesOut: e.bytesOut });

export function webTunnelStatsFor(client: ForwardClient): WebTunnelStats[] {
    return [...entries.values()]
        .filter((e) => e.client === client)
        .map(toStats);
}

// All web tunnels across every SSH client (settings panel view).
export function webTunnelStatsAll(): WebTunnelStats[] {
    return [...entries.values()].map(toStats);
}

// Point a tunnel at a new subdomain (click-to-rename in the session UI).
export function renameWebTunnel(oldSub: string, newSub: string): string | Error {
    const e = entries.get(oldSub);
    if (!e) return new Error('no such tunnel');
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(newSub)) return new Error('invalid: a-z 0-9 - only');
    if (entries.has(newSub)) return new Error('name already taken');
    entries.delete(oldSub);
    e.sub = newSub;
    entries.set(newSub, e);
    console.log(`[web] ${webTunnelUrl(oldSub)} renamed to ${webTunnelUrl(newSub)}`);
    audit('web', 'renamed', { oldSub, newSub });
    webTunnelEvents.emit('activity', e.client);
    return webTunnelUrl(newSub);
}

const httpRespond = (socket: net.Socket, status: string) => {
    socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
};

const httpServer = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        const headEnd = buf.indexOf('\r\n\r\n');
        if (headEnd === -1) {
            if (buf.length > 64 * 1024) socket.destroy();
            return;
        }
        socket.off('data', onData);
        socket.pause();
        const head = buf.subarray(0, headEnd).toString('binary');
        const host = /host:\s*([^\r\n]+)/i.exec(head)?.[1] ?? '';
        const entry = entries.get(host.trim().toLowerCase().split('.')[0]);
        if (!entry) return httpRespond(socket, '404 Not Found');

        entry.client.forwardOut(entry.bindAddr, entry.bindPort,
            socket.remoteAddress ?? '127.0.0.1', socket.remotePort ?? 0,
            (err, channel) => {
            if (err || !channel) {
                console.log(`[web] forwardOut failed: ${(err as any)?.message ?? 'no channel'}`);
                return httpRespond(socket, '502 Bad Gateway');
            }
            // Log per HTTP request, not per connection: a keep-alive upstream
            // (e.g. Caddy) carries many requests over one forwarded channel.
            // http-parser-js is the parser Node's ws/spdy use; it frames bodies
            // correctly where blank-line sniffing desyncs.
            const pending: WebTunnelLogEntry[] = [];
            const reqParser = new HTTPParser(HTTPParser.REQUEST);
            reqParser.onHeadersComplete = (info: any) => {
                pending.push(logLine(entry, `${info.method} ${info.url} HTTP/${info.versionMajor}.${info.versionMinor}`));
            };
            const respParser = new HTTPParser(HTTPParser.RESPONSE);
            respParser.onHeadersComplete = (info: any) => {
                const line = pending.shift();
                if (line) appendLog(entry, line, `${info.statusCode}`);
            };
            const reqFeed = (d: Buffer) => { try { reqParser.execute(d); } catch {} };
            const respFeed = (d: Buffer) => { try { respParser.execute(d); } catch {} };
            socket.resume();
            channel.pipe(socket);
            socket.pipe(channel);
            channel.write(buf);
            entry.activeConns++;
            entry.bytesIn += buf.length;
            touchStats(entry);
            // Tap listeners after pipe: a data listener registered before pipe puts
            // old-style streams into flowing mode and the pipe never sees the data.
            socket.on('data', (d: Buffer) => { entry.bytesIn += d.length; reqFeed(d); touchStats(entry); });
            reqFeed(buf);
            channel.on('data', (d: Buffer) => { entry.bytesOut += d.length; respFeed(d); touchStats(entry); });
            let dead = false;
            const die = () => {
                if (dead) return;
                dead = true;
                entry.activeConns--;
                touchStats(entry);
                try { socket.destroy(); } catch {}
                try { channel.end(); } catch {}
            };
            socket.on('close', die);
            socket.on('error', die);
            channel.on('close', die);
            channel.on('error', die);
        });
    };
    socket.on('data', onData);
    socket.on('error', () => { try { socket.destroy(); } catch {} });
});

httpServer.on('error', (err: NodeJS.ErrnoException) => {
    console.error(`[!] Web tunnel HTTP server error: ${err.message}`);
});

httpServer.listen(WEB_TUNNEL_PORT, '0.0.0.0', () => {
    console.log(`[*] Web tunnel HTTP server listening on port ${WEB_TUNNEL_PORT} (*.${WEB_TUNNEL_DOMAIN} via Caddy)`);
});
