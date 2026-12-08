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

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'ghost.json'), 'utf8'));

let child;
let tunnelChild; // node/tunnel.cjs：端口登记在它那里
let winChild; // 模拟 Windows 的工作进程（process.platform 为 win32）
let onWindows = false; // 设了就把工作进程的请求发给 winChild
let stateDir;
let nextId = 1;
let registered = []; // 假宿主里已登记的项目
const waiting = new Map();
const results = new Map(); // callId → 交卷回调
const events = []; // main.js 发给主视图的事件
const sent = []; // main.js 经 targets.send 投出的消息
const taskFixtures = {}; // 假宿主里各项目的任务
const uiUpdates = []; // main.js 发布的入口标题（带目标任务）
let sendFailure = null; // 设了就让下一次 targets.send 失败
let hostMessage;
let kvStore = {}; // 假宿主的插件 /kv
const fakeFetch = async (url, init = {}) => {
  assert.equal(url, '/kv');
  if (init.method === 'PUT') kvStore = JSON.parse(init.body);
  return { ok: true, json: async () => JSON.parse(JSON.stringify(kvStore)) };
};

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
    send: async (request) => {
      if (sendFailure) { const err = sendFailure; sendFailure = null; throw err; }
      sent.push(request);
      return { taskId: request.target.kind === 'task' ? request.target.id : `task-${sent.length}`, accepted: true, delivery: 'queue' };
    },
  },
  observe: {
    projectTasks: async ({ project }) => {
      if (taskFixtures[project] instanceof Error) throw taskFixtures[project];
      return { tasks: taskFixtures[project] || [] };
    },
  },
  ui: {
    hasConsumers: (id) => id === 'composer-quick',
    updateContribution: async (id, build, target) => { uiUpdates.push({ id, title: build().title, target }); return { ok: true, observed: true }; },
  },
  // 和宿主一样，把 main.js 的请求转给工作进程，并把回复包成 {ok,result} / {ok,message}。
  node: {
    request: ({ entry, method, params }) => new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, (msg) => resolve(msg.error ? { ok: false, message: msg.error.message } : { ok: true, result: msg.result }));
      (entry === 'node/tunnel.cjs' ? tunnelChild : onWindows ? winChild : child).stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }),
  },
};

before(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-tools-state-'));
  child = spawn(process.execPath, [path.join(PLUGIN, manifest.node.entry)], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, PROJECT_BOARD_STATE_DIR: stateDir } });
  tunnelChild = spawn(process.execPath, [path.join(PLUGIN, 'node', 'tunnel.cjs')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, PROJECT_BOARD_STATE_DIR: stateDir } });
  const preload = path.join(stateDir, 'as-win32.cjs');
  fs.writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'win32' });\n");
  winChild = spawn(process.execPath, ['--require', preload, path.join(PLUGIN, manifest.node.entry)], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, PROJECT_BOARD_STATE_DIR: stateDir } });
  for (const proc of [child, tunnelChild, winChild]) {
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id === undefined) return; // 工作进程的通知
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    });
  }
  new Function('cindy', 'BroadcastChannel', 'fetch', fs.readFileSync(path.join(PLUGIN, 'main.js'), 'utf8'))(cindy, FakeChannel, fakeFetch);
});
after(() => {
  child.kill();
  tunnelChild.kill();
  winChild.kill();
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

test('待办文件或 .cindy 目录是指向项目外的软链接时交 OUTSIDE_PROJECT，不写项目外；list_projects 不读外面的介绍', async () => {
  registered = [];
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'project-board-outside-'));
  await fsp.writeFile(path.join(outside, 'project.md'), '外面的介绍');
  const dir = await project('外链');
  await fsp.symlink(outside, path.join(dir, '.cindy'));
  for (const [name, args] of [['add_todo', { project: dir, text: '不该写入' }], ['add_note', { project: dir, text: '不该写入' }]]) {
    const res = await tool(name, args);
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'OUTSIDE_PROJECT');
    assert.match(res.message, /outside the project/);
  }
  assert.deepEqual(await fsp.readdir(outside), ['project.md']);
  assert.deepEqual((await tool('list_projects', {})).result, { projects: [{ id: dir, name: '外链', intro: null }] });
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
  // 页面和原生入口专用的工具只对页面可见，AI 看不到；侧栏分区的在 sidebar-section.test.cjs 里测，其余在本文件后面。
  const pageOnly = Object.keys(manifest.mcpApps.ui.tools).filter((name) => manifest.mcpApps.ui.tools[name].visibility.join() === 'app');
  assert.deepEqual(pageOnly.sort(), ['board_capture', 'board_complete', 'board_extract_knowledge', 'board_panel_allocate_port', 'board_panel_dispatch_todo', 'board_panel_snapshot', 'board_panel_tab', 'board_panel_take_todo', 'board_panel_toggle_todo', 'board_sidebar_open_task', 'board_sidebar_snapshot', 'board_sidebar_wait']);
  const modelTools = manifest.tools.filter((t) => !pageOnly.includes(t.name));
  assert.deepEqual(modelTools.map((t) => t.name).sort(), ['add_note', 'add_todo', 'allocate_port', 'list_projects', 'propose_knowledge', 'remove_item']);
  for (const t of modelTools) {
    const res = await tool(t.name, { project: '/not-registered', name: 'web', item: { kind: 'note', id: 'x' } });
    assert.ok(res.ok || res.errorCode === 'UNKNOWN_PROJECT', `${t.name}: ${res.message}`);
  }
  // 宿主装插件时要求 whenToUse 在 300 字符以内，超了直接装不上
  for (const file of ['ghost.json', ...Object.values(manifest.locales)]) {
    assert.ok(JSON.parse(fs.readFileSync(path.join(PLUGIN, file), 'utf8')).whenToUse.length <= 300, file);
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

// ---------- 原生入口：回复下记录、@ 引用、任务菜单提取知识 ----------
const { execFileSync } = require('node:child_process');
const page = async (name, args) => (await tool(name, args)).result.structuredContent;
const pageError = async (name, args) => (await tool(name, args)).result;

// 本项目页快照里认出的项目、收集箱和是否在 worktree 里
const where = async (args) => { const r = await page('board_panel_snapshot', args); return { project: r.project, inbox: r.inbox, worktree: r.worktree }; };

test('按工作目录认项目：项目里、项目下的 worktree、项目外的 git worktree；认不出给收集箱；远程工作区不算', async () => {
  registered = [];
  const board = await project('看板');
  const inbox = await project('收集箱');
  const nested = path.join(board, '.cindy-worktrees', 'feat-a');
  await fsp.mkdir(nested, { recursive: true });

  assert.deepEqual(await where({ workingDir: board }),
    { project: { id: board, label: '看板' }, inbox: { id: inbox, label: '收集箱' }, worktree: false });
  assert.deepEqual((await where({ workingDir: `${nested}/` })).project, { id: board, label: '看板' });
  assert.equal((await where({ workingDir: nested })).worktree, true);
  // 宿主注入的会话上下文优先于页面传来的目录
  assert.equal((await where({ workingDir: os.tmpdir(), session_context: { workdir: nested, workdir_is_local: true } })).project.id, board);
  assert.equal((await where({ session_context: { workdir: board, workdir_is_local: false } })).project, null);
  // 名字相近的目录不算在项目里
  const sibling = await fsp.mkdtemp(`${board}-`);
  assert.deepEqual(await where({ workingDir: sibling }),
    { project: null, inbox: { id: inbox, label: '收集箱' }, worktree: false });

  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'ignore' });
  git(board, 'init', '-q');
  git(board, 'commit', '-q', '--allow-empty', '-m', 'init');
  const outside = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'project-board-wt-')), 'wt');
  git(board, 'worktree', 'add', '-q', outside);
  assert.deepEqual(await where({ workingDir: outside }),
    { project: { id: board, label: '看板' }, inbox: { id: inbox, label: '收集箱' }, worktree: true });

  registered = registered.filter((p) => p.id !== inbox);
  assert.equal((await where({ workingDir: sibling })).inbox, null);
});

test('回复下记录：记成待办或资料，和 add_todo / add_note 写法一样；种类不对或项目未登记就不写', async () => {
  registered = [];
  const dir = await project('看板', { '.cindy/todos.md': '# 待办\n- [ ] 已有\n' });
  const todo = await page('board_capture', { project: dir, kind: 'todo', text: '接入 @ 引用' });
  assert.deepEqual(todo, { project: dir, item: { kind: 'todo', line: 2, text: '接入 @ 引用' } });
  assert.equal(await read(dir, '.cindy/todos.md'), '# 待办\n- [ ] 已有\n- [ ] 接入 @ 引用\n');

  const note = await page('board_capture', { project: dir, kind: 'note', text: '标题\n\n回复正文' });
  assert.equal(note.item.kind, 'note');
  assert.match(await read(dir, '.cindy/project-knowledge/notes.md'), /## .+\n\n标题\n\n回复正文\n$/);

  assert.equal((await pageError('board_capture', { project: dir, kind: 'file', text: 'x' })).isError, true);
  assert.equal((await pageError('board_capture', { project: '/not-registered', kind: 'todo', text: 'x' })).isError, true);
  assert.equal(await read(dir, '.cindy/todos.md'), '# 待办\n- [ ] 已有\n- [ ] 接入 @ 引用\n');
});

test('@ 引用：列出当前项目的资料文档和未完成待办，按输入筛选；资料插入绝对路径，待办插入原文和出处', async () => {
  registered = [];
  const dir = await project('看板', {
    '.cindy/todos.md': '# 待办\n- [ ] 加搜索框\n- [x] 已完成的\n\n## 公开访问\n- [ ] 实测隧道\n',
    '.cindy/project-knowledge/architecture.md': '# 架构说明\n',
    '.cindy/project-knowledge/notes.md': '## 2026-12-01 10:00 #abcdef\n\n灵感\n',
  });
  const wt = path.join(dir, '.cindy-worktrees', 'x');
  await fsp.mkdir(wt, { recursive: true });
  const all = (await page('board_complete', { trigger: '@', query: '', session_context: { workdir: wt, workdir_is_local: true } })).items;
  assert.deepEqual(all.map((i) => i.label), ['架构说明', 'Collected notes', '加搜索框', '实测隧道']);
  assert.equal(all[0].insertText, `\`${dir}/.cindy/project-knowledge/architecture.md\``);
  assert.equal(all[2].insertText, `To-do (${dir}/.cindy/todos.md): 加搜索框`);
  assert.equal(all[3].description, 'To-do · 公开访问');
  assert.ok(all.every((i) => i.id.length <= 64));

  const found = (await page('board_complete', { trigger: '@', query: '隧道', session_context: { workdir: dir, workdir_is_local: true } })).items;
  assert.deepEqual(found.map((i) => i.label), ['实测隧道']);
  // 不在任何项目里时不给候选（不拿收集箱凑数）
  assert.deepEqual((await page('board_complete', { trigger: '@', query: '', session_context: { workdir: os.tmpdir(), workdir_is_local: true } })).items, []);
});

test('@ 引用最多 8 项，资料和待办各先留 4 个位置，一类不够时让给另一类', async () => {
  registered = [];
  const files = { '.cindy/todos.md': Array.from({ length: 10 }, (_, i) => `- [ ] 待办${i}`).join('\n') + '\n' };
  for (let i = 0; i < 6; i++) files[`.cindy/project-knowledge/doc${i}.md`] = `# 文档${i}\n`;
  const dir = await project('看板', files);
  const items = (await page('board_complete', { trigger: '@', query: '', session_context: { workdir: dir, workdir_is_local: true } })).items;
  assert.deepEqual(items.map((i) => i.label), ['文档0', '文档1', '文档2', '文档3', '待办0', '待办1', '待办2', '待办3']);
  const docsOnly = (await page('board_complete', { trigger: '@', query: '文档', session_context: { workdir: dir, workdir_is_local: true } })).items;
  assert.equal(docsOnly.length, 6);
});

test('任务菜单提取知识：往右键的那条任务里投一条消息，写明项目；认不出项目时让 Agent 自己按工作目录找', async () => {
  registered = [];
  const dir = await project('看板');
  sent.length = 0;
  const res = await page('board_extract_knowledge', { cindy_ui: { sessionId: 'task-1' }, session_context: { workdir: dir, workdir_is_local: true } });
  assert.deepEqual(res, { sent: true, taskId: 'task-1', delivery: 'queue', project: { id: dir, label: '看板' } });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].target, { kind: 'task', id: 'task-1' });
  assert.match(sent[0].requestKey, /^extract-task-1-\d+$/);
  assert.ok(sent[0].text.includes(`passing ${dir} as project`));
  assert.match(sent[0].text, /propose_knowledge/);

  await page('board_extract_knowledge', { cindy_ui: { sessionId: 'task-2' }, session_context: { workdir: os.tmpdir(), workdir_is_local: true } });
  assert.match(sent[1].text, /the project from list_projects that contains your current working directory/);

  assert.equal((await pageError('board_extract_knowledge', {})).isError, true);
  assert.equal(sent.length, 2);
});

test('本项目看板页：一次读齐未完成待办、资料、最近资料、待确认知识、端口、任务和分支；在 worktree 里认出项目', async () => {
  registered = [];
  const dir = await project('看板', {
    '.cindy/todos.md': '# 待办\n- [ ] 第一条\n- [x] 做完的\n\n## 组\n- [ ] 第二条\n',
    '.cindy/project-knowledge/architecture.md': '# 架构\n',
    '.cindy/project-knowledge/notes.md': '## 2026-12-01 10:00 #aaaaaa\n\n旧的\n\n## 2026-12-02 10:00 #bbbbbb\n\n新的\n',
  });
  const wt = path.join(dir, '.cindy-worktrees', 'feat');
  await fsp.mkdir(wt, { recursive: true });
  taskFixtures[dir] = [
    { id: 'a', title: '跑着的', status: 'running', lastActivityAt: 5, archived: false },
    { id: 'b', title: '空闲', status: 'idle', lastActivityAt: 9, archived: false },
    { id: 'c', title: '归档', status: 'done', lastActivityAt: 9, archived: true },
    { id: 'd', title: '等你', status: 'awaiting', lastActivityAt: 7, archived: false },
  ];
  await tool('allocate_port', { project: dir, name: 'web' });
  const snap = await page('board_panel_snapshot', { session_context: { workdir: wt, workdir_is_local: true } });
  assert.deepEqual(snap.project, { id: dir, label: '看板' });
  assert.equal(snap.worktree, true);
  assert.deepEqual(snap.todos.map(({ line, text, group }) => ({ line, text, group })), [{ line: 1, text: '第一条', group: '' }, { line: 5, text: '第二条', group: '组' }]);
  assert.equal(snap.doneCount, 1);
  assert.deepEqual(snap.knowledge.map((k) => [k.name, k.title]), [['architecture.md', '架构']]);
  assert.deepEqual(snap.notes.map((n) => n.text), ['新的', '旧的']);
  assert.equal(snap.noteCount, 2);
  assert.equal(snap.candidates, 0);
  assert.deepEqual(snap.ports.map((p) => p.name), ['web']);
  assert.deepEqual(snap.tasks.map((t) => t.id), ['d', 'a']);
  assert.equal(snap.tasksError, null);
  assert.equal(snap.branch, null); // 临时目录不是 git 仓库
  assert.equal(snap.tab, 'todos'); // 没记过页签时默认待办
  assert.equal(snap.todos[0].insertText, `To-do (${dir}/.cindy/todos.md): 第一条`);
  assert.equal(snap.knowledge[0].insertText, `\`${dir}/.cindy/project-knowledge/architecture.md\``);

  taskFixtures[dir] = Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
  const denied = await page('board_panel_snapshot', { workingDir: dir });
  assert.equal(denied.tasksError, 'PERMISSION_DENIED');
  assert.equal(denied.todos.length, 2);

  const nowhere = await page('board_panel_snapshot', { workingDir: os.tmpdir() });
  assert.equal(nowhere.project, null);
});

test('本项目看板页：勾选待办写回文件；条目已变就报 CHANGED 不改；分配端口和 allocate_port 一样', async () => {
  registered = [];
  const dir = await project('看板', { '.cindy/todos.md': '- [ ] 第一条\n' });
  assert.deepEqual(await page('board_panel_toggle_todo', { project: dir, line: 0, text: '第一条', done: true }), { done: true });
  assert.equal(await read(dir, '.cindy/todos.md'), '- [x] 第一条\n');
  const stale = await pageError('board_panel_toggle_todo', { project: dir, line: 0, text: '不存在的', done: true });
  assert.equal(stale.isError, true);
  assert.equal(stale.content[0].text, 'CHANGED');
  assert.equal(await read(dir, '.cindy/todos.md'), '- [x] 第一条\n');

  const port = await page('board_panel_allocate_port', { project: dir, name: 'api' });
  assert.equal(port.name, 'api');
  assert.ok(port.port >= 4100);
});

test('本项目看板页：页签不合法就拒绝', async () => {
  assert.equal((await pageError('board_panel_tab', { tab: 'other' })).isError, true);
});

test('工具栏弹出层「派成任务」：插件不建 worktree，git 项目在提示词里请任务先用 create_task_worktree，新建项目任务', async () => {
  registered = [];
  const dir = await project('看板', { '.cindy/todos.md': '- [ ] 修复登录\n' });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const before = sent.length;
  const res = await page('board_panel_dispatch_todo', { project: dir, text: '修复登录' });
  assert.deepEqual(res, { taskId: `task-${before + 1}` });
  const request = sent.at(-1);
  assert.deepEqual(request.target, { kind: 'project', id: dir });
  assert.equal(request.title, '修复登录');
  assert.match(request.text, /^Please complete this to-do in the project: 修复登录/);
  assert.ok(request.text.includes('create_task_worktree'));
  assert.ok(request.text.includes(`repo_dir ${dir} in args`));
  assert.ok(request.text.includes(`${dir}/.cindy/todos.md`));
  assert.equal(fs.existsSync(path.join(dir, '.cindy-worktrees')), false);
  assert.equal(execFileSync('git', ['branch', '--list', 'cindy/*'], { cwd: dir, encoding: 'utf8' }), '');
  assert.equal(events.at(-1).name, 'board-changed');
  // 派出去的待办记为那个任务在做，本项目页不再列出
  const after = await page('board_panel_snapshot', { workingDir: dir });
  assert.deepEqual(after.todos, []);
  assert.equal(after.doingCount, 1);
});

test('待办放进输入框后记为当前任务在做：本项目页不再列出，完整看板的快照带上对应任务；待办勾掉后对应关系清掉', async () => {
  registered = [];
  const dir = await project('看板', { '.cindy/todos.md': '- [ ] 第一条\n- [ ] 第二条\n' });
  assert.deepEqual(await page('board_panel_take_todo', { project: dir, text: '第一条', taskId: 's9' }), { linked: true });
  assert.equal(events.at(-1).name, 'board-changed');
  const snap = await page('board_panel_snapshot', { workingDir: dir });
  assert.deepEqual(snap.todos.map((t) => t.text), ['第二条']);
  assert.equal(snap.doingCount, 1);
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 第一条\n- [ ] 第二条\n', '文件不动');
  assert.equal(kvStore.todoTasks[dir]['第一条'].taskId ?? kvStore.todoTasks[dir]['第一条'], 's9');

  await page('board_panel_toggle_todo', { project: dir, line: 0, text: '第一条', done: true });
  await page('board_panel_snapshot', { workingDir: dir });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(kvStore.todoTasks[dir]?.['第一条'], undefined);

  assert.equal((await pageError('board_panel_take_todo', { project: dir, text: '第二条' })).isError, true);
  assert.equal((await pageError('board_panel_take_todo', { project: '/not-registered', text: '第二条', taskId: 's9' })).isError, true);
});

test('「派成任务」：不是 git 仓库时提示词里不提 worktree；任务没发出去时报错、仓库里不留东西；未登记的项目拒绝', async () => {
  registered = [];
  const plain = await project('普通目录');
  await page('board_panel_dispatch_todo', { project: plain, text: '写文档' });
  assert.doesNotMatch(sent.at(-1).text, /worktree/);

  const repo = await project('仓库');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  sendFailure = Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
  const failed = await pageError('board_panel_dispatch_todo', { project: repo, text: '修复' });
  assert.equal(failed.isError, true);
  assert.equal(failed.content[0].text, 'PERMISSION_DENIED');
  await new Promise((r) => setTimeout(r, 300));
  const left = await fsp.readdir(path.join(repo, '.cindy-worktrees')).catch(() => []);
  assert.deepEqual(left, []);

  assert.equal((await pageError('board_panel_dispatch_todo', { project: '/not-registered', text: 'x' })).isError, true);
  assert.equal((await pageError('board_panel_dispatch_todo', { project: plain, text: '  ' })).isError, true);
});

test('工具栏按钮的标题按任务发布：所在项目还没人在做的待办条数，认不出项目的任务只显示名称', async () => {
  registered = [];
  const dir = await project('看板', { '.cindy/todos.md': '- [ ] 甲\n- [ ] 乙\n- [x] 丙\n' });
  taskFixtures[dir] = [{ id: 's1', title: 'T', status: 'running', lastActivityAt: 1, archived: false }];
  uiUpdates.length = 0;
  hostMessage({ type: 'ui-consumers', consumers: [{ instanceId: 'x', id: 'composer-quick', sessionId: 's1' }, { instanceId: 'x', id: 'composer-quick', sessionId: 's2' }, { instanceId: 'x', id: 'panel-header' }] });
  await new Promise((r) => setTimeout(r, 1200));
  let quick = uiUpdates.filter((u) => u.id === 'composer-quick');
  assert.equal(quick.find((u) => u.target?.sessionId === 's1').title, 'To-dos 2');
  assert.equal(quick.find((u) => u.target?.sessionId === 's2').title, 'To-dos');
  assert.ok(quick.every((u) => u.target), '工具栏按钮不发全局标题');

  uiUpdates.length = 0;
  await page('board_panel_take_todo', { project: dir, text: '甲', taskId: 's1' });
  await new Promise((r) => setTimeout(r, 1200));
  quick = uiUpdates.filter((u) => u.id === 'composer-quick');
  assert.equal(quick.find((u) => u.target?.sessionId === 's1').title, 'To-dos 1');
  delete taskFixtures[dir];
});

// ---------- 项目根变了：Agent 工具和会请 AI 改文件的入口都拒绝；只有完整看板能重新信任 ----------

test('项目根和信任记录对不上：Agent 工具交 ROOT_CHANGED，派任务、提取知识都拒绝，搜索跳过它；完整看板重新信任后恢复，AI 没有重新信任的工具', async () => {
  registered = [];
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'project-board-tools-trust-')));
  const dir = path.join(base, 'proj');
  await fsp.mkdir(path.join(dir, '.cindy'), { recursive: true });
  await fsp.writeFile(path.join(dir, '.cindy/todos.md'), '- [ ] 甲\n');
  registered.push({ id: dir, label: '看板' });
  assert.equal((await tool('add_todo', { project: dir, text: '乙' })).ok, true); // 第一次读写：记下信任
  await fsp.rename(dir, `${dir}.old`);
  await fsp.mkdir(path.join(dir, '.cindy'), { recursive: true });
  await fsp.writeFile(path.join(dir, '.cindy/todos.md'), '- [ ] 替身\n');
  const sentBefore = sent.length;

  for (const [name, args] of [
    ['add_todo', { project: dir, text: '丙' }],
    ['add_note', { project: dir, text: '丙' }],
    ['remove_item', { project: dir, item: { kind: 'todo', text: '替身' } }],
    ['propose_knowledge', { project: dir, kind: 'term', file: 'terms.md', text: '丙', evidence: 'x' }],
  ]) {
    const res = await tool(name, args);
    assert.equal(res.errorCode, 'ROOT_CHANGED', name);
    assert.match(res.message, /Re-trust/);
  }
  for (const [name, args] of [
    ['board_panel_dispatch_todo', { project: dir, text: '替身' }],
    ['board_panel_take_todo', { project: dir, text: '替身', taskId: 's1' }],
    ['board_panel_toggle_todo', { project: dir, line: 0, text: '替身', done: true }],
    ['board_extract_knowledge', { cindy_ui: { sessionId: 'task-1' }, session_context: { workdir: dir, workdir_is_local: true } }],
  ]) {
    assert.equal((await pageError(name, args)).content[0].text, 'ROOT_CHANGED', name);
  }
  assert.equal((await op('askAi', { dir, title: 't', text: 'x', requestKey: 'k1' })).code, 'ROOT_CHANGED');
  assert.equal(sent.length, sentBefore, '没有给 AI 发出任何消息');
  assert.deepEqual((await page('board_panel_snapshot', { workingDir: dir })).rootChanged, { trusted: dir, current: dir });
  assert.deepEqual((await op('search', { query: '替身' })).data, { results: [] });
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 替身\n');
  assert.equal(await read(`${dir}.old`, '.cindy/todos.md'), '- [ ] 甲\n- [ ] 乙\n');

  // AI 没有重新信任的工具；只有完整看板经页面通道发 retrust
  assert.equal(manifest.tools.some((t) => /trust/i.test(t.name)), false);
  assert.equal((await tool('retrust', { project: dir })).ok, false);
  assert.deepEqual((await op('retrust', { dir })).data, { trusted: dir });
  assert.equal((await tool('add_todo', { project: dir, text: '丙' })).ok, true);
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 替身\n- [ ] 丙\n');
});

// ---------- Windows：会请 AI 改项目文件的入口全部拒绝，端口照常 ----------

test('模拟 Windows：Agent 工具、记一条、派任务、发到输入框后的记录、勾选、提取知识、看板发提示词、重新信任都返回 PLATFORM_UNSUPPORTED，不发消息、不改文件；端口照常', async () => {
  registered = [];
  const dir = await project('看板', { '.cindy/todos.md': '- [ ] 甲\n', '.cindy/project.md': '介绍\n' });
  const sentBefore = sent.length;
  onWindows = true;
  try {
    for (const [name, args] of [
      ['add_todo', { project: dir, text: '乙' }],
      ['add_note', { project: dir, text: '乙' }],
      ['remove_item', { project: dir, item: { kind: 'todo', text: '甲' } }],
      ['propose_knowledge', { project: dir, kind: 'term', file: 'terms.md', text: '乙', evidence: 'x' }],
    ]) {
      const res = await tool(name, args);
      assert.equal(res.errorCode, 'PLATFORM_UNSUPPORTED', name);
    }
    for (const [name, args] of [
      ['board_capture', { project: dir, kind: 'todo', text: '乙' }],
      ['board_capture', { project: dir, kind: 'note', text: '乙' }],
      ['board_panel_dispatch_todo', { project: dir, text: '甲' }],
      ['board_panel_take_todo', { project: dir, text: '甲', taskId: 's1' }],
      ['board_panel_toggle_todo', { project: dir, line: 0, text: '甲', done: true }],
      ['board_extract_knowledge', { cindy_ui: { sessionId: 'task-1' }, session_context: { workdir: dir, workdir_is_local: true } }],
      ['board_extract_knowledge', { cindy_ui: { sessionId: 'task-1' } }],
    ]) {
      assert.equal((await pageError(name, args)).content[0].text, 'PLATFORM_UNSUPPORTED', name);
    }
    for (const [name, args] of [
      ['askAi', { dir, title: 't', text: '生成介绍', requestKey: 'k2' }],
      ['retrust', { dir }],
      ['addTodo', { dir, text: '乙' }],
      ['writeDoc', { dir, id: 'intro', content: 'x', expected: '介绍\n' }],
    ]) {
      assert.equal((await op(name, args)).code, 'PLATFORM_UNSUPPORTED', name);
    }
    assert.equal(sent.length, sentBefore, '没有给 AI 发出任何消息');
    const panel = await page('board_panel_snapshot', { workingDir: dir });
    assert.equal(panel.filesDisabled, 'PLATFORM_UNSUPPORTED');
    assert.deepEqual(panel.todos, []);
    assert.deepEqual(await page('board_complete', { query: '', session_context: { workdir: dir, workdir_is_local: true } }), { items: [] });
    assert.deepEqual((await tool('list_projects', {})).result.projects, [{ id: dir, name: '看板', intro: null }]);
    assert.equal((await tool('allocate_port', { project: dir, name: 'web' })).ok, true);
  } finally {
    onWindows = false;
  }
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 甲\n');
  assert.equal(await read(dir, '.cindy/project.md'), '介绍\n');
  assert.deepEqual(await fsp.readdir(path.join(dir, '.cindy')), ['project.md', 'todos.md']);
});
