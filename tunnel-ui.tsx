import React, { useEffect, useState } from 'react';
import { render, Box, Text, useInput } from 'ink';
import { PassThrough, Writable } from 'stream';
import type { SSHConnection } from './state';
import { renameWebTunnel, webTunnelEvents, webTunnelLogFor, webTunnelStatsFor, type ForwardClient, type WebTunnelStats } from './webtunnel';

// Interactive UI for an ssh -R forwarding session (localhost.run-style), built on Ink
// (React + Yoga flexbox). ssh2 channels are not TTYs, so stdin is a PassThrough tee
// with a setRawMode stub; mouse clicks are parsed outside Ink (Ink has no mouse
// support) and dispatched into the component via a registered callback.

type EditState = { sub: string; buffer: string; error: string };

interface Handle {
    refresh(): void;
    resize(rows: number, cols: number): void;
}
const handles = new WeakMap<SSHConnection, Handle>();

const humanBytes = (n: number): string => {
    if (n < 1024) return `${n}B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
    return `${(n / 1024 / 1024).toFixed(1)}M`;
};

interface TunnelAppProps {
    client: ForwardClient;
    // Live pty dimensions: mutated by resizeTunnelSession, read at each render so
    // Ink's resize-triggered rerenders pick up new sizes (props alone would go stale).
    dims: { rows: number; cols: number };
    onQuit(): void;
    registerClick(fn: (row: number) => void): void;
}

const TunnelApp: React.FC<TunnelAppProps> = ({ client, dims, onQuit, registerClick }) => {
    const { rows, cols } = dims;
    // Stats/log live in the webtunnel module; re-render on its activity events.
    const [, force] = useState(0);
    useEffect(() => {
        const h = () => force((n) => n + 1);
        webTunnelEvents.on('activity', h);
        return () => webTunnelEvents.off('activity', h);
    }, []);

    const stats = webTunnelStatsFor(client);
    const logLines = webTunnelLogFor(client);
    const [selected, setSelected] = useState(0);
    const [edit, setEdit] = useState<EditState | null>(null);
    const sel = Math.min(selected, Math.max(0, stats.length - 1));

    const startRename = (sub: string) => setEdit({ sub, buffer: '', error: '' });

    useEffect(() => {
        registerClick((row) => {
            const idx = row - 2; // row 1 is the header, one tunnel per row below it
            if (idx >= 0 && idx < stats.length && !edit) {
                setSelected(idx);
                startRename(stats[idx].sub);
                force((n) => n + 1);
            }
        });
    });

    const commitRename = () => {
        if (!edit) return;
        if (!edit.buffer) return setEdit(null);
        const result = renameWebTunnel(edit.sub, edit.buffer);
        setEdit(result instanceof Error ? { ...edit, error: `Error: ${result.message}` } : null);
    };

    useInput((input, key) => {
        if (key.ctrl && input === 'c') return onQuit();
        if (edit) {
            if (key.return) return commitRename();
            if (key.escape) return setEdit(null);
            if (key.delete) return setEdit({ ...edit, buffer: edit.buffer.slice(0, -1), error: '' });
            if (/^[a-z0-9-]$/.test(input) && edit.buffer.length < 32) {
                setEdit({ ...edit, buffer: edit.buffer + input, error: '' });
            }
            return;
        }
        if (key.downArrow) setSelected((s) => Math.min(s + 1, stats.length - 1));
        if (key.upArrow) setSelected((s) => Math.max(s - 1, 0));
        if (key.return && stats.length) startRename(stats[sel].sub);
    });

    const line = (s: WebTunnelStats) =>
        `  ${s.url} -> localhost:${s.bindPort}  conns=${s.activeConns} in=${humanBytes(s.bytesIn)} out=${humanBytes(s.bytesOut)}`;

    const fixedRows = 2 + stats.length + 1 + (stats.length === 0 ? 1 : 0) + (edit ? 2 : 0) + 1;
    const logTail = logLines.slice(Math.max(0, logLines.length - Math.max(0, rows - fixedRows)));

    return (
        <Box flexDirection="column">
            <Text>Tunnels (click URL or press Enter to rename, arrows to select, Ctrl-C quits):</Text>
            {stats.length === 0 && <Text>  (none)</Text>}
            {stats.map((s, i) => (
                <Text key={s.sub} inverse={i === sel && !edit}>{line(s)}</Text>
            ))}
            <Text>{' '}</Text>
            <Text>Requests:</Text>
            {logTail.map((l, i) => <Text key={i}>{`  ${l}`}</Text>)}
            {edit && (
                <Box flexDirection="column">
                    <Text>{`Rename to: ${edit.buffer || ''}_`}</Text>
                    {edit.error ? <Text>{edit.error}</Text> : null}
                </Box>
            )}
        </Box>
    );
};

export function startTunnelSession(state: SSHConnection, stream: any, client: ForwardClient) {
    console.log('[*] Tunnel-only shell session started (Ink)');
    stream.write('\x1b[?1000h\x1b[?1006h'); // SGR mouse, click-only

    const stdin = new PassThrough();
    (stdin as any).setRawMode = () => {};
    (stdin as any).isTTY = true;
    (stdin as any).isRawModeSupported = true;
    stream.pipe(stdin);

    // Mouse parsing stays outside Ink; clicks dispatch into the component.
    let clickFn: (row: number) => void = () => {};
    const onData = (data: Buffer) => {
        const m = /\x1b\[<0;(\d+);(\d+)M/.exec(data.toString('binary'));
        if (m) clickFn(parseInt(m[2], 10));
    };
    stream.on('data', onData);

    // ssh2 channels are not TTYs: give Ink the pty dimensions before first render,
    // otherwise it falls back to its own defaults and the layout wraps wrongly.
    const dims = { rows: state.rows ?? 24, cols: state.cols ?? 80 };

    // A real sshd runs the shell inside a kernel pty whose ONLCR turns \n into
    // \r\n; a bare channel does not, so Ink's \n-only frames would staircase on the
    // user's terminal. Ink writes into this proxy, which adds the missing CR.
    const stdout = new Writable({
        write(chunk, _enc, cb) {
            const conv = chunk.toString().replace(/\n/g, '\r\n');
            require('fs').appendFileSync('/tmp/proxy-out.bin', conv);
            stream.write(conv);
            cb();
        },
    }) as any;
    stdout.columns = dims.cols;
    stdout.rows = dims.rows;

    // Restore the terminal before closing the channel: sequences written after close
    // never reach the client, which would leave the user's terminal in mouse mode.
    const quit = () => {
        try { stream.write('\x1b[?1000l\x1b[?1006l'); } catch {}
        try { stream.close(); } catch {}
        try { stream.end(); } catch {}
    };

    const instance = render(
        <TunnelApp
            client={client}
            dims={dims}
            onQuit={() => quit()}
            registerClick={(fn) => { clickFn = fn; }}
        />,
        { stdin, stdout, exitOnCtrlC: false, patchConsole: false },
    );

    handles.set(state, {
        refresh: () => instance.rerender?.(),
        resize: (rows, cols) => {
            // Ink re-measures on stdout 'resize'; update dims so the next render clips
            // and tails the log to the new size.
            dims.rows = rows;
            dims.cols = cols;
            stdout.columns = cols;
            stdout.rows = rows;
            stdout.emit('resize');
        },
    });

    stream.on('close', () => {
        state.stream = null;
        handles.delete(state);
        try { stream.unpipe(stdin); } catch {}
        try { stream.write('\x1b[?1000l\x1b[?1006l'); } catch {}
        instance.unmount();
    });
    stream.on('error', () => { try { stream.destroy(); } catch {} });
}

export function resizeTunnelSession(state: SSHConnection, rows: number, cols: number) {
    handles.get(state)?.resize(rows, cols);
}
