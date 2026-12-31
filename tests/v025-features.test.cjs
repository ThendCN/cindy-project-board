'use strict';
// 0.25.0：手机端收集的资料可以一直往下翻，不再只列最近 20 条。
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-025-'));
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
const noteId = (i) => `2026-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')} 09:00 #${i.toString(16).padStart(6, '0')}`;
const noteText = (from, to, body) => Array.from({ length: to - from }, (_, k) => `## ${noteId(from + k)}\n\n${body(from + k)}\n`).join('\n');
const NOTES_FILE = '.cindy/project-knowledge/notes.md';

/** 像手机页面那样一页页往下翻，交回全部资料；每条消息都要小于 40 KiB。 */
async function readAll(h, dir, find) {
  const first = ok(await h.op(M, 'mProject', { dir, find }));
  const notes = [...first.notes];
  let more = first.totalNotes - notes.length;
  let pages = 0;
  while (more) {
    const res = await h.op(M, 'mMoreNotes', { dir, from: notes.length, after: notes.at(-1).id, find });
    assert.ok(Buffer.byteLength(JSON.stringify(res)) <= 40 * 1024);
    assert.ok(ok(res).notes.length, '每次至少往下走一条');
    notes.push(...res.data.notes);
    more = res.data.more;
    pages += 1;
  }
  return { first, notes, pages };
}

test('电脑端：资料一页页翻到最早一条，不重不漏，每条消息不超过 40 KiB', async () => {
  const p = makeProject('多', { [NOTES_FILE]: noteText(0, 230, (i) => `第 ${i} 条 ${'资料内容'.repeat(80)}`) });
  const h = boot({ projects: [p] });
  const { first, notes, pages } = await readAll(h, p.id);
  assert.equal(first.notes.length, 20);
  assert.deepEqual(notes.map((n) => n.id), Array.from({ length: 230 }, (_, i) => noteId(229 - i)));
  assert.ok(pages <= 6, `翻了 ${pages} 次`);
  assert.equal(notes.at(-1).more, true, '长的照样标出没显示全');
});

test('电脑端：查找结果也能往下翻，只含对上的，带对上的那一段', async () => {
  const p = makeProject('找', { [NOTES_FILE]: noteText(0, 120, (i) => (i % 2 ? `${'前文'.repeat(150)}报价单 ${i}` : `别的 ${i}`)) });
  const h = boot({ projects: [p] });
  const { first, notes } = await readAll(h, p.id, '报价单');
  assert.equal(first.totalNotes, 60);
  assert.equal(notes.length, 60);
  assert.equal(new Set(notes.map((n) => n.id)).size, 60);
  assert.ok(notes.every((n) => /报价单/.test(n.preview)));
});

test('电脑端：翻页之间新记或删了资料，接着上次最后一条往下，不重不漏', async () => {
  const p = makeProject('变', { [NOTES_FILE]: noteText(0, 60, (i) => `第 ${i} 条`) });
  const h = boot({ projects: [p] });
  const file = path.join(p.id, NOTES_FILE);
  const first = ok(await h.op(M, 'mProject', { dir: p.id }));
  const next = async () => ok(await h.op(M, 'mMoreNotes', { dir: p.id, from: 20, after: first.notes.at(-1).id }));
  fs.appendFileSync(file, `\n${noteText(60, 63, () => '新记的')}`);
  assert.equal((await next()).notes[0].id, noteId(39));
  fs.writeFileSync(file, noteText(0, 55, (i) => `第 ${i} 条`));
  assert.equal((await next()).notes[0].id, noteId(39));
  fs.writeFileSync(file, noteText(0, 40, (i) => `第 ${i} 条`)); // 连最后一条也删了：按条数接着
  assert.equal((await next()).notes[0].id, noteId(19));
  fs.rmSync(file);
  assert.deepEqual(await next(), { notes: [], more: 0 });
});

test('电脑端：只认已登记的项目', async () => {
  const p = makeProject('甲', { [NOTES_FILE]: noteText(0, 30, () => '内容') });
  const h = boot({ projects: [] });
  assert.equal((await h.op(M, 'mMoreNotes', { dir: p.id, from: 0 })).ok, false);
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


async function openPage(project, more) {
  const ids = new Map();
  const $ = (id) => { if (!ids.has(id)) ids.set(id, new El()); return ids.get(id); };
  const main = new El('main');
  const document = Object.assign(new El('document'), { getElementById: $, createElement: (tag) => new El(tag), querySelector: () => main, documentElement: Object.assign(new El('html'), { scrollTop: 0 }) });
  const calls = [];
  const held = []; // 要晚点再回的请求
  const page = { hold: false };
  class Channel {
    constructor() { page.ch = this; }
    postMessage({ reqId, op, args }) {
      calls.push([op, args]);
      const data = op === 'mProject' ? project(args) : op === 'mMoreNotes' ? more(args) : op === 'mReadNote' ? { id: args.id, at: args.id, text: `全文 ${args.id}` } : op === 'mProjects' ? { groups: [], items: [{ id: '/p/a', label: '示例', openTodos: 3 }, { id: '/p/b', label: '另一个', openTodos: 0 }] } : op === 'mToday' ? { today: '2026-12-30', projects: [], due: [], nudge: [], tickable: [], upcoming: [], more: {}, tasks: { attention: [], running: [], done: [] } } : op === 'mPickTodos' ? { items: [], total: 0 } : {};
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
  return { $, calls, held, page, root: document.documentElement, settle, button, enter, type, finds: () => calls.filter(([op]) => op === 'mProject').map(([, a]) => a.find) };
}

const N = (i) => ({ id: `资料${i}`, at: `资料${i}`, preview: `第${i}条`, more: false });
/** 一个有 count 条资料的项目，编号大的在前；page 是每次往下给的条数。 */
function library(count, page = 30) {
  const lib = { ids: Array.from({ length: count }, (_, i) => count - i) };
  const base = { tasks: [], todos: [], knowledge: [], totalKnowledge: 0, openCount: 0, doneCount: 0, totalTodos: 0, hasMoreTodos: false, nextTodos: null };
  lib.project = ({ dir }) => ({ ...base, project: { id: dir }, notes: lib.ids.slice(0, 20).map(N), totalNotes: lib.ids.length });
  lib.more = ({ after }) => {
    const rest = lib.ids.slice(lib.ids.findIndex((i) => `资料${i}` === after) + 1);
    return { notes: rest.slice(0, page).map(N), more: Math.max(0, rest.length - page) };
  };
  return lib;
}
const listed = (p) => p.$('content').all().filter((x) => x.className === 'title').map((x) => Number(/\d+/.exec(x.textContent)[0]));
const down = (from, to) => Array.from({ length: from - to + 1 }, (_, i) => from - i);
async function openDocs(lib) {
  const p = await openPage(lib.project, lib.more);
  await p.$('ptab-docs').fire('click');
  return p;
}

test('手机页面：按钮写明还有几条，一直翻到最早一条后按钮消失', async () => {
  const p = await openDocs(library(70));
  assert.deepEqual(listed(p), down(70, 51));
  assert.doesNotMatch(p.$('content').textContent, /请在电脑上看/);
  assert.ok(p.button('加载更多 (50)'));
  await p.button('加载更多').fire('click');
  await p.settle();
  assert.deepEqual(listed(p), down(70, 21));
  assert.ok(p.button('加载更多 (20)'));
  await p.button('加载更多').fire('click');
  await p.settle();
  assert.deepEqual(listed(p), down(70, 1));
  assert.equal(p.button('加载更多'), undefined);
});

test('手机页面：资料不到一页时没有按钮', async () => {
  const p = await openDocs(library(8));
  assert.equal(p.button('加载更多'), undefined);
});

test('手机页面：看完一条返回，还在原来的位置；打开时从头看起', async () => {
  const p = await openDocs(library(70));
  await p.button('加载更多').fire('click');
  await p.settle();
  p.root.scrollTop = 1800;
  await p.button('第25条').fire('click');
  await p.settle();
  assert.match(p.$('content').textContent, /全文 资料25/);
  assert.equal(p.root.scrollTop, 0);
  await p.$('back').fire('click');
  assert.deepEqual(listed(p), down(70, 21));
  assert.equal(p.root.scrollTop, 1800);
});

test('手机页面：自动刷新后，已经翻出来的不收回去；翻出来的部分变了就从头列', async () => {
  const lib = library(70);
  const p = await openDocs(lib);
  await p.button('加载更多').fire('click');
  await p.settle();
  const refresh = async () => { await p.$('refresh').fire('click'); await p.settle(); };
  await refresh();
  assert.deepEqual(listed(p), down(70, 21), '没变');
  lib.ids = [72, 71, ...lib.ids];
  await refresh();
  assert.deepEqual(listed(p), down(72, 21), '新记了两条');
  lib.ids = lib.ids.filter((i) => i !== 71);
  await refresh();
  assert.deepEqual(listed(p), [72, ...down(70, 21)], '删了上面的一条');
  assert.ok(p.button('加载更多 (20)'));
  lib.ids = lib.ids.filter((i) => i !== 30);
  await refresh();
  assert.equal(listed(p).length, 20, '删的是下面的，不留着已经没有的');
  assert.ok(!listed(p).includes(30));
});

test('手机页面：往下翻的时候列表刚好刷新，不会乱', async () => {
  const lib = library(70);
  const p = await openDocs(lib);
  p.page.hold = true;
  p.button('加载更多').fire('click');
  await p.settle();
  p.$('refresh').fire('click');
  await p.settle();
  assert.equal(p.held.length, 2);
  p.held[1]();
  await p.settle();
  p.held[0]();
  await p.settle();
  assert.deepEqual(listed(p), down(70, 51));
  assert.ok(p.button('加载更多 (50)'));
});
