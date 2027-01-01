'use strict';
// 0.25.1：手机端待办翻开更多后，勾选或自动刷新不再缩回第一页；翻页之间清单变了也不重不漏。
// 电脑端：真实的 main.js 和 worker.cjs；手机页面：真实脚本跑在最小的 DOM 替身上。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
require('./temp-state-dir.cjs');

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const mainSource = fs.readFileSync(path.join(PLUGIN, 'main.js'), 'utf8');
const html = fs.readFileSync(path.join(PLUGIN, 'mobile/main-view.html'), 'utf8');

let worker;
let nextId = 1;
const waiting = new Map();

before(() => {
  worker = spawn(process.execPath, [path.join(PLUGIN, 'node', 'worker.cjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
  readline.createInterface({ input: worker.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  });
});
after(() => worker.kill());

function workerRequest(method, params) {
  return new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, (msg) => resolve(msg.error ? { ok: false, message: msg.error.message } : { ok: true, result: msg.result }));
    worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

function makeProject(label, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-0251-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return { id: dir, label };
}

function boot({ projects, kv = {}, locale = 'zh-CN', Clock = Date }) {
  const methods = [];
  let puts = 0;
  const flags = { kvDown: false };
  let hostMessage;
  const toolResults = new Map();
  const channels = new Map();
  const channelEvents = { 'project-board': [], 'project-board-mobile': [] };
  const store = { kv: structuredClone(kv) };
  const titles = [];

  class FakeChannel {
    constructor(name) {
      this.name = name;
      channels.set(name, this);
    }
    postMessage(msg) {
      (channelEvents[this.name] ||= []).push(msg);
    }
  }

  const cindy = {
    onHostMessage: (fn) => { hostMessage = fn; },
    request: async () => ({ ok: true, context: { locale } }),
    ping: async () => ({ ok: true, nativeUiConsumers: [] }),
    send: (msg) => {
      if (msg.type === 'tool-result' && toolResults.has(msg.callId)) {
        toolResults.get(msg.callId)(msg);
        toolResults.delete(msg.callId);
      }
    },
    targets: { list: async () => ({ targets: projects.map(({ id, label }) => ({ kind: 'project', id, label, detail: id })) }) },
    observe: {
      projectTasks: async ({ project }) => ({ tasks: projects.find((p) => p.id === project)?.tasks || [] }),
      openTask: async () => ({ ok: true }),
    },
    node: { request: ({ entry, method, params }) => (methods.push(method), entry ? Promise.resolve({ ok: false, message: 'TOOL_MISSING' }) : workerRequest(method, params)) },
    ui: {
      hasConsumers: () => true,
      updateContribution: async (id, build) => { titles.push([id, build().title]); return { ok: true }; },
    },
  };

  const fakeFetch = async (url, init) => {
    if (url === '/kv' && init?.method === 'PUT') {
      const text = init.body;
      assert.ok(Buffer.byteLength(text, 'utf8') <= 64 * 1024, 'KV exceeded 64 KiB limit');
      store.kv = JSON.parse(text);
      puts += 1;
      return { ok: true, json: async () => ({}) };
    }
    if (url === '/kv' && flags.kvDown) return { ok: false, status: 500, json: async () => ({}) };
    if (url === '/kv') return { ok: true, json: async () => structuredClone(store.kv) };
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const api = new Function(
    'cindy', 'BroadcastChannel', 'fetch', 'Date',
    `${mainSource}\n;return { OPS, MOBILE_OPS, TOOLS, pickBatch, todayData, refreshDue, collectSnapshot };`,
  )(cindy, FakeChannel, fakeFetch, Clock);

  const tool = (name, args = {}) => new Promise((resolve) => {
    const callId = `c-${nextId++}`;
    toolResults.set(callId, resolve);
    hostMessage({ type: 'tool-call', callId, tool: name, args });
  });

  const op = async (chName, opName, args = {}, extra = {}) => {
    const reqId = extra.reqId || `r-${nextId++}`;
    const list = channelEvents[chName];
    const beforeLen = list.length;
    await channels.get(chName).onmessage({ data: { type: 'req', reqId, op: opName, args, ...extra } });
    return list.slice(beforeLen).find((e) => e.type === 'res' && e.reqId === reqId);
  };

  return { api, tool, op, channel: (name) => channels.get(name), store, titles, channelEvents, methods, flags, puts: () => puts };
}

const M = 'project-board-mobile';
const ok = (res) => { assert.equal(res.ok, true, res.message); return res.data; };
const TODOS_FILE = '.cindy/todos.md';
const todoText = (from, to, body = (i) => `事项${i}`) => Array.from({ length: to - from }, (_, k) => `- [ ] ${body(from + k)}\n`).join('');

test('电脑端：每页带着同一份清单的指纹，清单一改就不同；往后翻不再查 Git', async () => {
  const p = makeProject('多', { [TODOS_FILE]: todoText(0, 150) });
  execFileSync('git', ['init', '-q', p.id]);
  const h = boot({ projects: [p] });
  const page = async (offset) => ok(await h.op(M, 'mProject', { dir: p.id, offset }));
  const first = await page(0);
  const second = await page(first.nextTodos);
  assert.ok(first.todosRev);
  assert.equal(second.todosRev, first.todosRev);
  assert.ok(first.git);
  assert.equal(second.git, null);
  fs.appendFileSync(path.join(p.id, TODOS_FILE), '- [ ] 新记的\n');
  assert.notEqual((await page(0)).todosRev, first.todosRev);
});

test('电脑端：没有待办文件时也能打开', async () => {
  const p = makeProject('空');
  const h = boot({ projects: [p] });
  assert.deepEqual(ok(await h.op(M, 'mProject', { dir: p.id })).todos, []);
});

// ---------- 手机页面 ----------
class El {
  constructor(tag = 'div') { Object.assign(this, { tagName: tag.toUpperCase(), kids: [], on: {}, dataset: {}, style: { setProperty() {} }, attrs: {}, className: '', value: '', hidden: false }); }
  get classList() { return { add() {}, remove() {}, toggle() {}, contains: () => false }; }
  get textContent() { return this.kids.map((k) => (k instanceof El ? k.textContent : String(k))).join(''); }
  set textContent(v) { this.kids = [String(v)]; }
  set innerHTML(v) { this.kids = [String(v).replace(/<[^>]+>/g, '')]; }
  get childNodes() { return this.kids; }
  get firstChild() { return this.kids[0] ?? null; }
  get children() { return this.kids.filter((k) => k instanceof El); }
  append(...kids) { this.kids.push(...kids); }
  replaceChildren(...kids) { this.kids = kids; }
  addEventListener(type, fn) { (this.on[type] ||= []).push(fn); }
  setAttribute(k, v) { this.attrs[k] = v; }
  removeAttribute(k) { delete this.attrs[k]; }
  contains() { return false; }
  matches() { return false; }
  focus() {}
  querySelector(sel) { return this.all().find((x) => `.${x.className}` === sel) || new El(); }
  querySelectorAll() { return []; }
  all() { return this.kids.flatMap((k) => (k instanceof El ? [k, ...k.all()] : [])); }
  fire(type, extra = {}) { return Promise.all((this.on[type] || []).map((fn) => fn({ stopPropagation() {}, preventDefault() {}, ...extra }))); }
}


/** 手机页面连着真实的电脑端代码；hold 为真时先扣住回复，由测试决定先后。 */
async function openPage(h) {
  const ids = new Map();
  const $ = (id) => { if (!ids.has(id)) ids.set(id, new El()); return ids.get(id); };
  const main = new El('main');
  const document = Object.assign(new El('document'), { getElementById: $, createElement: (tag) => new El(tag), querySelector: () => main, documentElement: Object.assign(new El('html'), { scrollTop: 0 }) });
  const page = { hold: false, held: [], calls: [], before: null };
  let busy = 0;
  class Channel {
    constructor() { page.ch = this; }
    async postMessage({ reqId, op, args }) {
      page.calls.push([op, args]);
      busy += 1;
      await page.before?.(op, args);
      const res = await h.op(M, op, args, { reqId });
      busy -= 1;
      const reply = () => page.ch.onmessage({ data: structuredClone(res) });
      if (page.hold) page.held.push(reply); else reply();
    }
  }
  const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  const fetch = async () => ({ ok: true, json: async () => ({ context: { locale: 'zh-CN' } }) });
  new Function('document', 'window', 'BroadcastChannel', 'fetch', 'setTimeout', 'Option', script)(document, new El('window'), Channel, fetch, (fn, ms) => setTimeout(fn, ms > 1000 ? ms : 0).unref(), El);
  const settle = async () => { for (let idle = 0; idle < 8; idle = busy ? 0 : idle + 1) await new Promise((r) => setTimeout(r, 2)); };
  await settle();
  const all = () => $('content').all();
  const button = (label) => all().find((x) => x.tagName === 'BUTTON' && x.textContent.includes(label));
  const tap = async (label) => { button(label).fire('click'); await settle(); };
  const titles = () => all().filter((x) => x.className.split(' ')[0] === 'row').map((x) => /(事项|新记)\d+/.exec(x.textContent)?.[0]);
  const check = async (title) => { all().find((x) => x.className.split(' ')[0] === 'row' && x.textContent.includes(title)).children[0].fire('click'); await settle(); };
  await $('tab-projects').fire('click');
  await settle();
  await tap('示例');
  return { $, page, settle, button, tap, titles, check, refresh: async () => { $('refresh').fire('click'); await settle(); } };
}

const names = (from, to) => Array.from({ length: to - from }, (_, k) => `事项${from + k}`);
async function openTodos(count) {
  const p = makeProject('示例', { [TODOS_FILE]: todoText(0, count) });
  const view = await openPage(boot({ projects: [p] }));
  return { ...view, file: path.join(p.id, TODOS_FILE) };
}

test('手机页面：按钮写明还有几条，翻到底后按钮消失', async () => {
  const p = await openTodos(150);
  assert.deepEqual(p.titles(), names(0, 60));
  assert.ok(p.button('加载更多 (90)'));
  await p.tap('加载更多');
  assert.ok(p.button('加载更多 (30)'));
  await p.tap('加载更多');
  assert.deepEqual(p.titles(), names(0, 150));
  assert.equal(p.button('加载更多'), undefined);
});

test('手机页面：翻开以后勾掉一条或刷新，列表不缩回第一页', async () => {
  const p = await openTodos(200);
  await p.tap('加载更多');
  await p.refresh();
  assert.deepEqual(p.titles(), names(0, 120));
  await p.check('事项100');
  assert.match(fs.readFileSync(p.file, 'utf8'), /- \[x\] 事项100 /);
  assert.deepEqual(p.titles(), names(0, 121).filter((t) => t !== '事项100'));
  assert.ok(p.button('加载更多 (80)'));
});

test('手机页面：翻页之间电脑上改了清单，不重不漏', async () => {
  const p = await openTodos(150);
  fs.writeFileSync(p.file, `- [ ] 新记1\n- [ ] 新记2\n${todoText(0, 150)}`);
  await p.tap('加载更多');
  assert.deepEqual(p.titles(), ['新记1', '新记2', ...names(0, 118)]);
  assert.ok(p.button('加载更多 (32)'));
});

test('手机页面：刷新补页的时候清单刚好变了，重新取一遍', async () => {
  const p = await openTodos(150);
  await p.tap('加载更多');
  let once = true;
  p.page.before = (op, args) => {
    if (op !== 'mProject' || !args.offset || !once) return;
    once = false;
    fs.writeFileSync(p.file, `- [ ] 新记1\n${todoText(0, 150)}`);
  };
  await p.refresh();
  assert.deepEqual(p.titles(), ['新记1', ...names(0, 119)]);
});

test('手机页面：清单变短了，刷新后只列现有的', async () => {
  const p = await openTodos(150);
  await p.tap('加载更多');
  fs.writeFileSync(p.file, todoText(0, 70));
  await p.refresh();
  assert.deepEqual(p.titles(), names(0, 70));
  assert.equal(p.button('加载更多'), undefined);
});

test('手机页面：换了项目再进来，从第一页开始', async () => {
  const p = await openTodos(150);
  await p.tap('加载更多');
  await p.$('back').fire('click');
  await p.settle();
  await p.tap('示例');
  assert.deepEqual(p.titles(), names(0, 60));
});

test('手机页面：往下翻的时候列表刚好刷新，不会乱', async () => {
  const p = await openTodos(150);
  p.page.hold = true;
  p.button('加载更多').fire('click');
  await p.settle();
  p.$('refresh').fire('click');
  await p.settle();
  assert.equal(p.page.held.length, 2);
  p.page.hold = false;
  p.page.held[1]();
  await p.settle();
  p.page.held[0]();
  await p.settle();
  assert.deepEqual(p.titles(), names(0, 60));
  assert.ok(p.button('加载更多 (90)'));
});

test('手机页面：多选时往下翻，已选的还在', async () => {
  const p = await openTodos(150);
  await p.tap('选择');
  await p.check('事项5');
  await p.tap('加载更多');
  assert.deepEqual(p.titles(), names(0, 120));
  assert.match(p.$('batch-bar').textContent, /1/);
});
