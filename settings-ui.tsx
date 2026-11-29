import React, { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { SSHConnection } from './state';
import { mountInk, type InkSession } from './ink-runtime';
import { activeTunnels } from './tunnel';
import { webTunnelEvents, webTunnelStatsAll, type WebTunnelStats } from './webtunnel';

// Settings panel rendered with Ink on the shared ssh2-channel runtime,
// replacing the hand-drawn escape-sequence box in state.ts. Structured as a
// component tree so future permission-management interactions (forms, lists,
// validation) compose instead of hand-positioned escape sequences.

const humanBytes = (n: number): string => {
    if (n < 1024) return `${n}B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
    return `${(n / 1024 / 1024).toFixed(1)}M`;
};

interface SettingsAppProps {
    account: string;
    onClose(): void;
    onQuit(): void;
    onDigit(n: number): void;
}

const SettingsApp: React.FC<SettingsAppProps> = ({ account, onClose, onQuit, onDigit }) => {
    // Re-render on tunnel activity so counts/bytes stay live while the panel is open.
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

    useInput((input, key) => {
        if (key.escape || input === '0') return onClose();
        if (input === 'q' || input === 'd') return onQuit();
        if (/^[1-9]$/.test(input)) return onDigit(parseInt(input, 10));
        // shortcut: future permission-management items (rename, access lists) go here
    });

    const webStats: WebTunnelStats[] = webTunnelStatsAll();
    const tcpTunnels = [...activeTunnels.values()];

    return (
        <Box flexDirection="column">
            <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingLeft={1} paddingRight={1}>
                <Text bold color="cyan">{' Settings'}</Text>
                <Text dimColor>{` account: ${account || 'n/a'}`}</Text>
                <Text>{' '}</Text>
                <Text bold>{' Tunnels'}</Text>
                {webStats.length === 0 && tcpTunnels.length === 0 && (
                    <Text dimColor>{'  (no active tunnels)'}</Text>
                )}
                {webStats.map((s) => (
                    <Box key={s.sub}>
                        <Text>{` web ${s.url} → localhost:${s.bindPort}  conns `}</Text>
                        <Text color="magenta">{`${s.activeConns}`}</Text>
                        <Text dimColor>{'  in '}</Text>
                        <Text color="green">{humanBytes(s.bytesIn)}</Text>
                        <Text dimColor>{'  out '}</Text>
                        <Text color="yellow">{humanBytes(s.bytesOut)}</Text>
                    </Box>
                ))}
                {tcpTunnels.map((t) => (
                    <Box key={`${t.connectionId}:${t.remotePort}`}>
                        <Text dimColor>{` tcp target:${t.remotePort} → 0.0.0.0:${t.localPort}  (${t.connectionId})`}</Text>
                    </Box>
                ))}
                <Text>{' '}</Text>
                <Text bold>{' Controls'}</Text>
                <Text dimColor>{'   Mouse Click a status bar tab'}</Text>
                <Text dimColor>{'   0     Toggle this settings panel'}</Text>
                <Text dimColor>{'   1-9   Switch to a connection panel'}</Text>
                <Text dimColor>{'   :     Open the command prompt'}</Text>
                <Text dimColor>{'   Esc   Close this panel'}</Text>
            </Box>
            <Text dimColor>{' Esc close · q quit · numbers switch connection'}</Text>
        </Box>
    );
};

const sessions = new WeakMap<SSHConnection, InkSession>();

export interface SettingsPanelOptions {
    onQuit(): void;
    onDigit(n: number): void;
}

export function startSettingsPanel(state: SSHConnection, { onQuit, onDigit }: SettingsPanelOptions) {
    stopSettingsPanel(state);
    // Full-screen canvas for the Ink frame; the hand-drawn status bar repaints
    // over the last row afterwards (Ink's box is far shorter than the screen).
    state.stream?.write('\x1b[2J\x1b[H\x1b[r');
    const session = mountInk(state, () => (
        <SettingsApp
            account={state.account}
            onClose={() => closeSettingsPanel(state)}
            onQuit={() => onQuit()}
            onDigit={(n) => onDigit(n)}
        />
    ));
    sessions.set(state, session);
}

function closeSettingsPanel(state: SSHConnection) {
    stopSettingsPanel(state);
    state.settingsPanel = false;
    state.commandMode = true;
    state.stream?.write('\x1b[2J\x1b[H\x1b[r');
    state.drawBottomBar();
    state.stream?.write('Command mode - click tab, 0=settings, number=switch connection, l=list, :alias <name>=rename, q=quit\r\n');
}

function stopSettingsPanel(state: SSHConnection) {
    const session = sessions.get(state);
    if (!session) return;
    sessions.delete(state);
    session.unmount();
}

export function resizeSettingsPanel(state: SSHConnection, rows: number, cols: number) {
    sessions.get(state)?.resize(rows, cols);
}

// Called whenever another surface takes over the screen or the stream closes.
export function stopSettingsSession(state: SSHConnection) {
    stopSettingsPanel(state);
}
