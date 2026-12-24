'use strict';
// 0.18.0：大文件读全、AI 整理建议、「在等别人」、长待办只显示一句标题。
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-018-'));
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

// ---------- 1. 大文件读全 ----------
const NOTES = '.cindy/project-knowledge/notes.md';
const filler = '这是一段用来把文件撑大的示意文字，没有真实内容。'.repeat(5);
const OPEN = 160;
/** 约 170 KB 的待办和约 240 KB 的资料：第 100 KB 之后还有一大半。 */
function bigProject(label = '大项目') {
  const todos = Array.from({ length: OPEN }, (_, i) => `- [ ] 大待办${i + 1}号：${filler}${filler}`);
  todos.push('- [x] 早就做完的 ✅ 2026-01-02', `- [ ] 末尾到期的：${filler} 📅 ${today}`, '- [ ] 末尾长尾巴词');
  const notes = Array.from({ length: 200 }, (_, i) => `## 2026-01-01 10:${String(i % 60).padStart(2, '0')} #${i.toString(16).padStart(6, '0')}\n\n资料${i + 1}号 ${filler.repeat(3)}\n`);
  const p = makeProject(label, { [TODOS]: `${todos.join('\n')}\n`, [NOTES]: notes.join('\n') });
  assert.ok(fs.statSync(path.join(p.id, TODOS)).size > 110 * 1024);
  assert.ok(fs.statSync(path.join(p.id, NOTES)).size > 200 * 1024);
  return p;
}
const result = async (method, params) => { const r = await workerRequest(method, params); assert.equal(r.ok, true, r.message); return r.result; };

test('大文件：看板快照、总览计数、「今天」到期、挑选、清理、导出、输入框引用、本项目页都读到文件末尾', async () => {
  const p = bigProject();
  const all = OPEN + 2;
  const snap = await result('project/snapshot', { dir: p.id });
  assert.equal(snap.todos.filter((t) => !t.done).length, all);
  assert.equal(snap.notes.length, 200);
  assert.ok(snap.notes.at(-1).text.startsWith('资料1号'));
  assert.deepEqual(snap.hidden, { todos: 0, notes: 0 });
  const sum = await result('project/summary', { dir: p.id });
  assert.equal(sum.openTodos, all);
  assert.equal(sum.due.length, 1);
  assert.equal((await result('project/pickable', { dir: p.id })).todos.length, all - 1);
  assert.equal((await result('project/stale-todos', { dir: p.id })).todos.length, all);
  assert.match((await result('project/export', { dir: p.id, lang: 'zh-CN', intro: false })).content, /末尾长尾巴词[\s\S]*资料1号/);
  assert.equal((await result('project/references', { dir: p.id })).todos.length, all);
  const panel = await result('project/panel', { dir: p.id });
  assert.equal(panel.todos.length, all);
  assert.equal(panel.noteCount, 200);
  assert.equal((await result('project/activity', { dir: p.id, since: 0, until: Date.now() })).todos.length, 1);
  assert.equal((await result('project/read-note', { dir: p.id, id: '2026-01-01 10:19 #0000c7' })).at, '2026-01-01 10:19');
});

test('大文件：搜索能搜到后半截的待办、资料和知识库文档', async () => {
  const p = bigProject();
  fs.writeFileSync(path.join(p.id, '.cindy/project-knowledge/long.md'), `# 长文档\n${'x'.repeat(150 * 1024)}\n文档末尾词\n`);
  const kinds = async (query) => (await result('project/search', { dir: p.id, query })).hits.map((h) => h.kind);
  assert.deepEqual(await kinds('末尾长尾巴词'), ['todo']);
  assert.deepEqual(await kinds('资料200号'), ['note']);
  assert.deepEqual(await kinds('文档末尾词'), ['doc']);
});

test('大文件：AI 工具一次给不全时说明总数和下一页，翻页能拿全；手机按大小分页也能翻到底', async () => {
  const p = bigProject();
  const h = boot({ projects: [p] });
  const seen = [];
  let offset = 0;
  for (let i = 0; i < 50 && offset !== null; i++) {
    const reply = await h.tool('list_todos', { project: p.id, limit: 200, offset });
    assert.equal(reply.ok, true, reply.message);
    const res = reply.result;
    assert.ok(Buffer.byteLength(JSON.stringify(res)) < 48 * 1024);
    assert.equal(res.total, OPEN + 2);
    assert.equal(res.truncated, res.nextOffset !== null);
    if (res.truncated) assert.match(res.note, /offset/);
    seen.push(...res.todos.map((t) => t.line));
    offset = res.nextOffset;
  }
  assert.equal(offset, null);
  assert.equal(new Set(seen).size, OPEN + 2);

  const lines = [];
  offset = 0;
  for (let i = 0; i < 50 && offset !== null; i++) {
    const page = ok(await h.op(M, 'mProject', { dir: p.id, offset }));
    lines.push(...page.todos.map((t) => t.line));
    offset = page.nextTodos;
  }
  assert.equal(offset, null);
  assert.equal(new Set(lines).size, OPEN + 3);
});

test('大文件：改动后半截的待办，其余内容一个字不少；超过 500 字的旧待办也能勾、能改日期', async () => {
  const long = `很长的旧待办${'长'.repeat(1000)}`;
  const p = bigProject();
  write(p, `${read(p)}- [ ] ${long}\n- [ ] ${long}会重复 🔁 every day 📅 ${today}\n`);
  const h = boot({ projects: [p] });
  const before = read(p);
  const [t] = pick(p, '末尾长尾巴词');
  ok(await h.op(D, 'updateTodo', { dir: p.id, line: t.line, text: t.text, change: { done: true } }));
  assert.equal(read(p), before.replace('- [ ] 末尾长尾巴词', `- [x] 末尾长尾巴词 ✅ ${today}`));
  const [a, b] = pick(p, `${long}\n`.trim(), `${long}会重复`);
  assert.equal((await batch(h, [a], { due: shift(3) })).changed, 1);
  assert.ok(read(p).includes(`- [ ] ${long} 📅 ${shift(3)}`));
  assert.equal((await batch(h, [b], { done: true })).spawned, 1);
  assert.ok(read(p).includes(`- [ ] ${long}会重复 🔁 every day 📅 ${shift(1)}`) || read(p).includes(`- [ ] ${long}会重复 📅 ${shift(1)} 🔁 every day`));
  // 新写的文字仍然限 500 字
  assert.equal((await h.op(D, 'addTodo', { dir: p.id, text: 'x'.repeat(501) })).ok, false);
});

test('大文件：真的太大时不断开连接，显示不下的有数目', async () => {
  const p = makeProject('超大', { [TODOS]: `${Array.from({ length: 1500 }, (_, i) => `- [ ] 超大${i}：${filler}${filler}`).join('\n')}\n` });
  const snap = await result('project/snapshot', { dir: p.id });
  assert.ok(Buffer.byteLength(JSON.stringify(snap)) < 1024 * 1024);
  assert.ok(snap.hidden.todos > 0);
  assert.equal(snap.todos.length + snap.hidden.todos, 1500);
  assert.equal((await result('project/summary', { dir: p.id })).openTodos, 1500);
});

test('大文件：看不全时不把后面待办的任务关联清掉', async () => {
  const p = makeProject('超大', { [TODOS]: `${Array.from({ length: 1500 }, (_, i) => `- [ ] 超大${i}：${filler}${filler}`).join('\n')}\n` });
  p.tasks = [{ id: 'k1', title: '做最后一条', status: 'running', lastActivityAt: 1 }];
  const last = `超大1499：${filler}${filler}`;
  const h = boot({ projects: [p], kv: { todoLinks: { [p.id]: { [last]: { taskId: 'k1', createdAt: 1 } } } } });
  const data = ok(await h.op(D, 'todayData'));
  assert.ok(data.rows[0].hidden > 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(h.store.kv.todoLinks[p.id][last]);
  const today = await h.tool('get_today');
  assert.equal(today.result.truncated, true);
  assert.deepEqual(today.result.unread_projects, ['超大']);
});

// ---------- 2. 在等别人 ----------
test('等别人：写进行尾标记前面，纯文本看得懂；能改、能取消，别的标记和文字不动', async () => {
  const p = makeProject('甲', { [TODOS]: `- [ ] 问报价 📅 ${shift(2)} 🔁 every week ⏫\r\n- [ ] 别的\r\n` });
  const h = boot({ projects: [p] });
  const set = async (waiting) => { const [t] = pick(p, '问报价'); return ok(await h.op(D, 'updateTodo', { ...t, change: { waiting } })); };
  const res = await set({ who: '等张三（街道办）', since: '2026-12-01' });
  assert.equal(read(p), `- [ ] 问报价 ⏸ 等张三（街道办）（2026-12-01 起） 📅 ${shift(2)} 🔁 every week ⏫\r\n- [ ] 别的\r\n`);
  assert.deepEqual(res.item.waiting, { who: '张三（街道办）', since: '2026-12-01' });
  assert.deepEqual([res.item.title, res.item.due, res.item.repeat, res.item.priority], ['问报价', shift(2), 'every week', 'high']);
  // 改文字、改日期都留着等待标记
  let [t] = pick(p, '问报价');
  ok(await h.op(D, 'updateTodo', { ...t, change: { title: '问新报价' } }));
  assert.ok(read(p).startsWith('- [ ] 问新报价 ⏸ 等张三（街道办）（2026-12-01 起） 📅'));
  // 勾掉重复待办：下一期不再等
  [t] = pick(p, '问新报价');
  ok(await h.op(D, 'updateTodo', { ...t, change: { done: true } }));
  const [next, done] = read(p).split('\r\n');
  assert.ok(!next.includes('⏸') && next.startsWith('- [ ] 问新报价 '));
  assert.ok(done.startsWith('- [x] 问新报价 ⏸ 等张三'));
  // 标上再取消，回到原样；不写日期就从今天起
  const before = read(p);
  [t] = pick(p, '别的');
  ok(await h.op(M, 'mSetWaiting', { ...t, waiting: { who: '李四' } }));
  assert.ok(read(p).includes(`- [ ] 别的 ⏸ 等李四（${today} 起）`));
  [t] = pick(p, '别的');
  ok(await h.op(M, 'mSetWaiting', { ...t, waiting: null }));
  assert.equal(read(p), before);
  // 名字里带标记或日期会认不回来，拒绝
  [t] = pick(p, '别的');
  for (const who of ['', '张三 📅', '2026-12-01', 'x'.repeat(41)]) assert.equal((await h.op(D, 'updateTodo', { ...t, change: { waiting: { who } } })).ok, false);
});

test('等别人：英文写法、手写变体都认；没写日期的和旧数据里别的符号不误认', async () => {
  const p = makeProject('甲', { [TODOS]: '- [ ] a ⏸ waiting for Anna (since 2026-12-01)\n- [ ] b ⏸️等 王五 2026-12-02\n- [ ] c ⏸ 先放着\n- [ ] d ⏳ 2026-12-03 📅 2026-12-04\n- [ ] e ⏸ 等赵六（2026-12-05 起）还要带上合同\n' });
  const { todos } = await result('project/todos', { dir: p.id });
  assert.deepEqual(todos.map((t) => [t.title, t.waiting ?? null, t.due]), [
    ['a', { who: 'Anna', since: '2026-12-01' }, null],
    ['b', { who: '王五', since: '2026-12-02' }, null],
    ['c ⏸ 先放着', null, null],
    ['d ⏳ 2026-12-03', null, '2026-12-04'],
    ['e还要带上合同', { who: '赵六', since: '2026-12-05' }, null],
  ]);
  const h = boot({ projects: [p], locale: 'en' });
  await h.tool('add_todo', { project: p.id, text: 'f', waiting_for: 'Bob' });
  assert.ok(read(p).includes(`- [ ] f ⏸ waiting for Bob (since ${today})`));
});

test('等别人：满 7 天才提醒，催过再等 7 天；桌面、手机、AI 工具同一份；挑选和清理都不列', async () => {
  const old = shift(-10);
  const p = makeProject('甲', { [TODOS]: `- [ ] 久的 ⏸ 等张三（${old} 起）\n- [ ] 刚等的 ⏸ 等李四（${shift(-6)} 起）\n- [ ] 自己做的\n- [x] 完成的 ⏸ 等王五（${old} 起）\n` });
  touch(p, 60);
  const h = boot({ projects: [p] });
  assert.deepEqual(ok(await h.op(D, 'todayData')).nudge.map((x) => [x.todo.title, x.days]), [['久的', 10]]);
  assert.deepEqual(ok(await h.op(M, 'mToday')).nudge.map((x) => [x.title, x.waiting.who, x.days]), [['久的', '张三', 10]]);
  const tool = (await h.tool('get_today')).result;
  assert.equal(tool.counts.waiting_long, 1);
  assert.deepEqual(tool.waiting_long.map((x) => [x.title, x.waiting, x.days]), [['久的', { who: '张三', since: old }, 10]]);
  assert.deepEqual((await h.tool('list_todos', { project: p.id, status: 'waiting' })).result.todos.map((t) => t.title), ['久的', '刚等的']);
  assert.deepEqual(ok(await h.op(D, 'pickTodos')).items.map((t) => t.title), ['自己做的']);
  assert.deepEqual(ok(await h.op(D, 'staleTodos')).items.map((t) => t.title), ['自己做的']);
  const before = read(p);
  ok(await h.op(D, 'nudgedTodo', { dir: p.id, title: '久的' }));
  assert.equal(read(p), before, '催过了只记在本机，不改待办');
  assert.deepEqual(ok(await h.op(D, 'todayData')).nudge, []);
  // 记录满 7 天后又会提醒
  for (const k of Object.keys(h.store.kv.todoAge.kept[p.id])) h.store.kv.todoAge.kept[p.id][k] -= 7;
  assert.equal(ok(await h.op(D, 'todayData')).nudge.length, 1);
});

test('等别人：侧栏标题说有几条该催；AI 用 update_todo 能标、能取消，参数不对时说清楚', async () => {
  const p = makeProject('甲', { [TODOS]: `- [ ] 久的 ⏸ 等张三（${shift(-10)} 起）\n- [ ] 普通\n` });
  const h = boot({ projects: [p] });
  await h.api.refreshDue();
  const snap = await h.api.collectSnapshot();
  assert.deepEqual(snap.due.nudge, { count: 1, items: [{ project: { id: p.id, label: '甲' }, title: '久的', who: '张三', days: 10 }] });
  const res = await h.tool('update_todo', { project: p.id, todo: { text: '普通' }, waiting_for: '李四', waiting_since: '2026-12-20' });
  assert.deepEqual([res.result.before, res.result.after], [
    { title: '普通', due: null, priority: null, repeat: null, waiting: null },
    { title: '普通', due: null, priority: null, repeat: null, waiting: { who: '李四', since: '2026-12-20' } },
  ]);
  assert.equal((await h.tool('update_todo', { project: p.id, todo: { text: '普通' }, waiting_since: '2026-12-20' })).errorCode, 'INVALID_ARGS');
  assert.equal((await h.tool('update_todo', { project: p.id, todo: { text: '普通' }, waiting_for: '李四', clear: ['waiting'] })).errorCode, 'NO_CHANGE');
  assert.equal((await h.tool('update_todo', { project: p.id, todo: { text: '普通' }, clear: ['waiting'] })).result.after.waiting, null);
  assert.ok(read(p).includes('- [ ] 普通\n'));
});

// ---------- 3. AI 整理建议 ----------
const at = (p, title) => { const [{ line, text }] = pick(p, title); return { line, text }; };
const suggest = async (h, p, suggestions) => { const r = await h.tool('suggest_todos', { project: p.id, suggestions }); assert.equal(r.ok, true, r.message); return r.result; };
const listed = async (p) => (await result('project/snapshot', { dir: p.id })).suggestions;

test('整理建议：AI 提交后待办一个字不变，建议不进 git；不合格的逐条说明', async () => {
  const p = makeProject('收集箱', { [TODOS]: '- [ ] 做完的\n- [ ] 重复一\n- [ ] 重复二\n- [ ] 归乙\n- [ ] 定日期\n- [x] 早完成\n' });
  const b = makeProject('乙');
  git(p, ['init', '-q']);
  const h = boot({ projects: [p, b] });
  const before = read(p);
  const res = await suggest(h, p, [
    { todo: at(p, '做完的'), action: 'done', reason: '提交 abc 已经做了' },
    { todo: at(p, '重复二'), action: 'duplicate', duplicate_of: at(p, '重复一'), reason: '同一件事' },
    { todo: at(p, '归乙'), action: 'move', to: b.id, reason: '是乙的功能' },
    { todo: at(p, '定日期'), action: 'due', due: shift(1), reason: '约了明天' },
    { todo: at(p, '定日期'), action: 'due', due: shift(-1), reason: '过去的日期' },
    { todo: at(p, '归乙'), action: 'move', to: '/not/registered', reason: '没登记的项目' },
    { todo: at(p, '归乙'), action: 'done' },
    { todo: { line: 9, text: '编出来的' }, action: 'done', reason: 'x' },
    { todo: at(p, '重复一'), action: 'duplicate', duplicate_of: at(p, '重复二'), reason: '反过来又说一遍' },
    { todo: at(p, '重复一'), action: 'remove', reason: '要留下的那条不能又删' },
  ]);
  assert.equal(res.accepted, 4);
  assert.deepEqual(res.rejected.map((r) => r.index), [4, 5, 6, 7, 8, 9]);
  assert.equal(read(p), before);
  assert.ok(!git(p, ['status', '--porcelain', '-uall']).toString().includes('suggestions'));
  const list = await listed(p);
  assert.deepEqual(list.map((s) => [s.action, s.title, s.keepTitle ?? s.to?.label ?? s.due ?? null]), [['done', '做完的', null], ['duplicate', '重复二', '重复一'], ['move', '归乙', '乙'], ['due', '定日期', shift(1)]]);
  // 同一条待办再提一次，只留新的
  await suggest(h, p, [{ todo: at(p, '定日期'), action: 'remove', reason: '不做了' }]);
  assert.equal((await listed(p)).filter((s) => s.title === '定日期').length, 1);
});

test('整理建议：批量确认后逐条照做，删除有留底能撤销，别的行不动', async () => {
  clearKept();
  const p = makeProject('收集箱', { [TODOS]: '# 待办\n\n- [ ] 做完的\n- [ ] 一样的话\n- [ ] 一样的话\n  - [ ] 子项\n- [ ] 归乙\n  - [ ] 乙的子项\n- [ ] 定日期\n- [ ] 不动的\n' });
  const b = makeProject('乙');
  const h = boot({ projects: [p, b] });
  await suggest(h, p, [
    { todo: { line: 2, text: '做完的' }, action: 'done', reason: 'r' },
    { todo: { line: 4, text: '一样的话' }, action: 'duplicate', duplicate_of: { line: 3, text: '一样的话' }, reason: 'r' },
    { todo: { line: 6, text: '归乙' }, action: 'move', to: b.id, reason: 'r' },
    { todo: { line: 8, text: '定日期' }, action: 'due', due: shift(1), reason: 'r' },
  ]);
  const before = read(p);
  const res = ok(await h.op(D, 'applySuggestions', { dir: p.id, ids: (await listed(p)).map((s) => s.id) }));
  assert.deepEqual([res.changed, res.failed], [4, []]);
  assert.equal(read(p), `# 待办\n\n- [x] 做完的 ✅ ${today}\n- [ ] 一样的话\n- [ ] 定日期 📅 ${shift(1)}\n- [ ] 不动的\n`);
  assert.equal(read(b), '- [ ] 归乙\n  - [ ] 乙的子项\n');
  assert.deepEqual(await listed(p), []);
  assert.equal(keptIds().length, 1);
  assert.equal(ok(await h.op(D, 'restoreTodos', { groups: res.deleted })).restored, 1);
  assert.ok(read(p).includes('- [ ] 一样的话\n- [ ] 一样的话\n  - [ ] 子项\n'));
  assert.notEqual(before, read(p));
});

test('整理建议：待办已被改过、已勾掉、要留的那条没了、目标项目没了，都不改并逐条说明', async () => {
  const p = makeProject('收集箱', { [TODOS]: '- [ ] 会被改字\n- [ ] 会被勾掉\n- [ ] 多余的\n- [ ] 要留的\n- [ ] 要移的\n- [ ] 正常的\n' });
  const b = makeProject('乙');
  const projects = [p, b];
  const h = boot({ projects });
  await suggest(h, p, [
    { todo: at(p, '会被改字'), action: 'remove', reason: 'r' },
    { todo: at(p, '会被勾掉'), action: 'due', due: today, reason: 'r' },
    { todo: at(p, '多余的'), action: 'duplicate', duplicate_of: at(p, '要留的'), reason: 'r' },
    { todo: at(p, '要移的'), action: 'move', to: b.id, reason: 'r' },
    { todo: at(p, '正常的'), action: 'done', reason: 'r' },
  ]);
  write(p, '- [ ] 新插的一行\n- [ ] 会被改字了\n- [x] 会被勾掉\n- [ ] 多余的\n- [ ] 要移的\n- [ ] 正常的\n');
  projects.pop();
  assert.deepEqual((await listed(p)).map((s) => Boolean(s.changed)), [true, true, true, false, false]);
  const res = ok(await h.op(D, 'applySuggestions', { dir: p.id, ids: (await listed(p)).map((s) => s.id) }));
  assert.equal(res.changed, 1);
  assert.deepEqual(res.failed.map((f) => [f.title, f.code]).sort(), [['会被勾掉', 'CHANGED'], ['会被改字', 'CHANGED'], ['多余的', 'KEEP_GONE'], ['要移的', 'NO_PROJECT']].sort());
  assert.equal(read(p), `- [ ] 新插的一行\n- [ ] 会被改字了\n- [x] 会被勾掉\n- [ ] 多余的\n- [ ] 要移的\n- [x] 正常的 ✅ ${today}\n`);
  // 没做成的留着给用户看，点「不要」才去掉
  const left = await listed(p);
  assert.equal(left.length, 4);
  ok(await h.op(D, 'dismissSuggestions', { dir: p.id, ids: left.map((s) => s.id) }));
  assert.deepEqual(await listed(p), []);
});

test('整理建议：建议区指向项目外时读不到也写不出去；文件坏了不挡看板', async () => {
  const outside = makeProject('外面');
  const p = makeProject('甲', { [TODOS]: '- [ ] a\n' });
  const h = boot({ projects: [p] });
  fs.symlinkSync(outside.id, path.join(p.id, '.cindy/.todo-suggestions'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await h.tool('suggest_todos', { project: p.id, suggestions: [{ todo: at(p, 'a'), action: 'done', reason: 'r' }] })).ok, false);
  assert.deepEqual(fs.readdirSync(outside.id), []);
  assert.deepEqual(await listed(p), []);
  fs.rmSync(path.join(p.id, '.cindy/.todo-suggestions'));
  fs.mkdirSync(path.join(p.id, '.cindy/.todo-suggestions'));
  fs.writeFileSync(path.join(p.id, '.cindy/.todo-suggestions/suggestions.json'), '{坏的');
  assert.deepEqual(await listed(p), []);
});

// ---------- 4. 长待办的短标题 ----------
test('短标题：去掉来源、取一句话，原文不变；短的照原样', async () => {
  const rows = [
    ['来自微信·示例群·小明·01-05 08:30（#901，接 #900）：「橙色按钮看不清，换个深一点的。」另外打印时页边距也要调一下，最好能记住上次的设置，下次打开不用再选一遍', '橙色按钮看不清，换个深一点的'],
    ['换掉旧风扇（来自微信·文件传输助手·小红·01-06 10:15，#902）：「先断电，再拆外壳，螺丝收好，装完开机听有没有异响。」', '换掉旧风扇'],
    ['示例厨房：先量好尺寸，再订柜门（收工回写 01-07）', '示例厨房：先量好尺寸，再订柜门'],
    [`示例意见 #903（小刚，前台）：首页顶部放一个「帮助」入口；图标已经画好，${'还有很多细节要确认，'.repeat(20)}`, '示例意见 #903（小刚，前台）：首页顶部放一个「帮助」入口'],
    ['短待办', undefined],
    ['带括号的短待办（可选）', undefined],
  ];
  const p = makeProject('甲', { [TODOS]: `${rows.map(([t]) => `- [ ] ${t}`).join('\n')}\n- [ ] ${'没有标点的一长串'.repeat(60)}\n` });
  const { todos } = await result('project/snapshot', { dir: p.id });
  rows.forEach(([text, short], i) => assert.deepEqual([todos[i].text, todos[i].short], [text, short]));
  assert.ok(todos.at(-1).short.length <= 42 && todos.at(-1).short.endsWith('…'));
  // 搜到折叠起来的字时，带上命中处的一段
  const [hit] = (await result('project/search', { dir: p.id, query: '页边距' })).hits;
  assert.match(hit.snippet, /页边距/);
});
