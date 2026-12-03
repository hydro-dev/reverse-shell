import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Client, type ClientChannel, utils } from 'ssh2';

const home = mkdtempSync(join(tmpdir(), 'reverse-shell-acl-'));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
process.env.HOME = home;
process.env.AUDIT_LOG_DIR = join(home, 'audit');
process.env.SERVER_PUBLIC_IP = '127.0.0.1';
process.env.SSH_PORT = '0';
process.env.WEB_TUNNEL_PORT = '0';
const sshDir = join(home, '.ssh');
mkdirSync(sshDir);
const key = utils.generateKeyPairSync('rsa', { bits: 2048 });
writeFileSync(join(sshDir, 'id_rsa'), key.private);
writeFileSync(join(sshDir, 'authorized_keys'), key.public);

const { accounts } = require('../accounts') as typeof import('../accounts');
const { activeConnections, activeSSHConnections, ConnectionInfo, setAlias } = require('../state') as typeof import('../state');
const { createShare, lookupShare } = require('../share') as typeof import('../share');

const configure = (alice: string[] | null) => {
    writeFileSync(accounts.filePath, JSON.stringify({
        ...(alice && { alice: { keys: [key.public], servers: alice } }),
        bob: { keys: [key.public], servers: ['alpha'] },
    }));
    accounts.reload();
};

async function until(check: () => boolean, message: string) {
    for (let i = 0; i < 100; i++) {
        if (check()) return;
        await wait(25);
    }
    assert.fail(message);
}

async function bounded<T>(pending: Promise<T>, description: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([pending, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`等待超时：${description}`)), 5000);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

async function login(port: number, username: string) {
    const client = new Client();
    client.connect({
        host: '127.0.0.1', port, username,
        ...(username === 'guest' ? { authHandler: ['none'] } : { privateKey: key.private }),
    });
    await bounded(once(client, 'ready'), `${username} SSH 认证`);
    const stream = await bounded(new Promise<ClientChannel>((resolve, reject) => {
        client.shell({ rows: 30, cols: 120 }, (err, channel) => err ? reject(err) : resolve(channel));
    }), `${username} 打开 SSH 终端`);
    let output = '';
    stream.on('data', (data: Buffer) => { output += data.toString(); });
    return { client, stream, output: () => output, clear: () => { output = ''; } };
}

const direct = (client: Client, remotePort: number) => bounded(new Promise<ClientChannel>((resolve, reject) => {
    client.forwardOut('127.0.0.1', 10000, 'alpha', remotePort, (err, channel) => err ? reject(err) : resolve(channel));
}), `打开 direct-tcpip ${remotePort}`);

async function main() {
    const probe = createServer().listen(0, '127.0.0.1');
    await bounded(once(probe, 'listening'), '分配回连临时端口');
    const tunnelAddress = probe.address();
    assert.ok(tunnelAddress && typeof tunnelAddress !== 'string');
    await bounded(new Promise<void>((resolve, reject) => probe.close(err => err ? reject(err) : resolve())), '释放端口探针');
    const tunnelPort = tunnelAddress.port;
    process.env.TUNNEL_PORT = String(tunnelPort);

    const { registerTunnel, visibleTcpTunnels } = require('../tunnel') as typeof import('../tunnel');
    const { registerWebTunnel, visibleWebTunnels } = require('../webtunnel') as typeof import('../webtunnel');
    const { sshServer } = require('../ssh') as typeof import('../ssh');
    if (!sshServer.listening) await bounded(once(sshServer, 'listening'), '启动 SSH 服务');
    const sshAddress = sshServer.address();
    assert.ok(sshAddress && typeof sshAddress !== 'string');
    configure(['alias-a', 'beta']);
    const requested = new Set<number>();
    const socket = {
        writable: true,
        write(data: string) {
            const match = /^\x1b\[9;(\d+);/.exec(data);
            if (match) requested.add(Number(match[1]));
            return true;
        },
    } as any;
    const alpha = new ConnectionInfo(socket, '', '');
    alpha.alias = 'alias-a';
    activeConnections.set('alpha', alpha);
    activeConnections.set('beta', new ConnectionInfo(socket, '', ''));

    const alice = await login(sshAddress.port, 'alice');
    const bob = await login(sshAddress.port, 'bob');
    const root = await login(sshAddress.port, 'root');
    const aliceState = [...activeSSHConnections.values()].find(state => state.account === 'alice')!;
    alice.stream.write('1');
    await until(() => aliceState.selectedId === 'alpha', 'Alice 选择已授权目标');

    const aliceShare = createShare('alice', 'alpha', 'rw');
    const bobShare = createShare('bob', 'alpha', 'rw');
    const aliceGuest = await login(sshAddress.port, 'guest');
    const bobGuest = await login(sshAddress.port, 'guest');
    aliceGuest.stream.write(`${aliceShare}\r`);
    bobGuest.stream.write(`${bobShare}\r`);
    for (const guest of [aliceGuest, bobGuest]) {
        await until(() => guest.output().includes('Shared terminal: read-write'), '访客加入已授权分享');
        guest.clear();
    }

    const listenerPort = await bounded(registerTunnel('alice', 'alpha', 24443, 0), '注册 Alice TCP 监听');
    const bobPort = await bounded(registerTunnel('bob', 'alpha', 24444, 0), '注册 Bob TCP 监听');
    const rootPort = await bounded(registerTunnel('root', 'beta', 24445, 0), '注册 root TCP 监听');
    const pendingDirect = await direct(alice.client, 24446);
    pendingDirect.resume();
    const activeDirect = await direct(alice.client, 24447);
    const local = createConnection(listenerPort, '127.0.0.1');
    await bounded(once(local, 'connect'), '连接 Alice TCP 监听');

    // 只为已授权、已收到转发请求的模拟设备建立正常连接。
    async function pair(port: number, source: ClientChannel | typeof local) {
        await until(() => requested.has(port), '设备收到已授权的转发请求');
        const peer = createConnection(tunnelPort, '127.0.0.1');
        const [ready] = await bounded(once(peer, 'data'), `设备等待 READY：${port}`);
        assert.equal(ready.toString(), 'READY\n');
        peer.write(`TUNNEL alpha ${port}\n`);
        peer.on('data', (data) => peer.write(data));
        const echoed = bounded(once(source, 'data'), `桥接数据回显：${port}`);
        source.write('hello');
        assert.equal((await echoed)[0].toString(), 'hello');
        return peer;
    }
    const localPeer = await pair(24443, local);
    const directPeer = await pair(24447, activeDirect);

    alice.clear();
    for (const invalid of ['{', '', '[]']) {
        writeFileSync(accounts.filePath, invalid);
        accounts.reload();
        assert.equal(aliceState.selectedId, 'alpha');
        assert.ok(lookupShare(aliceShare));
        assert.equal(visibleTcpTunnels('alice').length, 3);
    }

    const stopped = Promise.all([
        bounded(once(pendingDirect, 'close'), '关闭等待设备回连的 direct-tcpip'),
        bounded(once(activeDirect, 'close'), '关闭已桥接的 direct-tcpip'),
        bounded(once(local, 'close'), '关闭已桥接的监听器客户端'),
        bounded(once(localPeer, 'close'), '关闭监听器桥接的设备 socket'),
        bounded(once(directPeer, 'close'), '关闭 direct-tcpip 桥接的设备 socket'),
        bounded(assert.rejects(registerTunnel('alice', 'alpha', 24448), /cancelled/), '取消待注册的 TCP 监听'),
    ]);
    configure(['beta']);
    await stopped;
    assert.equal(aliceState.selectedId, null);
    await until(() => alice.output().includes('\x1b[2J') && alice.output().includes('Command mode -'), '撤权后清屏回到管理界面');
    await until(() => aliceGuest.output().includes('Share token:'), '失权发行人的访客返回令牌界面');
    assert.equal(lookupShare(aliceShare), null);
    assert.ok(lookupShare(bobShare));
    assert.equal(bobGuest.output(), '');
    assert.deepEqual(visibleTcpTunnels('alice').map(t => t.localPort), [rootPort]);
    assert.deepEqual(visibleTcpTunnels('bob').map(t => t.localPort), [bobPort]);
    assert.deepEqual(visibleTcpTunnels('root').map(t => t.localPort), [bobPort, rootPort]);

    const aliceWeb = registerWebTunnel({} as any, '127.0.0.1', 8081, 'alice');
    const aliceWeb2 = registerWebTunnel({} as any, '127.0.0.1', 8082, 'alice');
    const bobWeb = registerWebTunnel({} as any, '127.0.0.1', 8083, 'bob');
    assert.deepEqual(visibleWebTunnels('alice').map(t => t.sub), [aliceWeb, aliceWeb2]);
    assert.deepEqual(visibleWebTunnels('bob').map(t => t.sub), [bobWeb]);
    assert.deepEqual(visibleWebTunnels('root').map(t => t.sub), [aliceWeb, aliceWeb2, bobWeb]);
    for (const [session, permitted, hidden] of [
        [alice, [rootPort], [bobPort]], [bob, [bobPort], [rootPort]], [root, [bobPort, rootPort], []],
    ] as const) {
        session.clear();
        session.stream.write(':');
        session.stream.write('tunnels\r');
        await until(() => permitted.every(port => session.output().includes(`127.0.0.1:${port}`)), ':tunnels 显示已授权端口');
        for (const port of hidden) assert.ok(!session.output().includes(`127.0.0.1:${port}`));
    }

    alice.clear();
    alice.stream.write('0');
    await until(() => alice.output().includes(aliceWeb) && alice.output().includes(aliceWeb2) && alice.output().includes(`0.0.0.0:${rootPort}`), '设置页显示同账号各连接的 Web 隧道和已授权 TCP 隧道');
    assert.ok(!alice.output().includes(bobWeb) && !alice.output().includes(`0.0.0.0:${bobPort}`));
    await bounded(new Promise<void>((resolve, reject) => {
        alice.client.forwardIn('127.0.0.1', 8084, err => err ? reject(err) : resolve());
    }), '在已打开的管理连接上注册 Web 隧道');
    alice.clear();
    configure(['alias-a']);
    await until(() => alice.output().includes(`0.0.0.0:${bobPort}`), '混合转发连接上的设置页也随权限变化刷新');
    assert.ok(!alice.output().includes(`0.0.0.0:${rootPort}`));
    alice.stream.write('1');
    await until(() => aliceState.selectedId === 'alpha', '仍可选择授权目标');
    alice.clear();
    setAlias(alpha, 'renamed');
    assert.equal(aliceState.selectedId, null);
    await until(() => alice.output().includes('Command mode -'), '混合转发连接上的管理终端也立即清屏');
    assert.ok(lookupShare(bobShare));

    const aliceClosed = bounded(once(alice.client, 'close'), '断开已禁用的 Alice SSH 连接');
    configure(null);
    await aliceClosed;
    assert.ok([...activeSSHConnections.values()].some(state => state.account === 'bob'));
    for (const { client } of [bob, root, aliceGuest, bobGuest]) client.end();
}

main().then(
    () => process.exit(0),
    (err) => { console.error(err); process.exit(1); },
);
