import React, { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { SSHConnection } from './state';
import { mountInk, setMouseMode } from './ink-runtime';
import { renameWebTunnel, webTunnelEvents, webTunnelLogFor, webTunnelStatsFor, type ForwardClient, type WebTunnelLogEntry, type WebTunnelStats } from './webtunnel';

// Interactive UI for an ssh -R forwarding session (localhost.run-style), built on Ink
// (React + Yoga flexbox) on the shared ssh2-channel runtime in ink-runtime.ts.

type EditState = { sub: string; buffer: string; error: string };

const handles = new WeakMap<SSHConnection, ReturnType<typeof mountInk>>();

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
    setMouseMode(stream, true); // SGR mouse, click-only

    // The component owns one live callback slot; the runtime's mouse parser calls it.
    let clickFn: (row: number) => void = () => {};
    const session = mountInk(state, (dims) => (
        <TunnelApp
            client={client}
            dims={dims}
            allowRename={allowRename}
            onQuit={() => {
                // Restore the terminal before closing the channel: sequences written
                // after close never reach the client.
                setMouseMode(stream, false);
                try { stream.close(); } catch {}
                try { stream.end(); } catch {}
            }}
            registerClick={(fn) => { clickFn = fn; }}
        />
    ), { onMouse: (row) => clickFn(row) });
    handles.set(state, session);

    stream.on('close', () => {
        state.stream = null;
        handles.delete(state);
        setMouseMode(stream, false);
        session.unmount();
    });
    stream.on('error', () => { try { stream.destroy(); } catch {} });
}

export function resizeTunnelSession(state: SSHConnection, rows: number, cols: number) {
    handles.get(state)?.resize(rows, cols);
}
