'use strict';
// 0.16.0：AI 改待办（update_todo）、推迟到期待办、清理超过 30 天没动的待办。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-016-'));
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
    `${mainSource}\n;return { OPS, MOBILE_OPS, TOOLS, sectionTitle, collectSnapshot, todayData, readTodoLinks, normalTodoLinks, staleAge, textHash, dayNumber, trimSeen, recordTodoAge, refreshDue };`,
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

  return { api, tool, op, store, titles, channelEvents, methods, flags, puts: () => puts };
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
const stale = async (h) => (await h.op('project-board', 'staleTodos')).data.items;

// ---------- 1. update_todo ----------
test('update_todo 只改传入的字段，其他行、子待办、CRLF 原样保留，并返回改前改后', async () => {
  const p = makeProject('看板', { [TODOS]: '# 标题\r\n\r\n## 组\r\n- [ ] 换螺丝 📅 2026-12-10 🔁 every week\r\n  - [ ] 子项\r\n  说明\r\n- [ ] 别的 ⏫\r\n' });
  const h = boot({ projects: [p] });
  const r = await h.tool('update_todo', { project: p.id, todo: { line: 3, text: '换螺丝 📅 2026-12-10 🔁 every week' }, due: '2026-12-18', priority: 'high' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.result.before, { title: '换螺丝', due: '2026-12-10', priority: null, repeat: 'every week' });
  assert.deepEqual(r.result.after, { title: '换螺丝', due: '2026-12-18', priority: 'high', repeat: 'every week' });
  const lines = read(p).split('\r\n');
  assert.match(lines[3], /^- \[ \] 换螺丝 /);
  assert.deepEqual([lines[0], lines[4], lines[5], lines[6]], ['# 标题', '  - [ ] 子项', '  说明', '- [ ] 别的 ⏫']);

  const cleared = await h.tool('update_todo', { project: p.id, todo: { text: '换螺丝' }, title: '换 M4 螺丝', clear: ['due', 'priority', 'repeat'] });
  assert.equal(cleared.ok, true);
  assert.equal(read(p).split('\r\n')[3], '- [ ] 换 M4 螺丝');
  assert.deepEqual(cleared.result.item, { kind: 'todo', line: 3, text: '换 M4 螺丝' });
});

test('update_todo 找不到、多条匹配、没有改动、又设又清、空值和非法值都不写文件', async () => {
  const content = '- [ ] 同名 📅 2026-12-10\n- [ ] 同名 ⏫\n- [ ] 独一份\n';
  const p = makeProject('看板', { [TODOS]: content });
  const h = boot({ projects: [p] });
  const todo = { text: '独一份' };
  for (const args of [
    { todo: { text: '没有这条' }, due: '2026-12-18' },
    { todo: { text: '同名' }, due: '2026-12-18' },
    { todo },
    { todo, clear: [] },
    { todo, due: '2026-12-18', clear: ['due'] },
    { todo, clear: ['title'] },
    { todo, due: '' },
    { todo, title: ' ' },
    { todo, title: '新文字 📅 2026-12-18' },
    { todo, due: '2026-02-30' },
    { todo, priority: 'urgent' },
    { todo, repeat: 'every banana' },
    { todo: {}, due: '2026-12-18' },
  ]) {
    const r = await h.tool('update_todo', { project: p.id, ...args });
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(read(p), content, JSON.stringify(args));
  }
  assert.equal((await h.tool('update_todo', { project: '/没有/这个项目', todo, due: '2026-12-18' })).ok, false);
});

test('同名时优先未完成的那条；改完关联任务跟着改名', async () => {
  const p = makeProject('看板', { [TODOS]: '- [x] 写文案 ✅ 2026-12-01\n- [ ] 写文案 🔼\n' });
  const h = boot({ projects: [p], kv: { todoLinks: { [p.id]: { '写文案 🔼': { taskId: 't1', createdAt: 1000 } } } } });
  const r = await h.tool('update_todo', { project: p.id, todo: { text: '写文案' }, title: '写首页文案', due: '2026-12-18' });
  assert.equal(r.ok, true);
  assert.equal(read(p).split('\n')[0], '- [x] 写文案 ✅ 2026-12-01');
  assert.equal(h.store.kv.todoLinks[p.id][r.result.item.text].taskId, 't1');
  assert.equal(Object.keys(h.store.kv.todoLinks[p.id]).length, 1);
  // 面板里改文字走同一条路
  const res = await h.op('project-board', 'updateTodo', { dir: p.id, line: 1, text: r.result.item.text, change: { title: '再改一次' } });
  assert.equal(res.data.ok, true);
  assert.equal(h.store.kv.todoLinks[p.id][res.data.item.text].taskId, 't1');
});

test('重复待办推迟后规则不变，勾掉后从新日期往后算', async () => {
  for (const [rule, next] of [['every day', '2026-12-19'], ['every weekday', '2026-12-21'], ['every week', '2026-12-25'], ['every week on Monday', '2026-12-21'], ['every month', '2027-01-18']]) {
    const p = makeProject('重复', { [TODOS]: `- [ ] 巡检 📅 2026-12-17 🔁 ${rule}\n` });
    const moved = (await workerRequest('project/update-todo', { dir: p.id, line: 0, text: `巡检 📅 2026-12-17 🔁 ${rule}`, change: { due: '2026-12-18' } })).result;
    assert.equal(moved.item.repeat, rule);
    const done = (await workerRequest('project/update-todo', { dir: p.id, line: 0, text: moved.item.text, change: { done: true }, today: '2026-12-18' })).result;
    assert.equal(done.nextRecurring.due, next, rule);
  }
});

// ---------- 2. 推迟的日期选项（桌面和手机各一份，结果要一致） ----------
test('推迟选项：下周一按今天算，周日只剩明天，跨年正确，和原日期相同的不给', () => {
  const desktop = fs.readFileSync(path.join(PLUGIN, 'main-view.js'), 'utf8');
  const mobile = fs.readFileSync(path.join(PLUGIN, 'mobile/main-view.html'), 'utf8');
  const grab = (src) => /function postponeOptions\([\s\S]*?\n}/.exec(src)[0];
  const fns = [
    new Function('localDate', 'addDays', `${grab(desktop)}; return postponeOptions;`)(day, (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)),
    new Function('localDay', `${grab(mobile)}; return postponeOptions;`)(day),
  ];
  for (const fn of fns) {
    const days = (today, due = null) => fn(today, due).map((x) => `${x.key} ${x.day}`);
    assert.deepEqual(days('2026-12-17'), ['tomorrow 2026-12-18', 'monday 2026-12-21']);
    assert.deepEqual(days('2026-12-20'), ['tomorrow 2026-12-21']); // 周日
    assert.deepEqual(days('2026-12-21'), ['tomorrow 2026-12-22', 'monday 2026-12-28']); // 周一
    assert.deepEqual(days('2026-12-31'), ['tomorrow 2027-01-01', 'monday 2027-01-04']);
    assert.deepEqual(days('2026-12-17', '2026-12-18'), ['monday 2026-12-21']);
  }
});

// ---------- 3. 旧待办 ----------
test('旧待办依据：git 行时间、文件修改时间、看板记录；子待办和到期日一起算', async () => {
  const p = makeProject('有 git', { [TODOS]: '- [ ] 很旧\n- [ ] 父项\n  - [ ] 子项\n- [x] 已完成\n- [ ] 过期久 📅 ' + shift(-35) + '\n- [ ] 刚过期 📅 ' + shift(-5) + '\n- [ ] 以后 📅 ' + shift(9) + '\n' });
  git(p, ['init', '-q']);
  commit(p, 62);
  // 仓库里配置的文本转换命令不能被执行
  const ran = path.join(p.id, 'ran.txt');
  fs.writeFileSync(path.join(p.id, '.git/info/attributes'), '*.md diff=evil\n');
  git(p, ['config', 'diff.evil.textconv', `echo x > "${ran.replace(/\\/g, '/')}"; cat`]);
  fs.writeFileSync(path.join(p.id, TODOS), read(p).replace('子项', '子项改了').concat('- [ ] 还没提交\n'));
  const q = makeProject('没有 git', { [TODOS]: '- [ ] 甲\n- [ ] 乙\n' });
  touch(q, 40);
  const h = boot({ projects: [p, q] });
  const items = await stale(h);
  assert.deepEqual(items.map((t) => [t.title, t.days, t.from]), [['很旧', 62, 'git'], ['过期久', 35, 'due'], ['甲', 40, 'file'], ['乙', 40, 'file']]);
  assert.equal(items[0].project.label, '有 git');
  assert.equal(fs.existsSync(ran), false);

  // 文件刚被改过、没有 git 时，靠看板自己的记录
  touch(q, 0);
  assert.deepEqual((await stale(h)).map((t) => t.title), ['很旧', '过期久']);
  h.store.kv.todoAge = { day: '', seen: { [q.id]: { [h.api.textHash('甲')]: h.api.dayNumber(shift(-31)) } }, kept: {} };
  const bySeen = (await stale(h)).find((t) => t.title === '甲');
  assert.deepEqual([bySeen.days, bySeen.from, bySeen.since], [31, 'seen', shift(-31)]);
});

test('保留 30 天内不再出现，期满重新出现；刚交给任务的、归档的不列', async () => {
  const p = makeProject('看板', { [TODOS]: '- [ ] 甲\n- [ ] 乙\n' });
  touch(p, 90);
  const h = boot({ projects: [p] });
  const content = read(p);
  assert.equal((await h.op('project-board', 'keepTodo', { dir: p.id, title: '甲' })).data.kept, true);
  assert.equal(read(p), content);
  assert.deepEqual((await stale(h)).map((t) => t.title), ['乙']);
  const hash = h.api.textHash('甲');
  h.store.kv.todoAge.kept[p.id][hash] = h.api.dayNumber(shift(-30));
  assert.equal((await stale(h)).length, 1);
  h.store.kv.todoAge.kept[p.id][hash] = h.api.dayNumber(shift(-31));
  assert.equal((await stale(h)).length, 2);
  h.store.kv.todoLinks = { [p.id]: { 乙: { taskId: 't', createdAt: Date.now() } } };
  assert.deepEqual((await stale(h)).map((t) => t.title), ['甲']);
  assert.ok(!JSON.stringify(h.store.kv.todoAge).includes('甲'), '不存正文');
  await h.op('project-board', 'setArchived', { dir: p.id, archived: true });
  assert.equal(h.store.kv.layout.archived[p.id], true);
  assert.deepEqual(await stale(h), []);
});

test('勾掉子待办的 ✅ 日期算动过；没有日期的已勾子项不会把整条算成刚动过', () => {
  const { api } = boot({ projects: [] });
  const at = (n) => new Date(`${n}T12:00:00`).getTime();
  const today = '2026-12-17';
  const own = { text: '父', done: false, doneDate: null, at: at('2026-10-01'), from: 'git' };
  const child = { text: '子', done: true, doneDate: '2026-11-01', at: at('2026-12-16'), from: 'file' };
  assert.deepEqual(api.staleAge({ title: '父', due: null, parts: [own, child] }, { today }), { days: 46, since: '2026-11-01', from: 'done' });
  assert.equal(api.staleAge({ title: '父', due: null, parts: [own, { ...child, doneDate: null }] }, { today }).from, 'git');
  assert.equal(api.staleAge({ title: '父', due: null, parts: [own, { ...child, doneDate: '2026-12-10' }] }, { today }), null);
  assert.equal(api.staleAge({ title: '父', due: '2026-11-17', parts: [own] }, { today }), null); // 正好 30 天不列
  assert.equal(api.staleAge({ title: '父', due: '2026-11-16', parts: [own] }, { today }).days, 31);
});

test('待办文件超过 100 KB 也读全：最后一条照样检查', async () => {
  const p = makeProject('大文件', { [TODOS]: `- [ ] 前面的\n- [ ] 父项\n${'  - [ ] 子项子项子项子项子项\n'.repeat(3000)}` });
  touch(p, 50);
  assert.deepEqual((await stale(boot({ projects: [p] }))).map((t) => [t.title, t.children]), [['前面的', 0], ['父项', 3000]]);
});

// ---------- 4. 每日记录和定时刷新 ----------
test('定时扫描从不查 git，一天只写一次记录，读不到的项目保留、移除的清掉', async () => {
  const p = makeProject('看板', { [TODOS]: '- [ ] 甲\n- [ ] 乙\n' });
  let now = new Date(2026, 11, 17, 10).getTime();
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const projects = [p];
  const h = boot({ projects, Clock, kv: { other: '别的设置', todoAge: { day: '2026-12-16', seen: { [p.id]: { [boot({ projects: [] }).api.textHash('甲')]: 20000 }, '/已移除': { aaaaaaaa: 1 } }, kept: {} } } });
  const ageOf = () => h.store.kv.todoAge;
  await h.api.refreshDue();
  assert.equal(ageOf().day, '2026-12-17');
  assert.equal(ageOf().seen[p.id][h.api.textHash('甲')], 20000, '第一次见到的日期不变');
  assert.equal(ageOf().seen[p.id][h.api.textHash('乙')], h.api.dayNumber('2026-12-17'));
  assert.equal(ageOf().seen['/已移除'], undefined);
  assert.equal(h.store.kv.other, '别的设置');
  const puts = h.puts();
  for (let i = 0; i < 3; i++) { now += 11 * 60 * 1000; await h.api.refreshDue(); }
  assert.equal(h.puts(), puts);

  now += 86400000;
  fs.rmSync(path.join(p.id, TODOS));
  fs.mkdirSync(path.join(p.id, TODOS)); // 待办文件读不了
  const before = JSON.stringify(ageOf().seen);
  await h.api.recordTodoAge([], new Set([p.id]), '2026-12-18');
  assert.equal(JSON.stringify(ageOf().seen), before);
  assert.ok(!h.methods.includes('project/stale-todos'));
});

test('看板记录读不到时不写，不会盖掉其他设置；条数有上限且留最早的', async () => {
  const p = makeProject('看板', { [TODOS]: '- [ ] 甲\n' });
  const h = boot({ projects: [p], kv: { other: 1 } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const puts = h.puts();
  h.flags.kvDown = true;
  assert.equal((await h.op('project-board', 'keepTodo', { dir: p.id, title: '甲' })).ok, false);
  assert.equal(h.puts(), puts);
  const many = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [i.toString(16).padStart(8, '0'), 20000 + i]));
  const kept = h.api.trimSeen({ a: many }, 1000).a;
  assert.equal(Object.keys(kept).length, 1000);
  assert.equal(Math.max(...Object.values(kept)), 20999);
});

// ---------- 5. 手机 ----------
test('手机：改日期、保留、删除，旧待办分页不重查且回包不超 40 KiB', async () => {
  const rows = Array.from({ length: 300 }, (_, i) => `- [ ] 第 ${i} 条${'长'.repeat(90)}`);
  const p = makeProject('看板', { [TODOS]: `${rows.join('\n')}\n` });
  touch(p, 50);
  const h = boot({ projects: [p] });
  const m = (name, args) => h.op('project-board-mobile', name, args);
  const all = [];
  let offset = 0;
  while (offset !== null) {
    const res = await m('mStale', { offset });
    assert.equal(res.ok, true, res.code);
    assert.ok(Buffer.byteLength(JSON.stringify(res), 'utf8') <= 40 * 1024);
    all.push(...res.data.items);
    offset = res.data.next;
  }
  assert.equal(all.length, 300);
  assert.equal(new Set(all.map((t) => t.line)).size, 300);
  assert.equal(h.methods.filter((x) => x === 'project/stale-todos').length, 1);

  const [a, b, c] = all;
  assert.deepEqual((await m('mSetDue', { dir: p.id, line: a.line, text: a.text, due: '2026-12-18' })).data, { from: null, due: '2026-12-18' });
  assert.equal((await m('mSetDue', { dir: p.id, line: a.line, text: a.text, due: '2026-12-19' })).code, 'CHANGED');
  assert.equal((await m('mSetDue', { dir: p.id, line: b.line, text: b.text })).ok, false);
  assert.equal((await m('mRemoveTodo', { dir: p.id, line: b.line, text: b.text })).ok, true);
  assert.equal((await m('mKeepTodo', { dir: p.id, title: c.title })).ok, true);
  assert.equal(read(p).split('\n').length, 300);
  assert.match(read(p).split('\n')[0], /📅 2026-12-18$/);
});

// ---------- 6. 文案和清单 ----------
test('推迟与清理的文案：桌面和手机 10 种语言键齐全、占位符一致、两边相同', () => {
  const html = fs.readFileSync(path.join(PLUGIN, 'mobile/main-view.html'), 'utf8');
  const at = html.indexOf('const STRINGS = {');
  const mobile = new Function(`${html.slice(at, html.indexOf('\n};', at) + 3)}; return STRINGS;`)();
  const desktop = new Function(`${fs.readFileSync(path.join(PLUGIN, 'main-view-i18n.js'), 'utf8')}; return STRINGS;`)();
  const holes = (s) => (s.match(/\{\w+\}/g) || []).sort();
  for (const lang of Object.keys(desktop)) {
    for (const part of ['later', 'stale']) {
      assert.deepEqual(mobile[lang][part], desktop[lang][part], `${lang}.${part}`);
      for (const [key, value] of Object.entries(desktop.en[part])) {
        assert.ok(desktop[lang][part][key], `${lang}.${part}.${key}`);
        assert.deepEqual(holes(desktop[lang][part][key]), holes(value), `${lang}.${part}.${key}`);
      }
    }
  }
});

test('0.16 清单：update_todo 不自动批准、没有新增宿主权限，手册列入仅主人可写', () => {
  const tool = manifest.tools.find((t) => t.name === 'update_todo');
  assert.deepEqual(tool.parameters.required, ['project', 'todo']);
  assert.equal(tool.approval, undefined);
  const manual = fs.readFileSync(path.join(PLUGIN, 'manual/capture/MANUAL.md'), 'utf8');
  assert.match(manual, /也不要调用[^。]*`update_todo`/);
});
