'use strict';
// 「公开访问」工作进程的测试：像 Cindy 一样启动 node/tunnel.cjs，用一个假的 cloudflared 代替 Cloudflare 快速隧道，
// 不联网。重点是访问这道关：口令只能在登录页 POST、登录后发会话而不是口令、一次性链接只能用一次、明文 HTTP 跳到 HTTPS。
// 运行：node --test tests/*.test.cjs（假 cloudflared 是 Node 脚本，只在 macOS / Linux 上跑）
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const WORKER = path.join(__dirname, '..', 'project-board-plugin', 'node', 'tunnel.cjs');
const DIR = path.join(os.tmpdir(), 'project-board-tunnel-demo'); // 只当项目标识用，不会读写
const PUBLIC_HOST = 'demo-tunnel.trycloudflare.com';
const SESSION = '__Host-cindy_board_session';

// 假 cloudflared：把看板交给它的本机代理端口写进文件（每次启动的进程号和端口也追加进 FAKE_CF_LOG），
// 打印快速隧道的地址和「已连上」，然后一直挂着；FAKE_EXIT 文件出现时立刻退出，模拟隧道断开。
const FAKE_CLOUDFLARED = `#!/usr/bin/env node
const fs = require('node:fs');
const url = process.argv[process.argv.indexOf('--url') + 1];
fs.writeFileSync(process.env.FAKE_PORT_FILE, url.split(':').pop());
fs.appendFileSync(process.env.FAKE_CF_LOG, process.pid + ' ' + url.split(':').pop() + '\\n');
console.error('INF |  https://${PUBLIC_HOST}  |');
console.error('INF Registered tunnel connection connIndex=0');
setInterval(() => {
  if (fs.existsSync(process.env.FAKE_EXIT)) process.exit(1);
}, 50);
`;

// 插件在 Windows 上只找 cloudflared.exe，测试没法用上面的 Node 脚本冒充，要启动隧道的测试在 Windows 上跳过。
const NEEDS_FAKE_TOOL = { skip: process.platform === 'win32' && 'Windows 上插件只认 cloudflared.exe，无法用 Node 脚本冒充隧道程序' };

// 假 tailscale：Serve/Funnel 设置存在 FAKE_TS_CONFIG 里（和 tailscale serve status --json 同样的结构），每次调用的参数记进 FAKE_TS_LOG。
// funnel 前台运行：加上自己的设置，收到 SIGINT/SIGTERM 时撤掉再退出；FAKE_TS_FAIL 文件存在时报权限错误，并且退出时不撤（模拟留下设置）。
// FAKE_TS_OFF_FAIL 文件存在时 serve off 报错退出、什么都不删（模拟收尾失败）。
const FAKE_TAILSCALE = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_TS_LOG, args.join(' ') + '\\n');
const HOST = 'demo.tail.ts.net';
const read = () => { try { return JSON.parse(fs.readFileSync(process.env.FAKE_TS_CONFIG, 'utf8')); } catch { return {}; } };
const write = (config) => fs.writeFileSync(process.env.FAKE_TS_CONFIG, JSON.stringify(config));
function drop(port) {
  const config = read();
  for (const key of ['Web', 'AllowFunnel']) if (config[key]) delete config[key][HOST + ':' + port];
  if (config.TCP) delete config.TCP[port];
  write(config);
}
if (args[0] === 'status') console.log(JSON.stringify({ BackendState: 'Running', Self: { DNSName: HOST + '.' } }));
else if (args[0] === 'serve' && args[1] === 'status') console.log(JSON.stringify(read()));
else if (args[0] === 'serve' && args[2] === 'off') {
  if (fs.existsSync(process.env.FAKE_TS_OFF_FAIL)) { console.error('serve off failed'); process.exit(1); }
  drop(args[1].split('=')[1]);
}
else if (args[0] === 'funnel') {
  const port = args[1].split('=')[1];
  const config = read();
  config.TCP = { ...config.TCP, [port]: { HTTPS: true } };
  config.Web = { ...config.Web, [HOST + ':' + port]: { Handlers: { '/': { Proxy: args[2] } } } };
  config.AllowFunnel = { ...config.AllowFunnel, [HOST + ':' + port]: true };
  write(config);
  const fail = fs.existsSync(process.env.FAKE_TS_FAIL);
  const quit = () => { if (!fail) drop(port); process.exit(0); };
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
  if (fail) console.log('serve config denied');
  else console.log('Available on the internet:\\nhttps://' + HOST + ':' + port + '/');
  setInterval(() => {}, 1000);
} else process.exit(1);
`;
const NEEDS_FAKE_TS = { skip: process.platform === 'win32' && 'Windows 上插件只认 tailscale.exe，无法用 Node 脚本冒充 tailscale' };

let child;
let tmp;
let bin;
let workerEnv;
let nextId = 1;
const waiting = new Map();
const notifications = [];

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'project-board-tunnel-'));
  bin = path.join(tmp, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'cloudflared'), FAKE_CLOUDFLARED, { mode: 0o755 });
  await fs.writeFile(path.join(bin, 'tailscale'), FAKE_TAILSCALE, { mode: 0o755 });
  workerEnv = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    PROJECT_BOARD_STATE_DIR: path.join(tmp, 'state'),
    FAKE_PORT_FILE: path.join(tmp, 'port'),
    FAKE_CF_LOG: path.join(tmp, 'cf-log.txt'),
    FAKE_EXIT: path.join(tmp, 'exit'),
    FAKE_TS_CONFIG: path.join(tmp, 'ts-config.json'),
    FAKE_TS_LOG: path.join(tmp, 'ts-log.txt'),
    FAKE_TS_FAIL: path.join(tmp, 'ts-fail'),
    FAKE_TS_OFF_FAIL: path.join(tmp, 'ts-off-fail'),
  };
  child = spawn(process.execPath, [WORKER], { stdio: ['pipe', 'pipe', 'inherit'], env: workerEnv });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id === undefined) notifications.push(msg);
    else {
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
});
after(() => child.kill());

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
async function call(method, params) {
  const res = await rpc(method, params);
  if (res.error) throw new Error(res.error.message);
  return res.result;
}

/** 项目自己的服务：原样报告收到的路径、Host 和 Cookie；/cut 发一半就断开；接受 WebSocket 升级并一直开着。 */
async function localServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/go') {
      res.writeHead(302, { Location: `http://localhost:${server.address().port}/landing` });
      return res.end();
    }
    if (req.url === '/cut') {
      res.writeHead(200, { 'Content-Length': 1000 });
      res.write('partial');
      setTimeout(() => res.socket.destroy(), 20);
      return;
    }
    res.end(JSON.stringify({ url: req.url, host: req.headers.host, cookie: req.headers.cookie ?? null }));
  });
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

/** 像看板一样开始公开：先探明本地服务，再带上确认过的地址开始。 */
async function confirmedStart(params) {
  const { local } = await call('tunnel/probe', { port: params.port });
  return rpc('tunnel/start', { ...params, confirmed: true, local });
}

async function startTunnel() {
  const local = await localServer();
  const res = await confirmedStart({ dir: DIR, mode: 'cloudflare-quick', port: local.address().port });
  if (res.error) throw new Error(res.error.message);
  return { local, tunnel: res.result };
}
async function stopTunnel(local) {
  await call('tunnel/stop', { dir: DIR });
  local.close();
}

/** 像访客一样经隧道访问：请求发到看板的本机代理，带上 Cloudflare 会加的 Host 和 X-Forwarded-Proto。 */
async function visit(urlPath, { cookie, method = 'GET', body, proto = 'https' } = {}) {
  const port = Number(await fs.readFile(path.join(tmp, 'port'), 'utf8'));
  const headers = { host: PUBLIC_HOST, 'x-forwarded-proto': proto, ...(cookie ? { cookie } : {}) };
  if (body) headers['content-type'] = 'application/x-www-form-urlencoded';
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const login = (code, next = '/') => visit('/__cindy_board/login', { method: 'POST', body: new URLSearchParams({ code, next }).toString() });
const sessionOf = (res) => res.headers['set-cookie'][0].split(';')[0];

test('口令只能在登录页 POST；登录后发的是会话而不是口令，会话不转给项目；停止后会话作废', NEEDS_FAKE_TOOL, async () => {
  const { local, tunnel } = await startTunnel();
  assert.equal(tunnel.state, 'online');
  assert.equal(tunnel.url, `https://${PUBLIC_HOST}`);
  assert.match(tunnel.code, /^[a-z2-9]{10}$/);
  assert.equal(tunnel.shareUrl, undefined);

  // 口令放在 URL 里不再管用
  const inUrl = await visit(`/?cindy_key=${tunnel.code}&code=${tunnel.code}`);
  assert.equal(inUrl.status, 401);
  assert.equal(inUrl.headers['set-cookie'], undefined);
  assert.match(inUrl.body, /method="post"/);

  assert.equal((await login('wrong')).status, 401);
  const entered = await login(tunnel.code, '/page?a=1');
  assert.equal(entered.status, 303);
  assert.equal(entered.headers.location, '/page?a=1');
  assert.match(entered.headers['set-cookie'][0], /; Secure; HttpOnly; SameSite=Lax;/);
  const session = sessionOf(entered);
  assert.ok(session.startsWith(`${SESSION}=`) && !session.includes(tunnel.code));
  // 登录后只认本站路径，不跳到别的网站
  assert.equal((await login(tunnel.code, '//evil.example')).headers.location, '/');

  const inside = await visit('/page?a=1', { cookie: `theme=dark; ${session}` });
  assert.equal(inside.status, 200);
  assert.deepEqual(JSON.parse(inside.body), { url: '/page?a=1', host: `localhost:${local.address().port}`, cookie: 'theme=dark' });
  assert.equal((await visit('/go', { cookie: session })).headers.location, `https://${PUBLIC_HOST}/landing`);

  await stopTunnel(local);
  const again = await startTunnel();
  assert.notEqual(again.tunnel.code, tunnel.code);
  assert.equal((await visit('/', { cookie: session })).status, 401);
  await stopTunnel(again.local);
});

test('一次性链接打开一次就作废，打开后去掉链接参数', NEEDS_FAKE_TOOL, async () => {
  const { local } = await startTunnel();
  const { url } = await call('tunnel/invite', { dir: DIR });
  const link = new URL(url);
  assert.equal(link.origin, `https://${PUBLIC_HOST}`);

  const first = await visit(`/docs${link.search}&tab=2`);
  assert.equal(first.status, 303);
  assert.equal(first.headers.location, '/docs?tab=2');
  assert.equal((await visit('/docs', { cookie: sessionOf(first) })).status, 200);

  const second = await visit(`/docs${link.search}`);
  assert.equal(second.status, 401);
  assert.equal(second.headers['set-cookie'], undefined);
  await stopTunnel(local);
});

test('明文 HTTP 跳到 HTTPS，登录页也不在明文上出现', NEEDS_FAKE_TOOL, async () => {
  const { local } = await startTunnel();
  const plain = await visit('/page?a=1', { proto: 'http' });
  assert.equal(plain.status, 308);
  assert.equal(plain.headers.location, `https://${PUBLIC_HOST}/page?a=1`);
  assert.equal((await visit('/__cindy_board/login', { method: 'POST', body: 'code=x', proto: 'http' })).status, 308);
  await stopTunnel(local);
});

test('一分钟内输错 10 次后暂停登录，口令对了也要等', NEEDS_FAKE_TOOL, async () => {
  const { local, tunnel } = await startTunnel();
  for (let i = 0; i < 10; i++) assert.equal((await login(`wrong-${i}`)).status, 401);
  const locked = await login(tunnel.code);
  assert.equal(locked.status, 429);
  assert.equal(locked.headers['set-cookie'], undefined);
  await stopTunnel(local);
});

test('WebSocket 升级请求同样要先登录', NEEDS_FAKE_TOOL, async () => {
  const { local } = await startTunnel();
  const port = Number(await fs.readFile(path.join(tmp, 'port'), 'utf8'));
  const reply = await new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`GET /ws HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nX-Forwarded-Proto: https\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('close', () => resolve(data));
  });
  assert.match(reply, /^HTTP\/1\.1 401/);
  await stopTunnel(local);
});

test('隧道程序退出时报告断开并通知看板；停止后列表清空', NEEDS_FAKE_TOOL, async () => {
  const { local } = await startTunnel();
  notifications.length = 0;
  await fs.writeFile(path.join(tmp, 'exit'), '1');
  while (!notifications.length) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(notifications[0], { jsonrpc: '2.0', method: 'tunnel/changed', params: { dir: DIR } });
  const { tunnels } = await call('tunnel/list', {});
  assert.equal(tunnels[0].state, 'error');
  assert.equal(tunnels[0].error.code, 'EXITED');

  await stopTunnel(local);
  assert.deepEqual((await call('tunnel/list', {})).tunnels, []);
  await fs.rm(path.join(tmp, 'exit'));
});

test('本地端口上没有服务时不公开，直接报 LOCAL_DOWN', NEEDS_FAKE_TOOL, async () => {
  const local = await localServer();
  const { port } = local.address();
  await new Promise((resolve) => local.close(resolve));
  const res = await rpc('tunnel/start', { dir: DIR, mode: 'cloudflare-quick', port, confirmed: true, local: `http://127.0.0.1:${port}` });
  assert.equal(res.error.message, 'LOCAL_DOWN');
  assert.deepEqual((await call('tunnel/list', {})).tunnels, []);
});

// ---------- 端口分配 ----------
const P1 = path.join(os.tmpdir(), 'project-board-ports-a'); // 只当项目标识用
const P2 = path.join(os.tmpdir(), 'project-board-ports-b');
const P3 = path.join(os.tmpdir(), 'project-board-ports-c');

async function occupy(port) {
  const server = net.createServer();
  // 端口已被本机别的程序占着也行：同样算「正在监听」
  await new Promise((resolve) => server.once('error', resolve).listen(port, '127.0.0.1', resolve));
  return server;
}

test('端口分配：自动挑的端口避开其他项目已登记的和本机正在监听的；同一用途重复申请交回原端口', async () => {
  const web = await call('ports/allocate', { dir: P1, name: 'web' });
  assert.equal(web.existing, false);
  assert.ok(web.port >= 4100 && web.port <= 9999);
  const busy = await occupy(web.port + 1);
  try {
    const api = await call('ports/allocate', { dir: P1, name: ' api ' });
    assert.equal(api.name, 'api');
    assert.ok(api.port > web.port + 1, `got ${api.port}`);
    assert.deepEqual(api.ports, [{ name: 'web', port: web.port }, { name: 'api', port: api.port }]);
    // 别的项目自动分配也不会拿到这两个
    const other = await call('ports/allocate', { dir: P2, name: 'web' });
    assert.ok(![web.port, web.port + 1, api.port].includes(other.port));

    const again = await call('ports/allocate', { dir: P1, name: 'web', port: 1234 });
    assert.deepEqual([again.port, again.existing], [web.port, true]);

    // 指定端口：登记给别的项目的拒绝，并说出是哪个项目；正在监听的照给，但标出来
    await assert.rejects(call('ports/allocate', { dir: P2, name: 'api', port: web.port }), new RegExp(`^Error: PORT_TAKEN: ${P1.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}$`));
    const listening = await call('ports/allocate', { dir: P2, name: 'dev', port: web.port + 1 });
    assert.deepEqual([listening.port, listening.listening], [web.port + 1, true]);
  } finally {
    busy.close();
  }

  const { ports } = await call('tunnel/list', {});
  assert.deepEqual(ports[P1].map((p) => p.name), ['web', 'api']);
  assert.deepEqual(ports[P2].map((p) => p.name), ['web', 'dev']);
  // 只许本人读写。Windows 不用这套权限位（文件总是报 0o666），只在其他系统上核对。
  if (process.platform !== 'win32') {
    const stat = await fs.stat(path.join(tmp, 'state', 'ports.json'));
    assert.equal(stat.mode & 0o777, 0o600);
  }

  // 释放后别的项目才能指定它
  assert.deepEqual((await call('ports/release', { dir: P1, name: 'web' })).ports.map((p) => p.name), ['api']);
  assert.equal((await call('ports/allocate', { dir: P3, name: 'web', port: web.port })).port, web.port);
});

test('端口分配：同时到达的申请依次处理，不会分到同一个端口；用途名和端口不合法时拒绝且不登记', async () => {
  const dirs = [1, 2, 3, 4].map((n) => path.join(os.tmpdir(), `project-board-ports-race-${n}`));
  const got = await Promise.all(dirs.map((dir) => call('ports/allocate', { dir, name: 'web' })));
  assert.equal(new Set(got.map((r) => r.port)).size, 4);

  await assert.rejects(call('ports/allocate', { dir: P3, name: '  ' }), /BAD_NAME/);
  await assert.rejects(call('ports/allocate', { dir: P3, name: 'x'.repeat(31) }), /BAD_NAME/);
  await assert.rejects(call('ports/allocate', { dir: P3, name: 'api', port: 70000 }), /BAD_PORT/);
  await assert.rejects(call('ports/allocate', { name: 'api' }), /absolute path/);
  assert.deepEqual((await call('tunnel/list', {})).ports[P3].map((p) => p.name), ['web']); // 上一个测试留下的那一个，没多出来
});

test('端口分配：每个项目最多 20 个，超出时拒绝且不登记；已有的用途照常交回', async () => {
  const dir = path.join(os.tmpdir(), 'project-board-ports-many');
  for (let i = 0; i < 20; i++) await call('ports/allocate', { dir, name: `svc${i}` });
  await assert.rejects(call('ports/allocate', { dir, name: 'one-more' }), /TOO_MANY_PORTS/);
  assert.equal((await call('ports/allocate', { dir, name: 'svc0' })).existing, true);
  assert.equal((await call('tunnel/list', {})).ports[dir].length, 20);
});

// ---------- 开始前确认 ----------
test('确认弹窗前先探明本地服务：交回带协议的 host:port；端口上没有服务时报 LOCAL_DOWN', async () => {
  const local = await localServer();
  const { port } = local.address();
  assert.deepEqual(await call('tunnel/probe', { port }), { local: `http://127.0.0.1:${port}` });
  await new Promise((resolve) => local.close(resolve));
  assert.equal((await rpc('tunnel/probe', { port })).error.message, 'LOCAL_DOWN');
  assert.match((await rpc('tunnel/probe', { port: 0 })).error.message, /BAD_PORT/);
});

test('没有确认就不开始：不带 confirmed 或 local 时报 CONFIRM_REQUIRED，什么都不启动', async () => {
  const local = await localServer();
  const { port } = local.address();
  for (const extra of [{}, { confirmed: false, local: `http://127.0.0.1:${port}` }, { confirmed: true }, { confirmed: 'yes', local: `http://127.0.0.1:${port}` }]) {
    const res = await rpc('tunnel/start', { dir: DIR, mode: 'cloudflare-quick', port, ...extra });
    assert.equal(res.error.message, 'CONFIRM_REQUIRED');
  }
  assert.deepEqual((await call('tunnel/list', {})).tunnels, []);
  local.close();
});

// ---------- Tailscale：不覆盖别人的设置，只收自己建的 ----------
const DIR_TS = path.join(os.tmpdir(), 'project-board-tunnel-ts'); // 只当项目标识用
const TS_HOST = 'demo.tail.ts.net';
const tsConfig = (entries) => ({
  TCP: Object.fromEntries(Object.keys(entries).map((port) => [port, { HTTPS: true }])),
  Web: Object.fromEntries(Object.entries(entries).map(([port, proxy]) => [`${TS_HOST}:${port}`, { Handlers: { '/': { Proxy: proxy } } }])),
});
const readTsConfig = async () => JSON.parse(await fs.readFile(path.join(tmp, 'ts-config.json'), 'utf8'));
const tsLog = async () => (await fs.readFile(path.join(tmp, 'ts-log.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
const ownedRecords = async (dir = path.join(tmp, 'state')) => JSON.parse(await fs.readFile(path.join(dir, 'tailscale-owned.json'), 'utf8').catch(() => '[]'));
async function resetTs(entries) {
  await fs.writeFile(path.join(tmp, 'ts-config.json'), JSON.stringify(tsConfig(entries)));
  await fs.rm(path.join(tmp, 'ts-log.txt'), { force: true });
}
async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('本地服务和确认时不一样（地址或协议变了）就不开始，报 LOCAL_CHANGED，不建 Funnel', NEEDS_FAKE_TS, async () => {
  await resetTs({});
  const local = await localServer();
  const { port } = local.address();
  const res = await rpc('tunnel/start', { dir: DIR_TS, mode: 'tailscale', port, confirmed: true, local: `https://127.0.0.1:${port}` });
  assert.equal(res.error.message, 'LOCAL_CHANGED');
  assert.ok(!(await tsLog()).some((line) => line.startsWith('funnel')));
  assert.deepEqual((await call('tunnel/list', {})).tunnels, []);
  local.close();
});

test('Tailscale：端口上已有别人的设置时不用也不覆盖，换下一个空着的端口；停止时别人的设置原样保留', NEEDS_FAKE_TS, async () => {
  const other = 'http://127.0.0.1:3000';
  await resetTs({ 443: other });
  const local = await localServer();
  const res = await confirmedStart({ dir: DIR_TS, mode: 'tailscale', port: local.address().port });
  assert.equal(res.result.state, 'online');
  assert.equal(res.result.url, `https://${TS_HOST}:8443`);
  assert.equal((await readTsConfig()).Web[`${TS_HOST}:443`].Handlers['/'].Proxy, other);
  assert.deepEqual((await ownedRecords()).map((e) => e.port), [8443]);

  await call('tunnel/stop', { dir: DIR_TS });
  await until(async () => (await ownedRecords()).length === 0);
  const config = await readTsConfig();
  assert.deepEqual(Object.keys(config.Web), [`${TS_HOST}:443`]);
  assert.equal(config.Web[`${TS_HOST}:443`].Handlers['/'].Proxy, other);
  assert.ok(!(await tsLog()).some((line) => line.includes('--https=443 off')));
  local.close();
});

test('Tailscale：三个端口都已有别人的设置时拒绝，报 TS_PORT_IN_USE，不建也不删任何设置', NEEDS_FAKE_TS, async () => {
  const entries = { 443: 'http://127.0.0.1:3000', 8443: 'http://127.0.0.1:3001', 10000: 'http://127.0.0.1:3002' };
  await resetTs(entries);
  const local = await localServer();
  const res = await confirmedStart({ dir: DIR_TS, mode: 'tailscale', port: local.address().port });
  assert.equal(res.result.state, 'error');
  assert.equal(res.result.error.code, 'TS_PORT_IN_USE');
  assert.deepEqual(await readTsConfig(), tsConfig(entries));
  assert.deepEqual((await tsLog()).filter((line) => !line.startsWith('serve status')), []);
  assert.deepEqual(await ownedRecords(), []);
  await call('tunnel/stop', { dir: DIR_TS });
  local.close();
});

test('Tailscale：启动失败后只撤掉插件自己建的那条设置，别人的不动', NEEDS_FAKE_TS, async () => {
  const other = 'http://127.0.0.1:3000';
  await resetTs({ 443: other });
  await fs.writeFile(path.join(tmp, 'ts-fail'), '1');
  try {
    const local = await localServer();
    const res = await confirmedStart({ dir: DIR_TS, mode: 'tailscale', port: local.address().port });
    assert.equal(res.result.state, 'error');
    assert.equal(res.result.error.code, 'TS_DENIED');
    // 假 tailscale 退出时把设置留下了，插件收尾时核对是自己的才撤
    await until(async () => (await ownedRecords()).length === 0);
    const config = await readTsConfig();
    assert.deepEqual(Object.keys(config.Web), [`${TS_HOST}:443`]);
    assert.equal(config.Web[`${TS_HOST}:443`].Handlers['/'].Proxy, other);
    const offs = (await tsLog()).filter((line) => line.endsWith(' off'));
    assert.deepEqual(offs, ['serve --https=8443 off']);
    await call('tunnel/stop', { dir: DIR_TS });
    local.close();
  } finally {
    await fs.rm(path.join(tmp, 'ts-fail'), { force: true });
  }
});

// 插件建的整条规则：TCP 只开 HTTPS，Web 只有 "/" 转发到 target，这个地址开着 Funnel。
const fullRule = (port, target) => ({
  TCP: { [port]: { HTTPS: true } },
  Web: { [`${TS_HOST}:${port}`]: { Handlers: { '/': { Proxy: target } } } },
  AllowFunnel: { [`${TS_HOST}:${port}`]: true },
});
const merge = (...configs) => {
  const out = { TCP: {}, Web: {}, AllowFunnel: {} };
  for (const c of configs) for (const key of Object.keys(out)) Object.assign(out[key], c[key]);
  return out;
};

/** 用一份事先写好的记录启动一个新的工作进程（模拟插件重启），等它收尾完把记录写回后交回剩下的记录。 */
async function restartWith(name, records) {
  const state = path.join(tmp, name);
  await fs.mkdir(state, { recursive: true });
  const file = path.join(state, 'tailscale-owned.json');
  await fs.writeFile(file, JSON.stringify(records)); // 不带换行；插件写回时带换行，据此知道它已经处理完
  const restarted = spawn(process.execPath, [WORKER], { stdio: ['pipe', 'ignore', 'inherit'], env: { ...workerEnv, PROJECT_BOARD_STATE_DIR: state } });
  try {
    await until(async () => (await fs.readFile(file, 'utf8')).endsWith('\n'));
    return await ownedRecords(state);
  } finally {
    restarted.kill();
  }
}

test('Tailscale：插件重启后只删和记录整条一致的规则；路径或目标对不上的不删，记录留着', NEEDS_FAKE_TS, async () => {
  const exact = fullRule(443, 'http://127.0.0.1:1111');
  const extraPath = fullRule(8443, 'http://127.0.0.1:2222');
  extraPath.Web[`${TS_HOST}:8443`].Handlers['/api'] = { Proxy: 'http://127.0.0.1:9999' };
  const otherTarget = fullRule(10000, 'http://127.0.0.1:4444');
  await fs.writeFile(path.join(tmp, 'ts-config.json'), JSON.stringify(merge(exact, extraPath, otherTarget)));
  await fs.rm(path.join(tmp, 'ts-log.txt'), { force: true });
  const left = await restartWith('state-restart', [
    { port: 443, target: 'http://127.0.0.1:1111' }, // 0.11.7 的旧记录格式，按 https 和 "/" 核对
    { port: 8443, proto: 'https', path: '/', target: 'http://127.0.0.1:2222' },
    { port: 10000, proto: 'https', path: '/', target: 'http://127.0.0.1:3333' },
  ]);
  assert.deepEqual(left.map((e) => e.port), [8443, 10000]);
  assert.deepEqual(await readTsConfig(), merge(extraPath, otherTarget));
  assert.deepEqual((await tsLog()).filter((line) => line.endsWith(' off')), ['serve --https=443 off']);
  assert.ok(!(await tsLog()).some((line) => /reset|clear/.test(line)));
});

test('Tailscale：协议或 Funnel 开关对不上的规则也不删，记录留着；端口上已经没有设置的记录才删', NEEDS_FAKE_TS, async () => {
  const notFunnel = fullRule(443, 'http://127.0.0.1:1111');
  delete notFunnel.AllowFunnel[`${TS_HOST}:443`];
  const tcpForward = fullRule(8443, 'http://127.0.0.1:2222');
  tcpForward.TCP[8443] = { TCPForward: '127.0.0.1:2222' };
  await fs.writeFile(path.join(tmp, 'ts-config.json'), JSON.stringify(merge(notFunnel, tcpForward)));
  await fs.rm(path.join(tmp, 'ts-log.txt'), { force: true });
  const left = await restartWith('state-restart-2', [
    { port: 443, proto: 'https', path: '/', target: 'http://127.0.0.1:1111' },
    { port: 8443, proto: 'https', path: '/', target: 'http://127.0.0.1:2222' },
    { port: 10000, proto: 'https', path: '/', target: 'http://127.0.0.1:3333' }, // 已经没了
  ]);
  assert.deepEqual(left.map((e) => e.port), [443, 8443]);
  assert.deepEqual(await readTsConfig(), merge(notFunnel, tcpForward));
  assert.deepEqual((await tsLog()).filter((line) => line.endsWith(' off')), []);
});

test('Tailscale：两个项目同时开始时依次选端口、登记、启用，不会选到同一个端口', NEEDS_FAKE_TS, async () => {
  await resetTs({});
  const dirs = [DIR_TS, `${DIR_TS}-2`];
  const locals = [await localServer(), await localServer()];
  const results = await Promise.all(dirs.map((dir, i) => confirmedStart({ dir, mode: 'tailscale', port: locals[i].address().port })));
  assert.deepEqual(results.map((r) => r.result.state), ['online', 'online']);
  assert.deepEqual(results.map((r) => r.result.url).sort(), [`https://${TS_HOST}:443`, `https://${TS_HOST}:8443`].sort());
  // 第二个项目读现有设置是在第一个项目的 funnel 启动之后
  const steps = (await tsLog()).filter((line) => line === 'serve status --json' || line.startsWith('funnel'));
  assert.deepEqual(steps.map((line) => line.split(' ')[0]), ['serve', 'funnel', 'serve', 'funnel']);
  assert.deepEqual((await ownedRecords()).map((e) => e.port).sort(), [443, 8443]);
  for (const dir of dirs) await call('tunnel/stop', { dir });
  await until(async () => (await ownedRecords()).length === 0);
  locals.forEach((l) => l.close());
});

test('Tailscale：收尾时 serve off 失败就保留记录，下次停止时重试并删掉', NEEDS_FAKE_TS, async () => {
  await resetTs({});
  await fs.writeFile(path.join(tmp, 'ts-fail'), '1');
  await fs.writeFile(path.join(tmp, 'ts-off-fail'), '1');
  const local = await localServer();
  try {
    const failed = await confirmedStart({ dir: DIR_TS, mode: 'tailscale', port: local.address().port });
    assert.equal(failed.result.error.code, 'TS_DENIED');
    await until(async () => (await tsLog()).includes('serve --https=443 off'));
    await call('tunnel/stop', { dir: DIR_TS });
    assert.deepEqual((await ownedRecords()).map((e) => e.port), [443]);
    assert.ok((await readTsConfig()).Web[`${TS_HOST}:443`]);
  } finally {
    await fs.rm(path.join(tmp, 'ts-fail'), { force: true });
    await fs.rm(path.join(tmp, 'ts-off-fail'), { force: true });
  }
  // 443 还被留下的设置占着，换 8443；停止时顺带重试 443 那条
  const res = await confirmedStart({ dir: DIR_TS, mode: 'tailscale', port: local.address().port });
  assert.equal(res.result.url, `https://${TS_HOST}:8443`);
  await call('tunnel/stop', { dir: DIR_TS });
  await until(async () => (await ownedRecords()).length === 0);
  assert.deepEqual(await readTsConfig(), { TCP: {}, Web: {}, AllowFunnel: {} });
  local.close();
});

test('上架线不提供 Cloudflare 自有域名：mode=cloudflare 报 BAD_MODE，没有 Cloudflare 登录入口，不调用 cloudflared', async () => {
  await fs.rm(path.join(tmp, 'port'), { force: true });
  const res = await rpc('tunnel/start', { dir: DIR, mode: 'cloudflare', port: 5173, hostname: 'demo.example.com', confirmed: true, local: 'http://127.0.0.1:5173' });
  assert.equal(res.error.message, 'BAD_MODE');
  assert.equal((await rpc('tunnel/cloudflare-login', {})).error.message, 'Method not found');
  assert.equal(await fs.access(path.join(tmp, 'port')).then(() => true, () => false), false);
  assert.deepEqual((await call('tunnel/list', {})).tunnels, []);
});

// ---------- 开始/停止排队、停止后访问作废、坏请求不影响进程 ----------
const cfLog = async () => (await fs.readFile(path.join(tmp, 'cf-log.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => line.split(' ').map(Number));
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** 本机这个端口还有没有在收连接。 */
const accepting = (port) => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
  socket.on('error', () => resolve(false));
});
/** 原样发一段请求，收完整个回复（对方关连接为止）。 */
const raw = (port, text) => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
  let data = '';
  socket.on('data', (chunk) => { data += chunk; });
  socket.on('error', () => {});
  socket.on('close', () => resolve(data));
});
const proxyPort = async () => Number(await fs.readFile(path.join(tmp, 'port'), 'utf8'));

test('同一项目同时开始两次：依次处理，旧隧道的进程和代理关完才换新的，最后只剩一条', NEEDS_FAKE_TOOL, async () => {
  await fs.rm(path.join(tmp, 'cf-log.txt'), { force: true });
  const local = await localServer();
  const port = local.address().port;
  const results = await Promise.all([confirmedStart({ dir: DIR, mode: 'cloudflare-quick', port }), confirmedStart({ dir: DIR, mode: 'cloudflare-quick', port })]);
  assert.deepEqual(results.map((r) => r.result.state), ['online', 'online']);
  const { tunnels } = await call('tunnel/list', {});
  assert.equal(tunnels.length, 1);
  assert.equal(tunnels[0].code, results[1].result.code);
  const [[oldPid, oldPort], [newPid, newPort]] = await cfLog();
  assert.equal(pidAlive(oldPid), false);
  assert.equal(await accepting(oldPort), false);
  assert.equal(pidAlive(newPid), true);
  assert.equal(await accepting(newPort), true);

  await call('tunnel/stop', { dir: DIR });
  assert.equal(pidAlive(newPid), false);
  assert.equal(await accepting(newPort), false);
  assert.deepEqual((await call('tunnel/list', {})).tunnels, []);
  local.close();
});

test('开始后马上停止：不用等连上，停止返回时进程和代理都已关掉', NEEDS_FAKE_TOOL, async () => {
  await fs.rm(path.join(tmp, 'cf-log.txt'), { force: true });
  const local = await localServer();
  const { local: confirmedLocal } = await call('tunnel/probe', { port: local.address().port });
  const starting = rpc('tunnel/start', { dir: DIR, mode: 'cloudflare-quick', port: local.address().port, confirmed: true, local: confirmedLocal });
  await until(async () => (await call('tunnel/list', {})).tunnels.length === 1);
  await call('tunnel/stop', { dir: DIR });
  await starting;
  assert.deepEqual((await call('tunnel/list', {})).tunnels, []);
  for (const [pid, port] of await cfLog()) {
    assert.equal(pidAlive(pid), false);
    assert.equal(await accepting(port), false);
  }
  local.close();
});

test('停止后旧的会话、一次性链接和已连上的 WebSocket 全部作废，重新开始也不认', NEEDS_FAKE_TOOL, async () => {
  const { local, tunnel } = await startTunnel();
  const port = await proxyPort();
  const session = sessionOf(await login(tunnel.code));
  const { url } = await call('tunnel/invite', { dir: DIR });
  // 登录后连上的 WebSocket
  const ws = net.connect(port, '127.0.0.1');
  ws.on('error', () => {});
  const upgraded = new Promise((resolve) => ws.once('data', (chunk) => resolve(String(chunk))));
  ws.write(`GET /ws HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nX-Forwarded-Proto: https\r\nCookie: ${session}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
  assert.match(await upgraded, /^HTTP\/1\.1 101/);
  const wsClosed = new Promise((resolve) => ws.once('close', resolve));

  await call('tunnel/stop', { dir: DIR });
  await wsClosed;
  assert.equal(await accepting(port), false);

  const again = await startTunnel();
  assert.equal((await visit('/', { cookie: session })).status, 401);
  const reused = await visit(new URL(url).pathname + new URL(url).search);
  assert.equal(reused.status, 401);
  assert.equal(reused.headers['set-cookie'], undefined);
  await stopTunnel(again.local);
  local.close();
});

test('一个分享在开时收到各种坏请求：回 400（或照常要求登录），不影响它，也不影响另一个分享', { skip: NEEDS_FAKE_TOOL.skip || NEEDS_FAKE_TS.skip }, async () => {
  await resetTs({});
  const { local, tunnel } = await startTunnel();
  const other = await localServer();
  const ts = await confirmedStart({ dir: DIR_TS, mode: 'tailscale', port: other.address().port });
  assert.equal(ts.result.state, 'online');
  const port = await proxyPort();
  const head = (target) => `GET ${target} HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nX-Forwarded-Proto: https\r\nConnection: close\r\n\r\n`;

  // 0.10.0 里 GET // 这类地址会让 new URL 抛错、整个进程退出；现在按本站路径处理，照常要求登录
  for (const target of ['//', '//[']) assert.match(await raw(port, head(target)), /^HTTP\/1\.1 401/, target);
  // 不是 / 开头的请求地址
  for (const target of ['http://[', 'http://evil.example/x', '*']) {
    assert.match(await raw(port, head(target)), /^HTTP\/1\.1 400/, target);
  }
  // 连 HTTP 都不是的
  assert.match(await raw(port, 'NOT A REQUEST\r\n\r\n'), /^HTTP\/1\.1 400/);
  assert.match(await raw(port, `GET / HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nBad Header Line\r\n\r\n`), /^HTTP\/1\.1 400/);
  // 坏的 WebSocket 升级请求
  assert.match(await raw(port, `GET http://[ HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`), /^HTTP\/1\.1 400/);
  // 访客发一半请求体就走
  const halfAndLeave = (text) => new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(text);
      setTimeout(() => { socket.destroy(); resolve(); }, 50);
    });
    socket.on('error', () => {});
  });
  await halfAndLeave(`POST /__cindy_board/login HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nX-Forwarded-Proto: https\r\nContent-Length: 500\r\n\r\ncode=abc`);
  const session = sessionOf(await login(tunnel.code));
  await halfAndLeave(`POST /upload HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nX-Forwarded-Proto: https\r\nCookie: ${session}\r\nContent-Length: 1000\r\n\r\nhalf`);
  // 本地服务发一半就断开：访客这边的连接也断开（不会一直等下去），进程照常
  const cut = await raw(port, `GET /cut HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nX-Forwarded-Proto: https\r\nCookie: ${session}\r\n\r\n`);
  assert.match(cut, /^HTTP\/1\.1 200[\s\S]*partial$/);

  // 两个分享都还在，原来的分享照常工作
  const { tunnels } = await call('tunnel/list', {});
  assert.deepEqual(tunnels.map((t) => t.state).sort(), ['online', 'online']);
  const inside = await visit('/page', { cookie: session });
  assert.equal(inside.status, 200);
  assert.equal(JSON.parse(inside.body).url, '/page');

  await call('tunnel/stop', { dir: DIR_TS });
  await stopTunnel(local);
  other.close();
});
