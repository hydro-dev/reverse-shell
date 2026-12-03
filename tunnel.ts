import * as net from 'net';
import type { Duplex } from 'stream';
import { accessEvents, activeConnections, canAccessTarget, serverIp, writeSocketSafe } from './state';
import { audit } from './audit';

export const TUNNEL_SERVER_PORT = process.env.TUNNEL_PORT ? parseInt(process.env.TUNNEL_PORT, 10) : 13337;

interface TunnelEntry {
    targetSocket: net.Socket;
    connectionId: string;
    remotePort: number;
}

export interface LocalTunnel {
    account: string;
    localPort: number;
    connectionId: string;
    remotePort: number;
    stop(): void;
}

interface Forward {
    account: string;
    connectionId: string;
    listener?: LocalTunnel;
    pending: boolean;
    stop(): void;
}

const waitingTargetSockets: TunnelEntry[] = [];
export const activeTunnels = new Map<string, LocalTunnel>();
const pendingTunnels = new Map<string, LocalTunnel>();
const forwards = new Map<string, Set<Forward>>();

function expectsTargetSocket(key: string) {
    if (activeTunnels.has(key)) return true;
    for (const forward of forwards.get(key) ?? []) {
        if (forward.pending) return true;
    }
    return false;
}

function discardUnusedTargets(connectionId: string, remotePort: number) {
    if (expectsTargetSocket(`${connectionId}:${remotePort}`)) return;
    let targetSocket: net.Socket | null;
    while ((targetSocket = popWaitingSocket(connectionId, remotePort))) targetSocket.destroy();
}

const tunnelServer = net.createServer((targetSocket) => {
    console.log(`[tunnel] target connected from ${targetSocket.remoteAddress}:${targetSocket.remotePort}`);
    let headerBuf = Buffer.alloc(0);

    // Send READY signal so client knows it can send the TUNNEL header
    targetSocket.write('READY\n');

    const onData = (chunk: Buffer) => {
        console.log(`[tunnel] onData ${chunk.length} bytes, hex: ${chunk.toString('hex')}`);
        headerBuf = Buffer.concat([headerBuf, chunk]);
        if (headerBuf.length > 1024 * 1024) {
            console.log('[tunnel] header too large, dropping connection');
            targetSocket.destroy();
            return;
        }
        const nlIdx = headerBuf.indexOf(0x0a);
        console.log(`[tunnel] headerBuf.length=${headerBuf.length}`);
        if (nlIdx === -1) return;

        targetSocket.off('data', onData);
        targetSocket.pause();
        const line = headerBuf.subarray(0, nlIdx).toString().trim();
        const remaining = headerBuf.subarray(nlIdx + 1);
        const parts = line.split(' ');
        console.log(`[tunnel] parsed: parts=${JSON.stringify(parts)} keys=${[...activeTunnels.keys()]}`);

        if (parts.length < 3 || parts[0] !== 'TUNNEL') {
            console.log(`[tunnel] bad header: ${line}`);
            targetSocket.destroy();
            return;
        }

        const connectionId = parts[1];
        const remotePort = parseInt(parts[2]);

        if (!expectsTargetSocket(`${connectionId}:${remotePort}`)) {
            console.log(`[tunnel] no active tunnel for ${connectionId}:${remotePort}`);
            targetSocket.destroy();
            return;
        }

        if (remaining.length > 0) targetSocket.unshift(remaining);

        console.log(`[tunnel] target registered: ${connectionId}:${remotePort}`);
        audit('tunnel', 'target.registered', { connectionId, remotePort, remoteAddress: targetSocket.remoteAddress });
        waitingTargetSockets.push({ targetSocket, connectionId, remotePort });

        targetSocket.on('close', () => {
            console.log(`[tunnel] target socket closed: ${connectionId}:${remotePort}`);
            const idx = waitingTargetSockets.findIndex((e) => e.targetSocket === targetSocket);
            if (idx !== -1) waitingTargetSockets.splice(idx, 1);
        });
        targetSocket.on('error', (err) => { console.log(`[tunnel] target socket error: ${err.message}`); });
    };

    targetSocket.on('data', onData);
    targetSocket.on('error', () => {});
});

tunnelServer.on('error', (err: NodeJS.ErrnoException) => {
    console.error(`[!] Tunnel server error: ${err.message}`);
});

tunnelServer.listen(TUNNEL_SERVER_PORT, '0.0.0.0', () => {
    console.log(`[*] Tunnel server listening on port ${TUNNEL_SERVER_PORT}`);
});

function popWaitingSocket(connectionId: string, remotePort: number): net.Socket | null {
    const idx = waitingTargetSockets.findIndex(
        (e) => e.connectionId === connectionId && e.remotePort === remotePort,
    );
    if (idx === -1) return null;
    const [entry] = waitingTargetSockets.splice(idx, 1);
    return entry.targetSocket;
}

export function forwardToTarget(source: Duplex, account: string, connectionId: string, remotePort: number, listener?: LocalTunnel) {
    const key = `${connectionId}:${remotePort}`;
    let entries = forwards.get(key);
    if (!entries) forwards.set(key, entries = new Set());
    const active = entries;
    let timer: NodeJS.Timeout | undefined;
    let target: net.Socket | null = null;
    const forward: Forward = {
        account, connectionId, listener, pending: true,
        stop() {
            if (!active.delete(forward)) return;
            if (!active.size) forwards.delete(key);
            clearTimeout(timer);
            if (target) {
                source.unpipe(target);
                target.unpipe(source);
                target.destroy();
            }
            try { source.destroy(); } catch {}
            discardUnusedTargets(connectionId, remotePort);
        },
    };
    active.add(forward);
    source.on('error', forward.stop);
    source.once('close', forward.stop);

    const tryAcquire = (left: number) => {
        if (!active.has(forward)) return;
        if (source.destroyed || !canAccessTarget(account, connectionId)) return forward.stop();
        target = popWaitingSocket(connectionId, remotePort);
        if (target) {
            forward.pending = false;
            target.on('error', forward.stop);
            target.once('close', forward.stop);
            source.pipe(target);
            target.pipe(source);
            if (listener) {
                console.log(`[tunnel] bridged ${key}`);
                requestTargetTunnel(connectionId, remotePort);
            } else discardUnusedTargets(connectionId, remotePort);
            return;
        }
        if (left <= 0) {
            console.log(listener
                ? `[tunnel] bridge timeout ${key}, no target socket arrived`
                : `[tcpip] failed ${key}: target socket timeout`);
            return forward.stop();
        }
        requestTargetTunnel(connectionId, remotePort);
        timer = setTimeout(() => tryAcquire(left - 1), 200);
    };
    tryAcquire(listener ? 25 : 30);
}

function requestTargetTunnel(connectionId: string, remotePort: number) {
    const connInfo = activeConnections.get(connectionId);
    if (!connInfo) { console.log(`[tunnel] requestTargetTunnel: no connection ${connectionId}`); return; }
    console.log(`[tunnel] requesting client tunnel: remote=${remotePort} server=${serverIp}:${TUNNEL_SERVER_PORT} conn=${connectionId}`);
    writeSocketSafe(connInfo.socket, `\x1b[9;${remotePort};${TUNNEL_SERVER_PORT};${serverIp};${connectionId}t`);
}

function findAvailablePort(start: number): Promise<number> {
    const port = start > 65535 ? 40000 : start;
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.listen(port, '127.0.0.1', () => {
            probe.close(() => resolve(port));
        });
        probe.on('error', (err: NodeJS.ErrnoException) => {
            if (err.code === 'EADDRINUSE' && port < 65534) {
                resolve(findAvailablePort(port + 1));
            } else {
                reject(new Error(`No available port starting from ${start}`));
            }
        });
    });
}

export function registerTunnel(account: string, connectionId: string, remotePort: number, port?: number): Promise<number> {
    const key = `${connectionId}:${remotePort}`;
    if (!canAccessTarget(account, connectionId)) return Promise.reject(new Error('Access denied'));
    if (activeTunnels.has(key) || pendingTunnels.has(key)) {
        return Promise.reject(new Error(`Tunnel ${key} already active`));
    }

    return new Promise((resolve, reject) => {
        const localServer = net.createServer((localSocket) => {
            if (activeTunnels.get(key) !== tunnel || !canAccessTarget(account, connectionId)) {
                localSocket.destroy();
                return;
            }
            const { localPort } = tunnel;
            console.log(`[tunnel] local connection on port ${localPort} for ${key}`);
            audit('tunnel', 'local.connection', { connectionId, remotePort, localPort, remoteAddress: localSocket.remoteAddress });
            forwardToTarget(localSocket, account, connectionId, remotePort, tunnel);
        });
        const tunnel: LocalTunnel = {
            account, connectionId, remotePort, localPort: 0,
            stop() {
                if (pendingTunnels.get(key) !== tunnel && activeTunnels.get(key) !== tunnel) return;
                const wasActive = activeTunnels.delete(key);
                pendingTunnels.delete(key);
                localServer.close();
                for (const forward of forwards.get(key) ?? []) {
                    if (forward.listener === tunnel) forward.stop();
                }
                discardUnusedTargets(connectionId, remotePort);
                if (wasActive) audit('tunnel', 'unregistered', { connectionId, remotePort });
                else reject(new Error('Tunnel registration cancelled'));
            },
        };
        pendingTunnels.set(key, tunnel);
        const fail = (err: Error) => {
            if (pendingTunnels.get(key) !== tunnel && activeTunnels.get(key) !== tunnel) return;
            reject(err);
            tunnel.stop();
        };
        localServer.on('error', fail);
        (port === undefined ? findAvailablePort(10000 + remotePort) : Promise.resolve(port)).then((localPort) => {
            if (pendingTunnels.get(key) !== tunnel) return;
            if (!canAccessTarget(account, connectionId)) return tunnel.stop();
            localServer.listen(localPort, '0.0.0.0', () => {
                if (pendingTunnels.get(key) !== tunnel) return;
                if (!canAccessTarget(account, connectionId)) return tunnel.stop();
                tunnel.localPort = (localServer.address() as net.AddressInfo).port;
                pendingTunnels.delete(key);
                activeTunnels.set(key, tunnel);
                audit('tunnel', 'registered', { connectionId, remotePort, localPort: tunnel.localPort });
                resolve(tunnel.localPort);
            });
        }).catch(fail);
    });
}

export function unregisterTunnel(connectionId: string, remotePort: number) {
    const key = `${connectionId}:${remotePort}`;
    (activeTunnels.get(key) ?? pendingTunnels.get(key))?.stop();
}

export function visibleTcpTunnels(account: string) {
    return [...activeTunnels.values()].filter(t => account === 'root' || canAccessTarget(account, t.connectionId));
}

accessEvents.on('change', () => {
    for (const tunnels of [pendingTunnels, activeTunnels]) {
        for (const tunnel of tunnels.values()) {
            if (!canAccessTarget(tunnel.account, tunnel.connectionId)) tunnel.stop();
        }
    }
    for (const entries of forwards.values()) {
        for (const forward of entries) {
            if (!canAccessTarget(forward.account, forward.connectionId)) forward.stop();
        }
    }
});
