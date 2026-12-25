'use strict';
// 0.17.0：「今天」页挑待办、多选批量处理、删除的待办留底 30 天并能恢复。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const STATE = require('./temp-state-dir.cjs');

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const KEPT = path.join(STATE, 'deleted-todos');
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'ghost.json'), 'utf8'));
const mainSource = fs.readFileSync(path.join(PLUGIN, 'main.js'), 'utf8');
const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const shift = (n) => { const d = new Date(); return day(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)); };
const today = shift(0);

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-017-'));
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

const TODOS = '.cindy/todos.md';
const read = (p) => fs.readFileSync(path.join(p.id, TODOS), 'utf8');
const touch = (p, days) => { const at = new Date(Date.now() - days * 86400000); fs.utimesSync(path.join(p.id, TODOS), at, at); };
const git = (p, args, env = {}) => execFileSync('git', ['-C', p.id, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { env: { ...process.env, ...env }, stdio: 'pipe' });
const commit = (p, days) => {
  const at = new Date(Date.now() - days * 86400000).toISOString();
  git(p, ['add', '.']);
  git(p, ['commit', '-qm', 'x'], { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
};

const D = 'project-board';
const M = 'project-board-mobile';
const write = (p, text) => fs.writeFileSync(path.join(p.id, TODOS), text);
const keptIds = () => (fs.existsSync(KEPT) ? fs.readdirSync(KEPT).map((n) => n.slice(0, -5)).sort() : []);
const clearKept = () => fs.rmSync(KEPT, { recursive: true, force: true });
const ok = (res) => { assert.equal(res.ok, true, JSON.stringify(res)); return res.data; };
/** 按标题取出当前的 {dir, line, text}，当成用户在界面上选中的条目。 */
const pick = (p, ...titles) => titles.map((title) => {
  const lines = read(p).split(/\r?\n/);
  const line = lines.findIndex((l) => l.includes(title));
  return { dir: p.id, line, text: lines[line].replace(/^\s*- \[[ x]\] /, '') };
});
const batch = async (h, items, change, channel = D) => ok(await h.op(channel, channel === M ? 'mBatchTodos' : 'batchTodos', { items, change }));

// ---------- 1. 挑几条今天做 ----------
test('挑选：先看重要程度，再看项目动静，同一个项目先最多 2 条；没标的排在「低」前面', () => {
  const { api } = boot({ projects: [] });
  const proj = (id, at, ...rows) => ({ project: { id, label: id }, at, todos: rows.map(([text, priority = null], line) => ({ line, text, title: text, priority })) });
  const groups = [
    proj('旧', 10, ['旧-高', 'high'], ['旧-1']),
    proj('新', 90, ['新-低', 'low'], ['新-1'], ['新-2'], ['新-3'], ['新-中', 'medium']),
    proj('中', 50, ['中-1'], ['中-2'], ['中-3']),
  ];
  const first = api.pickBatch(groups);
  assert.deepEqual(first.items.map((t) => t.text), ['旧-高', '新-中', '新-1', '中-1', '中-2']);
  assert.equal(first.total, 10);
  // 换一批：跳过看过的；全看过了从头来
  const seen = first.items.map((t) => t.key);
  const second = api.pickBatch(groups, seen);
  assert.deepEqual(second.items.map((t) => t.text), ['新-2', '新-3', '中-3', '旧-1', '新-低']);
  assert.equal(second.restarted, false);
  const third = api.pickBatch(groups, [...seen, ...second.items.map((t) => t.key)]);
  assert.equal(third.restarted, true);
  assert.deepEqual(third.items, first.items);
  // 只有一个项目有待办时凑满 5 条；一条都没有时是空的
  assert.equal(api.pickBatch([proj('独', 1, ['a'], ['b'], ['c'], ['d'], ['e'], ['f'])]).items.length, 5);
  assert.deepEqual(api.pickBatch([]), { items: [], total: 0, restarted: false });
});

test('挑选：只列没归档项目里没完成、没日期的顶层待办；只读不写；手机结果相同', async () => {
  const a = makeProject('甲', { [TODOS]: '- [ ] 甲1\n  - [ ] 子项\n- [x] 做完了\n- [ ] 有日期 📅 2030-01-01\n- [ ] 甲2 🔼\n' });
  const b = makeProject('乙', { [TODOS]: '- [ ] 乙1\n' });
  const c = makeProject('归档的', { [TODOS]: '- [ ] 丙1 ⏫\n' });
  const d = makeProject('空的');
  const at = new Date(Date.now() - 5 * 86400000);
  fs.utimesSync(path.join(a.id, TODOS), at, at);
  const h = boot({ projects: [a, b, c, d], kv: { layout: { archived: { [c.id]: true } } } });
  const before = [a, b, c].map(read);
  const res = ok(await h.op(D, 'pickTodos'));
  assert.deepEqual(res.items.map((t) => [t.project.label, t.title, t.priority]), [['甲', '甲2', 'medium'], ['乙', '乙1', null], ['甲', '甲1', null]]);
  assert.deepEqual(ok(await h.op(M, 'mPickTodos', { seen: [] })), res);
  assert.deepEqual([a, b, c].map(read), before, '列出来不改文件');
  // 「今天做」沿用现有的改日期
  const [t] = res.items;
  ok(await h.op(M, 'mSetDue', { dir: t.project.id, line: t.line, text: t.text, due: today }));
  assert.match(read(a), new RegExp(`- \\[ \\] 甲2 🔼 📅 ${today}`));
  assert.equal(ok(await h.op(D, 'pickTodos')).total, 2);
});

test('挑选：项目动静取任务、提交、文件里最近的一个；读不到的项目跳过', async () => {
  const old = new Date(Date.now() - 9 * 86400000);
  const [quiet, busy] = ['静', '动'].map((label) => {
    const p = makeProject(label, { [TODOS]: `- [ ] ${label}1\n` });
    fs.utimesSync(path.join(p.id, TODOS), old, old);
    return p;
  });
  const bad = makeProject('坏');
  fs.mkdirSync(path.join(bad.id, TODOS), { recursive: true });
  const h = boot({ projects: [quiet, busy, bad] });
  busy.tasks = [{ id: 't', title: 'x', status: 'idle', archived: false, lastActivityAt: Date.now() }];
  assert.deepEqual(ok(await h.op(D, 'pickTodos')).items.map((t) => t.title), ['动1', '静1']);
  busy.tasks = [];
  git(quiet, ['init', '-q']);
  commit(quiet, 1);
  assert.deepEqual(ok(await h.op(D, 'pickTodos')).items.map((t) => t.title), ['静1', '动1']);
});

test('后台刷新和「今天」页的数据都不去挑待办', async () => {
  const p = makeProject('看板', { [TODOS]: '- [ ] 甲\n' });
  const h = boot({ projects: [p] });
  await h.api.refreshDue();
  await h.api.collectSnapshot();
  ok(await h.op(D, 'todayData'));
  assert.ok(h.methods.length > 0);
  assert.ok(!h.methods.includes('project/pickable'));
  // 页面：只有打开「今天」和「换一批」会调用
  const desktop = fs.readFileSync(path.join(PLUGIN, 'main-view.js'), 'utf8');
  const mobile = fs.readFileSync(path.join(PLUGIN, 'mobile/main-view.html'), 'utf8');
  const body = (src, name) => new RegExp(`(async )?function ${name}\\([\\s\\S]*?\\n}`).exec(src)[0];
  assert.ok(!/loadPicks/.test(body(desktop, 'loadToday')));
  assert.ok(!/loadPicks/.test(body(mobile, 'loadCurrent') + body(mobile, 'scheduleRefresh')));
});

// ---------- 2. 批量处理 ----------
test('批量定日期、标重要程度：跨项目，只动选中的行，CRLF 和子待办原样', async () => {
  const a = makeProject('甲', { [TODOS]: '# 标题\r\n\r\n- [ ] 一\r\n  - [ ] 子\r\n- [ ] 二 📅 2026-01-01\r\n- [ ] 三\r\n' });
  const b = makeProject('乙', { [TODOS]: '- [ ] 四 ⏫\n- [ ] 五' });
  const h = boot({ projects: [a, b] });
  const res = await batch(h, [...pick(a, '一', '二'), ...pick(b, '四')], { due: '2030-02-03' });
  assert.deepEqual(res, { changed: 3, spawned: 0, failed: [], deleted: [] });
  assert.equal(read(a), '# 标题\r\n\r\n- [ ] 一 📅 2030-02-03\r\n  - [ ] 子\r\n- [ ] 二 📅 2030-02-03\r\n- [ ] 三\r\n');
  assert.equal(read(b), '- [ ] 四 ⏫ 📅 2030-02-03\n- [ ] 五');
  await batch(h, pick(b, '四', '五'), { priority: 'low' }, M);
  assert.equal(read(b), '- [ ] 四 📅 2030-02-03 🔽\n- [ ] 五 🔽');
  await batch(h, pick(b, '四', '五'), { priority: null });
  assert.equal(read(b), '- [ ] 四 📅 2030-02-03\n- [ ] 五');
});

test('批量勾完成：重复待办各自生成下一期，子待办重置，普通的不生成', async () => {
  const p = makeProject('看板', { [TODOS]: `- [ ] 每天 📅 ${today} 🔁 every day\n  - [x] 步骤 ✅ ${shift(-1)}\n- [ ] 普通\n- [ ] 每周 📅 ${today} 🔁 every week\n- [ ] 不动\n` });
  const h = boot({ projects: [p] });
  const res = await batch(h, pick(p, '每天', '普通', '每周'), { done: true });
  assert.deepEqual([res.changed, res.spawned, res.failed], [3, 2, []]);
  assert.equal(read(p), [
    `- [ ] 每天 📅 ${shift(1)} 🔁 every day`, '  - [ ] 步骤',
    `- [x] 每天 📅 ${today} 🔁 every day ✅ ${today}`, `  - [x] 步骤 ✅ ${shift(-1)}`,
    `- [x] 普通 ✅ ${today}`,
    `- [ ] 每周 📅 ${shift(7)} 🔁 every week`, `- [x] 每周 📅 ${today} 🔁 every week ✅ ${today}`,
    '- [ ] 不动', '',
  ].join('\n'));
});

test('部分条目刚被改过：能改的改，改不了的逐条交回，不碰别的行', async () => {
  const p = makeProject('看板', { [TODOS]: '- [ ] 甲\n- [ ] 乙\n- [ ] 丙\n- [ ] 丁\n' });
  const gone = makeProject('没了的', { [TODOS]: '- [ ] 戊\n' });
  const h = boot({ projects: [p, gone] });
  const items = [...pick(p, '甲', '乙', '丙', '丁'), ...pick(gone, '戊')];
  write(p, '- [ ] 新插的\n- [ ] 甲\n- [ ] 乙改过\n- [x] 丙\n- [ ] 丁\n');
  fs.rmSync(path.join(gone.id, TODOS));
  for (const channel of [D, M]) {
    const res = await batch(h, items, { due: '2030-02-03' }, channel);
    if (channel === D) {
      assert.equal(res.changed, 2);
      assert.deepEqual(res.failed.map((f) => [f.title, f.code]).sort(), [['丙', 'CHANGED'], ['乙', 'CHANGED'], ['戊', 'NODE_FAILED']].sort());
      assert.equal(read(p), '- [ ] 新插的\n- [ ] 甲 📅 2030-02-03\n- [ ] 乙改过\n- [x] 丙\n- [ ] 丁 📅 2030-02-03\n');
    } else {
      assert.equal(res.changed, 0);
      assert.equal(res.failed.length, 5);
    }
  }
  const after = read(p);
  const del = await batch(h, items, { remove: true });
  assert.deepEqual([del.changed, del.failed.length, del.deleted], [0, 5, []]);
  assert.equal(read(p), after);
});

test('文字完全一样的几条：只改选中的那几条，行号对不上又不唯一时不猜', async () => {
  const p = makeProject('看板', { [TODOS]: '- [ ] 同名\n- [ ] 隔开\n- [ ] 同名\n- [ ] 同名\n' });
  const h = boot({ projects: [p] });
  const items = [2, 3].map((line) => ({ dir: p.id, line, text: '同名' }));
  assert.equal((await batch(h, items, { priority: 'high' })).changed, 2);
  assert.equal(read(p), '- [ ] 同名\n- [ ] 隔开\n- [ ] 同名 ⏫\n- [ ] 同名 ⏫\n');
  write(p, '- [ ] 别的\n- [ ] 同名\n- [ ] 同名\n');
  const res = await batch(h, [{ dir: p.id, line: 0, text: '同名' }], { remove: true });
  assert.deepEqual([res.changed, res.failed.length], [0, 1]);
  assert.equal(read(p), '- [ ] 别的\n- [ ] 同名\n- [ ] 同名\n');
});

test('批量：参数不对或项目没登记时什么都不改；关联任务跟着走', async () => {
  const p = makeProject('看板', { [TODOS]: '- [ ] 甲\n- [ ] 乙\n' });
  const h = boot({ projects: [p], kv: { todoLinks: { [p.id]: { 甲: { taskId: 't1', createdAt: 1 }, 乙: { taskId: 't2', createdAt: 1 } } } } });
  const items = pick(p, '甲', '乙');
  for (const change of [{}, { due: null }, { text: 'x' }, { done: false }, { remove: 1 }, { due: today, done: true }]) {
    assert.equal((await h.op(D, 'batchTodos', { items, change })).ok, false, JSON.stringify(change));
  }
  for (const change of [{ due: '2026-02-30' }, { priority: 'urgent' }]) assert.equal((await batch(h, items, change)).changed, 0);
  for (const bad of [[], null, [{ dir: p.id, line: 'a', text: '甲' }]]) assert.equal((await h.op(D, 'batchTodos', { items: bad, change: { due: today } })).ok, false);
  const other = makeProject('没登记', { [TODOS]: '- [ ] 甲\n' });
  assert.equal((await batch(h, pick(other, '甲'), { remove: true })).failed[0].code, 'UNKNOWN_PROJECT');
  assert.equal(read(other) + read(p), '- [ ] 甲\n- [ ] 甲\n- [ ] 乙\n');

  await batch(h, items, { due: '2030-02-03' });
  assert.deepEqual(Object.entries(h.store.kv.todoLinks[p.id]).map(([k, v]) => [k, v.taskId]).sort(), [['甲 📅 2030-02-03', 't1'], ['乙 📅 2030-02-03', 't2']].sort());
  await batch(h, pick(p, '甲'), { done: true });
  assert.deepEqual(Object.values(h.store.kv.todoLinks[p.id]).map((v) => v.taskId), ['t2']);
});

// ---------- 3. 删除留底和恢复 ----------
test('批量删除后撤销：分组、先后、子待办、CRLF 都和原来一样', async () => {
  clearKept();
  const content = '# 待办\r\n\r\n- [ ] 零\r\n\r\n## 一组\r\n- [ ] 甲 ⏫\r\n  - [ ] 甲子\r\n    - [x] 甲孙 ✅ 2026-12-01\r\n- [ ] 乙\r\n- [ ] 丙\r\n\r\n## 二组\r\n- [ ] 丁\r\n';
  const p = makeProject('看板', { [TODOS]: content });
  const q = makeProject('另一个', { [TODOS]: '- [ ] 戊\n- [ ] 己\n' });
  const h = boot({ projects: [p, q] });
  // 父项和它的子待办都选中：跟着父项一起删，只留一份底
  const res = await batch(h, [...pick(p, '零', '甲 ⏫', '甲子', '丙', '丁'), ...pick(q, '戊')], { remove: true });
  assert.deepEqual([res.changed, res.failed], [6, []]);
  assert.equal(read(p), '# 待办\r\n\r\n## 一组\r\n- [ ] 乙\r\n\r\n## 二组\r\n');
  assert.equal(res.deleted.flatMap((x) => x.ids).length, 5);
  const back = ok(await h.op(D, 'restoreTodos', { groups: res.deleted }));
  assert.deepEqual(back, { restored: 5, top: 0, failed: 0 });
  const rows = (text) => text.split('\r\n').filter(Boolean);
  assert.deepEqual(rows(read(p)), rows(content));
  assert.ok(!/[^\r]\n/.test(read(p)));
  assert.equal(read(q), '- [ ] 戊\n- [ ] 己\n');
  assert.deepEqual(keptIds(), [], '恢复后不再留底');
  // 再恢复一次不会多出一份
  assert.equal(ok(await h.op(D, 'restoreTodos', { groups: res.deleted })).failed, 5);
  assert.deepEqual(rows(read(p)), rows(content));
});

test('单条删除、清理页（手机）删除、AI 的 remove_item 都留底；remove_item 的返回不变', async () => {
  clearKept();
  const p = makeProject('看板', { [TODOS]: '## 组\n- [ ] 甲\n  - [ ] 甲子\n- [ ] 乙\n- [ ] 丙\n' });
  const h = boot({ projects: [p] });
  const [a] = pick(p, '甲');
  assert.match(ok(await h.op(D, 'updateTodo', { ...a, change: { remove: true } })).deletedId, /^\d{13}-[0-9a-f]{8}$/);
  assert.match(ok(await h.op(M, 'mRemoveTodo', pick(p, '乙')[0])).deletedId, /^\d{13}-[0-9a-f]{8}$/);
  const [c] = pick(p, '丙');
  const tool = await h.tool('remove_item', { project: p.id, item: { kind: 'todo', line: c.line, text: c.text } });
  assert.deepEqual([tool.ok, tool.result], [true, { project: p.id, removed: true }]);
  assert.equal(read(p), '## 组\n');

  const list = ok(await h.op(D, 'deletedTodos')).items;
  assert.deepEqual(list.map((t) => [t.title, t.group, t.children, t.left, t.label]).sort(), [['甲', '组', 1, 30, '看板'], ['乙', '组', 0, 30, '看板'], ['丙', '组', 0, 30, '看板']].sort());
  assert.equal(ok(await h.op(M, 'mRestoreTodos', { groups: [{ dir: p.id, ids: list.map((t) => t.id) }] })).restored, 3);
  assert.equal(read(p).trim(), '## 组\n\n- [ ] 甲\n  - [ ] 甲子\n- [ ] 乙\n- [ ] 丙');
});

test('恢复：分组没了放到最上面；父待办没了按原分组放；文件被改过、被删了也能放回', async () => {
  const p = makeProject('看板', { [TODOS]: '# 待办\n\n- [ ] 头\n\n## 甲组\n- [ ] 一\n  - [ ] 子一\n  - [ ] 子二\n- [ ] 二\n' });
  const h = boot({ projects: [p] });
  const remove = async (title) => ok(await h.op(D, 'updateTodo', { ...pick(p, title)[0], change: { remove: true } })).deletedId;
  const restore = async (...ids) => ok(await h.op(D, 'restoreTodos', { groups: [{ dir: p.id, ids }] }));

  // 子待办删了再恢复，回到父待办下面
  let id = await remove('子二');
  write(p, read(p).replace('- [ ] 一\n', '- [ ] 一 📅 2030-01-01\n').replace('- [ ] 二\n', '- [ ] 二\n- [ ] 新的\n'));
  assert.deepEqual(await restore(id), { restored: 1, top: 0, failed: 0 });
  assert.match(read(p), /- \[ \] 一 📅 2030-01-01\n  - \[ \] 子一\n  - \[ \] 子二\n- \[ \] 二\n- \[ \] 新的\n/);

  // 前一条还在就跟在它后面
  write(p, '## 甲组\n- [ ] 一\n- [ ] 二\n- [ ] 三\n');
  id = await remove('二');
  write(p, '## 别的\n- [ ] 一\n\n## 甲组\n- [ ] 零\n- [ ] 一\n- [ ] 三\n');
  await restore(id);
  assert.equal(read(p), '## 别的\n- [ ] 一\n\n## 甲组\n- [ ] 零\n- [ ] 一\n- [ ] 二\n- [ ] 三\n');

  // 分组没了
  write(p, '# 待办\n\n- [ ] 头\n\n## 甲组\n- [ ] 一\n  - [ ] 子一\n- [ ] 二\n');
  id = await remove('一');
  write(p, '# 待办\n\n- [ ] 头\n\n## 乙组\n- [ ] 三\n');
  assert.deepEqual(await restore(id), { restored: 1, top: 1, failed: 0 });
  assert.equal(read(p), '# 待办\n\n- [ ] 一\n  - [ ] 子一\n- [ ] 头\n\n## 乙组\n- [ ] 三\n');

  write(p, '## 甲组\n- [ ] 父\n  - [ ] 孩子\n    - [ ] 孙子\n- [ ] 别的\n');
  id = await remove('孩子');
  write(p, '## 甲组\n- [ ] 别的\n');
  await restore(id);
  assert.equal(read(p), '## 甲组\n- [ ] 别的\n- [ ] 孩子\n  - [ ] 孙子\n');

  id = await remove('别的');
  fs.rmSync(path.join(p.id, TODOS));
  assert.deepEqual(await restore(id), { restored: 1, top: 1, failed: 0 });
  assert.equal(read(p).trim(), '- [ ] 别的');
});

test('满 30 天自动清掉：差一分钟的还在，到期的列不出、恢复不了', async () => {
  clearKept();
  const p = makeProject('看板', { [TODOS]: '- [ ] 甲\n- [ ] 乙\n' });
  const h = boot({ projects: [p] });
  const res = await batch(h, pick(p, '甲', '乙'), { remove: true });
  const [a, b] = res.deleted[0].ids;
  const DAY = 86400000;
  const rename = (id, at) => { const to = `${at}-${id.slice(14)}`; fs.renameSync(path.join(KEPT, `${id}.json`), path.join(KEPT, `${to}.json`)); return to; };
  const old = rename(a, Date.now() - 30 * DAY);
  const fresh = rename(b, Date.now() - 30 * DAY + 60000);
  fs.writeFileSync(path.join(KEPT, '不是留底.txt'), 'x');
  assert.equal(ok(await h.op(D, 'restoreTodos', { groups: [{ dir: p.id, ids: [old] }] })).failed, 1);
  assert.deepEqual((await workerRequest('deleted/purge', {})).result.ids, [fresh]);
  assert.deepEqual(fs.readdirSync(KEPT).sort(), [`${fresh}.json`, '不是留底.txt'].sort(), '不认识的文件不动');
  assert.deepEqual(ok(await h.op(D, 'deletedTodos')).items.map((t) => [t.id, t.left]), [[fresh, 1]]);
  assert.match(mainSource, /setTimeout\(purgeDeleted, 20000\)/);
  assert.match(mainSource, /scheduleDue\(0\); purgeDeleted\(\); scheduleMidnight\(\)/);
});

test('留底只在本机状态目录，只许本人读写；不进项目目录，git 里看不到', async () => {
  clearKept();
  const p = makeProject('看板', { [TODOS]: '- [ ] 留底查找\n- [ ] 乙\n' });
  git(p, ['init', '-q']);
  commit(p, 0);
  const h = boot({ projects: [p] });
  await batch(h, pick(p, '留底查找'), { remove: true });
  assert.equal(execFileSync('git', ['-C', p.id, 'status', '--porcelain'], { encoding: 'utf8' }), ` M ${TODOS}\n`);
  assert.deepEqual(fs.readdirSync(path.join(p.id, '.cindy')), ['todos.md']);
  assert.ok(!JSON.stringify(h.store.kv).includes('留底查找'));
  const [id] = keptIds();
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(KEPT).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(KEPT, `${id}.json`)).mode & 0o777, 0o600);
  }
});

test('路径越界：留底目录或待办文件指向别处时不删、不写；编号和内容不合法的不认', async (t) => {
  if (process.platform === 'win32') return t.skip('软链接需要权限');
  clearKept();
  const p = makeProject('看板', { [TODOS]: '- [ ] 甲\n' });
  const h = boot({ projects: [p] });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-out-'));
  fs.symlinkSync(outside, KEPT);
  const res = await batch(h, pick(p, '甲'), { remove: true });
  assert.deepEqual([res.changed, res.deleted], [0, []]);
  assert.match(res.failed[0].message, /KEEP_FAILED/);
  assert.equal((await h.op(D, 'updateTodo', { ...pick(p, '甲')[0], change: { remove: true } })).ok, false);
  assert.equal(read(p), '- [ ] 甲\n', '留底存不下就不删');
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(KEPT);

  const { deleted } = await batch(h, pick(p, '甲'), { remove: true });
  const [id] = deleted[0].ids;
  const file = path.join(KEPT, `${id}.json`);
  const good = fs.readFileSync(file, 'utf8');
  // 待办文件换成指向项目外的软链接：恢复和批量都拒绝，外面的文件不变
  const target = path.join(outside, 'x.md');
  fs.writeFileSync(target, '- [ ] 外面\n');
  fs.rmSync(path.join(p.id, TODOS));
  fs.symlinkSync(target, path.join(p.id, TODOS));
  assert.equal((await h.op(D, 'restoreTodos', { groups: deleted })).ok, false);
  assert.equal((await batch(h, [{ dir: p.id, line: 0, text: '外面' }], { remove: true })).changed, 0);
  assert.equal(fs.readFileSync(target, 'utf8'), '- [ ] 外面\n');
  assert.equal(keptIds().length, 1, '没恢复成，留底还在');
  fs.unlinkSync(path.join(p.id, TODOS));

  // 不合法的编号、别的项目的留底、被换成软链接或改坏的留底
  for (const bad of ['../../x', `${id}/..`, '', 1]) assert.equal((await h.op(D, 'restoreTodos', { groups: [{ dir: p.id, ids: [bad] }] })).data?.restored ?? 0, 0);
  const q = makeProject('别的项目', { [TODOS]: '' });
  const h2 = boot({ projects: [p, q] });
  assert.equal(ok(await h2.op(D, 'restoreTodos', { groups: [{ dir: q.id, ids: [id] }] })).failed, 1);
  for (const broken of ['{', JSON.stringify({ ...JSON.parse(good), rows: ['## 标题'] }), JSON.stringify({ ...JSON.parse(good), rows: ['- [ ] a\n- [ ] b'] })]) {
    fs.writeFileSync(file, broken);
    assert.equal(ok(await h.op(D, 'restoreTodos', { groups: deleted })).failed, 1, broken);
  }
  fs.unlinkSync(file);
  fs.writeFileSync(path.join(outside, 'kept.json'), good);
  fs.symlinkSync(path.join(outside, 'kept.json'), file);
  assert.equal(ok(await h.op(D, 'restoreTodos', { groups: deleted })).failed, 1);
  clearKept();
  // 项目已从 Cindy 移除：列得出，恢复被拒绝
  const { deleted: again } = await batch(h2, [{ dir: (write(q, '- [ ] 庚\n'), q.id), line: 0, text: '庚' }], { remove: true });
  const left = ok(await h.op(D, 'deletedTodos')).items;
  assert.deepEqual(left.map((x) => [x.title, x.label]), [['庚', null]]);
  assert.equal((await h.op(D, 'restoreTodos', { groups: again })).code, 'UNKNOWN_PROJECT');
});

// ---------- 桌面页面：真实的 main-view.js 接到真实的 main.js 和工作进程，DOM 用最小的替身 ----------
class El {
  constructor(tag = 'div') { Object.assign(this, { tagName: tag.toUpperCase(), kids: [], on: {}, dataset: {}, style: {}, attrs: {}, className: '', value: '', hidden: false }); }
  get classList() { return { add() {}, remove() {}, toggle() {}, contains: () => false }; }
  get textContent() { return this.kids.map((k) => (k instanceof El ? k.textContent : String(k))).join(''); }
  set textContent(v) { this.kids = [String(v)]; }
  set innerHTML(v) { this.kids = []; }
  get children() { return this.kids.filter((k) => k instanceof El); }
  append(...kids) { this.kids.push(...kids); }
  replaceChildren(...kids) { this.kids = kids; }
  addEventListener(type, fn) { (this.on[type] ||= []).push(fn); }
  setAttribute(k, v) { this.attrs[k] = v; }
  removeAttribute(k) { delete this.attrs[k]; }
  contains() { return false; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  all() { return this.kids.flatMap((k) => (k instanceof El ? [k, ...k.all()] : [])); }
  click() { return Promise.all((this.on.click || []).map((fn) => fn({ stopPropagation() {}, preventDefault() {} }))); }
}

async function openDesktop(h) {
  const ids = new Map();
  const $ = (id) => { if (!ids.has(id)) ids.set(id, new El()); return ids.get(id); };
  const document = Object.assign(new El('document'), { getElementById: $, createElement: (tag) => new El(tag), querySelector: () => new El(), body: new El('body'), documentElement: new El('html'), scrollingElement: { scrollTop: 0 }, activeElement: null });
  const src = ['main-view-i18n.js', 'main-view.js'].map((f) => fs.readFileSync(path.join(PLUGIN, f), 'utf8')).join('\n');
  let page;
  class Channel { constructor() { page = this; } postMessage(data) { h.channel(D).onmessage({ data }); } }
  const list = h.channelEvents[D];
  list.push = (msg) => { Array.prototype.push.call(list, msg); setImmediate(() => page.onmessage({ data: structuredClone(msg) })); return list.length; };
  const fetch = async () => ({ ok: true, json: async () => ({ context: { locale: 'zh-CN' } }) });
  const later = (fn, ms) => setTimeout(fn, ms).unref();
  new Function('document', 'window', 'BroadcastChannel', 'fetch', 'localStorage', 'setInterval', 'setTimeout', 'Option', src)(
    document, new El('window'), Channel, fetch, { getItem: (k) => (k === 'project-board:last' ? '__today__' : null), setItem() {}, removeItem() {} }, () => 0, later, El);
  const until = async (what, fn) => {
    for (let i = 0; i < 300; i++) {
      const hit = fn();
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`没等到：${what}；左侧「${$('rail').textContent}」，页面「${$('today').textContent}」`);
  };
  return { $, until };
}

test('回归：点「今天做」后，左侧「今天」的到期数马上跟着变，不多读项目摘要', async () => {
  const a = makeProject('甲', { [TODOS]: `- [ ] 已到期 📅 ${today}\n- [ ] 没日期的\n` });
  const b = makeProject('乙', { [TODOS]: '- [ ] 另一条\n' });
  const h = boot({ projects: [a, b] });
  const { $, until } = await openDesktop(h);
  const rail = () => $('rail').kids[0]?.textContent;
  const row = (title) => $('today').all().find((x) => /today-row/.test(x.className) && x.textContent.includes(title));
  const button = (el, label) => el?.all().find((x) => x.tagName === 'BUTTON' && x.textContent === label);
  await until('挑选列出来', () => button(row('没日期的'), '今天做') && rail() === '今天1 到期');

  h.methods.length = 0;
  button(row('没日期的'), '今天做').click();
  await until('左侧变成 2 到期', () => rail() === '今天2 到期');
  assert.match(read(a), new RegExp(`- \\[ \\] 没日期的 📅 ${today}`));
  button(await until('另一条', () => row('另一条')), '今天做').click();
  await until('左侧变成 3 到期', () => rail() === '今天3 到期');
  assert.ok(!h.methods.includes('project/summary'), '用「今天」页刚读到的待办更新，不另外读摘要');
  assert.ok(!h.methods.includes('project/pickable'), '不重新挑');
});

// ---------- 4. 手机、文案、清单 ----------
test('手机：最近删除的待办分页，批量部分失败的回包都不超 40 KiB', async () => {
  clearKept();
  const p = makeProject('看板', { [TODOS]: `${Array.from({ length: 260 }, (_, i) => `- [ ] 第${i}条${'长'.repeat(80)}`).join('\n')}\n` });
  const h = boot({ projects: [p] });
  const size = (res) => Buffer.byteLength(JSON.stringify(res), 'utf8');
  const items = read(p).trim().split('\n').map((l, line) => ({ dir: p.id, line, text: l.slice(6) }));
  // 一段 12 KiB 的请求全部失败时，逐条原因也带得回来
  const text = (i) => `短${i}`;
  const part = [];
  while (size(part) < 12 * 1024) part.push({ dir: p.id, line: part.length, text: text(part.length) });
  const bad = await h.op(M, 'mBatchTodos', { items: part, change: { due: '不是日期' } });
  assert.equal(ok(bad).failed.length, part.length);
  assert.ok(size(bad) <= 40 * 1024, String(size(bad)));

  await batch(h, items, { remove: true });
  const all = [];
  for (let offset = 0; offset !== null;) {
    const res = await h.op(M, 'mDeleted', { offset });
    assert.ok(size(res) <= 40 * 1024);
    all.push(...ok(res).items);
    offset = res.data.next;
  }
  assert.equal(new Set(all.map((t) => t.id)).size, 260);
  assert.deepEqual(all.map((t) => t.line), items.map((t) => t.line), '同一次删的按原来的先后');
});

test('挑选、批量、删除留底的文案：桌面和手机 10 种语言相同，键和占位符齐全', () => {
  const html = fs.readFileSync(path.join(PLUGIN, 'mobile/main-view.html'), 'utf8');
  const at = html.indexOf('const STRINGS = {');
  const mobile = new Function(`${html.slice(at, html.indexOf('\n};', at) + 3)}; return STRINGS;`)();
  const desktop = new Function(`${fs.readFileSync(path.join(PLUGIN, 'main-view-i18n.js'), 'utf8')}; return STRINGS;`)();
  const holes = (s) => (s.match(/\{\w+\}/g) || []).sort();
  assert.equal(Object.keys(mobile).length, 10);
  for (const lang of Object.keys(desktop)) {
    for (const part of ['pick', 'batch', 'trash']) {
      assert.deepEqual(mobile[lang][part], desktop[lang][part], `${lang}.${part}`);
      for (const [key, value] of Object.entries(desktop.en[part])) {
        assert.ok(desktop[lang][part][key], `${lang}.${part}.${key}`);
        assert.deepEqual(holes(desktop[lang][part][key]), holes(value), `${lang}.${part}.${key}`);
      }
    }
  }
});

test('清单：工具只比 0.17 多了 suggest_todos 和 propose_rules，remove_item 的参数不变', () => {
  assert.equal(manifest.tools.length, 22);
  const { parameters, approval } = manifest.tools.find((t) => t.name === 'remove_item');
  assert.deepEqual(Object.keys(parameters.properties), ['project', 'item']);
  assert.deepEqual(parameters.required, ['project', 'item']);
  assert.equal(approval, undefined);
});
