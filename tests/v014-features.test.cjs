'use strict';
// 0.14.0 全特性自动化测试：
// 1) AI 查询与勾选工具（list_todos / get_today / search_board / complete_todo + add_todo 扩展）
// 2) 待办↔任务关联持久化到 /kv、旧 localStorage 迁移、重启保留、侧栏一键勾
// 3) 手机端独立轻频道 project-board-mobile、40 KiB 守门、UTF-8 分片读文档、reqId 去重
// 4) 重复待办（方案 1A 顺延、when done、月末/闰年/工作日、子待办重置）+ 体检安全动作核验
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
require('./temp-state-dir.cjs');

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'ghost.json'), 'utf8'));
const mainSource = fs.readFileSync(path.join(PLUGIN, 'main.js'), 'utf8');
const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const shift = (n) => { const d = new Date(); return day(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)); };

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-014-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return { id: dir, label };
}

function boot({ projects, kv = {}, locale = 'zh-CN' }) {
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
    node: { request: ({ entry, method, params }) => (entry ? Promise.resolve({ ok: false, message: 'TOOL_MISSING' }) : workerRequest(method, params)) },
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
      return { ok: true, json: async () => ({}) };
    }
    if (url === '/kv') return { ok: true, json: async () => structuredClone(store.kv) };
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const api = new Function(
    'cindy', 'BroadcastChannel', 'fetch',
    `${mainSource}\n;return { OPS, MOBILE_OPS, TOOLS, sectionTitle, collectSnapshot, todayData, readTodoLinks, normalTodoLinks };`,
  )(cindy, FakeChannel, fakeFetch);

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

  return { api, tool, op, store, titles, channelEvents };
}

// ---------- 1. AI 查询与勾选工具 ----------
test('add_todo 支持可选 due / priority / repeat，且非法值被拒绝不写文件', async () => {
  const p = makeProject('看板');
  const h = boot({ projects: [p] });

  const added = await h.tool('add_todo', {
    project: p.id,
    text: '巡检市场反馈',
    due: '2026-12-18',
    priority: 'high',
    repeat: 'every week',
  });
  assert.equal(added.ok, true);
  assert.equal(added.result.item.text, '巡检市场反馈 📅 2026-12-18 🔁 every week ⏫');
  assert.equal(await fsp.readFile(path.join(p.id, '.cindy/todos.md'), 'utf8'), '- [ ] 巡检市场反馈 📅 2026-12-18 🔁 every week ⏫\n');

  const badDue = await h.tool('add_todo', { project: p.id, text: '坏日期', due: '2026-02-30' });
  assert.equal(badDue.ok, false);
  const badRep = await h.tool('add_todo', { project: p.id, text: '坏重复', repeat: 'every banana' });
  assert.equal(badRep.ok, false);
});

test('list_todos 支持按状态和子项筛选、limit 截断并附带关联任务信息', async () => {
  const p = makeProject('看板', {
    '.cindy/todos.md': [
      '# 待办',
      '- [ ] 主任务 📅 2026-12-15 🔁 every week ⏫',
      '  - [ ] 子项一',
      '- [x] 已完成 ✅ 2026-12-10',
      '',
    ].join('\n'),
  });
  p.tasks = [{ id: 't1', title: '执行主任务', status: 'running', lastActivityAt: 100, archived: false }];
  const h = boot({
    projects: [p],
    kv: { todoLinks: { [p.id]: { '主任务 📅 2026-12-15 🔁 every week ⏫': { taskId: 't1', createdAt: 50 } } } },
  });

  const open = await h.tool('list_todos', { project: p.id });
  assert.equal(open.ok, true);
  assert.equal(open.result.total, 2);
  assert.equal(open.result.todos[0].title, '主任务');
  assert.equal(open.result.todos[0].repeat, 'every week');
  assert.deepEqual(open.result.todos[0].linkedTask, { id: 't1', title: '执行主任务', status: 'running' });

  const noSub = await h.tool('list_todos', { project: p.id, status: 'open', include_subtodos: false });
  assert.equal(noSub.result.total, 1);

  const doneOnly = await h.tool('list_todos', { project: p.id, status: 'done' });
  assert.equal(doneOnly.result.total, 1);
  assert.equal(doneOnly.result.todos[0].doneDate, '2026-12-10');

  const limited = await h.tool('list_todos', { project: p.id, status: 'all', limit: 1 });
  assert.equal(limited.result.truncated, true);
  assert.equal(limited.result.todos.length, 1);
});

test('complete_todo 支持精确匹配与方案 3A 唯一标题容错，多条同名报错不改文件，且重复待办自动续期', async () => {
  const p = makeProject('看板', {
    '.cindy/todos.md': [
      '- [ ] 周会巡检 📅 2026-12-12 🔁 every week ⏫',
      '  - [x] 检查数据 ✅ 2026-12-12',
      '  - [ ] 发总结',
      '- [ ] 重复标题',
      '- [ ] 重复标题',
      '',
    ].join('\n'),
  });
  const h = boot({ projects: [p] });

  // 漏写行尾 emoji 标记，按唯一标题容错成功勾掉，并自动生成下一期 + 重置子待办
  const doneRes = await h.tool('complete_todo', { project: p.id, todo: { text: '周会巡检' } });
  assert.equal(doneRes.ok, true);
  assert.equal(doneRes.result.item.done, true);
  assert.equal(doneRes.result.item.doneDate, shift(0));
  assert.ok(doneRes.result.nextRecurring);
  assert.ok(doneRes.result.nextRecurring.due > shift(0));

  const after = await fsp.readFile(path.join(p.id, '.cindy/todos.md'), 'utf8');
  const lines = after.trim().split('\n');
  assert.match(lines[0], /^- \[ \] 周会巡检 📅 \d{4}-\d{2}-\d{2} 🔁 every week ⏫$/);
  assert.equal(lines[1], '  - [ ] 检查数据');
  assert.equal(lines[2], '  - [ ] 发总结');
  assert.match(lines[3], /^- \[x\] 周会巡检 📅 2026-12-12 🔁 every week ⏫ ✅ \d{4}-\d{2}-\d{2}$/);

  // 重复标题不传行号 → 报错且不改文件
  const ambig = await h.tool('complete_todo', { project: p.id, todo: { text: '重复标题' } });
  assert.equal(ambig.ok, false);
  assert.equal(ambig.errorCode, 'ITEM_NOT_FOUND');
  assert.equal(await fsp.readFile(path.join(p.id, '.cindy/todos.md'), 'utf8'), after);

  // 取消勾选只去掉原行 ✅，不删刚生成的下一期
  const reopen = await h.tool('complete_todo', { project: p.id, todo: { line: doneRes.result.item.line, text: doneRes.result.item.text }, done: false });
  assert.equal(reopen.ok, true);
  assert.equal(reopen.result.item.done, false);
  assert.equal(reopen.result.item.doneDate, null);
  const afterReopen = await fsp.readFile(path.join(p.id, '.cindy/todos.md'), 'utf8');
  assert.match(afterReopen.split('\n')[0], /^- \[ \] 周会巡检 📅 /);
});

test('get_today 和 search_board：跨未归档项目聚合、支持 kinds/project 过滤且不含任务内容', async () => {
  const a = makeProject('机械臂', {
    '.cindy/todos.md': `- [ ] 换螺丝 📅 ${shift(-1)} ⏫\n- [ ] 明天打样 📅 ${shift(1)}\n- [ ] 调固件\n`,
    '.cindy/project-knowledge/notes.md': '## 2026-12-10 10:00 #a1b2c3\n\nRK628 驱动已编进内核\n',
    '.cindy/project-knowledge/hw.md': '# 硬件记录\n\nRK628 走 CSI0 接口\n',
  });
  a.tasks = [
    { id: 'ta1', title: '调固件任务', status: 'done', lastActivityAt: 500, archived: false, secretBody: 'SHOULD_NOT_LEAK' },
    { id: 'ta2', title: '改底座', status: 'running', lastActivityAt: 600, archived: false },
  ];
  const archived = makeProject('旧项目', {
    '.cindy/todos.md': `- [ ] RK628 旧待办 📅 ${shift(-2)}\n`,
  });
  archived.tasks = [];

  const h = boot({
    projects: [a, archived],
    kv: {
      layout: { groups: [], of: {}, archived: { [archived.id]: true } },
      todoLinks: { [a.id]: { '调固件': { taskId: 'ta1', createdAt: 100 } } },
    },
  });

  const today = await h.tool('get_today', {});
  assert.equal(today.ok, true);
  assert.equal(today.result.counts.overdue, 1);
  assert.equal(today.result.counts.tomorrow, 1);
  assert.equal(today.result.counts.tickable, 1);
  assert.equal(today.result.counts.running, 1);
  assert.equal(today.result.counts.done, 1);
  assert.equal(today.result.tickable[0].title, '调固件');
  assert.equal('secretBody' in today.result.tasks.done[0], false);

  const noTom = await h.tool('get_today', { include_tomorrow: false });
  assert.equal(noTom.result.counts.tomorrow, 0);

  const s1 = await h.tool('search_board', { query: 'RK628' });
  assert.equal(s1.ok, true);
  assert.equal(s1.result.results.length, 1); // 归档项目默认排除
  assert.deepEqual(s1.result.results[0].hits.map((x) => x.kind).sort(), ['doc', 'note']);

  const sDocOnly = await h.tool('search_board', { query: 'RK628', kinds: ['doc'] });
  assert.deepEqual(sDocOnly.result.results[0].hits.map((x) => x.kind), ['doc']);

  const sIncArch = await h.tool('search_board', { query: 'RK628', include_archived: true });
  assert.equal(sIncArch.result.results.length, 2);
});

// ---------- 2. 关联持久化 + 重启保留 + 侧栏一键勾 ----------
test('todoLinks 持久化到 /kv：迁移旧 localStorage、重启实例后仍在今天和侧栏可见、侧栏一键勾后清理', async () => {
  const p = makeProject('看板', { '.cindy/todos.md': '- [ ] 写持久化测试\n' });
  p.tasks = [{ id: 'task-99', title: '完成持久化', status: 'done', lastActivityAt: 1000, archived: false }];

  const h1 = boot({ projects: [p] });
  // 模拟从 0.13 localStorage 一次性迁移
  const mig = await h1.op('project-board', 'migrateTodoLinks', {
    links: { [p.id]: { '写持久化测试': 'task-99' }, '/gone': { '废条': 'x' } },
    dismissed: {},
  });
  assert.equal(mig.ok, true);
  assert.equal(h1.store.kv.todoLinks[p.id]['写持久化测试'].taskId, 'task-99');
  assert.equal(h1.store.kv.todoLinks['/gone'], undefined);

  // 模拟重启 Cindy：用同一份 /kv 重新启动全新 main.js（没开主视图）
  const h2 = boot({ projects: [p], kv: h1.store.kv });
  const sb = await h2.tool('board_sidebar_snapshot', {});
  assert.equal(sb.result.structuredContent.tickable.length, 1);
  assert.equal(sb.result.structuredContent.tickable[0].title, '写持久化测试');
  assert.match(h2.api.sectionTitle({ awaiting: 0, error: 0, running: 0, done: 1 }, { overdue: 0, today: 0 }, 1), /1 可勾/);

  // 忽略后不再亮；任务再次活动更新时间戳后重新亮出
  await h2.op('project-board', 'dismissTodoTick', { dir: p.id, text: '写持久化测试', at: 1000 });
  const sb2 = await h2.tool('board_sidebar_snapshot', {});
  assert.equal(sb2.result.structuredContent.tickable.length, 0);
  p.tasks[0].lastActivityAt = 2000;
  const sb3 = await h2.tool('board_sidebar_snapshot', {});
  assert.equal(sb3.result.structuredContent.tickable.length, 1);

  // 侧栏复用 board_panel_toggle_todo 一键勾上（方案 2A）
  const item = sb3.result.structuredContent.tickable[0];
  const ticked = await h2.tool('board_panel_toggle_todo', { project: item.project.id, line: item.line, text: item.text, done: true });
  assert.equal(ticked.result.structuredContent.done, true);
  assert.match(await fsp.readFile(path.join(p.id, '.cindy/todos.md'), 'utf8'), /^- \[x\] 写持久化测试 ✅ \d{4}-\d{2}-\d{2}/);
  const sb4 = await h2.tool('board_sidebar_snapshot', {});
  assert.equal(sb4.result.structuredContent.tickable.length, 0);
});

test('todoLinks 超过 200 条上限时自动按时间淘汰最旧记录，保护 /kv 64 KiB 上限', () => {
  const h = boot({ projects: [] });
  const raw = { '/proj': {} };
  for (let i = 0; i < 240; i++) raw['/proj'][`todo-${i}`] = { taskId: `t-${i}`, createdAt: i + 1 };
  const norm = h.api.normalTodoLinks(raw);
  const keys = Object.keys(norm['/proj']);
  assert.equal(keys.length, 200);
  assert.equal(norm['/proj']['todo-239'].taskId, 't-239');
  assert.equal(norm['/proj']['todo-0'], undefined);
});

// ---------- 接下来 7 天：今天页只列到明天，往后几天到期的单独列（电脑、手机、AI 三处范围一致） ----------
const soonProjects = () => {
  const a = makeProject('示例甲', {
    '.cindy/todos.md': `- [ ] 今天的 📅 ${shift(0)}\n- [ ] 明天的 📅 ${shift(1)}\n- [ ] 第七天 📅 ${shift(7)}\n- [ ] 后天普通 📅 ${shift(2)}\n- [ ] 第八天 📅 ${shift(8)}\n- [x] 后天做完了 📅 ${shift(2)}\n- [ ] 没日期\n`,
  });
  const b = makeProject('示例乙', { '.cindy/todos.md': `- [ ] 后天重要 ⏫ 📅 ${shift(2)}\n` });
  const old = makeProject('归档的', { '.cindy/todos.md': `- [ ] 归档里的 📅 ${shift(3)}\n` });
  for (const p of [a, b, old]) p.tasks = [];
  return { projects: [a, b, old], kv: { layout: { groups: [], of: {}, archived: { [old.id]: true } } } };
};
const SOON = ['后天重要', '后天普通', '第七天'];

test('get_today 的 days：列出接下来几天到期的，不传时和以前一样，乱传就报错', async () => {
  const h = boot(soonProjects());
  const plain = (await h.tool('get_today', {})).result;
  assert.deepEqual(plain.due.map((t) => t.title), ['今天的', '明天的']);
  assert.equal('upcoming' in plain.counts, false);

  const week = (await h.tool('get_today', { days: 7 })).result;
  assert.deepEqual(week.due.map((t) => [t.title, t.when]), [['今天的', 'today'], ['明天的', 'tomorrow'], ...SOON.map((t) => [t, 'upcoming'])]);
  assert.equal(week.counts.upcoming, 3);
  assert.deepEqual([week.counts.today, week.counts.tomorrow], [1, 1]);

  const three = (await h.tool('get_today', { days: 3, include_tomorrow: false })).result;
  assert.deepEqual(three.due.map((t) => t.title), ['今天的', '后天重要', '后天普通']);

  for (const days of [0, 1, 31, 2.5, '7']) assert.equal((await h.tool('get_today', { days })).ok, false, String(days));
  const decl = manifest.tools.find((t) => t.name === 'get_today').parameters.properties.days;
  assert.deepEqual([decl.type, decl.minimum, decl.maximum], ['integer', 2, 30]);
});

test('接下来 7 天：电脑和手机的今天页列出同样的待办，不混进到期待办里', async () => {
  const h = boot(soonProjects());
  const mobile = (await h.op('project-board-mobile', 'mToday', {}, { mobilePageId: 'mp-soon' })).data;
  assert.deepEqual(mobile.due.map((t) => t.title), ['今天的', '明天的']);
  assert.deepEqual(mobile.upcoming.map((t) => t.title), SOON);

  const src = fs.readFileSync(path.join(PLUGIN, 'main-view.js'), 'utf8');
  const soonTodos = new Function('localDate', 'addDays', 'PRIORITY_RANK', `${/const SOON_DAYS = .*/.exec(src)[0]}\n${/function soonTodos\([\s\S]*?\n}/.exec(src)[0]}; return soonTodos;`)(
    (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
    (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n),
    { high: 0, medium: 1, low: 2 },
  );
  const data = await h.api.todayData();
  assert.deepEqual(soonTodos(data.rows, data.today).map((t) => [t.title, t.project.label]), [['后天重要', '示例乙'], ['后天普通', '示例甲'], ['第七天', '示例甲']]);
  // 跨年
  const rows = [{ project: { label: 'x' }, todos: ['2026-12-31', '2027-01-01', '2027-01-06', '2027-01-07'].map((due) => ({ due })) }];
  assert.deepEqual(soonTodos(rows, '2026-12-30').map((t) => t.due), ['2027-01-01', '2027-01-06']);
});

test('手机今天页：往后几天的待办再多也不挤掉今天的，放不下的给出条数', async () => {
  const p = makeProject('很多', { '.cindy/todos.md': `- [ ] 今天的 📅 ${shift(0)}\n${Array.from({ length: 200 }, (_, i) => `- [ ] 往后${i} ${'很长的说明'.repeat(30)} 📅 ${shift(3)}`).join('\n')}\n` });
  p.tasks = [{ id: 'tr', title: '在跑', status: 'running', lastActivityAt: 1, archived: false }];
  const h = boot({ projects: [p] });
  const { data } = await h.op('project-board-mobile', 'mToday', {}, { mobilePageId: 'mp-many' });
  assert.equal(data.due.length, 1);
  assert.equal(data.tasks.running.length, 1);
  assert.ok(data.upcoming.length > 0);
  assert.equal(data.upcoming.length + data.more.upcoming, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(data), 'utf8') <= 40 * 1024);
});

// ---------- 3. 手机端独立轻频道 + 40 KiB 守门 ----------
test('手机端频道：mToday / mProjects / mProject / mReadDoc 分片 / mAddTodo 去重 / 40 KiB 守门', async () => {
  const bigMd = '# 大文档\n\n' + '中文测试段落内容，用来验证多字节字符边界切分不会乱码。'.repeat(1200);
  const p = makeProject('手机测试', {
    '.cindy/todos.md': `- [ ] 手机勾待办 📅 ${shift(0)}\n`,
    '.cindy/project-knowledge/notes.md': '## 2026-12-12 09:00 #123456\n\n一条很长的笔记内容\n',
    '.cindy/project-knowledge/big.md': bigMd,
  });
  p.tasks = [{ id: 'tm1', title: '手机可跳任务', status: 'running', lastActivityAt: 999, archived: false }];
  const inbox = makeProject('收集箱');
  inbox.tasks = [];

  const h = boot({ projects: [p, inbox] });

  const tRes = await h.op('project-board-mobile', 'mToday', {}, { mobilePageId: 'mp-1' });
  assert.equal(tRes.ok, true);
  assert.equal(tRes.data.inbox.id, inbox.id);
  assert.equal(tRes.data.due.length, 1);
  assert.equal(tRes.data.tasks.running[0].id, 'tm1');

  const pRes = await h.op('project-board-mobile', 'mProject', { dir: p.id }, { mobilePageId: 'mp-1' });
  assert.equal(pRes.ok, true);
  assert.equal(pRes.data.todos.length, 1);
  assert.equal(pRes.data.knowledge[0].name, 'big.md');

  // 分片读取 >60 KB 的中文 Markdown，每片严格 ≤ 40 KiB 且拼接完整无乱码
  let full = '';
  let offset = 0;
  let chunks = 0;
  while (offset !== null) {
    const dRes = await h.op('project-board-mobile', 'mReadDoc', { dir: p.id, name: 'big.md', offset });
    assert.equal(dRes.ok, true);
    assert.ok(Buffer.byteLength(JSON.stringify(dRes), 'utf8') <= 40 * 1024);
    full += dRes.data.content;
    offset = dRes.data.nextOffset;
    chunks += 1;
    assert.ok(chunks <= 10);
  }
  assert.ok(chunks >= 3);
  assert.equal(full, bigMd);

  // 同 reqId 重复提交 mAddTodo 只写一次
  const r1 = await h.op('project-board-mobile', 'mAddTodo', { dir: inbox.id, text: '手机随手记', due: shift(1), repeat: 'every day' }, { reqId: 'same-req-1' });
  const r2 = await h.op('project-board-mobile', 'mAddTodo', { dir: inbox.id, text: '手机随手记', due: shift(1), repeat: 'every day' }, { reqId: 'same-req-1' });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  const inboxText = await fsp.readFile(path.join(inbox.id, '.cindy/todos.md'), 'utf8');
  assert.equal(inboxText.trim().split('\n').length, 1);

  // 所有发出到手机频道的消息均 ≤ 40 KiB
  for (const evt of h.channelEvents['project-board-mobile']) {
    assert.ok(Buffer.byteLength(JSON.stringify(evt), 'utf8') <= 40 * 1024);
  }
  // 未登记目录拒绝
  const bad = await h.op('project-board-mobile', 'mProject', { dir: '/not-registered' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'UNKNOWN_PROJECT');
});

// ---------- 4. 重复待办全周期（方案 1A）与安全边界 ----------
test('重复待办日期计算：过期顺延（1A）、when done、工作日跳过周末、月末夹紧与闰年', async () => {
  const cases = [
    // 每周一（11-23）晚了 3 周在周六 12-12 勾掉 → 直接顺延到下周一 12-14
    { line: '- [ ] 巡检 📅 2026-11-23 🔁 every week', today: '2026-12-12', expectDue: '2026-12-14' },
    // 过期每周一在周一当天 12-14 勾掉 → 跳到下周一 12-21（不重复生成今天）
    { line: '- [ ] 巡检 📅 2026-11-23 🔁 every week', today: '2026-12-14', expectDue: '2026-12-21' },
    // 提前完成（到期 12-18，12-12 勾掉）→ 从原到期日推一期 12-25
    { line: '- [ ] 提前做 📅 2026-12-18 🔁 every week', today: '2026-12-12', expectDue: '2026-12-25' },
    // when done：从实际完成日（今天）算起
    { line: '- [ ] 浇花 📅 2026-12-01 🔁 every 3 days when done', today: '2026-12-12', expectDue: '2026-12-15' },
    // 工作日：周五勾掉 → 下周一
    { line: '- [ ] 晨会 📅 2026-12-11 🔁 every weekday', today: '2026-12-11', expectDue: '2026-12-14' },
    // 月末夹紧：2026-01-31 + 1 月 → 2026-02-28；闰年 2028-01-31 + 1 月 → 2028-02-29
    { line: '- [ ] 月结 📅 2026-01-31 🔁 every month', today: '2026-01-31', expectDue: '2026-02-28' },
    { line: '- [ ] 闰年月结 📅 2028-01-31 🔁 every month', today: '2028-01-31', expectDue: '2028-02-29' },
    // 跨月过期保锚点：2026-01-31 在 2026-03-01 勾掉 → 下期 2026-03-31（不被 2 月 28 永久降级）
    { line: '- [ ] 锚点测试 📅 2026-01-31 🔁 every month', today: '2026-03-01', expectDue: '2026-03-31' },
    // 指定星期：every week on Monday
    { line: '- [ ] 周一例会 📅 2026-12-07 🔁 every week on Monday', today: '2026-12-12', expectDue: '2026-12-14' },
    // 每年：2026-12-12 → 2027-12-12
    { line: '- [ ] 年审 📅 2026-12-12 🔁 every year', today: '2026-12-12', expectDue: '2027-12-12' },
    // 无 📅 的重复待办：从今天推一期
    { line: '- [ ] 备份 🔁 every day', today: '2026-12-12', expectDue: '2026-12-13' },
  ];
  for (const c of cases) {
    const p = makeProject('rep', { '.cindy/todos.md': `${c.line}\n` });
    const rawText = c.line.replace(/^- \[ \] /, '');
    const res = await workerRequest('project/update-todo', { dir: p.id, line: 0, text: rawText, change: { done: true }, today: c.today });
    assert.equal(res.ok, true, c.line);
    assert.equal(res.result.nextRecurring?.due, c.expectDue, `${c.line} @ ${c.today}`);
  }
});

test('0.14.0+ 清单、图标与体检安全边界校验', () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.releaseNotes && manifest.releaseNotes.trim().length > 0);
  assert.deepEqual(manifest.mobile, { channels: ['project-board-mobile'], mainView: 'mobile/main-view.html' });
  assert.ok(fs.statSync(path.join(PLUGIN, 'mobile/main-view.html')).isFile());
  assert.ok(fs.statSync(path.join(PLUGIN, manifest.icon)).size <= 180 * 1024);
  // 不新增高风险宿主权限，也不给新工具标 approval:"auto"
  for (const name of ['list_todos', 'get_today', 'search_board', 'complete_todo', 'add_todo']) {
    const decl = manifest.tools.find((t) => t.name === name);
    assert.ok(decl, `${name} missing`);
    assert.equal(decl.approval, undefined, `${name} must not set auto approval`);
  }
  // 体检动作只走确认弹窗派 AI，不直接静默删 worktree
  const mv = fs.readFileSync(path.join(PLUGIN, 'main-view.js'), 'utf8');
  assert.match(mv, /confirmRelease/);
  assert.match(mv, /worktreesPrompt/);
  assert.match(mv, /changesPrompt/);
});
