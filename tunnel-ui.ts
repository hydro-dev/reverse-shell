import type { SSHConnection } from './state';

// UI for an ssh -R forwarding session (localhost.run-style): the screen shows only
// tunnel URLs and a live request log; Ctrl-C quits. Kept out of state.ts/ssh.tsx
// because this screen will grow its own features independent of the management TUI.

export function renderTunnelSession(state: SSHConnection, urls: string[], logLines: string[]) {
    if (!state.stream) return;
    const width = state.cols ?? 80;
    const rows = state.rows ?? 24;
    const out: string[] = ['Tunnels for this session:', ...urls.map((u) => `  ${u}`), '', 'Requests:'];
    const logStart = Math.max(0, logLines.length - (rows - out.length - 2));
    out.push(...logLines.slice(logStart).map((l) => `  ${l}`.slice(0, width)));
    state.stream.write('\x1b[2J\x1b[H\x1b[r');
    state.stream.write(out.join('\r\n') + '\r\n');
}

// Feed raw shell input; returns true when the user asked to quit (Ctrl-C).
export function tunnelSessionWantsQuit(data: Buffer): boolean {
    return data.includes('\x03');
}
