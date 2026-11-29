import { render } from 'ink';
import { PassThrough, Writable } from 'stream';
import type { SSHConnection } from './state';

// Shared runtime for Ink apps rendered onto an ssh2 channel (not a TTY):
// PassThrough stdin with a setRawMode stub, CR-compensating stdout (bare
// channels lack ONLCR so Ink's \n-only frames would staircase), mouse parsing
// outside Ink (Ink 3 has no mouse support), and resize plumbing.
export interface InkSession {
    rerender(): void;
    resize(rows: number, cols: number): void;
    unmount(): void;
    // Live pty dimensions: mutated by resize(), read at each render so Ink's
    // resize-triggered rerenders pick up new sizes (props alone would go stale).
    dims: { rows: number; cols: number };
}

export interface MountInkOptions {
    // Register a callback for left-clicks (SGR row 1-based), parsed outside Ink.
    onMouse?: (row: number, col: number) => void;
}

export function mountInk(
    state: SSHConnection,
    renderElement: (dims: InkSession['dims']) => JSX.Element,
    { onMouse }: MountInkOptions = {},
): InkSession {
    const stream = state.stream;
    const stdin = new PassThrough() as any as NodeJS.ReadStream;
    (stdin as any).setRawMode = () => {};
    (stdin as any).isTTY = true;
    (stdin as any).isRawModeSupported = true;
    stream.pipe(stdin);

    // Mouse stays outside Ink; clicks dispatch into the component.
    let mouseFn: ((row: number, col: number) => void) | null = onMouse ?? null;
    const onData = (data: Buffer) => {
        const m = /\x1b\[<0;(\d+);(\d+)M/.exec(data.toString('binary'));
        if (m && mouseFn) mouseFn(parseInt(m[2], 10), parseInt(m[1], 10));
    };
    stream.on('data', onData);

    // ssh2 channels are not TTYs: give Ink the pty dimensions before first render,
    // otherwise it falls back to its own defaults and the layout wraps wrongly.
    const dims = { rows: state.rows ?? 24, cols: state.cols ?? 80 };

    // A real sshd runs the shell inside a kernel pty whose ONLCR turns \n into
    // \r\n; a bare channel does not, so Ink's \n-only frames would staircase on
    // the user's terminal. Ink writes into this proxy, which adds the missing CR.
    const stdout = new Writable({
        write(chunk, _enc, cb) {
            const conv = chunk.toString().replace(/\n/g, '\r\n');
            stream.write(conv);
            cb();
        },
    }) as any;
    stdout.columns = dims.cols;
    stdout.rows = dims.rows;

    const instance = render(renderElement(dims), {
        stdin,
        stdout,
        exitOnCtrlC: false,
        patchConsole: false,
    });

    return {
        dims,
        rerender: () => { instance.rerender?.(renderElement(dims)); },
        resize: (rows, cols) => {
            // Ink re-measures on stdout 'resize'; update dims so the next render
            // clips and tails the log to the new size.
            dims.rows = rows;
            dims.cols = cols;
            stdout.columns = cols;
            stdout.rows = rows;
            stdout.emit('resize');
        },
        unmount: () => {
            stream.removeListener('data', onData);
            try { stream.unpipe(stdin); } catch {}
            instance.unmount();
        },
    };
}

// Guarded writes used by both Ink sessions and plain panels.
export const setMouseMode = (stream: any, enable: boolean) => {
    try { stream.write(enable ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1000l\x1b[?1006l'); } catch {}
};
