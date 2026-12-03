import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as http from 'node:http';
import * as net from 'node:net';

async function findFreePort(): Promise<number> {
    const server = net.createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
}

async function main() {
    const httpPort = await findFreePort();
    process.env.WEB_TUNNEL_PORT = String(httpPort);
    const { registerWebTunnel, unregisterWebTunnels } = require('../webtunnel') as typeof import('../webtunnel');

    // Fake backend representing the ssh -R client's local service.
    const backendPort = await findFreePort();
    const backend = net.createServer((s) => {
        s.on('data', (req: Buffer) => {
            const host = /host:\s*([^\r\n]+)/i.exec(req.toString('binary'))?.[1] ?? '';
            s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${host.length}\r\nConnection: close\r\n\r\n${host}`);
        });
    });
    backend.listen(backendPort, '127.0.0.1');
    await once(backend, 'listening');

    // Fake ssh2 client: forwardOut opens a plain socket to the backend.
    const fakeClient = {
        forwardOut(_bindAddr: string, bp: number, _remoteAddr: string, _remotePort: number,
            cb: (err: Error | undefined, channel: net.Socket) => void) {
            const sock = net.createConnection(bp, '127.0.0.1', () => cb(undefined, sock));
            sock.on('error', (e) => cb(e, sock));
        },
    };

    const sub = registerWebTunnel(fakeClient, "127.0.0.1", backendPort);

    const get = (host: string) => new Promise<string>((resolve, reject) => {
        const c = net.createConnection(httpPort, '127.0.0.1');
        let out = '';
        c.on('data', (d) => { out += d.toString(); });
        c.on('error', reject);
        c.on('close', () => resolve(out));
        c.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });

    // Routed: backend echoes the Host header it received (unmodified passthrough).
    const ok = await get(`${sub}.tunn.example.com`);
    assert.match(ok, /^HTTP\/1.1 200/);
    assert.ok(ok.endsWith(`${sub}.tunn.example.com`), `host passthrough failed: ${ok}`);

    // Stats: request bytes counted, conns back to zero after close.
    const { webTunnelStatsFor, renameWebTunnel, webTunnelLogFor, formatLogLine } = require('../webtunnel') as typeof import('../webtunnel');
    const stats = webTunnelStatsFor(fakeClient);
    assert.equal(stats.length, 1);
    assert.ok(stats[0].bytesIn > 0, `bytesIn not counted: ${stats[0].bytesIn}`);
    assert.ok(stats[0].bytesOut > 0, `bytesOut not counted: ${stats[0].bytesOut}`);
    assert.equal(stats[0].activeConns, 0, `activeConns should be 0 after close, got ${stats[0].activeConns}`);
    assert.match(webTunnelLogFor(fakeClient).map(formatLogLine).join('\n'), /GET \/ HTTP\/1\.1 -> 200/, 'status code missing from request log');

    // Keep-alive upstream: multiple requests on one connection each get a log line.
    {
        const kaBackendPort = await findFreePort();
        const kaBackend = net.createServer((s) => {
            let n = 0;
            s.on('data', (req: Buffer) => {
                const host = /host:\s*([^\r\n]+)/i.exec(req.toString('binary'))?.[1] ?? '';
                s.write(`HTTP/1.1 200 OK\r\nContent-Length: ${host.length}\r\n\r\n${host}`);
                n++;
                if (n >= 2) s.end();
            });
        });
        kaBackend.listen(kaBackendPort, '127.0.0.1');
        await once(kaBackend, 'listening');
        const kaClient = {
            forwardOut(_b: string, bp: number, _r: string, _rp: number,
                cb: (err: Error | undefined, channel: net.Socket) => void) {
                const sock = net.createConnection(bp, '127.0.0.1', () => cb(undefined, sock));
                sock.on('error', (e) => cb(e, sock));
            },
        };
        const kaSub = registerWebTunnel(kaClient, '127.0.0.1', kaBackendPort);
        const out = await new Promise<string>((resolve, reject) => {
            const c = net.createConnection(httpPort, '127.0.0.1');
            let buf = '';
            c.on('data', (d) => { buf += d.toString(); });
            c.on('error', reject);
            c.on('close', () => resolve(buf));
            c.write(`GET /a HTTP/1.1\r\nHost: ${kaSub}.tunn.example.com\r\n\r\n`);
            setTimeout(() => c.write(`GET /b HTTP/1.1\r\nHost: ${kaSub}.tunn.example.com\r\nConnection: close\r\n\r\n`), 200);
        });
        assert.equal((out.match(/HTTP\/1.1 200/g) ?? []).length, 2, `keep-alive upstream responses: ${out}`);
        const kaLog = webTunnelLogFor(kaClient).map(formatLogLine).join('\n');
        assert.match(kaLog, /GET \/a HTTP/, 'first keep-alive request not logged');
        assert.match(kaLog, /GET \/b HTTP/, 'second keep-alive request not logged');
        unregisterWebTunnels(kaClient);
        kaBackend.close();
    }

    const secondSite = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => res.end(`second ${req.headers.host} ${Buffer.concat(chunks)}`));
    });
    secondSite.listen(0, '127.0.0.1');
    await once(secondSite, 'listening');
    const site = secondSite.address();
    assert.ok(site && typeof site !== 'string');
    const secondSub = registerWebTunnel(fakeClient, '127.0.0.1', site.port);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const request = (host: string, chunks: string[] = []) => new Promise<{ body: string; reused: boolean }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: httpPort, agent, headers: { host }, method: chunks.length ? 'POST' : 'GET' }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => resolve({ body, reused: req.reusedSocket }));
            res.on('error', reject);
        }).on('error', reject);
        for (const chunk of chunks) req.write(chunk);
        req.end();
    });
    try {
        assert.equal((await request(`${sub}.tunn.example.com`)).body, `${sub}.tunn.example.com`);
        assert.deepEqual(await request(`${secondSub}.tunn.example.com`, ['hello', ' world']), {
            body: `second ${secondSub}.tunn.example.com hello world`, reused: true,
        });
        assert.match(await get(`${sub}.another.example.com`), /^HTTP\/1\.1 404/);
    } finally {
        agent.destroy();
        secondSite.close();
        unregisterWebTunnels(fakeClient, site.port);
    }

    // Rename: routing follows the new subdomain, old one 404s, invalid names rejected.
    assert.equal(renameWebTunnel(sub, 'my-tunnel'), 'https://my-tunnel.tunn.example.com');
    assert.match(await get('my-tunnel.tunn.example.com'), /^HTTP\/1.1 200/);
    assert.match(await get(`${sub}.tunn.example.com`), /^HTTP\/1.1 404/);
    assert.ok(renameWebTunnel('my-tunnel', 'Bad_Name') instanceof Error);
    const sub2 = registerWebTunnel(fakeClient, '127.0.0.1', backendPort + 1);
    void sub2;
    assert.ok(renameWebTunnel(sub2, 'my-tunnel') instanceof Error, 'duplicate name must be rejected');
    unregisterWebTunnels(fakeClient);

    // Same (client, port) re-register is idempotent.
    const sub3 = registerWebTunnel(fakeClient, "127.0.0.1", backendPort);
    assert.equal(registerWebTunnel(fakeClient, "127.0.0.1", backendPort), sub3);

    // Unknown subdomain -> 404.
    assert.match(await get('nosuch.tunn.example.com'), /^HTTP\/1.1 404/);

    // Client disconnect drops the route.
    unregisterWebTunnels(fakeClient);
    assert.match(await get(`${sub3}.tunn.example.com`), /^HTTP\/1.1 404/);

    // Unreachable backend -> 502 (fake client that never connects).
    const deadPort = await findFreePort();
    const deadClient = {
        forwardOut(_bindAddr: string, bp: number, _remoteAddr: string, _remotePort: number,
            cb: (err: Error | undefined, channel: net.Socket) => void) {
            const sock = net.createConnection(bp, '127.0.0.1');
            sock.on('error', (e) => cb(e, sock));
        },
    };
    const deadSub = registerWebTunnel(deadClient, '127.0.0.1', deadPort);
    assert.match(await get(`${deadSub}.tunn.example.com`), /^HTTP\/1.1 502/);

    console.log('web-tunnel: all assertions passed');
    process.exit(0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
