'use strict';
// 插件工具的测试：把 main.js 放进假的 cindy 宿主里运行，node 请求转给真实的 node/worker.cjs，
// 走一遍「Agent 调工具 → main.js 校验项目 → 工作进程写文件 → 交卷」，在临时目录里检查结果。
// 运行：node --test tests/*.test.cjs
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

let child;
let tunnelChild; // node/tunnel.cjs：端口登记在它那里
let stateDir;
let nextId = 1;
let registered = []; // 假宿主里已登记的项目
const waiting = new Map();
const results = new Map(); // callId → 交卷回调
const events = []; // main.js 发给主视图的事件
let hostMessage;

class FakeChannel {
  constructor() {
    FakeChannel.instance = this;
  }
  postMessage(message) {
    events.push(message);
  }
}

const cindy = {
  onHostMessage: (fn) => { hostMessage = fn; },
  send: (message) => {
    results.get(message.callId)(message);
    results.delete(message.callId);
  },
  targets: {
    list: async () => ({ targets: registered.map(({ id, label }) => ({ kind: 'project', id, label, detail: id })) }),
  },
  // 和宿主一样，把 main.js 的请求转给工作进程，并把回复包成 {ok,result} / {ok,message}。
  node: {
    request: ({ entry, method, params }) => new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, (msg) => resolve(msg.error ? { ok: false, message: msg.error.message } : { ok: true, result: msg.result }));
      (entry === 'node/tunnel.cjs' ? tunnelChild : child).stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }),
  },
};

before(() => {
  child = spawn(process.execPath, [path.join(PLUGIN, manifest.node.entry)], { stdio: ['pipe', 'pipe', 'inherit'] });
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-tools-state-'));
  tunnelChild = spawn(process.execPath, [path.join(PLUGIN, 'node', 'tunnel.cjs')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, PROJECT_BOARD_STATE_DIR: stateDir } });
  for (const proc of [child, tunnelChild]) {
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id === undefined) return; // 工作进程的通知
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    });
  }
  new Function('cindy', 'BroadcastChannel', fs.readFileSync(path.join(PLUGIN, 'main.js'), 'utf8'))(cindy, FakeChannel);
});
after(() => {
  child.kill();
  tunnelChild.kill();
});

/** 模拟一次 Agent 工具调用，返回 main.js 交的卷。 */
function tool(name, args) {
  const callId = `call-${nextId++}`;
  return new Promise((resolve) => {
    results.set(callId, resolve);
    hostMessage({ type: 'tool-call', callId, tool: name, args });
  });
}

/** 模拟主视图经 BroadcastChannel 发一个请求，返回 main.js 的回执。 */
async function op(name, args) {
  const reqId = `req-${nextId++}`;
  await FakeChannel.instance.onmessage({ data: { type: 'req', reqId, op: name, args } });
  return events.find((e) => e.type === 'res' && e.reqId === reqId);
}

async function project(label, files = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'project-board-tools-'));
  for (const [rel, content] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fsp.writeFile(path.join(dir, rel), content);
  }
  registered.push({ id: dir, label });
  return dir;
}
const read = (dir, rel) => fsp.readFile(path.join(dir, rel), 'utf8');

test('list_projects 返回项目 id、名称和介绍开头，没有介绍时为 null', async () => {
  registered = [];
  const a = await project('看板', { '.cindy/project.md': '# 项目看板\n\n总览项目' });
  const b = await project('收集箱');
  const res = await tool('list_projects', {});
  assert.equal(res.ok, true);
  assert.deepEqual(res.result, {
    projects: [
      { id: a, name: '看板', intro: '# 项目看板 总览项目' },
      { id: b, name: '收集箱', intro: null },
    ],
  });
});

test('add_todo 写入待办并交回 item；remove_item 用它撤销后文件恢复原样', async () => {
  const dir = await project('看板', { '.cindy/todos.md': '# 待办\n- [ ] 已有\n' });
  const before = await read(dir, '.cindy/todos.md');
  const added = await tool('add_todo', { project: dir, text: '支持  搜索' });
  assert.equal(added.ok, true);
  assert.deepEqual(added.result.item, { kind: 'todo', line: 2, text: '支持 搜索' });
  assert.equal(await read(dir, '.cindy/todos.md'), `${before}- [ ] 支持 搜索\n`);

  const removed = await tool('remove_item', { project: dir, item: added.result.item });
  assert.equal(removed.ok, true);
  assert.equal(await read(dir, '.cindy/todos.md'), before);
});

test('待办文件有分组时，add_todo 交回新条目本身，remove_item 用它撤销后文件恢复原样', async () => {
  const before = '# 待办\n\n## 工程\n- [ ] 已有\n';
  const dir = await project('看板', { '.cindy/todos.md': before });
  const added = await tool('add_todo', { project: dir, text: '新的' });
  assert.deepEqual(added.result.item, { kind: 'todo', line: 2, text: '新的' });

  assert.equal((await tool('remove_item', { project: dir, item: added.result.item })).ok, true);
  assert.equal(await read(dir, '.cindy/todos.md'), before);
});

test('add_note 写入资料并交回 item；remove_item 用它撤销', async () => {
  const dir = await project('收集箱');
  const added = await tool('add_note', { project: dir, text: '灵感：\n做个搜索' });
  assert.equal(added.ok, true);
  assert.equal(added.result.item.kind, 'note');
  assert.match(await read(dir, '.cindy/project-knowledge/notes.md'), /灵感：\n做个搜索\n$/);

  assert.equal((await tool('remove_item', { project: dir, item: added.result.item })).ok, true);
  assert.equal(await read(dir, '.cindy/project-knowledge/notes.md'), '');
});

test('未登记的目录一律拒绝，不写文件', async () => {
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'project-board-outside-'));
  for (const [name, args] of [
    ['add_todo', { project: outside, text: '不该写入' }],
    ['add_note', { project: outside, text: '不该写入' }],
    ['remove_item', { project: outside, item: { kind: 'note', id: 'x' } }],
    ['add_todo', { text: '没传项目' }],
  ]) {
    const res = await tool(name, args);
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'UNKNOWN_PROJECT');
    assert.match(res.message, /list_projects/);
  }
  assert.deepEqual(await fsp.readdir(outside), []);
});

test('项目从 Cindy 移除后立即不能再写，不依赖之前的缓存', async () => {
  const dir = await project('临时');
  assert.equal((await tool('add_todo', { project: dir, text: '第一条' })).ok, true);
  registered = registered.filter((p) => p.id !== dir);
  const res = await tool('add_todo', { project: dir, text: '第二条' });
  assert.equal(res.errorCode, 'UNKNOWN_PROJECT');
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 第一条\n');
});

test('内容不合法时交失败卷并说明原因，不写文件', async () => {
  const dir = await project('看板');
  const res = await tool('add_todo', { project: dir, text: '   ' });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'TOOL_FAILED');
  assert.match(res.message, /1-500/);
  await assert.rejects(read(dir, '.cindy/todos.md'), { code: 'ENOENT' });
});

test('要撤销的条目已不存在或 item 不合法时报错，不改文件', async () => {
  const content = '- [ ] 重复\n- [ ] 重复\n';
  const dir = await project('看板', { '.cindy/todos.md': content });
  const gone = await tool('remove_item', { project: dir, item: { kind: 'todo', text: '没有这条' } });
  assert.equal(gone.errorCode, 'ITEM_NOT_FOUND');
  // 没有行号又有两条同样文字时不猜
  assert.equal((await tool('remove_item', { project: dir, item: { kind: 'todo', text: '重复' } })).errorCode, 'ITEM_NOT_FOUND');
  assert.equal((await tool('remove_item', { project: dir, item: { kind: 'other' } })).errorCode, 'INVALID_ITEM');
  assert.equal((await tool('remove_item', { project: dir })).errorCode, 'INVALID_ITEM');
  assert.equal(await read(dir, '.cindy/todos.md'), content);
});

test('写入成功后通知主视图刷新；只读和失败的调用不通知', async () => {
  const dir = await project('看板');
  events.length = 0;
  await tool('list_projects', {});
  await tool('add_todo', { project: dir, text: '  ' });
  assert.deepEqual(events, []);
  const added = await tool('add_todo', { project: dir, text: '新的' });
  assert.deepEqual(events, [{ type: 'event', name: 'board-changed', dropped: 0 }]);
  await tool('remove_item', { project: dir, item: added.result.item });
  assert.equal(events.length, 2);
});

test('propose_knowledge 只把知识放进候选区，并通知主视图刷新', async () => {
  const dir = await project('看板');
  events.length = 0;
  const res = await tool('propose_knowledge', { project: dir, kind: 'term', file: 'terms.md', text: '伙伴：常驻的 Agent', evidence: 'docs/product-rules' });
  assert.equal(res.ok, true);
  assert.equal(res.result.project, dir);
  assert.ok(res.result.id);
  assert.deepEqual(events, [{ type: 'event', name: 'board-changed', dropped: 0 }]);
  await assert.rejects(read(dir, '.cindy/project-knowledge/terms.md'), { code: 'ENOENT' });
});

test('propose_knowledge 不合规时把原因交给 Agent；未登记的目录拒绝', async () => {
  const dir = await project('看板');
  const bad = await tool('propose_knowledge', { project: dir, kind: 'term', file: 'TOC.md', text: '内容', evidence: '依据' });
  assert.equal(bad.errorCode, 'TOOL_FAILED');
  assert.match(bad.message, /file/);
  const outside = await tool('propose_knowledge', { project: '/not-registered', kind: 'term', file: 'a.md', text: '内容', evidence: '依据' });
  assert.equal(outside.errorCode, 'UNKNOWN_PROJECT');
});

test('allocate_port 给项目分配端口并交回全部端口；重复申请交回原端口、不再通知；别的项目的端口交 PORT_TAKEN', async () => {
  const a = await project('看板');
  const b = await project('官网');
  events.length = 0;
  const web = await tool('allocate_port', { project: a, name: 'web' });
  assert.equal(web.ok, true);
  assert.equal(web.result.project, a);
  assert.equal(web.result.existing, false);
  assert.ok(web.result.port >= 4100);
  assert.deepEqual(events, [{ type: 'event', name: 'board-changed', dropped: 0 }]);

  const api = await tool('allocate_port', { project: a, name: 'api' });
  assert.deepEqual(api.result.ports, [{ name: 'web', port: web.result.port }, { name: 'api', port: api.result.port }]);
  const again = await tool('allocate_port', { project: a, name: 'web' });
  assert.deepEqual([again.result.port, again.result.existing], [web.result.port, true]);
  assert.equal(events.length, 2);

  const taken = await tool('allocate_port', { project: b, name: 'web', port: web.result.port });
  assert.equal(taken.errorCode, 'PORT_TAKEN');
  assert.match(taken.message, /Omit port/);
  assert.equal((await tool('allocate_port', { project: '/not-registered', name: 'web' })).errorCode, 'UNKNOWN_PROJECT');
});

test('ghost.json 声明的工具都有实现，手册目录存在', async () => {
  // 侧栏分区页面和任务菜单专用的工具只对页面可见，AI 看不到；它们在 sidebar-section.test.cjs、extract-knowledge.test.cjs 里测。
  const pageOnly = Object.keys(manifest.mcpApps.ui.tools).filter((name) => manifest.mcpApps.ui.tools[name].visibility.join() === 'app');
  assert.deepEqual(pageOnly.sort(), ['board_capture', 'board_complete', 'board_extract_knowledge', 'board_panel_allocate_port', 'board_panel_snapshot', 'board_panel_toggle_todo', 'board_sidebar_open_task', 'board_sidebar_snapshot', 'board_sidebar_wait']);
  const modelTools = manifest.tools.filter((t) => !pageOnly.includes(t.name));
  assert.deepEqual(modelTools.map((t) => t.name).sort(), ['add_note', 'add_todo', 'allocate_port', 'complete_todo', 'get_today', 'list_projects', 'list_todos', 'propose_knowledge', 'propose_rules', 'remove_item', 'search_board', 'suggest_todos', 'update_todo']);
  for (const t of modelTools) {
    const res = await tool(t.name, { project: '/not-registered', name: 'web', query: 'abc', todo: { text: 'x' }, title: 'y', item: { kind: 'note', id: 'x' } });
    assert.ok(res.ok || res.errorCode === 'UNKNOWN_PROJECT', `${t.name}: ${res.message}`);
  }
  // 宿主装插件时要求 whenToUse 在 300 字符以内，超了直接装不上
  for (const file of ['ghost.json', ...Object.values(manifest.locales)]) {
    const m = JSON.parse(fs.readFileSync(path.join(PLUGIN, file), 'utf8'));
    assert.ok(m.whenToUse.length <= 300, file);
    // 市场简介也有 300 字符上限，并且要写明侧栏只读标题和状态、公开访问谁能发请求
    assert.ok(m.description.length >= 1 && m.description.length <= 300, `${file} description ${m.description.length}`);
  }
  for (const item of manifest.manual.items) {
    assert.ok(fs.statSync(path.join(PLUGIN, item.dir, 'MANUAL.md')).isFile());
  }
});

test('主视图的全文搜索跨所有已登记项目，只交回有命中的项目并带上项目名', async () => {
  registered = [];
  const a = await project('看板', { '.cindy/todos.md': '- [ ] 加搜索框\n' });
  await project('空项目');
  const c = await project('收集箱', { '.cindy/project-knowledge/notes.md': '## 2026-12-01 10:00 #abcdef\n\n搜索要支持多个词\n' });
  const res = await op('search', { query: '搜索' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.data.results.map((r) => [r.project, r.hits.map((h) => h.kind)]), [
    [{ id: a, label: '看板' }, ['todo']],
    [{ id: c, label: '收集箱' }, ['note']],
  ]);
});

const page = async (name, args) => (await tool(name, args)).result.structuredContent;
const at = (workdir, query = '', local = true) => page('board_complete', { trigger: '@', query, session_context: { workdir, workdir_is_local: local } });

test('@ 引用：列出当前项目的资料文档和未完成待办，按输入筛选；资料插入绝对路径，待办插入原文和出处', async () => {
  registered = [];
  const dir = await project('看板', {
    '.cindy/todos.md': '# 待办\n- [ ] 加搜索框\n- [x] 已完成的\n\n## 公开访问\n- [ ] 实测隧道\n',
    '.cindy/project-knowledge/architecture.md': '# 架构说明\n',
    '.cindy/project-knowledge/notes.md': '## 2026-12-01 10:00 #abcdef\n\n灵感\n',
  });
  const wt = path.join(dir, '.cindy-worktrees', 'x');
  await fsp.mkdir(wt, { recursive: true });
  const all = (await at(wt)).items;
  assert.deepEqual(all.map((i) => i.label), ['架构说明', 'Collected notes', '加搜索框', '实测隧道']);
  assert.equal(all[0].insertText, `\`${path.join(dir, '.cindy', 'project-knowledge', 'architecture.md')}\``);
  assert.equal(all[2].insertText, `To-do (${path.join(dir, '.cindy', 'todos.md')}): 加搜索框`);
  assert.equal(all[3].description, 'To-do · 公开访问');
  assert.ok(all.every((i) => i.id.length <= 64));
  assert.deepEqual((await at(dir, '隧道')).items.map((i) => i.label), ['实测隧道']);
});

test('@ 引用：认不出项目、远程工作区或没有会话上下文时不给候选，也不读文件', async () => {
  registered = [];
  const dir = await project('看板', { '.cindy/todos.md': '- [ ] 待办\n' });
  assert.deepEqual(await at(os.tmpdir()), { items: [] });
  assert.deepEqual(await at(dir, '', false), { items: [] });
  assert.deepEqual(await page('board_complete', { trigger: '@', query: '' }), { items: [] });
  // 名字是前缀但不在项目里的目录不算
  assert.deepEqual(await at(`${dir}-other`), { items: [] });
});

test('@ 引用：项目嵌套时取最近的一层', async () => {
  registered = [];
  const outer = await project('外层', { '.cindy/todos.md': '- [ ] 外层待办\n' });
  const inner = path.join(outer, 'packages', 'inner');
  await fsp.mkdir(path.join(inner, '.cindy'), { recursive: true });
  await fsp.writeFile(path.join(inner, '.cindy', 'todos.md'), '- [ ] 内层待办\n');
  registered.push({ id: inner, label: '内层' });
  assert.deepEqual((await at(path.join(inner, 'src'))).items.map((i) => i.label), ['内层待办']);
  assert.deepEqual((await at(path.join(outer, 'src'))).items.map((i) => i.label), ['外层待办']);
});

test('@ 引用最多 8 项，资料和待办各先留 4 个位置，一类不够时让给另一类', async () => {
  registered = [];
  const files = { '.cindy/todos.md': Array.from({ length: 10 }, (_, i) => `- [ ] 待办${i}`).join('\n') + '\n' };
  for (let i = 0; i < 6; i++) files[`.cindy/project-knowledge/doc${i}.md`] = `# 文档${i}\n`;
  const dir = await project('看板', files);
  assert.deepEqual((await at(dir)).items.map((i) => i.label), ['文档0', '文档1', '文档2', '文档3', '待办0', '待办1', '待办2', '待办3']);
  assert.equal((await at(dir, '文档')).items.length, 6);
});

const pageCall = (name, args) => tool(name, args).then((r) => r.result);
const panel = (workdir, local = true) => page('board_panel_snapshot', { session_context: { workdir, workdir_is_local: local } });

test('本项目页：按任务工作目录认出项目，读齐待办、资料、收集的资料、端口；项目下的 worktree 带标记和分支', async () => {
  registered = [];
  const dir = await project('看板', {
    '.cindy/todos.md': '# 待办\n- [ ] 加搜索框\n- [x] 已完成的\n\n## 公开访问\n- [ ] 实测隧道\n',
    '.cindy/project-knowledge/architecture.md': '# 架构说明\n',
    '.cindy/project-knowledge/notes.md': '## 2026-12-01 10:00 #abcdef\n\n灵感\n',
  });
  const inbox = await project('收集箱');
  await tool('allocate_port', { project: dir, name: 'web' });

  const snap = await panel(dir);
  assert.deepEqual(snap.project, { id: dir, label: '看板' });
  assert.deepEqual(snap.inbox, { id: inbox, label: '收集箱' });
  assert.equal(snap.worktree, false);
  assert.equal(snap.branch, null); // 不是 git 仓库
  assert.deepEqual(snap.todos.map((t) => [t.text, t.group]), [['加搜索框', ''], ['实测隧道', '公开访问']]);
  assert.equal(snap.todos[0].insertText, `To-do (${path.join(dir, '.cindy', 'todos.md')}): 加搜索框`);
  assert.equal(snap.doneCount, 1);
  assert.deepEqual(snap.knowledge.map((k) => [k.name, k.title, k.insertText]), [['architecture.md', '架构说明', `\`${path.join(dir, '.cindy', 'project-knowledge', 'architecture.md')}\``]]);
  assert.deepEqual(snap.notes.map((n) => [n.at, n.text]), [['2026-12-01 10:00', '灵感']]);
  assert.equal(snap.noteCount, 1);
  assert.equal(snap.candidates, 0);
  assert.deepEqual(snap.ports.map((p) => p.name), ['web']);
  // 假宿主没有 cindy.observe：任务部分带错误码，其余照常
  assert.deepEqual(snap.tasks, []);
  assert.equal(snap.tasksError, 'OBSERVE_UNSUPPORTED');

  const wt = path.join(dir, '.cindy-worktrees', 'feat-a');
  await fsp.mkdir(wt, { recursive: true });
  const git = (cwd, ...args) => require('node:child_process').execFileSync('git', args, { cwd, stdio: 'ignore' });
  git(wt, 'init', '-q', '-b', 'feat-a');
  git(wt, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
  const inWt = await panel(wt);
  assert.equal(inWt.project.id, dir);
  assert.equal(inWt.worktree, true);
  assert.equal(inWt.branch, 'feat-a');
});

test('本项目页：认不出项目或远程工作区时只交回收集箱，不读项目文件', async () => {
  registered = [];
  const dir = await project('看板', { '.cindy/todos.md': '- [ ] 待办\n' });
  const inbox = await project('Inbox');
  for (const snap of [await panel(os.tmpdir()), await panel(dir, false), await page('board_panel_snapshot', {})]) {
    assert.deepEqual(snap, { project: null, inbox: { id: inbox, label: 'Inbox' }, worktree: false, branch: null });
  }
});

test('本项目页勾选完成：行号和原文对得上才改；对不上报 CHANGED、文件不变', async () => {
  registered = [];
  const dir = await project('看板', { '.cindy/todos.md': '- [ ] 甲\n- [ ] 乙\n' });
  assert.deepEqual(await page('board_panel_toggle_todo', { project: dir, line: 2, text: '乙', done: true }), { done: true });
  assert.match(await read(dir, '.cindy/todos.md'), /^- \[ \] 甲\n- \[x\] 乙 ✅ \d{4}-\d{2}-\d{2}\n$/);
  const stale = await pageCall('board_panel_toggle_todo', { project: dir, line: 1, text: '丙', done: true });
  assert.equal(stale.isError, true);
  assert.equal(stale.content[0].text, 'CHANGED');
  assert.match(await read(dir, '.cindy/todos.md'), /^- \[ \] 甲\n- \[x\] 乙 ✅ \d{4}-\d{2}-\d{2}\n$/);
  const unknown = await pageCall('board_panel_toggle_todo', { project: '/not-registered', line: 1, text: '甲', done: true });
  assert.equal(unknown.content[0].text, 'UNKNOWN_PROJECT');
});

test('本项目页记一条：记成待办或资料，记到本项目或收集箱；未登记的项目和未知类型被拒绝', async () => {
  registered = [];
  const dir = await project('看板', { '.cindy/todos.md': '# 待办\n- [ ] 已有\n' });
  const inbox = await project('收集箱');
  const todo = await page('board_capture', { kind: 'todo', project: dir, text: '接入 @ 引用' });
  assert.deepEqual(todo.item, { kind: 'todo', line: 2, text: '接入 @ 引用' });
  assert.equal(await read(dir, '.cindy/todos.md'), '# 待办\n- [ ] 已有\n- [ ] 接入 @ 引用\n');
  const note = await page('board_capture', { kind: 'note', project: inbox, text: '一个想法' });
  assert.equal(note.item.kind, 'note');
  assert.match(await read(inbox, '.cindy/project-knowledge/notes.md'), /一个想法/);
  assert.equal((await pageCall('board_capture', { kind: 'todo', project: '/not-registered', text: 'x' })).isError, true);
  assert.equal((await pageCall('board_capture', { kind: 'other', project: dir, text: 'x' })).content[0].text, 'INVALID_KIND');
});

test('本项目页分配端口：和 allocate_port 同一份登记', async () => {
  registered = [];
  const dir = await project('看板');
  const r = await page('board_panel_allocate_port', { project: dir, name: 'api' });
  assert.equal(r.name, 'api');
  assert.equal((await tool('allocate_port', { project: dir, name: 'api' })).result.port, r.port);
});

test('本项目页文案：10 种语言的键一致，页面用到的键都有', () => {
  const html = fs.readFileSync(path.join(PLUGIN, 'ui', 'panel.html'), 'utf8');
  const block = html.slice(html.indexOf('const STRINGS = {'), html.indexOf('};', html.indexOf('const STRINGS = {')) + 2);
  const STRINGS = new Function(`${block}; return STRINGS;`)();
  const keys = Object.keys(STRINGS.en).sort();
  assert.equal(Object.keys(STRINGS).length, 10);
  for (const [lang, table] of Object.entries(STRINGS)) assert.deepEqual(Object.keys(table).sort(), keys, lang);
  const used = new Set([...html.matchAll(/\bS\.(\w+)/g)].map((m) => m[1]));
  for (const key of used) assert.ok(keys.includes(key), key);
  for (const key of keys) assert.ok(used.has(key) || ['awaiting', 'error', 'running'].includes(key), `unused ${key}`);
});

// ---------- 0.12 功能 1：收集箱分拣 ----------
test('分拣建议：按项目名称、介绍和资料标题在本机比对；收集箱自己不算；对不上的说不确定', async () => {
  registered = [];
  const arm = await project('桌面机械臂', { '.cindy/project.md': '# 机械臂\n六轴舵机机械臂，上位机控制', '.cindy/project-knowledge/servo.md': '# 舵机选型\n' });
  const site = await project('个人网站', { '.cindy/project.md': '# 个人主页\n博客和作品展示' });
  await project('收集箱');
  const res = await op('inboxSuggest', { items: [
    { key: 't:1', text: '机械臂舵机换成 MG996R，扭矩不够' },
    { key: 't:2', text: '首页博客列表分页' },
    { key: 'n:3', text: '买一卷黑色 PETG' },
  ] });
  assert.equal(res.ok, true);
  const by = Object.fromEntries(res.data.suggestions.map((s) => [s.key, s]));
  assert.equal(by['t:1'].project.id, arm);
  assert.ok(by['t:1'].why.includes('机械'));
  assert.equal(by['t:2'].project.id, site);
  assert.equal(by['n:3'].project, null);
  assert.deepEqual(by['n:3'].why, []);
});

test('移待办：连同子项写进目标项目（第一个分组之前），再从收集箱删掉', async () => {
  registered = [];
  const target = await project('机械臂', { '.cindy/todos.md': '- [ ] 已有\n\n## 分组\n- [ ] 组里\n' });
  const inbox = await project('收集箱', { '.cindy/todos.md': '- [ ] 留下\n- [ ] 换舵机 📅 2026-12-12\n    - [x] 查扭矩 ✅ 2026-12-01\n- [ ] 也留下\n' });
  const res = await op('moveItem', { dir: inbox, to: target, item: { kind: 'todo', line: 1, text: '换舵机 📅 2026-12-12' } });
  assert.deepEqual(res.data, { ok: true, moved: 2, removed: true });
  assert.equal(await read(target, '.cindy/todos.md'), '- [ ] 已有\n- [ ] 换舵机 📅 2026-12-12\n    - [x] 查扭矩 ✅ 2026-12-01\n\n## 分组\n- [ ] 组里\n');
  assert.equal(await read(inbox, '.cindy/todos.md'), '- [ ] 留下\n- [ ] 也留下\n');
});

test('移资料：沿用原标题追加到目标项目，再从收集箱删；目标里已有同一条不重复写', async () => {
  registered = [];
  const note = '## 2026-12-09 09:30 #a1b2c3\n\nROS2 MoveIt\n多行\n';
  const target = await project('机械臂', { '.cindy/project-knowledge/notes.md': '## 2026-12-01 08:00 #000001\n\n旧的\n' });
  const inbox = await project('收集箱', { '.cindy/project-knowledge/notes.md': note });
  const res = await op('moveItem', { dir: inbox, to: target, item: { kind: 'note', id: '2026-12-09 09:30 #a1b2c3' } });
  assert.deepEqual(res.data, { ok: true, removed: true });
  assert.equal(await read(target, '.cindy/project-knowledge/notes.md'), `## 2026-12-01 08:00 #000001\n\n旧的\n\n${note}`);
  assert.equal(await read(inbox, '.cindy/project-knowledge/notes.md'), '');
});

test('移动不丢条目：原条目对不上返回 CHANGED 且两边都不动；目标不是登记的项目被拒绝；不能移到自己', async () => {
  registered = [];
  const target = await project('机械臂', { '.cindy/todos.md': '- [ ] 已有\n' });
  const inbox = await project('收集箱', { '.cindy/todos.md': '- [ ] 换舵机\n' });
  const stale = await op('moveItem', { dir: inbox, to: target, item: { kind: 'todo', line: 0, text: '已经被改名' } });
  assert.deepEqual(stale.data, { ok: false, code: 'CHANGED' });
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'project-board-outside-'));
  const denied = await op('moveItem', { dir: inbox, to: outside, item: { kind: 'todo', line: 0, text: '换舵机' } });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'UNKNOWN_PROJECT');
  const self = await op('moveItem', { dir: inbox, to: inbox, item: { kind: 'todo', line: 0, text: '换舵机' } });
  assert.equal(self.ok, false);
  assert.equal(await read(inbox, '.cindy/todos.md'), '- [ ] 换舵机\n');
  assert.equal(await read(target, '.cindy/todos.md'), '- [ ] 已有\n');
  await assert.rejects(fsp.access(path.join(outside, '.cindy')));
});

// ---------- 分组和归档（存在插件 /kv 里） ----------
test('分组和归档：存进 /kv 的 layout，保留其他键；空分组自动去掉；未登记的项目被拒绝', async () => {
  registered = [];
  const a = await project('机械臂');
  const b = await project('网站');
  let kv = { style: 'keep' };
  const puts = [];
  globalThis.fetch = async (url, init = {}) => {
    assert.equal(url, '/kv');
    if (init.method === 'PUT') { kv = JSON.parse(init.body); puts.push(kv); return { ok: true, status: 204 }; }
    return { ok: true, json: async () => structuredClone(kv) };
  };
  try {
    assert.deepEqual((await op('layout', {})).data, { groups: [], of: {}, archived: {} });
    await Promise.all([op('setProjectGroup', { dir: a, group: ' 硬件 ' }), op('setProjectGroup', { dir: b, group: '客户' })]);
    assert.deepEqual(kv.layout.of, { [a]: '硬件', [b]: '客户' });
    assert.deepEqual(kv.layout.groups, ['硬件', '客户']);
    assert.equal(kv.style, 'keep');
    const res = await op('setArchived', { dir: b, archived: true });
    assert.deepEqual(res.data.archived, { [b]: true });
    await op('setProjectGroup', { dir: b, group: null });
    assert.deepEqual(kv.layout.groups, ['硬件']);
    await op('setArchived', { dir: b, archived: false });
    assert.deepEqual(kv.layout.archived, {});
    assert.equal((await op('setProjectGroup', { dir: '/not-registered', group: '硬件' })).code, 'UNKNOWN_PROJECT');
    assert.equal((await op('setProjectGroup', { dir: a, group: 'x'.repeat(41) })).code, 'INVALID_GROUP');
    assert.equal((await op('setArchived', { dir: '/not-registered', archived: true })).code, 'UNKNOWN_PROJECT');
  } finally {
    delete globalThis.fetch;
  }
});

test('体检：页面只能查登记的项目，登记的端口一起探测', async () => {
  registered = [];
  const dir = await project('看板');
  await tool('allocate_port', { project: dir, name: 'web' });
  const res = await op('health', { dir });
  assert.equal(res.ok, true);
  assert.equal(res.data.git, null);
  assert.deepEqual(res.data.ports.map((p) => p.name), ['web']);
  assert.equal((await op('health', { dir: '/not-registered' })).code, 'UNKNOWN_PROJECT');
});

// ---------- 日报 / 周报 和 时间线 ----------
test('日报：按项目汇总这段时间勾掉的待办、做完的任务；没内容的项目不出现；归档项目默认不含', async () => {
  registered = [];
  const day = new Date();
  const today = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const a = await project('看板', { '.cindy/todos.md': `- [x] 收集箱分拣 ✅ ${today}\n- [x] 很早 ✅ 2020-01-01\n- [ ] 没做完\n` });
  const b = await project('网站', { '.cindy/todos.md': `- [x] 首页 ✅ ${today}\n` });
  await project('空项目');
  const now = Date.now();
  cindy.observe = { projectTasks: async ({ project: dir }) => ({ tasks: dir === a ? [
    { id: '1', title: '做完的', status: 'done', lastActivityAt: now - 1000 },
    { id: '2', title: '还在跑', status: 'running', lastActivityAt: now - 1000 },
    { id: '3', title: '早就做完', status: 'done', lastActivityAt: now - 30 * 86400000 },
  ] : [] }) };
  let kv = { layout: { groups: [], of: {}, archived: { [b]: true } } };
  globalThis.fetch = async () => ({ ok: true, json: async () => structuredClone(kv) });
  try {
    const since = now - 86400000;
    const until = now + 86400000;
    const res = (await op('report', { since, until })).data;
    assert.deepEqual(res.sections.map((s) => s.project.label), ['看板']);
    assert.deepEqual(res.sections[0].todos.map((t) => t.title), ['收集箱分拣']);
    assert.deepEqual(res.sections[0].tasks.map((t) => t.title), ['做完的']);
    const all = (await op('report', { since, until, includeArchived: true, withTasks: false })).data;
    assert.deepEqual(all.sections.map((s) => s.project.label), ['看板', '网站']);
    assert.deepEqual(all.sections[0].tasks, []);
    assert.equal((await op('report', { since: until, until: since })).code, 'INVALID_RANGE');
  } finally {
    delete globalThis.fetch;
    delete cindy.observe;
  }
});

test('时间线：提交、任务、勾掉的待办合在一起从新到旧排；只能看登记的项目', async () => {
  registered = [];
  const now = Date.now();
  const day = (offset) => { const d = new Date(now - offset * 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const dir = await project('看板', { '.cindy/todos.md': `- [x] 前天勾的 ✅ ${day(2)}\n- [x] 太早 ✅ ${day(200)}\n` });
  cindy.observe = { projectTasks: async () => ({ tasks: [
    { id: '1', title: '刚才的任务', status: 'running', lastActivityAt: now - 60000 },
    { id: '2', title: '五天前的任务', status: 'done', lastActivityAt: now - 5 * 86400000 },
  ] }) };
  try {
    const res = (await op('timeline', { dir, since: now - 90 * 86400000, until: now + 1000 })).data;
    assert.deepEqual(res.items.map((i) => [i.kind, i.title]), [['task', '刚才的任务'], ['todo', '前天勾的'], ['task', '五天前的任务']]);
    assert.equal(res.git, false);
    assert.equal((await op('timeline', { dir: '/not-registered', since: 0, until: 1 })).code, 'UNKNOWN_PROJECT');
  } finally {
    delete cindy.observe;
  }
});

// ---------- 作品集 ----------
test('作品集时间线摘要：按月归纳，给出跨度和数量，每月每类有上限', async () => {
  registered = [];
  const rows = Array.from({ length: 12 }, (_, i) => `- [x] 待办${i} ✅ 2026-11-${String(i + 1).padStart(2, '0')}`);
  const dir = await project('机械臂', { '.cindy/todos.md': `${rows.join('\n')}\n- [x] 十月的 ✅ 2026-10-03\n- [ ] 没做\n` });
  cindy.observe = { projectTasks: async () => ({ tasks: [{ id: '1', title: '建模', status: 'done', lastActivityAt: new Date('2026-11-20T10:00:00').getTime() }] }) };
  try {
    const res = (await op('timelineDigest', { dir })).data;
    assert.deepEqual(res.counts, { todos: 13, tasks: 1, commits: 0 });
    assert.deepEqual(res.months.map((m) => m.month), ['2026-11', '2026-10']);
    assert.equal(res.months[0].todos.length, 8);
    assert.deepEqual(res.months[0].tasks, ['建模']);
    assert.deepEqual(res.months[1].todos, ['十月的']);
    assert.equal(new Date(res.first).getMonth(), 9);
    assert.equal((await op('timelineDigest', { dir: '/not-registered' })).code, 'UNKNOWN_PROJECT');
  } finally {
    delete cindy.observe;
  }
});

test('汇总作品集的来源：已有案例稿的项目（不含归档和收集箱），以及收集箱', async () => {
  registered = [];
  const a = await project('机械臂', { '.cindy/project-knowledge/portfolio-case.md': '# 案例\n' });
  const b = await project('网站', { '.cindy/project-knowledge/portfolio-case.md': '# 案例\n' });
  await project('没写的', { '.cindy/project-knowledge/notes.md': '# 笔记\n' });
  const inbox = await project('收集箱', { '.cindy/project-knowledge/portfolio-case.md': '# 不算\n' });
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ layout: { groups: [], of: {}, archived: { [b]: true } } }) });
  try {
    const res = (await op('portfolioSources', {})).data;
    assert.deepEqual(res, { inbox: { id: inbox, label: '收集箱' }, cases: [{ id: a, label: '机械臂' }] });
  } finally {
    delete globalThis.fetch;
  }
});
