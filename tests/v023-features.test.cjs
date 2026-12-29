'use strict';
// 0.23.0：收集的资料可以直接修改。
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
  note('n1', '2026-12-20 09:00', '电池续航偏段'),
  note('n2', '2026-12-18 10:00', '展会联系人整理'),
];

async function open({ notes = NOTES } = {}) {
  const ids = new Map();
  const $ = (id) => { if (!ids.has(id)) ids.set(id, new El()); return ids.get(id); };
  const document = Object.assign(new El('document'), { getElementById: $, createElement: (tag) => new El(tag), querySelector: () => new El(), body: new El('body'), documentElement: new El('html'), scrollingElement: { scrollTop: 0 }, activeElement: null });
  const none = { state: 'none' };
  const state = { notes, edits: [] };
  const projects = [{ id: '/p/a', label: '示例' }, { id: '/p/b', label: '另一个' }];
  const replies = {
    projects: () => projects,
    layout: () => ({ groups: [], of: {}, archived: {} }),
    snapshot: () => ({ todos: [], notes: state.notes, knowledge: [], docs: {}, paths: { readme: 'README.md', agents: 'AGENTS.md', claude: 'CLAUDE.md', knowledge: '.cindy/project-knowledge' }, candidates: [], suggestions: [], ports: [], rules: { verify: none, security: none, drafts: [] }, git: null, hidden: { todos: 0, notes: 0 } }),
    tasks: () => [],
    todoLinks: () => ({}),
    timeline: () => ({ since: 0, until: 0, git: null, items: [] }),
    editNote: (args) => {
      state.edits.push(args);
      const at = state.notes.findIndex((n) => n.id === args.id);
      if (at < 0) return { ok: false, code: 'CHANGED', text: null };
      if (state.notes[at].text !== args.expected) return { ok: false, code: 'CHANGED', text: state.notes[at].text };
      state.notes = state.notes.map((n, i) => (i === at ? { ...n, text: args.text } : n));
      return { ok: true };
    },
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
  $('viewer').showModal = () => { $('viewer').open = true; };
  $('viewer').close = () => { $('viewer').open = false; };
  const button = (box, text) => box.all().find((x) => x.tagName === 'BUTTON' && x.textContent === text);
  const row = (id) => $('note-body').all().find((x) => x.dataset.note === id);
  return {
    $, state, row,
    edit: async (id) => { await button(row(id), '编辑').fire('click'); return $('viewer-body').kids[0]; },
    press: (text) => button($('viewer-actions'), text).fire('click'),
    save: () => button($('viewer-actions'), '保存'),
  };
}

test('改一条资料：编辑框里是原文，保存后列表换成新的，时间不变', async () => {
  const p = await open();
  const area = await p.edit('n1');
  assert.equal(p.$('viewer').open, true);
  assert.equal(area.value, '电池续航偏段');
  area.value = '电池续航偏短';
  await p.press('保存');
  assert.deepEqual(p.state.edits, [{ dir: '/p/a', id: 'n1', text: '电池续航偏短', expected: '电池续航偏段' }]);
  assert.equal(p.$('viewer').open, false);
  assert.match(p.row('n1').textContent, /2026-12-20 09:00.*电池续航偏短/);
  assert.match(p.row('n2').textContent, /展会联系人整理/);
});

test('改资料：清空时不能保存；取消不写；没改动直接关上', async () => {
  const p = await open();
  const area = await p.edit('n1');
  area.value = '  ';
  await area.fire('input');
  assert.equal(p.save().disabled, true);
  await p.press('取消');
  assert.equal(p.$('viewer').open, false);
  await p.edit('n1');
  await p.press('保存');
  assert.equal(p.$('viewer').open, false);
  assert.equal(p.state.edits.length, 0);
});

test('改资料时别处刚改过：不覆盖，写的内容留着；再存一次才覆盖', async () => {
  const p = await open();
  const area = await p.edit('n1');
  p.state.notes = [note('n1', '2026-12-20 09:00', '别处改的'), NOTES[1]];
  area.value = '我改的';
  await p.press('保存');
  assert.equal(p.$('viewer').open, true);
  assert.equal(area.value, '我改的');
  assert.match(p.$('toast').textContent, /别处/);
  assert.equal(p.state.notes[0].text, '别处改的');
  await p.press('保存');
  assert.equal(p.state.notes[0].text, '我改的');
  assert.equal(p.$('viewer').open, false);
});

test('改资料时它已被删掉：说明情况，写的内容还留在编辑框里', async () => {
  const p = await open();
  const area = await p.edit('n1');
  p.state.notes = [NOTES[1]];
  area.value = '我改的';
  await p.press('保存');
  assert.equal(p.$('viewer').open, true);
  assert.equal(area.value, '我改的');
  assert.match(p.$('toast').textContent, /删除/);
});
