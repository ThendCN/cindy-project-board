'use strict';
// 0.22.0：资料库里收集的资料可以筛选。
// 真实的 main-view.js 跑在最小的 DOM 替身上，电子脑用一个只回固定资料的替身。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const SRC = ['main-view-i18n.js', 'main-view.js'].map((f) => fs.readFileSync(path.join(PLUGIN, f), 'utf8')).join('\n');

class El {
  constructor(tag = 'div') { Object.assign(this, { tagName: tag.toUpperCase(), kids: [], on: {}, dataset: {}, style: { setProperty() {} }, attrs: {}, className: '', value: '', hidden: false }); }
  get classList() { return { add() {}, remove() {}, toggle() {}, contains: () => false }; }
  get textContent() { return this.kids.map((k) => (k instanceof El ? k.textContent : String(k))).join(''); }
  set textContent(v) { this.kids = [String(v)]; }
  set innerHTML(v) { this.kids = [String(v).replace(/<[^>]+>/g, '')]; }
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

const note = (id, at, text) => ({ id, at, text });
const NOTES = [
  note('n1', '2026-12-20 09:00', '巡检反馈：电池 Battery 续航偏短'),
  note('n2', '2026-12-18 10:00', '展会联系人整理'),
  note('n3', '2026-12-15 11:00', '外壳配色参考'),
  ...Array.from({ length: 7 }, (_, i) => note(`m${i}`, `2026-12-0${i + 1} 08:00`, `随手记 ${i}`)),
  note('n4', '2026-11-02 08:00', '供应商报价\n\n电池每块 12 元'),
];

async function open({ notes = NOTES, label = '示例', suggest = [], hidden = 0 } = {}) {
  const ids = new Map();
  const $ = (id) => { if (!ids.has(id)) ids.set(id, new El()); return ids.get(id); };
  const document = Object.assign(new El('document'), { getElementById: $, createElement: (tag) => new El(tag), querySelector: () => new El(), body: new El('body'), documentElement: new El('html'), scrollingElement: { scrollTop: 0 }, activeElement: null });
  const none = { state: 'none' };
  const state = { notes };
  const projects = [{ id: '/p/a', label }, { id: '/p/b', label: '另一个' }];
  const replies = {
    projects: () => projects,
    layout: () => ({ groups: [], of: {}, archived: {} }),
    snapshot: () => ({ todos: [], notes: state.notes, knowledge: [], docs: {}, paths: { readme: 'README.md', agents: 'AGENTS.md', claude: 'CLAUDE.md', knowledge: '.cindy/project-knowledge' }, candidates: [], suggestions: [], ports: [], rules: { verify: none, security: none, drafts: [] }, git: null, hidden: { todos: 0, notes: hidden } }),
    tasks: () => [],
    todoLinks: () => ({}),
    timeline: () => ({ since: 0, until: 0, git: null, items: [] }),
    inboxSuggest: () => ({ suggestions: suggest }),
    addNote: ({ text }) => { state.notes = [note('new', '2026-12-28 10:00', text), ...state.notes]; return { ok: true }; },
  };
  let page;
  class Channel {
    constructor() { page = this; }
    postMessage({ reqId, op, args }) {
      const data = replies[op]?.(args) ?? {};
      setImmediate(() => page.onmessage({ data: { type: 'res', reqId, ok: true, data: structuredClone(data) } }));
    }
  }
  const fetch = async () => ({ ok: true, json: async () => ({ context: { locale: 'zh-CN' } }) });
  const api = new Function('document', 'window', 'BroadcastChannel', 'fetch', 'localStorage', 'setInterval', 'setTimeout', 'Option',
    `${SRC}\n;return { switchTo, load };`)(
    document, new El('window'), Channel, fetch, { getItem: () => '/p/a', setItem() {}, removeItem() {} }, () => 0, (fn, ms) => setTimeout(fn, ms).unref(), El);
  for (let i = 0; i < 300 && !$('note-body').kids.length; i++) await new Promise((r) => setTimeout(r, 5));
  const body = $('note-body');
  return {
    $, api, body,
    shown: () => body.all().filter((x) => x.dataset.note).map((x) => x.dataset.note),
    fold: () => body.all().find((x) => x.tagName === 'DETAILS'),
    filter: (q, extra) => { $('note-filter').value = q; return $('note-filter').fire('input', extra); },
    find: (text) => body.all().find((x) => x.tagName === 'BUTTON' && x.textContent === text),
  };
}

test('筛选资料：多个词都要对上，不分大小写，也认日期；对上的直接列出，不再折叠', async () => {
  const p = await open();
  assert.equal(p.$('note-filter-bar').hidden, false);
  assert.ok(p.fold(), '不筛选时较早的照旧折叠');
  assert.equal(p.$('note-filter-count').textContent, '');

  await p.filter('电池');
  assert.deepEqual(p.shown(), ['n1', 'n4'], '折叠起来的旧资料也能找到');
  assert.equal(p.fold(), undefined);
  assert.equal(p.$('note-filter-count').textContent, `2 / ${NOTES.length}`);
  await p.filter('  battery 巡检 ');
  assert.deepEqual(p.shown(), ['n1']);
  await p.filter('2026-11');
  assert.deepEqual(p.shown(), ['n4']);
});

test('筛选资料：没有对上时说明，并能一键清除；还有没显示的旧资料时照旧提醒', async () => {
  const p = await open({ hidden: 5 });
  await p.filter('不存在的词');
  assert.deepEqual(p.shown(), []);
  assert.match(p.body.textContent, /没有符合「不存在的词」的资料/);
  assert.match(p.body.textContent, /还有 5 条较早的资料没显示/);
  await p.find('清除筛选').fire('click');
  assert.equal(p.$('note-filter').value, '');
  assert.equal(p.shown().length, NOTES.length);
  assert.ok(p.fold());
});

test('筛选资料：拼音没选定时不筛；自动刷新后保留；新加资料、切换项目后清空', async () => {
  const p = await open();
  await p.filter('dianchi', { isComposing: true });
  assert.equal(p.shown().length, NOTES.length);
  p.$('note-filter').value = '电池';
  await p.$('note-filter').fire('compositionend');
  assert.deepEqual(p.shown(), ['n1', 'n4']);
  await p.api.load();
  assert.deepEqual(p.shown(), ['n1', 'n4'], '定时刷新不丢筛选');

  p.$('note-new').value = '新的一条';
  await p.$('note-add').fire('submit');
  assert.equal(p.$('note-filter').value, '');
  assert.equal(p.shown()[0], 'new', '新加的看得见');

  await p.filter('电池');
  await p.api.switchTo('/p/b');
  assert.equal(p.$('note-filter').value, '');
  assert.equal(p.shown().length, NOTES.length + 1);
});

test('资料少时不显示筛选框', async () => {
  const p = await open({ notes: NOTES.slice(0, 10) });
  assert.equal(p.$('note-filter-bar').hidden, true);
});

test('收集箱：只有资料、没有待办时也能「一起移」；筛选时不带上没显示的资料', async () => {
  const project = { id: '/p/b', label: '另一个' };
  const suggest = [{ key: 'n:n1', project, why: ['电池'] }, { key: 'n:n2', project, why: ['展会'] }];
  const p = await open({ label: '收集箱', suggest });
  const bar = () => p.$('inbox-bar');
  for (let i = 0; i < 100 && !bar().textContent; i++) await new Promise((r) => setTimeout(r, 5));
  assert.match(bar().textContent, /2/);
  await p.filter('展会');
  assert.match(bar().textContent, /1/);
  assert.doesNotMatch(bar().textContent, /2/);
  await p.filter('');
  assert.match(bar().textContent, /2/);
});
