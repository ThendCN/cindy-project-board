'use strict';
// 0.24.0：手机端在项目里按关键词找待办和资料。
// 电脑端：真实的 main.js 和 worker.cjs；手机页面：真实脚本跑在最小的 DOM 替身上。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-024-'));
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
const NOTES = Array.from({ length: 30 }, (_, i) => `## 2026-11-${String(i + 1).padStart(2, '0')} 09:00 #0000${String(i).padStart(2, '0')}\n\n${i === 1 ? `${'前文'.repeat(150)}展会报价单在这里` : `随手记 ${i}`}\n`).join('\n');
const sample = () => makeProject('示例', {
  '.cindy/todos.md': [
    '# 待办', '', '## 网页', '',
    '- [ ] 改版首页', '  - [ ] 补登录测试', '  - [ ] 换图标',
    '- [ ] 修登录页 Bug', '  - [ ] 写用例',
    '- [ ] 等设计稿 ⏸ 等小王（2026-12-20 起）',
    '- [x] 旧的登录需求 ✅ 2026-12-01',
    '', '## 发布', '', '- [ ] 写说明', '',
  ].join('\n'),
  '.cindy/project-knowledge/notes.md': NOTES,
  '.cindy/project-knowledge/price.md': '# 价格\n\n旧版报价单写在这一段。\n',
  '.cindy/project-knowledge/other.md': '# 其他\n\n无关内容。\n',
});
const titles = (d) => d.todos.map((t) => t.title || t.text);

test('电脑端：多个词都要对上、不分大小写、认分组名；父项和子待办一起带出来，只是带出来的标明', async () => {
  const p = sample();
  const h = boot({ projects: [p] });
  const find = async (q, extra) => ok(await h.op(M, 'mProject', { dir: p.id, find: q, ...extra }));

  let d = await find('登录');
  assert.deepEqual(titles(d), ['改版首页', '补登录测试', '修登录页 Bug', '写用例', '旧的登录需求']);
  assert.deepEqual(d.todos.filter((t) => t.ctx).map((t) => t.title || t.text), ['改版首页', '写用例'], '没对上、只是带出来的');
  assert.equal(d.found.todos, 3);
  assert.equal(d.openCount, 7, '总数不受筛选影响');
  d = await find('登录 bug');
  assert.deepEqual(titles(d), ['修登录页 Bug', '写用例']);
  assert.deepEqual(titles(await find('发布')), ['写说明']);
  assert.deepEqual(titles(await find('小王')), ['等设计稿']);
  d = await find('没有这个词');
  assert.deepEqual([d.todos.length, d.found.todos, d.found.docs, d.hasMoreTodos], [0, 0, 0, false]);

  d = await find('   ');
  assert.equal(d.todos.length, 8, '只有空格等于没找');
  assert.equal(d.found, undefined);
});

test('电脑端：资料在全部条目里找，不限最近 20 条；露出对上的那一段；日期和文档正文也能找', async () => {
  const p = sample();
  const h = boot({ projects: [p] });
  const all = ok(await h.op(M, 'mProject', { dir: p.id }));
  assert.equal(all.notes.length, 20);
  assert.ok(!all.notes.some((n) => n.at.startsWith('2026-11-02')), '平时列不到这么早的');

  const d = ok(await h.op(M, 'mProject', { dir: p.id, find: '报价单' }));
  assert.deepEqual(d.notes.map((n) => n.at), ['2026-11-02 09:00']);
  assert.match(d.notes[0].preview, /报价单/);
  assert.deepEqual(d.knowledge.map((k) => k.name), ['price.md']);
  assert.match(d.knowledge[0].snippet, /旧版报价单/);
  assert.equal(d.totalNotes, 1);
  assert.equal(d.found.docs, 2);
  assert.equal(ok(await h.op(M, 'mReadNote', { dir: p.id, id: d.notes[0].id })).text.endsWith('展会报价单在这里'), true);

  const byDay = ok(await h.op(M, 'mProject', { dir: p.id, find: '2026-11-05' }));
  assert.deepEqual(byDay.notes.map((n) => n.at), ['2026-11-05 09:00']);
});

test('电脑端：结果多时照样分页，每条消息不超过 40 KiB；长待办里被折叠的命中带一段原文', async () => {
  const long = `整理一下。${'背景说明'.repeat(60)}关键词藏在这里${'后面还有'.repeat(20)}`;
  const p = makeProject('多', { '.cindy/todos.md': `- [ ] ${long}\n${Array.from({ length: 300 }, (_, i) => `- [ ] ${i % 2 ? '关键词' : '别的'} ${i} ${'字'.repeat(150)}`).join('\n')}\n` });
  const h = boot({ projects: [p] });
  const seen = [];
  let offset = 0;
  while (offset !== null) {
    const res = await h.op(M, 'mProject', { dir: p.id, find: '关键词', offset });
    assert.ok(Buffer.byteLength(JSON.stringify(res)) <= 40 * 1024);
    seen.push(...ok(res).todos);
    offset = res.data.nextTodos;
  }
  assert.equal(new Set(seen.map((t) => t.line)).size, 151);
  assert.equal(seen.length, 151);
  assert.ok(seen[0].short, '前提：这条会折叠');
  assert.match(seen[0].snippet, /关键词藏在这里/);
  assert.equal(seen[1].snippet, undefined);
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


async function openPage(project) {
  const ids = new Map();
  const $ = (id) => { if (!ids.has(id)) ids.set(id, new El()); return ids.get(id); };
  const main = new El('main');
  const document = Object.assign(new El('document'), { getElementById: $, createElement: (tag) => new El(tag), querySelector: () => main, documentElement: new El('html') });
  const calls = [];
  const held = []; // 要晚点再回的请求
  const page = { hold: false };
  class Channel {
    constructor() { page.ch = this; }
    postMessage({ reqId, op, args }) {
      calls.push([op, args]);
      const data = op === 'mProject' ? project(args) : op === 'mProjects' ? { groups: [], items: [{ id: '/p/a', label: '示例', openTodos: 3 }, { id: '/p/b', label: '另一个', openTodos: 0 }] } : op === 'mToday' ? { today: '2026-12-30', projects: [], due: [], nudge: [], tickable: [], upcoming: [], more: {}, tasks: { attention: [], running: [], done: [] } } : op === 'mPickTodos' ? { items: [], total: 0 } : {};
      const reply = () => page.ch.onmessage({ data: { type: 'res', reqId, ok: true, data: structuredClone(data) } });
      if (page.hold) held.push(reply); else setImmediate(reply);
    }
  }
  const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  const fetch = async () => ({ ok: true, json: async () => ({ context: { locale: 'zh-CN' } }) });
  new Function('document', 'window', 'BroadcastChannel', 'fetch', 'setTimeout', 'Option', script)(document, new El('window'), Channel, fetch, (fn, ms) => setTimeout(fn, ms > 1000 ? ms : 0).unref(), El);
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 1)); };
  await settle();
  const button = (label) => $('content').all().find((x) => x.tagName === 'BUTTON' && x.textContent.includes(label));
  const enter = async (label) => { await $('tab-projects').fire('click'); await settle(); await button(label).fire('click'); await settle(); };
  const type = async (q, extra) => { $('find').value = q; await $('find').fire('input', extra); await settle(); };
  await enter('示例');
  return { $, calls, held, page, settle, button, enter, type, finds: () => calls.filter(([op]) => op === 'mProject').map(([, a]) => a.find) };
}

const T = (line, text, extra = {}) => ({ line, text, done: false, group: null, parent: null, due: null, priority: null, repeat: null, waiting: null, ...extra });
const reply = ({ find, dir }) => {
  const all = Array.from({ length: 12 }, (_, i) => T(i, `事项 ${i}`));
  const base = { project: { id: dir }, tasks: [], notes: [], knowledge: [], totalNotes: 0, totalKnowledge: 0, openCount: 12, doneCount: 0, totalTodos: 12, hasMoreTodos: false, nextTodos: null };
  if (dir === '/p/b') return { ...base, todos: [T(0, '只有一条')], totalTodos: 1, openCount: 1 };
  if (!find) return { ...base, todos: all };
  if (find === '事项 3') return { ...base, todos: [T(2, '事项 2', { ctx: true }), T(3, '事项 3', { parent: 2 })], totalTodos: 2, found: { todos: 1, docs: 2 }, notes: [{ id: 'n', at: '2026-11-02 09:00', preview: '…命中', more: false }], totalNotes: 1 };
  return { ...base, todos: [], totalTodos: 0, found: { todos: 0, docs: 0 } };
};

test('手机页面：条目多才显示查找框；输入后只列对上的，两个标签写明各有几条；拼音没选定先不找', async () => {
  const p = await openPage(reply);
  assert.equal(p.$('find-bar').hidden, false);
  await p.type('shi', { isComposing: true });
  assert.deepEqual(p.finds(), [undefined]);
  await p.type('事项 3');
  assert.equal(p.finds().at(-1), '事项 3');
  assert.match(p.$('content').textContent, /事项 3/);
  assert.doesNotMatch(p.$('content').textContent, /事项 7/);
  assert.equal(p.$('ptab-todos').textContent, '待办 1');
  assert.equal(p.$('ptab-docs').textContent, '资料 2');
  await p.$('ptab-docs').fire('click');
  assert.match(p.$('content').textContent, /…命中/);
  await p.$('ptab-tasks').fire('click');
  assert.equal(p.$('find-bar').hidden, true, '任务页不筛');

  await p.$('back').fire('click');
  await p.settle();
  await p.enter('另一个');
  assert.equal(p.finds().at(-1), undefined, '换项目时清空');
  assert.equal(p.$('find').value, '');
  assert.equal(p.$('find-bar').hidden, true, '一眼看得完的不显示');
  assert.equal(p.$('ptab-todos').textContent, '待办');
});

test('手机页面：没找到时说明并能一键清除；记一条新待办后清掉查找词', async () => {
  const p = await openPage(reply);
  await p.type('不存在');
  assert.match(p.$('content').textContent, /没有符合「不存在」的待办/);
  assert.equal(p.$('find-bar').hidden, false);
  await p.button('清除筛选').fire('click');
  await p.settle();
  assert.equal(p.$('find').value, '');
  assert.match(p.$('content').textContent, /事项 7/);

  await p.type('事项 3');
  const form = p.$('content').all().find((x) => x.className === 'quick-add');
  form.children[0].value = '新的一条';
  await form.fire('submit');
  await p.settle();
  assert.equal(p.$('find').value, '');
  assert.equal(p.finds().at(-1), undefined);
});

test('手机页面：先发的查找后回来时不盖掉新的结果', async () => {
  const p = await openPage(reply);
  p.page.hold = true;
  await p.type('不存在');
  await p.type('事项 3');
  assert.equal(p.held.length, 2);
  p.held[1]();
  await p.settle();
  p.held[0]();
  await p.settle();
  assert.match(p.$('content').textContent, /事项 3/);
});

test('手机页面：筛着多选时，只是带出来的父项不能选', async () => {
  const p = await openPage(reply);
  await p.type('事项 3');
  await p.button('选择').fire('click');
  const boxes = p.$('content').all().filter((x) => x.className.startsWith('chk'));
  assert.deepEqual(boxes.map((b) => Boolean(b.disabled)), [true, false]);
  assert.equal(p.$('find-bar').hidden, true, '多选时不改查找词');
});

test('查找的文案：手机和桌面 10 种语言一致，提示语都有', () => {
  const at = html.indexOf('const STRINGS = {');
  const mobile = new Function(`${html.slice(at, html.indexOf('\n};', at) + 3)}; return STRINGS;`)();
  const desktop = new Function(`${fs.readFileSync(path.join(PLUGIN, 'main-view-i18n.js'), 'utf8')}; return STRINGS;`)();
  assert.equal(Object.keys(mobile).length, 10);
  for (const lang of Object.keys(desktop)) {
    const { ph, ...rest } = mobile[lang].find;
    assert.ok(ph, lang);
    assert.deepEqual(rest, { todos: desktop[lang].filter.empty, docs: desktop[lang].noteFilter.empty, clear: desktop[lang].filter.clear }, lang);
  }
});
