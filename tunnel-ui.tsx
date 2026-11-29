import React, { useEffect, useState } from 'react';
import { render, Box, Text, useInput } from 'ink';
import { PassThrough, Writable } from 'stream';
import type { SSHConnection } from './state';
import { renameWebTunnel, webTunnelEvents, webTunnelLogFor, webTunnelStatsFor, type ForwardClient, type WebTunnelLogEntry, type WebTunnelStats } from './webtunnel';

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
    // Guests may rename their tunnels only unless LOCK_GUEST_TUNNEL_NAMES is set.
    allowRename: boolean;
    onQuit(): void;
    registerClick(fn: (row: number) => void): void;
}

const TunnelApp: React.FC<TunnelAppProps> = ({ client, dims, allowRename, onQuit, registerClick }) => {
    const { rows, cols } = dims;
    // Stats/log live in the webtunnel module; re-render on its activity events.
    const [, force] = useState(0);
    useEffect(() => {
        // Coalesce activity bursts (one event per request/response) into at most
        // one render per tick; a busy site would otherwise re-render per request.
        let timer: NodeJS.Timeout | null = null;
        const h = () => {
            if (timer) return;
            timer = setTimeout(() => { timer = null; force((n) => n + 1); }, 100);
        };
        webTunnelEvents.on('activity', h);
        return () => { webTunnelEvents.off('activity', h); if (timer) clearTimeout(timer); };
    }, []);

    const stats = webTunnelStatsFor(client);
    const logEntries = webTunnelLogFor(client);
    const [selected, setSelected] = useState(0);
    const [edit, setEdit] = useState<EditState | null>(null);
    const sel = Math.min(selected, Math.max(0, stats.length - 1));

    const startRename = (sub: string) => {
        if (!allowRename) return;
        setEdit({ sub, buffer: '', error: '' });
    };

    useEffect(() => {
        registerClick((row) => {
            const idx = row - 3; // border + title + first tunnel row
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

    // Layout budget: tunnels panel takes what it needs (border 2 + title 1 + rows),
    // footer 1, the request log gets everything that is left.
    const tunnelRows = Math.max(1, stats.length) + (edit ? 1 : 0);
    // Log panel height including its border; content rows are 3 less (border + title).
    const logPanel = Math.max(3, rows - tunnelRows - 5);
    const logTail = logEntries.slice(Math.max(0, logEntries.length - (logPanel - 3)));

    const codeColor = (code: string) =>
        code.startsWith('2') || code.startsWith('3') ? 'green'
            : code.startsWith('4') ? 'yellow'
                : code.startsWith('5') ? 'red' : 'gray';

    return (
        <Box flexDirection="column" width={cols}>
            <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingLeft={1} paddingRight={1}>
                <Text bold color="cyan">{' Tunnels'}</Text>
                {stats.length === 0 && <Text dimColor>  (no forwards on this session)</Text>}
                {stats.map((s, i) => {
                    const isSel = i === sel && !edit;
                    return (
                    <Box key={s.sub}>
                        <Text color={isSel ? 'cyan' : 'gray'}>{isSel ? '❯ ' : '  '}</Text>
                        <Text bold underline={isSel}>
                            {`${s.url} `}
                        </Text>
                        <Text dimColor>{`→ localhost:${s.bindPort}`}</Text>
                        <Text>{'  '}</Text>
                        <Text dimColor>{'conns '}</Text>
                        <Text color="magenta">{`${s.activeConns}`}</Text>
                        <Text dimColor>{'  in '}</Text>
                        <Text color="green">{humanBytes(s.bytesIn)}</Text>
                        <Text dimColor>{'  out '}</Text>
                        <Text color="yellow">{humanBytes(s.bytesOut)}</Text>
                    </Box>
                    );
                })}
                {edit && (
                    <Box>
                        <Text color="cyan">{'  rename › '}</Text>
                        <Text>{`${edit.buffer || ''}█`}</Text>
                        <Text dimColor>{'   (Enter commit · Esc cancel)'}</Text>
                    </Box>
                )}
                {edit?.error ? <Text color="red">{`  ${edit.error}`}</Text> : null}
            </Box>
            <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingLeft={1} paddingRight={1} height={logPanel}>
                <Text bold dimColor>{' Requests'}</Text>
                {logTail.length === 0 && <Text dimColor>  (waiting for traffic…)</Text>}
                {logTail.map((l, i) => (
                    <Box key={i}>
                        <Text dimColor>{` ${l.time} `}</Text>
                        <Text>{`${l.sub} ${l.text}`}</Text>
                        {l.status ? <Text color={codeColor(l.status)}>{` → ${l.status}`}</Text> : null}
                    </Box>
                ))}
            </Box>
            <Text dimColor>{allowRename ? ' ↑↓ select · Enter/click rename · Ctrl-C quit' : ' ↑↓ select · Ctrl-C quit'}</Text>
        </Box>
    );
};

export function startTunnelSession(state: SSHConnection, stream: any, client: ForwardClient) {
    // Guest tunnel names are locked via env, mirroring ALLOW_GUEST_TUNNELS.
    const lock = process.env.LOCK_GUEST_TUNNEL_NAMES === '1' || process.env.LOCK_GUEST_TUNNEL_NAMES === 'true';
    const allowRename = !state.isGuest || !lock;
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
            allowRename={allowRename}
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
