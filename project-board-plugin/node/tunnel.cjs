'use strict';
// 项目看板「公开访问」工作进程：用本机已装的 cloudflared / tailscale，把项目的本地端口映射到公网（只走 HTTPS）。
// 和 worker.cjs 分开：那个进程空闲 120 秒就被宿主回收，隧道要一直开着；有隧道时 main.js 定时来 tunnel/list 保活。
// 每条隧道前面挂一个本机反向代理：把 Host 改回 localhost（开发服务器只认它），按需要求访问口令。
// 不下载、不安装任何程序；找不到工具就报告未安装，由看板引导用户自己装。
const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { randomBytes, randomInt, timingSafeEqual } = require('node:crypto');

// 设置和在跑的进程号存在本机配置目录，不进项目、不随 git 提交，文件只许本人读写。
function stateDir() {
  if (process.env.PROJECT_BOARD_STATE_DIR) return process.env.PROJECT_BOARD_STATE_DIR; // 测试用
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || home, 'cindy-project-board');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'cindy-project-board');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'cindy-project-board');
}
const STATE = stateDir();
const SETTINGS_FILE = path.join(STATE, 'tunnels.json');
const RUNNING_FILE = path.join(STATE, 'running.json');
// 插件自己建的 Tailscale Serve/Funnel 设置：[{ port, target }]。收尾时只删这里记着、并且核对过仍是这条的设置。
const TS_OWNED_FILE = path.join(STATE, 'tailscale-owned.json');

const MODES = {
  'cloudflare-quick': 'cloudflared',
  tailscale: 'tailscale',
};
const READY_TIMEOUT_MS = 40000;
const TAILSCALE_PORTS = [443, 8443, 10000]; // Funnel 只开放这三个端口
const KEY_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}
const notify = (dir) => reply({ jsonrpc: '2.0', method: 'tunnel/changed', params: { dir } });

function codeError(code, message, extra) {
  return Object.assign(new Error(message || code), { code, ...extra });
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}
async function writePrivate(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // 临时文件名带随机数，wx 独占新建：名字上已有文件或软链接时失败，不会写到别处。
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  await fs.writeFile(tmp, content, { mode: 0o600, flag: 'wx' });
  await fs.rename(tmp, file);
}
const readSettings = () => readJson(SETTINGS_FILE, {});
const writeSettings = (settings) => writePrivate(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n');

// ---------- 找本机已装的工具 ----------
// PATH 之外再找几处常见安装位置：应用自带的命令行（Tailscale.app）、Windows 安装器默认目录。
function extraDirs(tool) {
  if (process.platform === 'darwin') {
    return tool === 'tailscale' ? ['/Applications/Tailscale.app/Contents/MacOS', '/opt/homebrew/bin', '/usr/local/bin'] : ['/opt/homebrew/bin', '/usr/local/bin'];
  }
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const windir = process.env.SystemRoot || 'C:\\Windows';
    return {
      cloudflared: [path.join(pf86, 'cloudflared'), path.join(pf, 'cloudflared')],
      tailscale: [path.join(pf, 'Tailscale')],
    }[tool];
  }
  return ['/usr/local/bin', '/usr/bin', path.join(os.homedir(), '.local', 'bin')];
}

async function findTool(tool) {
  const names = process.platform === 'win32' ? [`${tool}.exe`] : tool === 'tailscale' ? ['tailscale', 'Tailscale'] : [tool];
  const dirs = [...(process.env.PATH || '').split(path.delimiter).filter(Boolean), ...extraDirs(tool)];
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        await fs.access(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        if ((await fs.stat(file)).isFile()) return file;
      } catch {
        // 这里没有，继续找
      }
    }
  }
  return null;
}

function run(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout, out: `${stdout}\n${stderr}`.trim() }));
  });
}

// 本地服务在哪个回环地址上：开发服务器常只监听 localhost，有的机器上是 ::1，有的是 127.0.0.1；
// Cindy 内置的 Node 解析 localhost 时不会两个都试，所以这里逐个试，之后代理固定连能通的那个。
// 都连不上就不公开，免得访客只看到错误页、用户也看不出是端口填错了。
async function localAddress(port) {
  for (const host of ['127.0.0.1', '::1']) {
    const ok = await new Promise((resolve) => {
      const socket = net.connect({ host, port, timeout: 2000 });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
      socket.once('timeout', () => { socket.destroy(); resolve(false); });
    });
    if (ok) return host;
  }
  return null;
}

// 确认弹窗里给用户看、开始时再核对的本地服务地址，如 http://127.0.0.1:5173、https://[::1]:5173。
const localUrl = (host, tls, port) => `${tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${port}`;

function checkPort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw codeError('BAD_PORT');
  return port;
}

/** 确认弹窗打开前先看清要公开的是哪个本地服务：在哪个回环地址上、是不是 HTTPS。 */
async function probe({ port }) {
  port = checkPort(port);
  const host = await localAddress(port);
  if (!host) throw codeError('LOCAL_DOWN');
  return { local: localUrl(host, await speaksTls(host, port), port) };
}

// 本地服务是不是 HTTPS（vite --https、mkcert 之类）：是的话代理也用 HTTPS 去连，否则它会一直把访客跳到 https://localhost。
// 连的是本机自己的服务，证书多半是自签的，不校验。
const LOCAL_TLS = { rejectUnauthorized: false, servername: 'localhost' };
function speaksTls(host, port) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host, port, timeout: 2000, ...LOCAL_TLS });
    socket.once('secureConnect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
  });
}


async function detectTools() {
  const [cloudflared, tailscale] = await Promise.all(['cloudflared', 'tailscale'].map(findTool));
  const tools = { platform: process.platform };
  tools.cloudflared = { installed: Boolean(cloudflared) };
  if (cloudflared) {
    tools.cloudflared.version = /version (\S+)/.exec((await run(cloudflared, ['--version'])).out)?.[1] ?? null;
  }
  tools.tailscale = { installed: Boolean(tailscale) };
  if (tailscale) {
    const status = await run(tailscale, ['status', '--json']);
    let parsed = null;
    try { parsed = JSON.parse(status.out); } catch { /* 后台服务没开时输出的是错误文字 */ }
    tools.tailscale.running = parsed?.BackendState === 'Running';
    tools.tailscale.host = parsed?.Self?.DNSName?.replace(/\.$/, '') || null;
  }
  return tools;
}

// ---------- 本机反向代理：只走 HTTPS、访问口令换会话、改 Host ----------
// 口令只在登录页里用 POST 提交，不进 URL；登录后发一个随机会话 ID（不是口令本身）放进 Cookie。
// 分享用一次性链接：1 小时内有效、打开一次就作废。停止公开时口令、会话、链接全部作废。
const LOGIN_PATH = '/__cindy_board/login';
const INVITE_PARAM = 'cindy_invite';
const SESSION_COOKIE = '__Host-cindy_board_session'; // __Host- 前缀：浏览器只接受 Secure、Path=/、不带 Domain 的写法
const SESSION_MS = 12 * 60 * 60 * 1000;
const INVITE_MS = 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_MAX_FAILURES = 10; // 一分钟内输错这么多次就暂停登录，防止猜口令
const HSTS = { 'Strict-Transport-Security': 'max-age=86400' };

function makeCode() {
  return Array.from({ length: 10 }, () => KEY_CHARS[randomInt(KEY_CHARS.length)]).join('');
}
const randomToken = () => randomBytes(32).toString('base64url');

function cookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}
function withoutCookie(header, name) {
  return String(header).split(';').map((p) => p.trim()).filter((p) => p && !p.startsWith(`${name}=`)).join('; ');
}
function sameSecret(given, secret) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
const escAttr = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// 登录后跳回的地址只认本站路径，不能借它跳到别的网站。
const safeNext = (value) => (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') ? value : '/');

// 访客实际用的协议。Cloudflare 会如实标明 http / https，明文的跳到 HTTPS；
// Tailscale Funnel 只开放 HTTPS 端口，不看转发头（转发方可能把它改写成 http，照着跳会死循环）。
function visitorProto(tunnel, req) {
  if (tunnel.mode === 'tailscale') return 'https';
  return req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
}

function hasSession(tunnel, req) {
  const id = cookieValue(req.headers.cookie, SESSION_COOKIE);
  const expires = id ? tunnel.sessions.get(id) : undefined;
  if (!expires) return false;
  if (expires > Date.now()) return true;
  tunnel.sessions.delete(id);
  return false;
}

function startSession(tunnel, res, next) {
  const id = randomToken();
  tunnel.sessions.set(id, Date.now() + SESSION_MS);
  res.writeHead(303, {
    ...HSTS,
    Location: next,
    'Set-Cookie': `${SESSION_COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}`,
    'Cache-Control': 'no-store',
  });
  res.end();
}

function lockedOut(tunnel) {
  const since = Date.now() - LOGIN_WINDOW_MS;
  tunnel.failures = tunnel.failures.filter((t) => t > since);
  return tunnel.failures.length >= LOGIN_MAX_FAILURES;
}

// 访客看到的页面：不知道对方语言，中英文都写。
function page(res, status, title, body) {
  res.writeHead(status, { ...HSTS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:360px;margin:18vh auto;padding:0 20px;color:#222;background:#fafafa}
@media(prefers-color-scheme:dark){body{color:#eee;background:#1b1b1b}input{background:#2a2a2a;color:#eee;border-color:#555}}
h1{font-size:18px}input{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #bbb;border-radius:6px;font:inherit}
button{margin-top:10px;padding:8px 16px;border:0;border-radius:6px;background:#2f6fde;color:#fff;font:inherit}.err{color:#c33}</style>${body}`);
}

const LOGIN_NOTES = {
  ask: '<p>向分享给你的人要访问口令。<br>Ask the person who shared this page for the access code.</p>',
  wrong: '<p class="err">口令不对。<br>Wrong access code.</p>',
  invite: '<p class="err">这个一次性链接已用过或已过期，请输入访问口令。<br>This one-time link was already used or has expired. Enter the access code.</p>',
  locked: '<p class="err">尝试次数太多，请一分钟后再试。<br>Too many attempts. Try again in a minute.</p>',
};
function loginPage(res, next, note, status = 401) {
  page(res, status, 'Access code', `<h1>需要访问口令 · Access code required</h1>${LOGIN_NOTES[note]}
<form method="post" action="${LOGIN_PATH}"><input type="hidden" name="next" value="${escAttr(next)}"><input name="code" type="password" autocomplete="off" required autofocus><button>进入 · Enter</button></form>`);
}

function handleLogin(tunnel, req, res) {
  if (req.method !== 'POST') {
    res.writeHead(303, { ...HSTS, Location: '/' });
    return res.end();
  }
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 4096) req.destroy();
  });
  req.on('end', () => {
    const form = new URLSearchParams(body);
    const next = safeNext(form.get('next'));
    if (lockedOut(tunnel)) return loginPage(res, next, 'locked', 429);
    if (!sameSecret(form.get('code'), tunnel.code)) {
      tunnel.failures.push(Date.now());
      return loginPage(res, next, 'wrong');
    }
    startSession(tunnel, res, next);
  });
}

function forwardHeaders(tunnel, req) {
  const headers = { ...req.headers };
  const local = `localhost:${tunnel.port}`;
  const publicHost = req.headers.host || '';
  headers.host = local;
  headers['x-forwarded-host'] = publicHost;
  headers['x-forwarded-proto'] = 'https';
  // 浏览器发来的 Origin 是公网地址；改成本地地址，开发服务器的同源检查和 Host 才对得上。
  try {
    if (headers.origin && new URL(headers.origin).host === publicHost) headers.origin = `${tunnel.localTls ? 'https' : 'http'}://${local}`;
  } catch {
    // Origin 不是 URL（如 "null"），原样转发
  }
  // 会话 Cookie 只给看板自己用，不转给项目。
  if (headers.cookie) {
    headers.cookie = withoutCookie(headers.cookie, SESSION_COOKIE);
    if (!headers.cookie) delete headers.cookie;
  }
  return headers;
}

// 访客发来的请求不合格式（请求地址解析不了、不是 / 开头等）：只给这个请求回 400，不影响别的请求和别的分享。
const BAD_REQUEST = 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
function badRequest(res, status = 400) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(status === 400 ? 'Bad Request' : 'Bad Gateway');
}

// 请求地址只收本站路径（/ 开头），拼在固定的本地前缀后面解析，解析不了就是 null。
function requestUrl(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return null;
  try {
    return new URL(`https://local${raw}`);
  } catch {
    return null;
  }
}

// 每个请求的入口：访客中途断开、写回出错、处理时任何意外都只结束这一个请求，不让整个进程退出。
function handle(tunnel, req, res) {
  req.on('error', () => res.destroy());
  res.on('error', () => {});
  try {
    route(tunnel, req, res);
  } catch {
    badRequest(res);
  }
}

function route(tunnel, req, res) {
  // 已停止的分享：残留的连接什么都拿不到。
  if (tunnel.closed) return res.destroy();
  const url = requestUrl(req.url);
  if (!url) return badRequest(res);
  if (visitorProto(tunnel, req) === 'http') {
    res.writeHead(308, { Location: `https://${req.headers.host}${req.url}` });
    return res.end();
  }
  if (url.pathname === LOGIN_PATH) return handleLogin(tunnel, req, res);
  if (url.searchParams.has(INVITE_PARAM)) {
    // 一次性链接：不论成败都作废，打开后跳到去掉链接参数的地址。
    const token = url.searchParams.get(INVITE_PARAM);
    const expires = tunnel.invites.get(token);
    tunnel.invites.delete(token);
    url.searchParams.delete(INVITE_PARAM);
    const next = url.pathname + url.search;
    if (expires > Date.now()) return startSession(tunnel, res, next);
    tunnel.failures.push(Date.now());
    return loginPage(res, next, 'invite');
  }
  if (!hasSession(tunnel, req)) return loginPage(res, req.url, 'ask');
  const options = { host: tunnel.localHost, port: tunnel.port, method: req.method, path: req.url, headers: forwardHeaders(tunnel, req) };
  const upstream = (tunnel.localTls ? https : http).request(tunnel.localTls ? { ...options, ...LOCAL_TLS } : options, (up) => {
    // 本地服务中途断开：访客这边也断开，不留一个永远等不完的响应
    up.on('error', () => res.destroy());
    up.on('close', () => { if (!up.complete) res.destroy(); });
    const headers = { ...up.headers, ...HSTS };
    // 应用跳转到 http://localhost:端口/... 时改回公网地址，访客才跳得过去。
    const location = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)(.*)$/i.exec(headers.location || '');
    if (location && Number(location[1]) === tunnel.port) headers.location = `https://${req.headers.host}${location[2]}`;
    try {
      res.writeHead(up.statusCode, up.statusMessage, headers);
    } catch {
      // 本地服务回的状态行或响应头写不出去（含非法字符）
      up.destroy();
      return badRequest(res, 502);
    }
    up.pipe(res);
  });
  upstream.on('error', () => {
    if (res.headersSent || res.destroyed) return res.destroy();
    // 用 503：Cloudflare 会把源站的 502 换成它自己的错误页，访客就看不到这里的说明。
    page(res, 503, 'Not running', `<h1>本地服务没有响应 · Not running</h1><p>这台电脑上的 localhost:${tunnel.port} 没有在运行。<br>Nothing is answering on localhost:${tunnel.port} on the shared computer.</p>`);
  });
  // 访客走了就不再等本地服务。
  res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
  req.pipe(upstream);
}

// WebSocket（开发服务器的热更新等）：鉴权后原样双向转发。
function upgrade(tunnel, req, socket, head) {
  socket.on('error', () => socket.destroy());
  if (tunnel.closed) return socket.destroy();
  if (!requestUrl(req.url)) return socket.end(BAD_REQUEST);
  if (visitorProto(tunnel, req) !== 'https' || !hasSession(tunnel, req)) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  // 升级后的连接不归 HTTP 服务器管，自己记着，停止时一并断开。
  tunnel.sockets.add(socket);
  const send = () => {
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (const [name, value] of Object.entries(forwardHeaders(tunnel, req))) {
      for (const item of [].concat(value)) raw += `${name}: ${item}\r\n`;
    }
    upstream.write(`${raw}\r\n`);
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  };
  const target = { host: tunnel.localHost, port: tunnel.port };
  const upstream = tunnel.localTls ? tls.connect({ ...target, ...LOCAL_TLS }, send) : net.connect(target, send);
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  socket.once('close', () => {
    tunnel.sockets.delete(socket);
    upstream.destroy();
  });
}

async function startProxy(tunnel) {
  const server = http.createServer((req, res) => handle(tunnel, req, res));
  server.on('upgrade', (req, socket, head) => {
    try {
      upgrade(tunnel, req, socket, head);
    } catch {
      socket.destroy();
    }
  });
  // 连 HTTP 都解析不了的请求（请求行或请求头不合格式）：回 400 并断开这个连接。
  server.on('clientError', (err, socket) => {
    if (err.code === 'ECONNRESET' || !socket.writable) return socket.destroy();
    socket.end(BAD_REQUEST);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

// ---------- 各种方式 ----------
// 每种方式给出：要运行的命令、从输出里认出公网地址和「已连上」、认出常见失败；停止后需要的收尾。
const lastLines = (tunnel) => tunnel.log.slice(-6).join('\n');

// ---------- Tailscale：只动插件自己建的 Serve/Funnel 设置 ----------
// 读现有设置（tailscale serve status --json，Funnel 也在里面）。读不到就不公开，免得盖掉别人的设置。
async function serveConfig(bin) {
  const res = await run(bin, ['serve', 'status', '--json'], 8000);
  if (!res.ok) throw codeError('TS_STATUS', res.out.split('\n').slice(-3).join('\n'));
  try {
    const config = JSON.parse(res.stdout.trim() || '{}');
    if (config && typeof config === 'object') return config;
  } catch {
    // 下面统一报错
  }
  throw codeError('TS_STATUS', 'could not read tailscale serve status');
}

const webEntries = (config, port) => Object.entries(config.Web || {}).filter(([hostPort]) => hostPort.endsWith(`:${port}`));
/** 这个 HTTPS 端口上已经有任何 Serve/Funnel 设置。 */
const portInUse = (config, port) => Boolean(config.TCP?.[String(port)]) || webEntries(config, port).length > 0;
const only = (obj, key) => Boolean(obj) && typeof obj === 'object' && Object.keys(obj).length === 1 && key in obj;
/**
 * 这个端口上的设置和记录的整条规则完全一致，也就是 tailscale funnel --https=PORT TARGET 建的那条：
 * TCP 里这个端口只开了 HTTPS；Web 里这个端口只有一个地址，地址下只有记录的路径，只转发到记录的目标（插件自己的本机代理）；
 * 这个地址开着 Funnel。多一项、少一项或任何一处不同都不算。旧记录没写协议和路径，按插件唯一会建的 https 和 "/" 核对。
 */
function isOurs(config, { port, target, proto = 'https', path: route = '/' }) {
  const tcp = config.TCP?.[String(port)];
  if (proto !== 'https' || !only(tcp, 'HTTPS') || tcp.HTTPS !== true) return false;
  const web = webEntries(config, port);
  if (web.length !== 1) return false;
  const [hostPort, site] = web[0];
  const handler = only(site, 'Handlers') && only(site.Handlers, route) ? site.Handlers[route] : null;
  return only(handler, 'Proxy') && handler.Proxy === target && config.AllowFunnel?.[hostPort] === true;
}

// 选端口、登记、启用到连上（或失败）一次只做一个；收尾删设置也排在同一队里。两个项目同时开也不会挑到同一个端口。
let tsQueue = Promise.resolve();
function tsSerial(fn) {
  const task = tsQueue.then(fn);
  tsQueue = task.catch(() => {});
  return task;
}

let ownedQueue = Promise.resolve(); // 记录文件先读后写，排队
function withOwned(fn) {
  const task = ownedQueue.then(async () => {
    const list = await readJson(TS_OWNED_FILE, []).catch(() => []);
    const next = await fn(Array.isArray(list) ? list : []);
    if (next) await writePrivate(TS_OWNED_FILE, JSON.stringify(next) + '\n');
  });
  ownedQueue = task.catch(() => {});
  return task;
}
const recordOwned = (entry) => withOwned((list) => [...list.filter((e) => e.port !== entry.port), entry]);

/**
 * 收掉记录里符合 pick 的设置，收干净的才删记录；没收掉的记录留着，下次启动或停止时再试。
 * 不执行 reset 或清空全部设置的命令。
 */
function releaseOwned(bin, pick = () => true) {
  return tsSerial(() => withOwned(async (list) => {
    const keep = [];
    for (const entry of list) {
      if (!pick(entry) || !(await releaseOne(bin, entry))) keep.push(entry);
    }
    return keep;
  }));
}

/**
 * 收一条，返回能不能删记录：每次先重新读现有设置。端口上已经没有设置 → 可以删；
 * 读不到设置、规则和记录不完全一致（不删别人的设置）、serve off 失败、关完再读仍有设置 → 都不删记录。
 */
async function releaseOne(bin, entry) {
  const config = await serveConfig(bin).catch(() => null);
  if (!config) return false;
  if (!portInUse(config, entry.port)) return true;
  if (!isOurs(config, entry)) return false;
  const off = await run(bin, ['serve', `--https=${entry.port}`, 'off'], 8000);
  if (!off.ok) return false;
  const after = await serveConfig(bin).catch(() => null);
  return Boolean(after) && !portInUse(after, entry.port);
}

/** 退出时（只有约 2 秒）同步收尾：同样先核对仍是插件建的那条才关；记录留着，下次启动再核对一遍。 */
function releaseOwnedSync(bin, entry) {
  try {
    const out = execFileSync(bin, ['serve', 'status', '--json'], { timeout: 1000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    if (isOurs(JSON.parse(out.trim() || '{}'), entry)) {
      execFileSync(bin, ['serve', `--https=${entry.port}`, 'off'], { timeout: 1000, stdio: 'ignore', windowsHide: true });
    }
  } catch {
    // 下次启动时 reapStale 再核对
  }
}

const PLANS = {
  'cloudflare-quick': (bin, tunnel) => ({
    args: ['tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:0', '--url', `http://127.0.0.1:${tunnel.proxyPort}`],
    urlFrom: /https:\/\/[a-z0-9-]+\.trycloudflare\.com/,
    ready: /Registered tunnel connection/,
    fail: /failed to (?:request|unmarshal) quick Tunnel[^\n]*/i,
  }),
  tailscale: async (bin, tunnel) => {
    const used = new Set([...alive].filter((t) => t.mode === 'tailscale' && t !== tunnel).map((t) => t.publicPort));
    const free = TAILSCALE_PORTS.filter((p) => !used.has(p));
    if (!free.length) throw codeError('TS_PORTS_FULL');
    // 已经有别的 Serve/Funnel 设置的端口不用，不覆盖；三个端口都被占了就不公开。
    const config = await serveConfig(bin);
    const port = free.find((p) => !portInUse(config, p));
    if (!port) throw codeError('TS_PORT_IN_USE');
    const target = `http://127.0.0.1:${tunnel.proxyPort}`;
    tunnel.publicPort = port;
    tunnel.owned = { port, proto: 'https', path: '/', target };
    // 先记下再建：插件或 Cindy 中途被强杀，下次启动也知道这条是插件建的。
    await recordOwned(tunnel.owned);
    return {
      args: ['funnel', `--https=${port}`, target],
      urlFrom: /https:\/\/[a-z0-9.-]+\.ts\.net(?::\d+)?/i,
      ready: /Available on the internet|\.ts\.net/i,
      fail: (line) => {
        // HTTPS 证书没开时报的是 Serve，同样给出开启链接。
        if (/(?:Funnel|Serve) is not enabled/i.test(line)) return { code: 'TS_FUNNEL_OFF', actionPattern: /https:\/\/login\.tailscale\.com\/\S+/ };
        if (/access denied|permission denied|serve config denied/i.test(line)) return { code: 'TS_DENIED' };
        if (/not running|NeedsLogin|logged out|failed to connect to local tailscaled/i.test(line)) return { code: 'TS_DOWN' };
        return null;
      },
      // 前台模式退出时自己会撤掉 Funnel；被强杀（Windows）或启动失败时可能撤不掉，核对仍是这条后再关一次。
      // 用 serve off：funnel off 在 tailnet 没开 Funnel 时会一直等开通。
      // 顺带重试以前没收掉的记录；别的项目正在用的不碰。
      cleanup: () => releaseOwned(bin, (e) => ![...alive].some((t) => t !== tunnel && t.state !== 'error' && t.owned?.port === e.port && t.owned?.target === e.target)),
    };
  },
};

// ---------- 隧道生命周期 ----------
const tunnels = new Map(); // 项目目录 → 这个项目当前的隧道（看板上显示的那条）
// 所有还没完全关掉的隧道：本机代理还开着、隧道程序还在跑或收尾还没做完。关完才从这里去掉，退出时也按这里收。
const alive = new Set();

// 同一项目的开始和停止排队，一次只处理一个：上一个做完（旧隧道彻底关掉）才开始下一个。
const projectQueues = new Map();
function perProject(dir, fn) {
  const task = (projectQueues.get(dir) || Promise.resolve()).then(fn);
  const tail = task.catch(() => {});
  projectQueues.set(dir, tail);
  tail.then(() => { if (projectQueues.get(dir) === tail) projectQueues.delete(dir); });
  return task;
}

function publicTunnel(t) {
  return {
    dir: t.dir, mode: t.mode, port: t.port, state: t.state, url: t.url, code: t.code,
    error: t.error, startedAt: t.startedAt,
  };
}

async function saveRunning() {
  const list = [...alive].filter((t) => t.child?.pid && t.child.exitCode === null && t.child.signalCode === null).map((t) => ({ pid: t.child.pid, bin: path.basename(t.bin), mode: t.mode, publicPort: t.publicPort }));
  await writePrivate(RUNNING_FILE, JSON.stringify(list) + '\n').catch(() => {});
}

// 上次进程被强杀（Windows 上宿主停进程不给收尾机会）时留下的隧道程序，启动时收掉。进程名对得上才杀，防止误杀复用了进程号的程序。
async function reapStale() {
  const list = await readJson(RUNNING_FILE, []).catch(() => []);
  for (const { pid, bin } of list) {
    const probe = process.platform === 'win32'
      ? await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], 5000)
      : await run('ps', ['-p', String(pid), '-o', 'comm='], 5000);
    if (probe.ok && probe.out.toLowerCase().includes(String(bin).toLowerCase().replace(/\.exe$/, '').slice(0, 15))) {
      try { process.kill(pid); } catch { /* 已经退出 */ }
    }
  }
  if (list.length) await writePrivate(RUNNING_FILE, '[]\n').catch(() => {});
  // 上次留下的 Tailscale 设置：只收记录里插件建的、核对过仍是那条的。
  const owned = await readJson(TS_OWNED_FILE, []).catch(() => []);
  if (Array.isArray(owned) && owned.length) {
    const tailscale = await findTool('tailscale');
    if (tailscale) await releaseOwned(tailscale).catch(() => {});
  }
}
const reaped = reapStale();

function settle(tunnel, state, error) {
  tunnel.state = state;
  tunnel.error = error || null;
  tunnel.waiter?.();
  tunnel.waiter = null;
  notify(tunnel.dir);
}

function watchOutput(tunnel, plan, stream) {
  readline.createInterface({ input: stream }).on('line', (raw) => {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim(); // 去掉颜色码
    if (!line) return;
    tunnel.log.push(line);
    if (tunnel.log.length > 40) tunnel.log.shift();
    if (!tunnel.url && plan.urlFrom) {
      const found = plan.urlFrom.exec(line);
      if (found) tunnel.url = (found[1] || found[0]).replace(/\/$/, '');
    }
    if (tunnel.state !== 'starting') return;
    const failed = typeof plan.fail === 'function' ? plan.fail(line) : plan.fail?.exec(line) && { code: 'TOOL_FAILED', message: line };
    if (failed) {
      tunnel.pendingFailure = failed;
      if (failed.actionPattern) tunnel.actionWatch = failed.actionPattern;
    }
    // 失败提示后面紧跟着的链接（如开启 Funnel 的地址）一并带给看板。
    if (tunnel.actionWatch) {
      const action = tunnel.actionWatch.exec(line)?.[0];
      if (action) {
        tunnel.actionWatch = null;
        settle(tunnel, 'error', { code: tunnel.pendingFailure.code, actionUrl: action });
        stopProcess(tunnel);
      }
      return;
    }
    if (failed) {
      settle(tunnel, 'error', { code: failed.code, message: failed.message });
      stopProcess(tunnel);
      return;
    }
    if (tunnel.url && plan.ready.test(line)) settle(tunnel, 'online');
  });
}

/** 关掉本机代理：不再处理任何请求，作废会话和一次性链接，停收新连接并断开已有连接，包括已升级的 WebSocket。 */
function closeProxy(tunnel) {
  tunnel.closed = true;
  tunnel.sessions.clear();
  tunnel.invites.clear();
  for (const socket of tunnel.sockets) socket.destroy();
  const server = tunnel.proxy;
  tunnel.proxyClosed ||= server?.listening
    ? new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    })
    : Promise.resolve();
  return tunnel.proxyClosed;
}

/** 隧道程序已经退出（或从没启动）：关代理、做收尾（Tailscale 设置），都完了才从 alive 里去掉。重复调用拿到的是同一次。 */
function finish(tunnel) {
  tunnel.finishing ||= (async () => {
    await closeProxy(tunnel);
    const cleanup = tunnel.cleanup;
    tunnel.cleanup = null;
    await Promise.resolve(cleanup?.()).catch(() => {});
    alive.delete(tunnel);
    await saveRunning();
  })();
  return tunnel.finishing;
}

/** 彻底关掉一条隧道：停隧道程序并等它退出，再关代理、收尾。返回时这条隧道的进程、代理和连接都已不在。 */
async function shutdownTunnel(tunnel) {
  tunnel.cancelled = true;
  closeProxy(tunnel); // 先断访客，不等隧道程序退出
  if (tunnel.child) {
    stopProcess(tunnel);
    await tunnel.exited;
  }
  await finish(tunnel);
}

function stopProcess(tunnel) {
  const child = tunnel.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  // tailscale 前台模式收到 Ctrl+C（SIGINT）才会撤掉 Funnel 配置。
  child.kill(tunnel.mode === 'tailscale' && process.platform !== 'win32' ? 'SIGINT' : 'SIGTERM');
  setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 3000).unref();
}

/**
 * 开始公开。只接受用户在确认弹窗里确认过的请求：confirmed 为 true，local 是弹窗里给用户看的本地服务地址；
 * 现在探到的本地服务和它不一样（换了回环地址或协议）就不开始，要重新确认。
 */
function start(params) {
  return perProject(params.dir, () => startNow(params));
}

async function startNow({ dir, mode, port, confirmed, local }) {
  if (!MODES[mode]) throw codeError('BAD_MODE');
  port = checkPort(port);
  if (confirmed !== true || typeof local !== 'string') throw codeError('CONFIRM_REQUIRED');
  await reaped;
  if (tunnels.has(dir)) await stopNow(dir); // 换新隧道前先等旧的彻底关掉
  const bin = await findTool(MODES[mode]);
  if (!bin) throw codeError('NOT_INSTALLED');
  const localHost = await localAddress(port);
  if (!localHost) throw codeError('LOCAL_DOWN');
  const localTls = await speaksTls(localHost, port);
  if (localUrl(localHost, localTls, port) !== local) throw codeError('LOCAL_CHANGED');

  // 先记下这个项目的选择，下次打开直接填好。
  const settings = await readSettings();
  settings.projects = { ...settings.projects, [dir]: { mode, port } };
  await writeSettings(settings);

  const tunnel = {
    dir, mode, port, localHost, localTls, bin, code: makeCode(), sessions: new Map(), invites: new Map(), failures: [], sockets: new Set(),
    state: 'starting', url: null, error: null, log: [], startedAt: Date.now(),
  };
  tunnels.set(dir, tunnel);
  alive.add(tunnel);
  notify(dir); // 看板先显示「正在连接」，可以随时停止
  try {
    tunnel.proxy = await startProxy(tunnel);
    tunnel.proxyPort = tunnel.proxy.address().port;
    // Tailscale 从选端口到连上整段排队（见 tsSerial）；排到时已被停止就不再开始。
    const launch = async () => {
      if (tunnel.cancelled) throw codeError('CANCELLED');
      const plan = await PLANS[mode](bin, tunnel);
      if (plan.url) tunnel.url = plan.url;
      tunnel.cleanup = plan.cleanup;
      if (tunnel.cancelled) throw codeError('CANCELLED');
      const child = spawn(bin, plan.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      tunnel.child = child;
      // 退出了才算关掉；启动就失败（没有进程号）时不会有 exit 事件。
      tunnel.exited = new Promise((resolve) => {
        child.once('exit', resolve);
        child.once('error', () => { if (child.pid === undefined) resolve(); });
      });
      tunnel.exited.then(() => finish(tunnel));
      watchOutput(tunnel, plan, child.stdout);
      watchOutput(tunnel, plan, child.stderr);
      child.once('error', (err) => {
        if (tunnel.state === 'starting') settle(tunnel, 'error', { code: 'TOOL_FAILED', message: err.message });
      });
      child.once('exit', () => {
        if (tunnel.state !== 'error') settle(tunnel, 'error', { code: tunnel.state === 'online' ? 'EXITED' : 'TOOL_FAILED', message: lastLines(tunnel) });
      });
      saveRunning();
      await new Promise((resolve) => {
        tunnel.waiter = resolve;
        setTimeout(() => {
          if (tunnel.state !== 'starting') return;
          const failed = tunnel.pendingFailure;
          settle(tunnel, 'error', failed ? { code: failed.code, message: failed.message } : { code: 'START_TIMEOUT', message: lastLines(tunnel) });
          stopProcess(tunnel);
        }, READY_TIMEOUT_MS).unref();
      });
    };
    await (mode === 'tailscale' ? tsSerial(launch) : launch());
  } catch (err) {
    // 隧道程序没起来（准备期间失败或被停止）：关代理、收尾；起来了的由它退出时收。
    if (!tunnel.child) await finish(tunnel);
    if (tunnels.get(dir) === tunnel && !tunnel.cancelled) settle(tunnel, 'error', { code: err.code || 'TOOL_FAILED', message: err.message });
  }
  return publicTunnel(tunnel);
}

/** 停止：正在建的先叫停（不用等它连上或超时），再排在这个项目的队里彻底关掉。 */
function stop({ dir }) {
  const current = tunnels.get(dir);
  if (current?.state === 'starting') {
    current.cancelled = true;
    stopProcess(current);
  }
  return perProject(dir, () => stopNow(dir));
}

async function stopNow(dir) {
  const tunnel = tunnels.get(dir);
  if (!tunnel) return { ok: true };
  tunnels.delete(dir);
  await shutdownTunnel(tunnel);
  notify(dir);
  return { ok: true };
}

// 一次性分享链接：1 小时内有效，打开一次就作废；访客打开后在那台设备上保持登录（同口令登录）。
function invite({ dir }) {
  const tunnel = tunnels.get(dir);
  if (tunnel?.state !== 'online') throw codeError('NOT_ONLINE');
  const now = Date.now();
  for (const [token, expires] of tunnel.invites) if (expires < now) tunnel.invites.delete(token);
  const token = randomToken();
  tunnel.invites.set(token, now + INVITE_MS);
  return { url: `${tunnel.url}/?${INVITE_PARAM}=${token}`, expiresAt: now + INVITE_MS };
}

async function list() {
  const settings = await readSettings();
  return {
    tunnels: [...tunnels.values()].map(publicTunnel),
    projects: settings.projects || {},
    ports: await readPorts(), // 端口登记随隧道状态一起交给看板，公开访问表单据此预填
  };
}

function openUrl({ url }) {
  if (!/^https?:\/\/[^\s]+$/i.test(String(url))) throw codeError('BAD_URL');
  const [command, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['explorer.exe', [url]]
      : ['xdg-open', [url]];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve({ ok: true });
    });
  });
}

// ---------- 端口分配：给每个项目登记不冲突的本地端口（一个项目可以有多个，各带用途名） ----------
// 登记表和隧道设置一样放在本机配置目录，不随 git 提交：冲不冲突只对这台电脑有意义，
// 别人电脑上的项目和正在运行的程序都不一样。所有项目的登记放在一个文件里，一次读完就能查重。
const PORTS_FILE = path.join(STATE, 'ports.json');
// 自动分配从 4100 往上挑：低于各系统的临时端口段（Linux 32768 起，macOS / Windows 49152 起）。
const AUTO_FIRST = 4100;
const AUTO_LAST = 9999;
// 浏览器拒绝访问的端口（Chrome / Firefox 的受限列表里落在上面范围内的），分给网页服务也打不开。
// 每个项目最多登记的端口数：工具可以被 AI 反复调用，不设上限会把端口段和登记表一直占下去。
const MAX_PORTS_PER_PROJECT = 20;
const UNSAFE_PORTS = new Set([4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697]);

const readPorts = async () => (await readJson(PORTS_FILE, {})).projects || {};
const writePorts = (projects) => writePrivate(PORTS_FILE, JSON.stringify({ projects }, null, 2) + '\n');

// 分配要先读整张表再写回，同时来的两个请求排队，免得分到同一个端口。
let portQueue = Promise.resolve();
function queued(fn) {
  return (params) => {
    const run = portQueue.then(() => fn(params));
    portQueue = run.catch(() => {});
    return run;
  };
}

function portName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!/^[^\x00-\x1f]{1,30}$/.test(name)) throw codeError('BAD_NAME', 'name must be 1-30 characters');
  return name;
}

/**
 * 给项目的一个用途分配端口。这个用途已有端口时原样交回（existing）。
 * 指定 port：只要没登记给别的项目就给它，正在监听也给（多半是项目自己的服务在跑），交回 listening 让调用方提醒。
 * 不指定：从 AUTO_FIRST 往上找第一个没被任何项目登记、本机也没有程序在监听的端口。
 */
async function allocatePort({ dir, name, port }) {
  const label = portName(name);
  const projects = await readPorts();
  const own = projects[dir] || [];
  const existing = own.find((p) => p.name === label);
  if (existing) return { ...existing, existing: true, listening: false, ports: own };
  if (own.length >= MAX_PORTS_PER_PROJECT) throw codeError('TOO_MANY_PORTS', `a project can have at most ${MAX_PORTS_PER_PROJECT} ports`);
  const ownerOf = (n) => Object.keys(projects).find((d) => projects[d].some((p) => p.port === n));
  let chosen = null;
  let listening = false;
  if (port !== undefined && port !== null && port !== '') {
    chosen = Number(port);
    if (!Number.isInteger(chosen) || chosen < 1 || chosen > 65535) throw codeError('BAD_PORT');
    const owner = ownerOf(chosen);
    if (owner) throw codeError('PORT_TAKEN', owner);
    listening = Boolean(await localAddress(chosen));
  } else {
    for (let n = AUTO_FIRST; n <= AUTO_LAST && chosen === null; n++) {
      if (!UNSAFE_PORTS.has(n) && !ownerOf(n) && !(await localAddress(n))) chosen = n;
    }
    if (chosen === null) throw codeError('NO_FREE_PORT');
  }
  const entry = { name: label, port: chosen };
  projects[dir] = [...own, entry];
  await writePorts(projects);
  return { ...entry, existing: false, listening, ports: projects[dir] };
}

async function releasePort({ dir, name }) {
  const projects = await readPorts();
  const rest = (projects[dir] || []).filter((p) => p.name !== name);
  if (rest.length) projects[dir] = rest;
  else delete projects[dir];
  await writePorts(projects);
  return { ok: true, ports: rest };
}

const METHODS = {
  'ports/allocate': queued(allocatePort),
  'ports/release': queued(releasePort),
  'tunnel/tools': detectTools,
  'tunnel/list': list,
  'tunnel/probe': probe,
  'tunnel/start': start,
  'tunnel/stop': stop,
  'tunnel/invite': invite,
  'tunnel/open-url': openUrl,
};
const NEEDS_DIR = new Set(['tunnel/start', 'tunnel/stop', 'tunnel/invite', 'ports/allocate', 'ports/release']);

// 宿主停进程时先发 SIGTERM（关 stdin），给 2 秒收尾：把隧道程序一起关掉，不留在后台继续对外开放。
function shutdown() {
  for (const tunnel of alive) {
    try {
      tunnel.child?.kill(tunnel.mode === 'tailscale' && process.platform !== 'win32' ? 'SIGINT' : 'SIGTERM');
    } catch {
      // 已经退出
    }
    if (tunnel.owned) releaseOwnedSync(tunnel.bin, tunnel.owned);
  }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.stdin.on('end', shutdown);

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!request || typeof request !== 'object') {
    reply({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  const method = Object.hasOwn(METHODS, request.method) ? METHODS[request.method] : null;
  if (!method) {
    reply({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  const params = request.params && typeof request.params === 'object' ? request.params : {};
  if (NEEDS_DIR.has(request.method) && (typeof params.dir !== 'string' || !path.isAbsolute(params.dir))) {
    reply({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'dir must be an absolute path' } });
    return;
  }
  try {
    reply({ jsonrpc: '2.0', id: request.id, result: await method(params) });
  } catch (err) {
    // 错误码放在 message 开头（「CODE」或「CODE: 详情」），main.js 从这里取。
    const message = err.code ? (err.message && err.message !== err.code ? `${err.code}: ${err.message}` : err.code) : err.message;
    reply({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message } });
  }
});
