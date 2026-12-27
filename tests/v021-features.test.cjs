'use strict';
// 0.21.0：项目待办列表可以筛选，多选时可以把筛出来的一次全选。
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

const todo = (line, text, extra = {}) => ({ line, text, title: text, done: false, group: null, parent: null, due: null, priority: null, repeat: null, waiting: null, ...extra });
const LIST = [
  todo(0, '写发布说明', { group: '发布' }),
  todo(1, '修登录页 Bug', { group: '网页' }),
  todo(2, '补登录测试', { group: '网页', parent: 1 }),
  todo(3, '换图标', { group: '网页', parent: 1 }),
  todo(4, '登录页改文案 📅 2026-12-30', { group: '网页', title: '登录页改文案', due: '2026-12-30' }),
  todo(5, '等设计稿 ⏸ 等小王（2026-12-20 起）', { title: '等设计稿', waiting: { who: '小王', since: '2026-12-20' } }),
  todo(6, '旧的登录需求', { done: true }),
  ...Array.from({ length: 6 }, (_, i) => todo(7 + i, `杂事 ${i}`)),
];

async function open({ todos = LIST, label = '示例', suggest = [] } = {}) {
  const ids = new Map();
  const $ = (id) => { if (!ids.has(id)) ids.set(id, new El()); return ids.get(id); };
  const document = Object.assign(new El('document'), { getElementById: $, createElement: (tag) => new El(tag), querySelector: () => new El(), body: new El('body'), documentElement: new El('html'), scrollingElement: { scrollTop: 0 }, activeElement: null });
  const none = { state: 'none' };
  const state = { todos };
  const calls = [];
  const projects = [{ id: '/p/a', label }, { id: '/p/b', label: '另一个' }];
  const replies = {
    projects: () => projects,
    layout: () => ({ groups: [], of: {}, archived: {} }),
    snapshot: () => ({ todos: state.todos, notes: [], knowledge: [], docs: {}, paths: { readme: 'README.md', agents: 'AGENTS.md', claude: 'CLAUDE.md', knowledge: '.cindy/project-knowledge' }, candidates: [], suggestions: [], ports: [], rules: { verify: none, security: none, drafts: [] }, git: null, hidden: { todos: 0, notes: 0 } }),
    tasks: () => [],
    todoLinks: () => ({}),
    timeline: () => ({ since: 0, until: 0, git: null, items: [] }),
    inboxSuggest: () => ({ suggestions: suggest }),
    batchTodos: ({ items }) => ({ changed: items.length, spawned: 0, failed: [], deleted: [] }),
    addTodo: ({ text }) => { state.todos = [todo(99, text), ...state.todos]; return { ok: true }; },
  };
  let page;
  class Channel {
    constructor() { page = this; }
    postMessage({ reqId, op, args }) {
      calls.push([op, args]);
      const data = replies[op]?.(args) ?? {};
      setImmediate(() => page.onmessage({ data: { type: 'res', reqId, ok: true, data: structuredClone(data) } }));
    }
  }
  const fetch = async () => ({ ok: true, json: async () => ({ context: { locale: 'zh-CN' } }) });
  const api = new Function('document', 'window', 'BroadcastChannel', 'fetch', 'localStorage', 'setInterval', 'setTimeout', 'Option',
    `${SRC}\n;return { switchTo, renderTodos, renderInboxBar, selected: () => selectedTodos().map((t) => t.line) };`)(
    document, new El('window'), Channel, fetch, { getItem: () => '/p/a', setItem() {}, removeItem() {} }, () => 0, (fn, ms) => setTimeout(fn, ms).unref(), El);
  for (let i = 0; i < 300 && !$('todo-body').kids.length; i++) await new Promise((r) => setTimeout(r, 5));
  const rows = () => $('todo-body').all().filter((x) => x.dataset.todo);
  return {
    $, api, calls,
    shown: () => rows().map((x) => x.dataset.todo),
    row: (text) => rows().find((x) => x.dataset.todo === text),
    filter: (q, extra) => { $('todo-filter').value = q; return $('todo-filter').fire('input', extra); },
    find: (label) => $('todo-body').all().find((x) => x.tagName === 'BUTTON' && x.textContent === label),
  };
}

test('筛选：多个词都要对上，不分大小写，也认分组名；只剩子待办对上时带着父项显示', async () => {
  const p = await open();
  assert.equal(p.shown().length, LIST.length);
  assert.equal(p.$('todo-filter-bar').hidden, false);

  await p.filter('登录 bug');
  assert.deepEqual(p.shown(), ['修登录页 Bug', '补登录测试', '换图标'], '父项对上时子待办都带着');
  await p.filter('补登录');
  assert.deepEqual(p.shown(), ['修登录页 Bug', '补登录测试'], '没对上的兄弟项不显示');
  assert.match(p.row('修登录页 Bug').className, /\bctx\b/, '只是带出来的父项淡一点');
  assert.doesNotMatch(p.row('补登录测试').className, /\bctx\b/);
  await p.filter('发布');
  assert.deepEqual(p.shown(), ['写发布说明']);
  await p.filter('小王');
  assert.deepEqual(p.shown(), ['等设计稿 ⏸ 等小王（2026-12-20 起）'], '在等谁也能筛');
});

test('筛选：已完成的对上了就展开列出；条数写明；没有对上时能一键清除', async () => {
  const p = await open();
  await p.filter('登录');
  assert.ok(p.shown().includes('旧的登录需求'));
  assert.equal(p.$('todo-body').all().find((x) => x.tagName === 'DETAILS').open, true);
  assert.equal(p.$('todo-filter-count').textContent, '3 / 12', '未完成里对上的 / 全部未完成');

  await p.filter('不存在的词');
  assert.deepEqual(p.shown(), []);
  assert.match(p.$('todo-body').textContent, /没有符合「不存在的词」的待办/);
  await p.find('清除筛选').fire('click');
  assert.equal(p.$('todo-filter').value, '');
  assert.equal(p.shown().length, LIST.length);
  assert.equal(p.$('todo-filter-count').textContent, '');
});

test('筛选：拼音还没选定时不筛，选定后再筛；切换项目、新加待办后清空', async () => {
  const p = await open();
  await p.filter('deng', { isComposing: true });
  assert.equal(p.shown().length, LIST.length);
  p.$('todo-filter').value = '登录';
  await p.$('todo-filter').fire('compositionend');
  assert.equal(p.shown().length, 5);

  p.$('todo-new').value = '新的一条';
  await p.$('todo-add').fire('submit');
  assert.equal(p.$('todo-filter').value, '');
  assert.ok(p.shown().includes('新的一条'), '新加的看得见');

  await p.filter('登录');
  await p.api.switchTo('/p/b');
  assert.equal(p.$('todo-filter').value, '');
  assert.equal(p.shown().length, LIST.length + 1);
});

test('待办少时不显示筛选框，进入多选才有全选', async () => {
  const p = await open({ todos: LIST.slice(0, 5) });
  assert.equal(p.$('todo-filter-bar').hidden, true);
  await p.$('todo-select').fire('click');
  assert.equal(p.$('todo-filter-bar').hidden, false);
  assert.equal(p.$('todo-all').hidden, false);
  await p.$('todo-select').fire('click');
  assert.equal(p.$('todo-filter-bar').hidden, true);
  assert.equal(p.$('todo-all').hidden, true);
});

test('全选：只选对上的未完成待办，不选带出来的父项；换个词接着选，会说明有几条没显示', async () => {
  const p = await open();
  await p.$('todo-select').fire('click');
  await p.filter('补登录');
  assert.equal(p.$('todo-all').textContent, '全选 1 条');
  await p.$('todo-all').fire('click');
  assert.deepEqual(p.api.selected(), [2], '父项「修登录页 Bug」没有被选上');
  assert.equal(p.$('todo-all').textContent, '全不选');
  assert.equal(p.$('todo-select-off').hidden, true);

  await p.filter('杂事');
  await p.$('todo-all').fire('click');
  assert.deepEqual(p.api.selected(), [2, 7, 8, 9, 10, 11, 12]);
  assert.equal(p.$('todo-select-off').hidden, false);
  assert.match(p.$('todo-select-off').textContent, /1 条/);

  await p.$('todo-all').fire('click');
  assert.deepEqual(p.api.selected(), [2], '全不选只去掉显示着的');
  await p.filter('');
  await p.$('todo-all').fire('click');
  assert.equal(p.api.selected().length, 12, '不筛选时选全部未完成');
});

test('全选后批量处理：交给后台的正是选中的那几条', async () => {
  const p = await open();
  await p.$('todo-select').fire('click');
  await p.filter('杂事');
  await p.$('todo-all').fire('click');
  await p.$('todo-select-acts').all().find((x) => x.textContent === '勾完成').fire('click');
  const [, args] = p.calls.find(([op]) => op === 'batchTodos');
  assert.deepEqual(args.items.map((t) => t.line), [7, 8, 9, 10, 11, 12]);
  assert.deepEqual(args.change, { done: true });
});

test('收集箱：筛选时「一起移」不带上没显示的待办', async () => {
  const project = { id: '/p/b', label: '另一个' };
  const suggest = [{ key: 't:写发布说明', project, why: ['发布'] }, { key: 't:杂事 0', project, why: ['杂事'] }];
  const p = await open({ label: '收集箱', suggest });
  const bar = () => p.$('inbox-bar');
  for (let i = 0; i < 100 && bar().hidden !== false; i++) await new Promise((r) => setTimeout(r, 5));
  assert.match(bar().textContent, /2/);
  await p.filter('发布');
  assert.match(bar().textContent, /1/);
  assert.doesNotMatch(bar().textContent, /2/);
});

test('全选不带上看不见的：已完成父项下没做完的子待办，多选时不显示，也不选', async () => {
  const p = await open({ todos: [todo(0, '没做完的'), todo(1, '做完的父项', { done: true }), todo(2, '漏掉的子待办', { parent: 1 })] });
  await p.$('todo-select').fire('click');
  assert.deepEqual(p.shown(), ['没做完的']);
  assert.equal(p.$('todo-all').textContent, '全选 1 条');
  await p.$('todo-all').fire('click');
  assert.deepEqual(p.api.selected(), [0]);
});
