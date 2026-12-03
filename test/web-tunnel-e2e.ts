import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as http from 'node:http';
import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Client } from 'ssh2';

// End-to-end: real ssh2 client does forwardIn against the real ssh server, then the
// web tunnel HTTP entry routes by Host subdomain through direct-tcpip to the client.
// Runs in a throwaway HOME so the real ~/.ssh is untouched.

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
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-e2e-'));
    process.env.HOME = home;
    const sshPort = await findFreePort();
    const httpPort = await findFreePort();
    process.env.SSH_PORT = String(sshPort);
    process.env.WEB_TUNNEL_PORT = String(httpPort);
    process.env.TUNNEL_PORT = String(await findFreePort());
    process.env.SERVER_PUBLIC_IP = '127.0.0.1';

    require('../ssh');
    require('../webtunnel');
    const { webTunnelSubdomains } = require('../webtunnel') as typeof import('../webtunnel');

    // ssh.tsx generates the keypair on first load; authorize it in our temp HOME.
    const privKey = fs.readFileSync(path.join(home, '.ssh', 'id_rsa'));
    fs.appendFileSync(path.join(home, '.ssh', 'authorized_keys'), fs.readFileSync(path.join(home, '.ssh', 'id_rsa.pub')));
    // AuthorizedKeysStore polls the file every 500ms + 100ms debounce; wait for the reload.
    await new Promise((r) => setTimeout(r, 1200));

    // 真实 SSH 通道承载普通 HTTP 和 WebSocket。
    const wsKey = Buffer.alloc(16, 7).toString('base64');
    const wsAccept = createHash('sha1').update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const greeting = Buffer.from([0x81, 2, 0x6f, 0x6b]);
    const ping = Buffer.from([0x89, 0x80, 1, 2, 3, 4]);
    const pong = Buffer.from([0x8a, 0]);
    const backend = http.createServer((req, res) => res.end(req.headers.host));
    backend.on('upgrade', (req, socket) => {
        if (req.headers['sec-websocket-key'] !== wsKey) { socket.destroy(); return; }
        const head = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept}\r\n\r\n`;
        socket.write(Buffer.concat([Buffer.from(head), greeting]));
        let received = Buffer.alloc(0);
        socket.on('data', (chunk) => {
            received = Buffer.concat([received, chunk]);
            if (received.equals(ping)) socket.write(pong);
        });
    });
    const backendPort = await findFreePort();
    backend.listen(backendPort, '127.0.0.1');
    await once(backend, 'listening');

    const conn = new Client();
    await new Promise<void>((resolve, reject) => {
        conn.on('ready', resolve);
        conn.on('error', reject);
        conn.connect({
            host: '127.0.0.1', port: sshPort, username: 'root', privateKey: privKey,
        });
    });
    // Serve incoming forwarded-tcpip channels by bridging to the backend.
    conn.on('tcp connection', (info: any, accept: () => any, _reject: () => void) => {
        console.log(`[e2e] client tcp connection: ${JSON.stringify(info)}`);
        const channel = accept();
        const sock = net.createConnection(info.destPort, '127.0.0.1');
        channel.pipe(sock); sock.pipe(channel);
        const die = () => { try { channel.close(); } catch {} try { sock.destroy(); } catch {} };
        channel.on('close', die); channel.on('error', die);
        sock.on('close', die); sock.on('error', die);
    });
    await new Promise<void>((resolve, reject) => conn.forwardIn('127.0.0.1', backendPort, (err) => err ? reject(err) : resolve()));

    const subs = webTunnelSubdomains();
    assert.equal(subs.length, 1, `expected 1 subdomain, got ${JSON.stringify(subs)}`);
    const sub = subs[0];

    const get = (host: string) => new Promise<string>((resolve, reject) => {
        const c = net.createConnection(httpPort, '127.0.0.1');
        let out = '';
        c.on('data', (d) => { out += d.toString(); });
        c.on('error', reject);
        c.on('close', () => resolve(out));
        c.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });

    const ok = await get(`${sub}.tunn.example.com`);
    assert.match(ok, /^HTTP\/1.1 200/);
    assert.ok(ok.endsWith(`${sub}.tunn.example.com`), `host passthrough failed: ${ok}`);

    const frames = await new Promise<Buffer>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: httpPort, path: '/ws', headers: {
            host: `${sub}.tunn.example.com`, connection: 'Upgrade', upgrade: 'websocket',
            'sec-websocket-key': wsKey, 'sec-websocket-version': '13',
        } }, (res) => reject(new Error(`WebSocket 预期 101，实际 ${res.statusCode}`)))
            .on('error', reject)
            .on('upgrade', (res, socket, head) => {
                if (res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== wsAccept) {
                    socket.destroy();
                    return reject(new Error('WebSocket 响应无效'));
                }
                let data = head;
                socket.on('data', (chunk) => {
                    data = Buffer.concat([data, chunk]);
                    if (data.length >= greeting.length + pong.length) { resolve(data); socket.destroy(); }
                });
                socket.on('error', reject);
                socket.write(ping);
            });
    });
    assert.deepEqual(frames, Buffer.concat([greeting, pong]));

    // Tunnel-only session: shell shows just URLs + request log, no management UI.
    // One shell at a time (openssh never opens two interactive shells per connection);
    // reuse the same stream for the Ctrl-C test after the screen assertions.
    const shellStream = await new Promise<any>((resolve, reject) => {
        conn.shell({ rows: 30, cols: 100 }, (err, stream) => {
            if (err) return reject(err);
            let out = '';
            stream.on('data', (d: Buffer) => { out += d.toString(); });
            setTimeout(() => resolve({ stream, getScreen: () => out }), 500);
        });
    });
    const screen: string = shellStream.getScreen();
    assert.ok(screen.includes(`${sub}.tunn.example.com`), `URL missing from tunnel session:\n${screen}`);
    assert.ok(/GET \/ HTTP\/1\.1(\s*→\s*|\s->\s)200/.test(screen), `request log with status missing:\n${screen}`);
    assert.ok(/in \d+(\d+\.)?\d*[BKMG]/.test(screen) && /out \d+(\d+\.)?\d*[BKMG]/.test(screen), `bandwidth stats missing:\n${screen}`);
    assert.ok(!screen.includes('Command mode'), `management UI leaked into tunnel session:\n${screen}`);
    assert.ok(!screen.includes('Share token'), `guest prompt leaked into tunnel session:\n${screen}`);

    // Live update: a request arriving while the session is open must reach the screen.
    await get(`${sub}.tunn.example.com`);
    await new Promise((r) => setTimeout(r, 1000));
    assert.ok(
        (shellStream.getScreen().match(/GET \/ HTTP/g) ?? []).length >= 2,
        `screen did not update on new request:\n${shellStream.getScreen()}`,
    );

    // Ctrl-C in the tunnel session closes the shell.
    await new Promise<void>((resolve) => {
        shellStream.stream.on('close', resolve);
        shellStream.stream.write('\x03');
    });

    conn.end();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(webTunnelSubdomains().length, 0, 'routes not cleaned on disconnect');

    // Guest: web tunnels rejected by default, allowed with ALLOW_GUEST_TUNNELS=1.
    const guestTriesForward = (cb: (ok: boolean) => void) => {
        const g = new Client();
        g.on('ready', () => g.forwardIn('127.0.0.1', backendPort, (err) => cb(!err)));
        g.on('error', () => cb(false));
        g.connect({ host: '127.0.0.1', port: sshPort, username: 'guest' });
    };
    assert.equal(await new Promise<boolean>(guestTriesForward), false, 'guest tunnel must be rejected by default');
    process.env.ALLOW_GUEST_TUNNELS = '1';
    assert.equal(await new Promise<boolean>(guestTriesForward), true, 'guest tunnel must be allowed when enabled');

    console.log('web-tunnel-e2e: all assertions passed');
    fs.rmSync(home, { recursive: true, force: true });
    process.exit(0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
