import * as net from 'net';
import { activeConnections, serverIp, writeSocketSafe } from './state';
import { audit } from './audit';

export const TUNNEL_SERVER_PORT = process.env.TUNNEL_PORT ? parseInt(process.env.TUNNEL_PORT, 10) : 13337;

interface TunnelEntry {
    targetSocket: net.Socket;
    connectionId: string;
    remotePort: number;
}

export interface LocalTunnel {
    server: net.Server;
    localPort: number;
    connectionId: string;
    remotePort: number;
}

const waitingTargetSockets: TunnelEntry[] = [];
export const activeTunnels = new Map<string, LocalTunnel>();
// In-flight reverse-tunnel acquisitions (e.g. SSH direct-tcpip / ProxyJump) that have not
// registered a persistent net.Server in activeTunnels but should still be accepted by the
// tunnel server when the target reconnects.
export const expectedSockets = new Set<string>();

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

        if (!activeTunnels.has(`${connectionId}:${remotePort}`) && !expectedSockets.has(`${connectionId}:${remotePort}`)) {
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

function bridge(a: net.Socket, b: net.Socket) {
    a.pipe(b);
    b.pipe(a);
    const destroy = () => { try { a.destroy(); } catch {} try { b.destroy(); } catch {} };
    a.on('close', destroy);
    b.on('close', destroy);
    a.on('error', destroy);
    b.on('error', destroy);
}

export function requestTargetTunnel(connectionId: string, remotePort: number) {
    const connInfo = activeConnections.get(connectionId);
    if (!connInfo) { console.log(`[tunnel] requestTargetTunnel: no connection ${connectionId}`); return; }
    console.log(`[tunnel] requesting client tunnel: remote=${remotePort} server=${serverIp}:${TUNNEL_SERVER_PORT} conn=${connectionId}`);
    writeSocketSafe(connInfo.socket, `\x1b[9;${remotePort};${TUNNEL_SERVER_PORT};${serverIp};${connectionId}t`);
}

export function findAvailablePort(start: number): Promise<number> {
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

export function registerTunnel(
    connectionId: string,
    remotePort: number,
    localPort: number,
): Promise<void> {
    const key = `${connectionId}:${remotePort}`;
    if (activeTunnels.has(key)) {
        return Promise.reject(new Error(`Tunnel ${key} already active`));
    }

    const bindHost = '0.0.0.0';

    return new Promise((resolve, reject) => {
        const localServer = net.createServer((localSocket) => {
            // Guard the bridge-acquisition window: a reset here before bridge() attaches its
            // own handler would otherwise crash the daemon.
            localSocket.on('error', () => { try { localSocket.destroy(); } catch {} });
            console.log(`[tunnel] local connection on port ${localPort} for ${connectionId}:${remotePort}`);
            audit('tunnel', 'local.connection', { connectionId, remotePort, localPort, remoteAddress: localSocket.remoteAddress });
            const tryBridge = (attempts: number) => {
                const ts = popWaitingSocket(connectionId, remotePort);
                if (ts) {
                    console.log(`[tunnel] bridged ${connectionId}:${remotePort}`);
                    bridge(localSocket, ts);
                    requestTargetTunnel(connectionId, remotePort);
                    return;
                }
                if (attempts <= 0) {
                    console.log(`[tunnel] bridge timeout ${connectionId}:${remotePort}, no target socket arrived`);
                    localSocket.destroy();
                    return;
                }
                requestTargetTunnel(connectionId, remotePort);
                setTimeout(() => tryBridge(attempts - 1), 200);
            };
            tryBridge(25);
        });

        localServer.listen(localPort, bindHost, () => {
            activeTunnels.set(key, { server: localServer, localPort, connectionId, remotePort });
            audit('tunnel', 'registered', { connectionId, remotePort, localPort });
            resolve();
        });

        localServer.on('error', reject);
    });
}

export function unregisterTunnel(connectionId: string, remotePort: number) {
    const key = `${connectionId}:${remotePort}`;
    const tunnel = activeTunnels.get(key);
    if (!tunnel) return;
    tunnel.server.close();
    activeTunnels.delete(key);
    audit('tunnel', 'unregistered', { connectionId, remotePort });
    waitingTargetSockets
        .filter((e) => e.connectionId === connectionId && e.remotePort === remotePort)
        .forEach((e) => e.targetSocket.destroy());
}

// Acquire a raw TCP socket to remotePort on the target host (connectionId) via the reverse
// tunnel protocol, without standing up a persistent net.Server. Used by SSH direct-tcpip
// (ssh -J / ProxyJump) to bridge an incoming channel straight to a target service.
export function requestTargetSocket(connectionId: string, remotePort: number, attempts = 30): Promise<net.Socket> {
    const key = `${connectionId}:${remotePort}`;
    if (!activeConnections.has(connectionId)) {
        return Promise.reject(new Error(`no connection ${connectionId}`));
    }
    return new Promise((resolve, reject) => {
        expectedSockets.add(key);
        const done = (fn: () => void) => { expectedSockets.delete(key); fn(); };
        const tryAcquire = (left: number) => {
            const ts = popWaitingSocket(connectionId, remotePort);
            if (ts) return done(() => resolve(ts));
            if (left <= 0) return done(() => reject(new Error('target socket timeout')));
            requestTargetTunnel(connectionId, remotePort);
            setTimeout(() => tryAcquire(left - 1), 200);
        };
        tryAcquire(attempts);
    });
}
