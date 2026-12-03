import * as http from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash, randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import { audit } from './audit';

// Caddy 可能在同一条上游连接上转发不同站点，请求必须各自选路。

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
    account: string;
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

export function registerWebTunnel(client: ForwardClient, bindAddr: string, bindPort: number, account = ''): string {
    // Re-registering the same (client, addr, port) (e.g. client retry) keeps one subdomain.
    for (const [sub, e] of entries) {
        if (e.client === client && e.bindAddr === bindAddr && e.bindPort === bindPort) return sub;
    }
    let sub = newSubdomain();
    while (entries.has(sub)) sub = newSubdomain();
    entries.set(sub, { client, account, sub, bindAddr, bindPort, activeConns: 0, bytesIn: 0, bytesOut: 0 });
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

export function visibleWebTunnels(account: string): WebTunnelStats[] {
    return [...entries.values()]
        .filter((entry) => account === 'root' || (account && entry.account === account))
        .map(toStats);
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

const domainSuffix = `.${WEB_TUNNEL_DOMAIN.toLowerCase().replace(/\.$/, '')}`;
const tunnelLabel = /^[a-z0-9][a-z0-9-]{0,31}$/;

function forwardHeaders(headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
    const result = { ...headers };
    for (const name of headers.connection?.split(',') ?? []) delete result[name.trim().toLowerCase()];
    for (const name of ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization',
        'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade']) delete result[name];
    return result;
}

function responseHead(status: number, headers: http.IncomingHttpHeaders) {
    let head = `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}\r\n`;
    for (const [name, value] of Object.entries(headers)) {
        for (const part of Array.isArray(value) ? value : [value]) {
            if (part !== undefined) head += `${name}: ${part}\r\n`;
        }
    }
    return `${head}\r\n`;
}

// 保留首部与正文的字节统计；Node 已移除 HTTP 分块编码的边界。
const headerBytes = (start: string, raw: string[]) =>
    Buffer.byteLength(start, 'latin1') + 4 + raw.reduce((sum, part) => sum + Buffer.byteLength(part, 'latin1') + 2, 0);

type HttpPeer = { response: http.ServerResponse } | { socket: Duplex; head: Buffer };

function proxyRequest(req: http.IncomingMessage, peer: HttpPeer) {
    const respond = (status: number) => {
        if ('response' in peer) {
            req.resume();
            if (peer.response.headersSent) peer.response.destroy();
            else peer.response.writeHead(status, { 'content-length': 0 }).end();
        } else peer.socket.end(responseHead(status, { connection: 'close', 'content-length': '0' }), () => peer.socket.destroy());
    };
    const path = req.url ?? '';
    if ((!path.startsWith('/') || path.startsWith('//')) && !(req.method === 'OPTIONS' && path === '*')) return respond(400);
    const hosts = req.headersDistinct.host;
    const originalHost = hosts?.length === 1 ? hosts[0] : '';
    const host = /^([a-z0-9.-]+)(?::[0-9]{1,5})?$/i.exec(originalHost);
    if (!host) return respond(400);
    const hostname = host[1].toLowerCase().replace(/\.$/, '');
    const sub = hostname.endsWith(domainSuffix) ? hostname.slice(0, -domainSuffix.length) : '';
    const entry = tunnelLabel.test(sub) ? entries.get(sub) : undefined;
    if (!entry) return respond(404);
    const upgrade = 'socket' in peer ? peer : undefined;
    const encoding = req.headers['transfer-encoding']?.toLowerCase();
    const length = req.headers['content-length'];
    const key = req.headers['sec-websocket-key'];
    if (encoding !== undefined && encoding !== 'chunked') return respond(400);
    if (upgrade && (req.headers.upgrade?.toLowerCase() !== 'websocket' || typeof key !== 'string'
        || !/^[a-z0-9+/]{22}==$/i.test(key) || req.headers['sec-websocket-version'] !== '13'
        || encoding || Number(length ?? 0) !== 0)) return respond(400);

    const line = logLine(entry, `${req.method} ${path} HTTP/${req.httpVersion}`);
    const front = 'response' in peer ? peer.response : peer.socket;
    let channel: Duplex | undefined;
    let upstream: http.ClientRequest | undefined;
    let done = false;
    let upgraded = false;
    const count = (key: 'bytesIn' | 'bytesOut', n: number) => { entry[key] += n; touchStats(entry); };
    const cleanup = () => {
        if (done) return;
        done = true;
        front.off('close', cleanup);
        upstream?.destroy();
        if (channel) {
            channel.destroy();
            entry.activeConns--;
            touchStats(entry);
        }
    };
    const fail = (status: number) => {
        if (done) return;
        if (!line.status) appendLog(entry, line, `${status}`);
        if (upgrade && upgraded) upgrade.socket.destroy();
        else respond(status);
        cleanup();
    };
    front.once('close', cleanup);
    front.on('error', cleanup);
    if ('response' in peer) peer.response.once('finish', cleanup);
    req.on('error', cleanup);

    const connect = (err?: Error, stream?: Duplex) => {
        if (done || channel) {
            if (stream !== channel) stream?.destroy();
            return;
        }
        if (entries.get(sub) !== entry) { stream?.destroy(); return fail(404); }
        if (err || !stream) {
            stream?.destroy();
            console.log(`[web] forwardOut failed: ${err?.message ?? 'no channel'}`);
            return fail(502);
        }
        channel = stream;
        entry.activeConns++;
        count('bytesIn', headerBytes(line.text, req.rawHeaders));
        stream.on('error', () => fail(502));
        const headers = forwardHeaders(req.headers);
        headers.host = originalHost;
        delete headers.expect;
        if (encoding) headers['transfer-encoding'] = encoding;
        else if (length !== undefined) headers['content-length'] = length;
        headers.connection = upgrade ? 'Upgrade' : 'close';
        if (upgrade) headers.upgrade = 'websocket';

        try {
            upstream = http.request({ method: req.method, path, headers, createConnection: () => stream }, (incoming) => {
                if (done) { incoming.destroy(); return; }
                const status = incoming.statusCode ?? 502;
                appendLog(entry, line, `${status}`);
                count('bytesOut', headerBytes(`HTTP/${incoming.httpVersion} ${status} ${incoming.statusMessage ?? ''}`, incoming.rawHeaders));
                const responseHeaders = forwardHeaders(incoming.headers);
                incoming.on('error', () => fail(502));
                if ('response' in peer) {
                    try { peer.response.writeHead(status, responseHeaders); }
                    catch { return fail(502); }
                    incoming.pipe(peer.response);
                } else {
                    peer.socket.once('finish', () => peer.socket.destroy());
                    peer.socket.write(responseHead(status, { ...responseHeaders, connection: 'close' }));
                    incoming.pipe(peer.socket);
                }
                incoming.on('data', (chunk: Buffer) => count('bytesOut', chunk.length));
            });
        } catch { return fail(502); }
        upstream.on('error', () => fail(502));
        upstream.on('upgrade', (incoming, socket, head) => {
            if (done) { socket.destroy(); return; }
            if (!upgrade || incoming.statusCode !== 101 || incoming.headers.upgrade?.toLowerCase() !== 'websocket') return fail(502);
            const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
            if (incoming.headers['sec-websocket-accept'] !== accept) return fail(502);
            upgraded = true;
            appendLog(entry, line, '101');
            const responseHeaders = { ...forwardHeaders(incoming.headers), connection: 'Upgrade', upgrade: 'websocket' };
            delete responseHeaders['content-length'];
            const handshake = responseHead(101, responseHeaders);
            upgrade.socket.write(handshake);
            if (head.length) upgrade.socket.write(head);
            if (upgrade.head.length) socket.write(upgrade.head);
            count('bytesOut', Buffer.byteLength(handshake, 'latin1') + head.length);
            count('bytesIn', upgrade.head.length);
            socket.on('close', () => { upgrade.socket.destroy(); cleanup(); });
            socket.on('error', () => { upgrade.socket.destroy(); cleanup(); });
            socket.pipe(upgrade.socket);
            upgrade.socket.pipe(socket);
            socket.on('data', (chunk: Buffer) => count('bytesOut', chunk.length));
            upgrade.socket.on('data', (chunk: Buffer) => count('bytesIn', chunk.length));
        });
        if (upgrade) upstream.end();
        else {
            req.pipe(upstream);
            req.on('data', (chunk: Buffer) => count('bytesIn', chunk.length));
        }
    };
    try { entry.client.forwardOut(entry.bindAddr, entry.bindPort, req.socket.remoteAddress ?? '127.0.0.1', req.socket.remotePort ?? 0, connect); }
    catch { fail(502); }
}

const httpServer = http.createServer({ maxHeaderSize: 64 * 1024 }, (req, response) => proxyRequest(req, { response }));
httpServer.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    socket.pause();
    proxyRequest(req, { socket, head });
});
httpServer.on('connect', (_req, socket) => {
    socket.on('error', () => socket.destroy());
    socket.end(responseHead(405, { connection: 'close', 'content-length': '0' }), () => socket.destroy());
});

httpServer.on('error', (err: NodeJS.ErrnoException) => {
    console.error(`[!] Web tunnel HTTP server error: ${err.message}`);
});

httpServer.listen(WEB_TUNNEL_PORT, '0.0.0.0', () => {
    console.log(`[*] Web tunnel HTTP server listening on port ${WEB_TUNNEL_PORT} (*.${WEB_TUNNEL_DOMAIN} via Caddy)`);
});
