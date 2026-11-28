// Spike: does Ink render + useInput work server-side on an ssh2 channel (non-TTY)?
// Topology matches the real app: Ink renders to the server-side shell stream and
// reads keystrokes from it via a setRawMode-stubbed PassThrough tee.
import { generateKeyPairSync } from 'crypto';
import { PassThrough } from 'stream';
import { Server, Client } from 'ssh2';
import React, { useState } from 'react';
import { render, Box, Text, useInput } from 'ink';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});

const srv = new Server({ hostKeys: [Buffer.from(privateKey)] }, (client) => {
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () => {
        client.on('session', (accept) => {
            const session = accept();
            session.on('pty', (a) => a?.());
            session.on('shell', (a) => {
                const stream = a();
                const App = () => {
                    const [count, setCount] = useState(0);
                    useInput((input) => {
                        if (input === 'j') setCount((c) => c + 1);
                    });
                    return (
                        <Box flexDirection="column">
                            <Text>Tunnels:</Text>
                            <Text>  https://abc.example.com</Text>
                            <Text>pressed j {count} times</Text>
                        </Box>
                    );
                };
                const stdin = new PassThrough();
                (stdin as any).setRawMode = () => {};
                (stdin as any).isTTY = true;
                (stdin as any).isRawModeSupported = true;
                stream.pipe(stdin);
                render(<App />, { stdin, stdout: stream, exitOnCtrlC: false });
            });
        });
    });
});

srv.listen(0, '127.0.0.1', () => {
    const port = (srv.address() as any).port;
    const conn = new Client();
    conn.on('ready', () => {
        conn.shell({ rows: 24, cols: 80 }, (err, stream) => {
            if (err) throw err;
            let out = '';
            stream.on('data', (d: Buffer) => { out += d.toString(); });
            setTimeout(() => stream.write('j'), 800);
            setTimeout(() => stream.write('j'), 1200);
            setTimeout(() => {
                const ok = out.includes('https://abc') && /pressed j 2 times/.test(out);
                require('fs').writeSync(2, `RESULT render=${out.includes('https://abc')} input=${/pressed j 2 times/.test(out)}\n`);
                process.exit(ok ? 0 : 1);
            }, 2200);
        });
    });
    conn.connect({ host: '127.0.0.1', port, username: 'x', privateKey: Buffer.from(privateKey) });
});
