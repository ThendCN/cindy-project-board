'use strict';
// 0.13：截止日期提醒和定时日报 / 周报。把 main.js 放进假宿主里运行，node 请求转给真实的 node/worker.cjs，
// 检查到期分类、侧栏和工具栏标题、定时的时段计算，以及到点后写进收集箱 .cindy/reports/ 的文件。
// 运行：node --test tests/*.test.cjs
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
require('./temp-state-dir.cjs');

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const source = fs.readFileSync(path.join(PLUGIN, 'main.js'), 'utf8');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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

/**
 * 在假宿主里运行 main.js。projects：[{ id, label, tasks }]；kv 是插件 /kv 的内容（会被 PUT 改写）。
 * 返回 main.js 里的函数、发布过的标题和发给主视图的事件。
 */
function run({ projects, kv = {}, locale = 'en', consumers = [] }) {
  const titles = [];
  const events = [];
  const store = { kv: structuredClone(kv) };
  const cindy = {
    onHostMessage: () => {},
    request: async () => ({ ok: true, context: { locale } }),
    ping: async () => ({ ok: true, nativeUiConsumers: consumers }),
    send: async () => ({ ok: true }),
    targets: { list: async () => ({ targets: projects.map(({ id, label }) => ({ kind: 'project', id, label, detail: id })) }) },
    observe: { projectTasks: async ({ project }) => ({ tasks: projects.find((p) => p.id === project)?.tasks || [] }) },
    node: { request: ({ entry, method, params }) => (entry ? Promise.resolve({ ok: false, message: 'TOOL_MISSING' }) : workerRequest(method, params)) },
    ui: {
      hasConsumers: () => true,
      updateContribution: async (id, build, target) => { titles.push([id, target?.sessionId, build().title]); return { ok: true }; },
    },
  };
  const fetchFake = async (url, init) => {
    if (url === '/kv' && init?.method === 'PUT') { store.kv = JSON.parse(init.body); return { ok: true, json: async () => ({}) }; }
    if (url === '/kv') return { ok: true, json: async () => structuredClone(store.kv) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  class Channel { postMessage(m) { events.push(m); } }
  const api = new Function('cindy', 'BroadcastChannel', 'fetch', `${source}\n;return { dueSummary, refreshDue, reportSlot, normalReports, checkReports, setReportSettings, reportSettings, sectionTitle, collectSnapshot, todayData, OPS, get dueState() { return dueState; } };`)(cindy, Channel, fetchFake);
  return { api, titles, events, store };
}

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `project-board-013-${name}-`));
}
function writeTodos(dir, content) {
  fs.mkdirSync(path.join(dir, '.cindy'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.cindy', 'todos.md'), content);
}
function gitRepo(dir, email) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', email);
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  return git;
}

test('到期分类：已过期、今天、明天，更晚的不算；过期在前，同一天按重要程度；「到期」数不含明天', () => {
  const { api } = run({ projects: [] });
  const a = { id: '/a', label: 'A' };
  const b = { id: '/b', label: 'B' };
  const today = '2026-12-10';
  const res = api.dueSummary([
    { project: a, todos: [
      { line: 1, text: 'x 📅 2026-12-11', title: 'x', due: '2026-12-11' },
      { line: 2, text: 'y 📅 2026-12-10', title: 'y', due: '2026-12-10', priority: 'low' },
      { line: 3, text: 'z', title: 'z', due: null },
      { line: 4, text: 'w 📅 2026-12-20', title: 'w', due: '2026-12-20' },
    ] },
    { project: b, todos: [
      { line: 1, text: 'old 📅 2026-12-01', title: 'old', due: '2026-12-01' },
      { line: 2, text: 'hi 📅 2026-12-10 ⏫', title: 'hi', due: '2026-12-10', priority: 'high' },
    ] },
  ], today);
  assert.deepEqual(res.counts, { overdue: 1, today: 2, tomorrow: 1 });
  assert.deepEqual(res.items.map((t) => [t.title, t.when]), [['old', 'overdue'], ['hi', 'today'], ['y', 'today'], ['x', 'tomorrow']]);
  assert.deepEqual(res.byProject, { '/a': 1, '/b': 2 });
  // 跨月、跨年的「明天」
  assert.equal(api.dueSummary([{ project: a, todos: [{ line: 1, text: 't', due: '2027-01-01' }] }], '2026-12-31').counts.tomorrow, 1);
});

test('侧栏分区标题：有到期待办时最前面加「N 到期」，没有就和以前一样', () => {
  const { api } = run({ projects: [] });
  assert.equal(api.sectionTitle({ awaiting: 0, error: 0, running: 1, done: 2 }, { overdue: 1, today: 1, tomorrow: 3 }), '2 due · 1 running · 2 done');
  assert.equal(api.sectionTitle({ awaiting: 0, error: 0, running: 1, done: 0 }, { overdue: 0, today: 0, tomorrow: 3 }), '1 running');
  assert.equal(api.sectionTitle({ awaiting: 0, error: 0, running: 0, done: 0 }, { overdue: 0, today: 1, tomorrow: 0 }), '1 due');
  assert.equal(api.sectionTitle({ awaiting: 0, error: 0, running: 0, done: 0 }), 'Tasks');
});

test('后台重算到期：读所有未归档项目的待办，快照带上到期组；归档的项目不算', async () => {
  const a = tempDir('due-a');
  const b = tempDir('due-b');
  writeTodos(a, `- [ ] 过期了 📅 ${shift(-2)}\n- [ ] 今天交 📅 ${shift(0)} ⏫\n- [ ] 明天 📅 ${shift(1)}\n- [x] 做完的 📅 ${shift(-1)}\n- [ ] 下周 📅 ${shift(7)}\n`);
  writeTodos(b, `- [ ] 归档项目里的 📅 ${shift(-1)}\n`);
  const { api, events } = run({ projects: [{ id: a, label: 'A' }, { id: b, label: 'B' }], kv: { layout: { groups: [], of: {}, archived: { [b]: true } } } });
  await api.refreshDue();
  assert.deepEqual(api.dueState.counts, { overdue: 1, today: 1, tomorrow: 1 });
  assert.deepEqual(api.dueState.items.map((t) => t.title), ['过期了', '今天交', '明天']);
  assert.equal(api.dueState.items[1].priority, 'high');
  assert.ok(events.some((e) => e.name === 'due-changed'));
  const snap = await api.collectSnapshot();
  assert.deepEqual(snap.due.counts, { overdue: 1, today: 1, tomorrow: 1 });
  assert.equal(snap.due.items.length, 3);
  // 没变化时不再发事件
  const before = events.length;
  await api.refreshDue();
  assert.equal(events.length, before);
});

test('工具栏「待办」按钮：带上任务所在项目的到期数（已过期 + 今天）', async () => {
  const a = tempDir('quick');
  writeTodos(a, `- [ ] 一 📅 ${shift(-1)}\n- [ ] 二 📅 ${shift(0)}\n- [ ] 三 📅 ${shift(1)}\n- [ ] 四\n`);
  const { titles } = run({ projects: [{ id: a, label: 'A', tasks: [{ id: 's1', status: 'idle' }] }], consumers: [{ id: 'composer-quick', sessionId: 's1' }], locale: 'zh-CN' });
  await wait(1200);
  assert.equal(titles.filter(([id]) => id === 'composer-quick').at(-1)[2], '待办 4 · 2 到期');
});

test('「今天」页的数据：未归档项目的未完成待办和没归档的任务', async () => {
  const a = tempDir('today');
  writeTodos(a, `- [ ] 写周报 📅 ${shift(0)}\n- [x] 旧的\n`);
  const { api } = run({ projects: [{ id: a, label: 'A', tasks: [
    { id: 't1', title: '跑着', status: 'running', lastActivityAt: 2, archived: false },
    { id: 't2', title: '归档了', status: 'done', lastActivityAt: 1, archived: true },
  ] }] });
  const res = await api.todayData();
  assert.equal(res.today, shift(0));
  assert.deepEqual(res.rows[0].todos.map((t) => [t.title, t.due]), [['写周报', shift(0)]]);
  assert.deepEqual(res.rows[0].tasks.map((t) => t.id), ['t1']);
});

test('定时时段：日报取最近一次到点的那天，周报取最近一次到点的那周（周一的日期），统计那天（那周）整段', () => {
  const { api } = run({ projects: [] });
  const s = api.normalReports({ daily: { on: true, time: '18:30' }, weekly: { on: true, day: 5, time: '18:30' } });
  // 2026-12-10 是周四
  const thu1000 = new Date(2026, 11, 10, 10, 0).getTime();
  const thu1900 = new Date(2026, 11, 10, 19, 0).getTime();
  let slot = api.reportSlot('daily', s, thu1000);
  assert.equal(slot.key, '2026-12-09');
  assert.equal(slot.since, new Date(2026, 11, 9).getTime());
  assert.equal(slot.until, new Date(2026, 11, 10).getTime());
  slot = api.reportSlot('daily', s, thu1900);
  assert.equal(slot.key, '2026-12-10');
  assert.equal(slot.until, new Date(2026, 11, 11).getTime());
  // 周五 18:30：周四时最近一次是上周五，那周的周一是 11-30
  slot = api.reportSlot('weekly', s, thu1900);
  assert.equal(slot.key, '2026-11-30');
  assert.equal(slot.until, new Date(2026, 11, 7).getTime());
  const fri1900 = new Date(2026, 11, 11, 19, 0).getTime();
  slot = api.reportSlot('weekly', s, fri1900);
  assert.equal(slot.key, '2026-12-07');
  assert.equal(slot.since, new Date(2026, 11, 7).getTime());
  assert.equal(slot.until, new Date(2026, 11, 14).getTime());
  // 周日的周报算周一到周日
  const sun = api.normalReports({ weekly: { on: true, day: 0, time: '20:00' } });
  slot = api.reportSlot('weekly', sun, new Date(2026, 11, 13, 21, 0).getTime());
  assert.equal(slot.key, '2026-12-07');
  // 设置不合法时用默认：18:30、周五、都关
  assert.deepEqual(api.normalReports({ daily: { on: 'yes', time: '25:00' }, weekly: { day: 9 } }).daily, { on: false, time: '18:30' });
  assert.equal(api.normalReports(null).weekly.day, 5);
});

test('打开定时：默认都关；刚打开不补当前时段；没有收集箱时打不开', async () => {
  const p = tempDir('settings');
  const { api, store } = run({ projects: [{ id: p, label: 'P' }] });
  let st = await api.reportSettings();
  assert.deepEqual([st.daily.on, st.weekly.on, st.inbox], [false, false, null]);
  await assert.rejects(api.setReportSettings({ daily: { on: true, time: '18:30' }, weekly: { on: false, day: 5, time: '18:30' } }), /NO_INBOX/);
  await assert.rejects(api.setReportSettings({ daily: { on: true, time: '9:00' }, weekly: { on: false, day: 5, time: '18:30' } }), /INVALID_SETTINGS/);

  const inbox = tempDir('inbox');
  const h = run({ projects: [{ id: inbox, label: '收集箱' }] });
  st = await h.api.setReportSettings({ daily: { on: true, time: '00:00' }, weekly: { on: false, day: 5, time: '18:30' } });
  assert.equal(st.daily.on, true);
  assert.equal(st.inbox.label, '收集箱');
  assert.equal(h.store.kv.reports.done.daily, shift(0)); // 今天这次算已处理
  await h.api.checkReports();
  assert.equal(fs.existsSync(path.join(inbox, '.cindy', 'reports')), false);
  assert.equal(store.kv.reports, undefined);
});

test('到点生成：写进收集箱的 .cindy/reports/，内容和弹窗一样；同一时段不再生成；已有同名文件不覆盖', async () => {
  const inbox = tempDir('inbox-gen');
  const repo = tempDir('repo');
  const git = gitRepo(repo, 'me@example.com');
  writeTodos(repo, `- [x] 写测试 ✅ ${shift(0)}\n- [ ] 没做完\n`);
  git('add', '-A');
  git('commit', '-q', '-m', '加日报测试');
  git('-c', 'user.email=other@example.com', 'commit', '-q', '--allow-empty', '-m', '别人的提交');
  const projects = [
    { id: inbox, label: '收集箱' },
    { id: repo, label: 'Repo', tasks: [{ id: 't1', title: '做完的任务', status: 'done', lastActivityAt: Date.now() - 1000, archived: false }] },
  ];
  const { api, store, events } = run({ projects, locale: 'zh-CN', kv: { reports: { daily: { on: true, time: '00:00' } }, style: 'b' } });
  await wait(50);
  await api.checkReports();
  const file = path.join(inbox, '.cindy', 'reports', `日报-${shift(0)}.md`);
  const content = fs.readFileSync(file, 'utf8');
  assert.match(content, new RegExp(`^## 日报 ${shift(0)}\\n\\n### Repo\\n`));
  assert.match(content, /- 完成待办（1）：写测试/);
  assert.match(content, /- 完成任务（1）：做完的任务/);
  assert.match(content, /- 提交（1）：`[0-9a-f]{7}` 加日报测试/);
  assert.doesNotMatch(content, /别人的提交/);
  assert.equal(store.kv.reports.done.daily, shift(0));
  assert.equal(store.kv.reports.latest.name, `日报-${shift(0)}.md`);
  assert.equal(store.kv.reports.latest.dir, inbox);
  assert.equal(store.kv.style, 'b'); // 其他键保留
  assert.ok(events.some((e) => e.name === 'report-generated'));
  // 同一时段不再生成
  fs.writeFileSync(file, '我改过');
  await api.checkReports();
  assert.equal(fs.readFileSync(file, 'utf8'), '我改过');
  // 时段没处理过，但同名文件已存在：不覆盖
  store.kv.reports.done.daily = null;
  await api.checkReports();
  assert.equal(fs.readFileSync(file, 'utf8'), '我改过');
  assert.equal(store.kv.reports.done.daily, shift(0));
  // 主视图「查看」读到的是文件内容
  const doc = await api.OPS.readReport({ dir: inbox, name: `日报-${shift(0)}.md` });
  assert.equal(doc.content, '我改过');
});

test('没有内容不生成文件；没有收集箱时记下错误、不每分钟重试', async () => {
  const inbox = tempDir('inbox-empty');
  const quiet = tempDir('quiet');
  const h = run({ projects: [{ id: inbox, label: 'Inbox' }, { id: quiet, label: 'Quiet' }], kv: { reports: { daily: { on: true, time: '00:00' }, weekly: { on: true, day: new Date().getDay(), time: '00:00' } } } });
  await h.api.checkReports();
  assert.equal(fs.existsSync(path.join(inbox, '.cindy', 'reports')), false);
  assert.deepEqual(h.store.kv.reports.done, { daily: h.api.reportSlot('daily', h.api.normalReports(h.store.kv.reports), Date.now()).key, weekly: h.api.reportSlot('weekly', h.api.normalReports(h.store.kv.reports), Date.now()).key });
  assert.equal(h.store.kv.reports.latest, null);

  const g = run({ projects: [{ id: quiet, label: 'Quiet' }], kv: { reports: { daily: { on: true, time: '00:00' } } } });
  await g.api.checkReports();
  assert.equal(g.store.kv.reports.error.code, 'NO_INBOX');
  assert.equal(g.store.kv.reports.done.daily, shift(0));
});

test('清单没有新增权限：只改版本号和更新说明', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'ghost.json'), 'utf8'));
  assert.equal(manifest.notify, undefined);
  assert.equal(manifest.badge, undefined);
  assert.equal(manifest.agent.schedule, undefined);
  assert.deepEqual(Object.keys(manifest.agent).sort(), ['companions', 'hostTools', 'observe', 'targets', 'tasks']);
});

test('工作进程写报告：文件名必须是「类型-日期.md」；reports 目录指向项目外时拒绝；读不存在的返回 null', async (t) => {
  const dir = tempDir('write-report');
  const call = async (method, params) => {
    const res = await workerRequest(method, params);
    if (!res.ok) throw new Error(res.message);
    return res.result;
  };
  for (const name of ['../x-2026-12-10.md', 'a/b-2026-12-10.md', 'daily.md', '.daily-2026-12-10.md', 'daily-2026-12-10.txt', ' daily-2026-12-10.md']) {
    await assert.rejects(call('project/write-report', { dir, name, content: 'x' }), /name must/, name);
  }
  await assert.rejects(call('project/write-report', { dir, name: 'daily-2026-12-10.md', content: '' }), /content/);
  assert.deepEqual(await call('project/write-report', { dir, name: 'daily-2026-12-10.md', content: 'a' }), { ok: true, existed: false });
  assert.deepEqual(await call('project/write-report', { dir, name: 'daily-2026-12-10.md', content: 'b' }), { ok: true, existed: true });
  assert.equal(fs.readFileSync(path.join(dir, '.cindy', 'reports', 'daily-2026-12-10.md'), 'utf8'), 'a');
  assert.deepEqual(await call('project/read-report', { dir, name: 'daily-2026-12-10.md' }), { content: 'a', truncated: false });
  assert.equal(await call('project/read-report', { dir, name: 'daily-2026-12-11.md' }), null);

  const other = tempDir('outside');
  const dir2 = tempDir('linked');
  fs.mkdirSync(path.join(dir2, '.cindy'));
  try {
    fs.symlinkSync(other, path.join(dir2, '.cindy', 'reports'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    t.skip(`建不了软链接：${err.code}`);
    return;
  }
  await assert.rejects(call('project/write-report', { dir: dir2, name: 'daily-2026-12-10.md', content: 'x' }), /OUTSIDE_PROJECT/);
  assert.deepEqual(fs.readdirSync(other), []);
});
