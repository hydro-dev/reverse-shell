#!/usr/bin/env python3
"""Drive a real openssh tunnel client in a pty and capture the rendered screen."""
import os, pty, sys, time, select, subprocess, tempfile, re

# 1. temp-HOME server
home = tempfile.mkdtemp(prefix='rs-vis-')
os.environ['HOME'] = home
os.environ['SERVER_PUBLIC_IP'] = '127.0.0.1'
os.environ['TUNNEL_PORT'] = str(24201)
os.environ['SSH_PORT'] = str(24202)
os.environ['WEB_TUNNEL_PORT'] = str(24203)
server = subprocess.Popen(['node', '-r', '@hydrooj/register', 'server.ts'],
                          cwd='/root/reverse-shell',
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
time.sleep(3)
# authorize the server-generated key in the throwaway HOME (watcher needs ~1s to reload)
sshdir = os.path.join(home, '.ssh')
with open(os.path.join(sshdir, 'authorized_keys'), 'a') as f:
    f.write(open(os.path.join(sshdir, 'id_rsa.pub')).read())
time.sleep(1.5)

# backend on 8080
backend = subprocess.Popen(['node', '-e', '''
const http = require("http");
http.createServer((req, res) => { res.writeHead(200, {"content-type": "text/plain", "connection": "close"});
  res.end("hi " + req.url + " host=" + req.headers.host); }).listen(8080, "127.0.0.1");
'''], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

key = os.path.join(home, '.ssh', 'id_rsa')

COLS, ROWS = 160, 40
pid, fd = pty.fork()
if pid == 0:
    import fcntl as _f, termios as _t, struct as _st
    _f.ioctl(0, _t.TIOCSWINSZ, _st.pack('HHHH', ROWS, COLS, 0, 0))
    os.environ['HOME'] = home  # known_hosts etc. in temp
    os.execvp('ssh', ['ssh', '-tt', '-i', key,
                      '-p', '24202', '-o', 'StrictHostKeyChecking=no',
                      '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR',
                      '-R', '8080:localhost:8080', 'root@127.0.0.1'])

import fcntl, termios, struct
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', ROWS, COLS, 0, 0))

out = b''
def drain(t=0.5):
    global out
    end = time.time() + t
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.1)
        if r:
            try:
                out += os.read(fd, 65536)
            except OSError:
                return False
    return True

drain(3)
# discover the subdomain from the server log
import re
srv_out = b''
while True:
    r, _, _ = select.select([server.stdout], [], [], 0.3)
    if not r: break
    srv_out += server.stdout.read1(65536)
m = re.search(rb'https://([a-z0-9]+)\.tunn\.example\.com', srv_out)
sub = m.group(1).decode()
print('subdomain:', sub)
for _ in range(2):
    r = subprocess.run(['curl', '-m', '5', '-s', '-o', '/dev/null', '-w', '%{http_code}',
                        '-H', f'Host: {sub}.tunn.example.com', 'http://127.0.0.1:24203/'],
                       capture_output=True, text=True)
    print('curl status:', r.stdout)
drain(2)
srv2 = b''
while True:
    r2, _, _ = select.select([server.stdout], [], [], 0.3)
    if not r2: break
    srv2 += server.stdout.read1(65536)
print('server log tail:', srv2.decode('utf-8', 'replace')[-600:])

# resize the pty narrower and confirm Ink re-wraps
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 160, 0, 0))
import signal
os.kill(pid, signal.SIGWINCH)
drain(2)
import signal
os.kill(pid, signal.SIGWINCH)
drain(2)
# press Enter to trigger rename edit
os.write(fd, b'\r')
drain(1)
os.write(fd, b'abc')          # type a rename
drain(1)
print('--- after typing ---')
print(out.decode('utf-8','replace')[-600:])
os.write(fd, b'\x03')  # ctrl-c from inside edit state
drain(2)
try: os.close(fd)
except OSError: pass
try: os.kill(pid, 9)
except ProcessLookupError: pass
server.kill(); backend.kill()
server.wait(); backend.wait()

text = out.decode('utf-8', 'replace')
import re
# shortcut: text-mode IO translates CRLF, all newline assertions must read binary
assert not re.search(rb'(?<!\r)\n', out), 'bare LF reached the terminal (staircase bug)'
open('/tmp/vis-raw.txt', 'wb').write(out)
plain = re.sub(r'\x1b\[[0-9;<>?]*[a-zA-Z]', '', text)
print('--- last screen (plain, tail) ---')
for l in plain.split('\r\n')[-25:]:
    print(f'{len(l):3d}|{l}')
