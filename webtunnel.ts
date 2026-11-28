import * as net from 'net';
import { randomBytes } from 'crypto';
import { EventEmitter } from 'events';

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
        cb: (err: Error | undefined, channel: net.Socket) => void): void;
}

const SUB_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
const SUB_MAX_BYTE = Math.floor(256 / SUB_ALPHABET.length) * SUB_ALPHABET.length;

export interface WebTunnelEntry {
    client: ForwardClient;
    sub: string;
    bindAddr: string;
    bindPort: number;
}

const entries = new Map<string, WebTunnelEntry>();
const LOG_LIMIT = 200;
const logs = new WeakMap<ForwardClient, string[]>();

// Emits (client) whenever a tunnel is added/removed or a request is logged, so the
// owning SSH session screen can re-render.
export const webTunnelEvents = new EventEmitter();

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

function logFor(client: ForwardClient): string[] {
    let arr = logs.get(client);
    if (!arr) logs.set(client, (arr = []));
    return arr;
}

function logLine(entry: WebTunnelEntry, text: string) {
    const line = `${new Date().toISOString().slice(11, 19)} ${entry.sub} ${text}`;
    console.log(`[web] ${line}`);
    const arr = logFor(entry.client);
    arr.push(line);
    if (arr.length > LOG_LIMIT) arr.shift();
    webTunnelEvents.emit('activity', entry.client);
}

export function webTunnelLogFor(client: ForwardClient): string[] {
    return [...logFor(client)];
}

export function registerWebTunnel(client: ForwardClient, bindAddr: string, bindPort: number): string {
    // Re-registering the same (client, addr, port) (e.g. client retry) keeps one subdomain.
    for (const [sub, e] of entries) {
        if (e.client === client && e.bindAddr === bindAddr && e.bindPort === bindPort) return sub;
    }
    let sub = newSubdomain();
    while (entries.has(sub)) sub = newSubdomain();
    entries.set(sub, { client, sub, bindAddr, bindPort });
    console.log(`[web] ${webTunnelUrl(sub)} -> ssh client localhost:${bindPort}`);
    webTunnelEvents.emit('activity', client);
    return sub;
}

export function unregisterWebTunnels(client: ForwardClient, bindPort?: number) {
    for (const [sub, e] of entries) {
        if (e.client === client && (bindPort === undefined || e.bindPort === bindPort)) {
            entries.delete(sub);
            console.log(`[web] removed ${webTunnelUrl(sub)}`);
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
            logLine(entry, head.split('\r\n')[0]);
            socket.resume();
            channel.write(buf);
            socket.pipe(channel);
            channel.pipe(socket);
            const die = () => {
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
