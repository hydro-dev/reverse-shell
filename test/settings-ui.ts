// Settings panel e2e over a real ssh2 server: '0' opens the Ink settings panel,
// Esc closes it back to command mode. Topology matches test/ink-spike.tsx.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'crypto';
import { Client, Server } from 'ssh2';
import { SSHConnection } from '../state';
import { startSettingsPanel, stopSettingsSession } from '../settings-ui';
import { registerWebTunnel } from '../webtunnel';
import { activeTunnels } from '../tunnel';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');

async function main() {
    // 1. Unit-ish: panel renders account + content onto a fake duplex stream via Ink.
    const writes: string[] = [];
    const { PassThrough } = require('stream');
    const fakeStream = new PassThrough();
    fakeStream.on('data', () => {}); // drain input so writes never block
    fakeStream.pipe(new (require('stream').Writable)({
        write(chunk: any, _enc: string, cb: () => void) { writes.push(chunk.toString()); cb(); },
    }));
    const state = new SSHConnection(fakeStream);
    state.rows = 24;
    state.cols = 80;
    state.account = 'root';
    // Register one web tunnel and one fake TCP tunnel so the Tunnels block renders.
    const fakeClient = { _name: 'fake' } as any;
    registerWebTunnel(fakeClient, '127.0.0.1', 8080);
    activeTunnels.set('fake-conn:443', {
        account: 'root', localPort: 10443, connectionId: 'fake-conn', remotePort: 443, stop() {},
    });
    startSettingsPanel(state, { onQuit: () => {}, onDigit: () => {} });
    await new Promise((r) => setTimeout(r, 300));
    const flat = stripAnsi(writes.join(''));
    assert.ok(flat.includes('Settings'), 'panel title rendered');
    assert.ok(flat.includes('account: root'), 'account rendered');
    assert.ok(/web https:\/\/[a-z0-9]+\.tunn\.example\.com/.test(flat), 'web tunnel row rendered');
    assert.ok(flat.includes('tcp'), 'tcp tunnel section rendered');
    assert.ok(flat.includes('10443'), 'tcp tunnel local port rendered');
    // Activity event (new tunnel registered after mount) re-renders the panel.
    const sub2 = registerWebTunnel(fakeClient, '127.0.0.1', 9090);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(stripAnsi(writes.join('')).includes(sub2), 'panel re-renders on tunnel activity');
    stopSettingsSession(state);
    activeTunnels.delete('fake-conn:443');
    assert.ok(!writes.some((w) => w.includes('\x1b[?1002h')), 'no drag-tracking leak');

    // 2. e2e over ssh2: run sshServer's session handling with a scripted stream.
    const srv = new Server({ hostKeys: [Buffer.from(privateKey)] }, (client) => {
        client.on('authentication', (ctx) => ctx.accept());
        client.on('ready', () => {
            client.on('session', (accept) => {
                const session = accept();
                session.on('pty', (a) => a?.());
                session.on('shell', (a) => {
                    const stream = a();
                    const state2 = new SSHConnection(stream);
                    state2.rows = 24;
                    state2.cols = 80;
                    state2.commandMode = true;
                    startSettingsPanel(state2, {
                        onQuit: () => stream.end(),
                        onDigit: () => {},
                    });
                    setTimeout(() => stream.write('\x1b'), 400);
                    setTimeout(() => {
                        stopSettingsSession(state2);
                        stream.end();
                    }, 900);
                });
            });
        });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as any).port;
    let out = '';
    await new Promise<void>((resolve, reject) => {
        const conn = new Client();
        conn.on('ready', () => {
            conn.shell({ rows: 24, cols: 80 }, (err, stream) => {
                if (err) return reject(err);
                stream.on('data', (d: Buffer) => { out += d.toString(); });
                stream.on('close', () => resolve());
                setTimeout(() => conn.end(), 1400);
            });
        });
        conn.on('error', reject);
        conn.connect({ host: '127.0.0.1', port, username: 'x', privateKey: Buffer.from(privateKey) });
    });
    srv.close();
    const flatOut = stripAnsi(out);
    assert.ok(flatOut.includes('Settings'), 'e2e: panel title reached client');
    assert.ok(flatOut.includes('account: n/a'), 'e2e: account row rendered');
    process.exit(0);
}

main().then(
    () => process.exit(0),
    (err) => { console.error(err); process.exit(1); },
);
