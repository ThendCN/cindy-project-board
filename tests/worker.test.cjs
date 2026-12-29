'use strict';
// 项目看板 Node 工作进程的测试：像 Cindy 一样启动 node/worker.cjs，经 stdio 发 JSON-RPC 请求，
// 在临时目录里检查它对 .cindy/*.md、AGENTS.md、CLAUDE.md 的读写结果。
// 运行：node --test tests/*.test.cjs
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
require('./temp-state-dir.cjs');

const WORKER = path.join(__dirname, '..', 'project-board-plugin', 'node', 'worker.cjs');

let child;
let nextId = 1;
const waiting = new Map();

before(() => {
  child = spawn(process.execPath, [WORKER], { stdio: ['pipe', 'pipe', 'inherit'] });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  });
});
after(() => child.kill());

/** 发一条请求，返回完整的 JSON-RPC 回复。 */
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
async function call(method, params) {
  const res = await rpc(method, params);
  if (res.error) throw new Error(res.error.message);
  return res.result;
}

async function project(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-board-test-'));
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), content);
  }
  return dir;
}
const read = (dir, rel) => fs.readFile(path.join(dir, rel), 'utf8');
// 待办的基本字段（不含截止日期、子待办等新加的字段），给只关心这几项的老测试用。
const basic = ({ line, text, done, group }) => ({ line, text, done, group });
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/**
 * 建软链接，kind 是 file 或 dir。目录在 Windows 上建 junction（不需要特殊权限，target 要用绝对路径）。
 * Windows 上建文件符号链接需要开发者模式或管理员权限；没有权限时把这条测试标成跳过并写明原因，返回 false。
 */
async function symlink(t, target, file, kind = 'file') {
  try {
    await fs.symlink(target, file, process.platform === 'win32' && kind === 'dir' ? 'junction' : kind);
    return true;
  } catch (err) {
    if (process.platform !== 'win32' || err.code !== 'EPERM') throw err;
    t.skip('Windows 上没有建立文件符号链接的权限（需要开发者模式或管理员权限）');
    return false;
  }
}

const TODOS = '# 待办\n\n## 登录页\n- [ ] 修复错位\n- [x] 重构布局\n\n## 工程\n- [ ] 补截图\n';

test('snapshot 解析待办的分组、完成状态和行号', async () => {
  const dir = await project({ '.cindy/todos.md': TODOS });
  const snap = await call('project/snapshot', { dir });
  assert.deepEqual(snap.todos.map(basic), [
    { line: 3, text: '修复错位', done: false, group: '登录页' },
    { line: 4, text: '重构布局', done: true, group: '登录页' },
    { line: 7, text: '补截图', done: false, group: '工程' },
  ]);
  assert.equal(snap.docs.intro, null);
  assert.equal(snap.git, null);
});

test('勾选只改那一行，保留 CRLF 换行和其它内容', async () => {
  const crlf = TODOS.replace(/\n/g, '\r\n');
  const dir = await project({ '.cindy/todos.md': crlf });
  await call('project/update-todo', { dir, line: 3, text: '修复错位', change: { done: true } });
  assert.equal(await read(dir, '.cindy/todos.md'), crlf.replace('- [ ] 修复错位', `- [x] 修复错位 ✅ ${today()}`));
});

test('AI 在上面插了一行导致行号变化时，按文字找到同一条待办', async () => {
  const dir = await project({ '.cindy/todos.md': TODOS.replace('## 登录页\n', '## 登录页\n- [ ] AI 新加的一条\n') });
  const res = await call('project/update-todo', { dir, line: 3, text: '修复错位', change: { done: true } });
  assert.equal(res.ok, true);
  assert.match(await read(dir, '.cindy/todos.md'), /- \[ \] AI 新加的一条\n- \[x\] 修复错位 ✅ \d{4}-\d{2}-\d{2}\n/);
});

test('行号变了且有两条同样文字的待办时不猜，返回 CHANGED 并且不改文件', async () => {
  const content = '- [ ] 新的一行\n- [ ] 重复\n- [ ] 重复\n';
  const dir = await project({ '.cindy/todos.md': content });
  const res = await call('project/update-todo', { dir, line: 0, text: '重复', change: { done: true } });
  assert.deepEqual(res, { ok: false, code: 'CHANGED' });
  assert.equal(await read(dir, '.cindy/todos.md'), content);
});

test('改文字会合并多余空白；删除最后一行（没有结尾换行）不留空行', async () => {
  const dir = await project({ '.cindy/todos.md': '- [ ] 第一条\n- [ ] 最后一条' });
  await call('project/update-todo', { dir, line: 0, text: '第一条', change: { text: '  改过的   第一条 ' } });
  await call('project/update-todo', { dir, line: 1, text: '最后一条', change: { remove: true } });
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 改过的 第一条');
});

test('几次勾选同时到达时依次写入，一个都不丢', async () => {
  const lines = Array.from({ length: 8 }, (_, i) => `- [ ] 第 ${i} 条`);
  const dir = await project({ '.cindy/todos.md': lines.join('\n') + '\n' });
  const results = await Promise.all(lines.map((_, i) =>
    call('project/update-todo', { dir, line: i, text: `第 ${i} 条`, change: { done: true } })));
  assert.ok(results.every((r) => r.ok));
  assert.equal(await read(dir, '.cindy/todos.md'), lines.map((l) => `${l.replace('[ ]', '[x]')} ✅ ${today()}`).join('\n') + '\n');
});

test('新增待办：文件不存在时创建；文件末尾没有换行时先补换行', async () => {
  const empty = await project();
  await call('project/add-todo', { dir: empty, text: '第一条' });
  assert.equal(await read(empty, '.cindy/todos.md'), '- [ ] 第一条\n');

  const noEol = await project({ '.cindy/todos.md': '# 待办\r\n- [ ] 已有' });
  await call('project/add-todo', { dir: noEol, text: '新的' });
  assert.equal(await read(noEol, '.cindy/todos.md'), '# 待办\r\n- [ ] 已有\r\n- [ ] 新的\r\n');

  const res = await rpc('project/add-todo', { dir: empty, text: '   ' });
  assert.match(res.error.message, /1-500/);
});

test('新增待办放在第一个分组之前，不落进任何分组，并交回它的行号', async () => {
  const dir = await project({ '.cindy/todos.md': TODOS });
  const first = await call('project/add-todo', { dir, text: '新的一条' });
  assert.deepEqual(first.item, { line: 2, text: '新的一条' });
  assert.deepEqual(basic(first.todos[0]), { line: 2, text: '新的一条', done: false, group: '' });
  assert.equal(await read(dir, '.cindy/todos.md'), TODOS.replace('## 登录页', '- [ ] 新的一条\n\n## 登录页'));

  const second = await call('project/add-todo', { dir, text: '再来一条' });
  assert.deepEqual(second.item, { line: 3, text: '再来一条' });
  assert.equal(await read(dir, '.cindy/todos.md'), TODOS.replace('## 登录页', '- [ ] 新的一条\n- [ ] 再来一条\n\n## 登录页'));
  assert.equal(second.todos.find((t) => t.text === '补截图').group, '工程');
});

test('新增待办：文件以分组开头、标题后没有空行、CRLF 换行时位置都正确', async () => {
  const noTitle = await project({ '.cindy/todos.md': '## 工程\n- [ ] 已有\n' });
  assert.equal((await call('project/add-todo', { dir: noTitle, text: '新的' })).item.line, 0);
  assert.equal(await read(noTitle, '.cindy/todos.md'), '- [ ] 新的\n\n## 工程\n- [ ] 已有\n');

  const tight = await project({ '.cindy/todos.md': '# 待办\n## 工程\n' });
  assert.equal((await call('project/add-todo', { dir: tight, text: '新的' })).item.line, 2);
  assert.equal(await read(tight, '.cindy/todos.md'), '# 待办\n\n- [ ] 新的\n\n## 工程\n');

  const crlf = TODOS.replace(/\n/g, '\r\n');
  const windows = await project({ '.cindy/todos.md': crlf });
  await call('project/add-todo', { dir: windows, text: '新的' });
  assert.equal(await read(windows, '.cindy/todos.md'), crlf.replace('## 登录页', '- [ ] 新的\r\n\r\n## 登录页'));
});

test('文件开头的一级标题是文档标题，不算分组；后面的一级标题仍算', async () => {
  const dir = await project({ '.cindy/todos.md': '\n# 待办\n- [ ] 甲\n# 工程\n- [ ] 乙\n' });
  const { todos } = await call('project/snapshot', { dir });
  assert.deepEqual(todos.map((t) => t.group), ['', '工程']);
});

test('删除待办后两边都是空行时只留一个空行', async () => {
  const dir = await project({ '.cindy/todos.md': TODOS });
  const { item } = await call('project/add-todo', { dir, text: '新的' });
  await call('project/update-todo', { dir, ...item, change: { remove: true } });
  assert.equal(await read(dir, '.cindy/todos.md'), TODOS);
});

test('保存项目介绍前核对文件是否被别处改过，改过就不覆盖', async () => {
  const dir = await project({ '.cindy/project.md': '旧介绍' });
  assert.deepEqual(await call('project/write-doc', { dir, id: 'intro', content: '我的版本', expected: '我打开时看到的' }), { ok: false, code: 'CHANGED' });
  assert.equal(await read(dir, '.cindy/project.md'), '旧介绍');
  assert.deepEqual(await call('project/write-doc', { dir, id: 'intro', content: '新介绍', expected: '旧介绍' }), { ok: true });
  assert.equal(await read(dir, '.cindy/project.md'), '新介绍');
});

test('保存配置文件：README / AGENTS.md / CLAUDE.md 可改，软链接写到真实文件，其他文档不能经这里改', async (t) => {
  const dir = await project({ 'AGENTS.md': '# 旧\n', 'README.md': '' });
  if (!(await symlink(t, 'AGENTS.md', path.join(dir, 'CLAUDE.md')))) return;
  assert.deepEqual(await call('project/write-doc', { dir, id: 'claude', content: '# 新\n', expected: '# 旧\n' }), { ok: true });
  assert.equal(await read(dir, 'AGENTS.md'), '# 新\n');
  assert.ok((await fs.lstat(path.join(dir, 'CLAUDE.md'))).isSymbolicLink());
  assert.deepEqual(await call('project/write-doc', { dir, id: 'readme', content: '说明', expected: '' }), { ok: true });
  assert.equal(await read(dir, 'README.md'), '说明');
  for (const id of ['todos', 'notes', 'paths', undefined]) {
    assert.match((await rpc('project/write-doc', { dir, id, content: 'x', expected: '' })).error.message, /cannot be edited/);
  }
});

test('加入资料入口：按语言写入 AGENTS.md、让 CLAUDE.md 导入它，重复执行不重复添加', async () => {
  const dir = await project({ 'AGENTS.md': '# 规范\n' });
  assert.deepEqual(await call('project/add-entry', { dir, lang: 'ja' }), { agents: 'added', claude: 'created' });
  const agents = await read(dir, 'AGENTS.md');
  assert.ok(agents.startsWith('# 规范\n\n## プロジェクト資料\n\n- プロジェクト紹介：`.cindy/project.md`\n'), agents);
  assert.equal(await read(dir, 'CLAUDE.md'), '@AGENTS.md\n');
  assert.deepEqual(await call('project/add-entry', { dir, lang: 'ja' }), { agents: 'exists', claude: 'exists' });
  assert.equal(await read(dir, 'AGENTS.md'), agents);
});

test('CLAUDE.md 是指向 AGENTS.md 的软链接时，只写一次，并且保留软链接', async (t) => {
  const dir = await project({ 'AGENTS.md': '# 规范\n' });
  if (!(await symlink(t, 'AGENTS.md', path.join(dir, 'CLAUDE.md')))) return;
  assert.deepEqual(await call('project/add-entry', { dir, lang: 'zh-CN' }), { agents: 'added', claude: 'exists' });
  assert.ok((await fs.lstat(path.join(dir, 'CLAUDE.md'))).isSymbolicLink());
  assert.equal((await read(dir, 'AGENTS.md')).match(/## 项目资料/g).length, 1);
});

test('总览摘要：统计未完成 / 已完成待办，不是 Git 仓库时 git 为 null', async () => {
  const dir = await project({ '.cindy/todos.md': TODOS });
  assert.deepEqual(await call('project/summary', { dir }), { openTodos: 2, doneTodos: 1, due: [], candidates: 0, rules: { verify: 'none', security: 'none', drafts: 0 }, git: null });
  // 未完成且有截止日期的待办带回给总览的「到期」卡；已完成的不带
  const dated = await project({ '.cindy/todos.md': '- [ ] 甲 📅 2026-12-07 ⏫\n- [x] 乙 📅 2026-12-01\n- [ ] 丙\n' });
  assert.deepEqual((await call('project/summary', { dir: dated })).due, [{ line: 0, text: '甲 📅 2026-12-07 ⏫', title: '甲', due: '2026-12-07', priority: 'high', repeat: null }]);
});

test('导出 Markdown：标题、可选的项目介绍、待办按完成状态分组并保留原分组、资料最新在前', async () => {
  const dir = await project({
    '.cindy/project.md': '# 看板\n\n一句话定位。\n\n## 技术栈\n\n```sh\n# 注释不算标题\n```\n',
    '.cindy/todos.md': '# 待办清单\n\n- [ ] 没分组的\n\n## 工程\n- [ ] 补测试\n- [x] 写文档\n\n## 设计\n- [x] 画图标\n',
    '.cindy/project-knowledge/notes.md': '## 2026-12-01 10:00 #aaaaaa\n\n旧的一条\n\n## 2026-12-02 11:00 #bbbbbb\n\n## 资料里的标题\n新的一条\n',
  });
  const { name, content } = await call('project/export', { dir, title: '看板/v2', lang: 'zh-CN', intro: true });
  const date = /> 导出于 (\d{4}-\d{2}-\d{2})/.exec(content)[1];
  assert.equal(name, `看板-v2-${date}.md`); // 文件名去掉路径分隔符
  assert.equal(content, `# 看板/v2

> 导出于 ${date}

## 项目介绍

一句话定位。

### 技术栈

\`\`\`sh
# 注释不算标题
\`\`\`

## 待办

### 未完成

- [ ] 没分组的

#### 工程

- [ ] 补测试

### 已完成

#### 工程

- [x] 写文档

#### 设计

- [x] 画图标

## 收集的资料

### 2026-12-02 11:00

##### 资料里的标题
新的一条

### 2026-12-01 10:00

旧的一条
`);
});

test('导出：不要介绍时不带介绍；没有待办和资料时写「无」；未知语言回退英文', async () => {
  const dir = await project({ '.cindy/project.md': '# 介绍\n\n内容\n' });
  const zh = await call('project/export', { dir, title: '空项目', lang: 'zh-CN', intro: false });
  assert.doesNotMatch(zh.content, /项目介绍|内容/);
  assert.match(zh.content, /## 待办\n\n### 未完成\n\n无\n\n### 已完成\n\n无\n\n## 收集的资料\n\n无\n$/);
  const en = await call('project/export', { dir, lang: 'xx', intro: true });
  assert.match(en.content, new RegExp(`^# ${path.basename(dir)}\n\n> Exported on `));
  assert.match(en.content, /## Project introduction\n\n内容\n\n## To-dos/);
});

test('项目简介：只取 project.md 开头一段并合并空白，没有文件时为 null', async () => {
  const dir = await project({ '.cindy/project.md': `# 标题\n\n**定位**：${'长'.repeat(500)}` });
  const { intro } = await call('project/brief', { dir });
  assert.ok(intro.startsWith('# 标题 **定位**：长'), intro);
  assert.equal(intro.length, 240);
  assert.deepEqual(await call('project/brief', { dir: await project() }), { intro: null });
});

const NOTES = '.cindy/project-knowledge/notes.md';

test('新增资料：文件不存在时创建，多行内容原样保留，后续条目与前文空一行', async () => {
  const dir = await project();
  const first = await call('project/add-note', { dir, text: '  第一行\r\n\r\n第三行  ' });
  assert.match(first.id, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} #[0-9a-f]{6}$/);
  assert.equal(await read(dir, NOTES), `## ${first.id}\n\n第一行\n\n第三行\n`);
  const second = await call('project/add-note', { dir, text: '第二条' });
  assert.notEqual(second.id, first.id);
  assert.equal(await read(dir, NOTES), `## ${first.id}\n\n第一行\n\n第三行\n\n## ${second.id}\n\n第二条\n`);
});

test('新增资料时沿用文件的 CRLF 换行；空内容和超长内容被拒绝且不写文件', async () => {
  const dir = await project({ [NOTES]: '# 资料\r\n' });
  const { id } = await call('project/add-note', { dir, text: '甲\n乙' });
  assert.equal(await read(dir, NOTES), `# 资料\r\n\r\n## ${id}\r\n\r\n甲\r\n乙\r\n`);

  const empty = await project();
  assert.match((await rpc('project/add-note', { dir: empty, text: '  \n ' })).error.message, /1-10000/);
  assert.match((await rpc('project/add-note', { dir: empty, text: '长'.repeat(10001) })).error.message, /1-10000/);
  await assert.rejects(read(empty, NOTES), { code: 'ENOENT' });
});

test('删除资料：只删对应条目，删掉最后一条后文件回到之前的内容', async () => {
  const dir = await project();
  const a = await call('project/add-note', { dir, text: '甲' });
  const afterA = await read(dir, NOTES);
  const b = await call('project/add-note', { dir, text: '乙' });
  const c = await call('project/add-note', { dir, text: '丙' });

  assert.deepEqual(await call('project/remove-note', { dir, id: b.id }), { ok: true });
  assert.equal(await read(dir, NOTES), `## ${a.id}\n\n甲\n\n## ${c.id}\n\n丙\n`);
  await call('project/remove-note', { dir, id: c.id });
  assert.equal(await read(dir, NOTES), afterA);
});

test('删除不存在的资料返回 CHANGED，不改文件', async () => {
  const dir = await project({ [NOTES]: '# 资料\n' });
  assert.deepEqual(await call('project/remove-note', { dir, id: '2000-01-01 00:00 #000000' }), { ok: false, code: 'CHANGED' });
  assert.equal(await read(dir, NOTES), '# 资料\n');
  assert.deepEqual(await call('project/remove-note', { dir: await project(), id: 'x' }), { ok: false, code: 'CHANGED' });
});

test('修改资料：只换这一条的正文，标题、别的条目和换行符不变', async () => {
  const head = '# 资料\r\n\r\n';
  const ids = ['2026-01-01 08:00 #aaaaaa', '2026-01-02 08:00 #bbbbbb', '2026-01-03 08:00 #cccccc'];
  const dir = await project({ [NOTES]: `${head}## ${ids[0]}\r\n\r\n甲\r\n\r\n## ${ids[1]}\r\n\r\n乙一\r\n乙二\r\n\r\n## ${ids[2]}\r\n\r\n丙` });
  assert.deepEqual(await call('project/edit-note', { dir, id: ids[1], text: '  改后一\n\n改后三 \n', expected: '乙一\n乙二' }), { ok: true });
  assert.equal(await read(dir, NOTES), `${head}## ${ids[0]}\r\n\r\n甲\r\n\r\n## ${ids[1]}\r\n\r\n改后一\r\n\r\n改后三\r\n\r\n## ${ids[2]}\r\n\r\n丙`);
  await call('project/edit-note', { dir, id: ids[2], text: '丙改', expected: '丙' });
  assert.deepEqual((await call('project/snapshot', { dir })).notes.map((n) => [n.id, n.text]), [[ids[2], '丙改'], [ids[1], '改后一\n\n改后三'], [ids[0], '甲']]);
});

test('修改资料：正文是空的也能补上', async () => {
  const id = '2026-01-01 08:00 #aaaaaa';
  const dir = await project({ [NOTES]: `## ${id}` });
  await call('project/edit-note', { dir, id, text: '补上', expected: '' });
  assert.equal(await read(dir, NOTES), `## ${id}\n\n补上\n`);
});

test('修改资料：原文被别处改过、条目不在了都不写，并带回最新内容', async () => {
  const dir = await project();
  const { id } = await call('project/add-note', { dir, text: '现在的内容' });
  const before = await read(dir, NOTES);
  assert.deepEqual(await call('project/edit-note', { dir, id, text: '我的', expected: '打开时的内容' }), { ok: false, code: 'CHANGED', text: '现在的内容' });
  assert.deepEqual(await call('project/edit-note', { dir, id: '2000-01-01 00:00 #000000', text: '我的', expected: 'x' }), { ok: false, code: 'CHANGED', text: null });
  assert.equal(await read(dir, NOTES), before);
  const empty = await project();
  assert.equal((await call('project/edit-note', { dir: empty, id, text: '我的', expected: 'x' })).ok, false);
  await assert.rejects(read(empty, NOTES), /ENOENT/);
});

test('修改资料：不能改成空的或超过一万字；原本就更长的可以改到不超过原长', async () => {
  const id = '2026-01-01 08:00 #aaaaaa';
  const long = '长'.repeat(12000);
  const dir = await project({ [NOTES]: `## ${id}\n\n${long}\n` });
  assert.match((await rpc('project/edit-note', { dir, id, text: ' \n', expected: long })).error.message, /note text/);
  assert.match((await rpc('project/edit-note', { dir, id, text: `${long}长`, expected: long })).error.message, /note text/);
  assert.deepEqual(await call('project/edit-note', { dir, id, text: long.slice(1), expected: long }), { ok: true });
});

test('snapshot 带上收集的资料：条目按最新在前拆开，多行与 CRLF 都能解析', async () => {
  const dir = await project({ [NOTES]: '# 资料\r\n' });
  const a = await call('project/add-note', { dir, text: '灵感' });
  const b = await call('project/add-note', { dir, text: '第一行\n\n第三行' });
  const snap = await call('project/snapshot', { dir });
  assert.equal(snap.paths.notes, NOTES);
  assert.deepEqual(snap.docs.notes, { truncated: false });
  assert.deepEqual(snap.notes, [
    { id: b.id, at: b.id.slice(0, 16), text: '第一行\n\n第三行' },
    { id: a.id, at: a.id.slice(0, 16), text: '灵感' },
  ]);
  assert.deepEqual((await call('project/snapshot', { dir: await project() })).notes, []);
});

const KNOWLEDGE = '.cindy/project-knowledge';

test('snapshot 列出资料库文件：TOC.md 排最前，Markdown 标题取一级标题，带类型和大小，不含 notes.md、子目录和隐藏文件', async () => {
  const files = {
    [`${KNOWLEDGE}/modules.md`]: '## 二级标题\n\n# 模块边界\n',
    [`${KNOWLEDGE}/TOC.md`]: '# 项目知识索引\r\n- modules.md\r\n',
    [`${KNOWLEDGE}/caveats.md`]: '没有标题的正文\n',
    [`${KNOWLEDGE}/notes.md`]: '## 2026-01-01 00:00 #abcdef\n\n灵感\n',
    [`${KNOWLEDGE}/.draft.md`]: '# 草稿\n',
    [`${KNOWLEDGE}/readme.txt`]: 'x',
    [`${KNOWLEDGE}/sub/deep.md`]: '# 深层\n',
  };
  const dir = await project(files);
  const size = (name) => Buffer.byteLength(files[`${KNOWLEDGE}/${name}`]);
  const snap = await call('project/snapshot', { dir });
  assert.equal(snap.paths.knowledge, KNOWLEDGE);
  assert.deepEqual(snap.knowledge.map(({ name, kind, title, size }) => ({ name, kind, title, size })), [
    { name: 'TOC.md', kind: 'md', title: '项目知识索引', size: size('TOC.md') },
    { name: 'caveats.md', kind: 'md', title: null, size: size('caveats.md') },
    { name: 'modules.md', kind: 'md', title: '模块边界', size: size('modules.md') },
    { name: 'readme.txt', kind: 'text', title: null, size: size('readme.txt') },
  ]);
  assert.ok(snap.knowledge.every((doc) => typeof doc.mtimeMs === 'number'));
  assert.deepEqual((await call('project/snapshot', { dir: await project() })).knowledge, []);
});

test('read-knowledge 读取知识文档；路径穿越、子目录、隐藏文件和不存在的文件都被拒绝', async () => {
  const dir = await project({ [`${KNOWLEDGE}/TOC.md`]: '# 索引\n', [`${KNOWLEDGE}/sub/deep.md`]: 'x', '.cindy/project.md': '# 介绍\n' });
  assert.equal((await call('project/read-knowledge', { dir, name: 'TOC.md' })).content, '# 索引\n');
  for (const name of ['../project.md', 'sub/deep.md', '.draft.md', 'missing.md', 'TOC.txt', '', 42]) {
    assert.ok((await rpc('project/read-knowledge', { dir, name })).error, `should reject ${JSON.stringify(name)}`);
  }
});

test('拒绝相对路径和未知方法', async () => {
  assert.equal((await rpc('project/snapshot', { dir: 'relative/path' })).error.code, -32602);
  assert.equal((await rpc('project/unknown', { dir: '/tmp' })).error.code, -32601);
});

// ---------- 资料库文件：上传、删除、预览 ----------

/** 像看板一样分块上传，返回保存后的文件名。 */
async function upload(dir, name, content, chunk = 4) {
  const bytes = Buffer.from(content);
  const { uploadId } = await call('project/upload-begin', { dir, name, size: bytes.length });
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    await call('project/upload-chunk', { dir, uploadId, offset, data: bytes.subarray(offset, offset + chunk).toString('base64') });
  }
  return (await call('project/upload-finish', { dir, uploadId })).name;
}

test('上传文件：分块写入、重发同一块不写重、同名加序号、不留临时文件', async () => {
  const dir = await project({ [`${KNOWLEDGE}/报告.pdf`]: 'old' });
  assert.equal(await upload(dir, '报告.pdf', '%PDF-新内容'), '报告 (2).pdf');
  assert.equal(await read(dir, `${KNOWLEDGE}/报告 (2).pdf`), '%PDF-新内容');
  assert.equal(await read(dir, `${KNOWLEDGE}/报告.pdf`), 'old');

  const { uploadId } = await call('project/upload-begin', { dir, name: 'a.txt', size: 6 });
  const chunk = { dir, uploadId, offset: 0, data: Buffer.from('abc').toString('base64') };
  await call('project/upload-chunk', chunk);
  await call('project/upload-chunk', chunk);
  assert.match((await rpc('project/upload-finish', { dir, uploadId })).error.message, /incomplete/);
  await call('project/upload-chunk', { ...chunk, offset: 3, data: Buffer.from('def').toString('base64') });
  assert.deepEqual(await call('project/upload-finish', { dir, uploadId }), { ok: true, name: 'a.txt' });
  assert.equal(await read(dir, `${KNOWLEDGE}/a.txt`), 'abcdef');
  assert.deepEqual((await fs.readdir(path.join(dir, KNOWLEDGE))).filter((n) => n.startsWith('.')), []);
});

test('上传文件名去掉路径和开头的点，notes.md 留给收集的资料；超大、越界和别的项目的上传都被拒绝', async () => {
  const dir = await project();
  assert.equal(await upload(dir, '../../etc/passwd', 'x'), 'passwd');
  assert.equal(await upload(dir, 'C:\\Users\\.secret.txt', 'x'), 'secret.txt');
  assert.equal(await upload(dir, 'notes.md', '# 上传的'), 'notes (2).md');
  await assert.rejects(read(dir, `${KNOWLEDGE}/notes.md`), { code: 'ENOENT' });

  assert.match((await rpc('project/upload-begin', { dir, name: 'big.bin', size: 50 * 1024 * 1024 + 1 })).error.message, /at most/);
  assert.match((await rpc('project/upload-begin', { dir, name: '...', size: 1 })).error.message, /1-200/);
  const { uploadId } = await call('project/upload-begin', { dir, name: 'b.txt', size: 2 });
  assert.match((await rpc('project/upload-chunk', { dir, uploadId, offset: 1, data: Buffer.from('xy').toString('base64') })).error.message, /outside/);
  assert.match((await rpc('project/upload-chunk', { dir: await project(), uploadId, offset: 0, data: '' })).error.message, /not found/);
  assert.deepEqual(await call('project/upload-abort', { dir, uploadId }), { ok: true });
  assert.deepEqual((await fs.readdir(path.join(dir, KNOWLEDGE))).filter((n) => n.startsWith('.')), []);
});

test('删除资料库文件；notes.md、子目录、软链接和路径穿越都不能经这里删', async (t) => {
  const dir = await project({ [`${KNOWLEDGE}/a.png`]: 'png', [`${KNOWLEDGE}/notes.md`]: 'n', [`${KNOWLEDGE}/sub/x.md`]: 'x', '.cindy/project.md': 'p' });
  if (!(await symlink(t, '../project.md', path.join(dir, KNOWLEDGE, 'link.md')))) return;
  assert.deepEqual(await call('project/remove-file', { dir, name: 'a.png' }), { ok: true });
  await assert.rejects(read(dir, `${KNOWLEDGE}/a.png`), { code: 'ENOENT' });
  for (const name of ['notes.md', 'sub', 'sub/x.md', 'link.md', '../project.md', 'missing.png']) {
    assert.ok((await rpc('project/remove-file', { dir, name })).error, `should reject ${name}`);
  }
  assert.equal(await read(dir, '.cindy/project.md'), 'p');
  assert.equal(await read(dir, `${KNOWLEDGE}/notes.md`), 'n');
});

/** 按 127.0.0.1 访问预览地址；host 用来模拟别的域名指向本机。 */
function fetchLocal(url, host) {
  const { port, pathname } = new URL(url);
  return new Promise((resolve, reject) => {
    require('node:http').get({ host: '127.0.0.1', port, path: pathname, headers: host ? { host } : {} }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() }));
    }).on('error', reject);
  });
}

test('预览地址：只在 127.0.0.1 提供本次授权的文件，非 PDF 放进沙箱，docx 等不能预览', async () => {
  const dir = await project({ [`${KNOWLEDGE}/图.svg`]: '<svg xmlns="http://www.w3.org/2000/svg"/>', [`${KNOWLEDGE}/a.pdf`]: '%PDF', [`${KNOWLEDGE}/b.docx`]: 'zip' });
  const svg = await call('project/file-url', { dir, name: '图.svg' });
  assert.equal(svg.kind, 'image');
  assert.match(svg.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/view$/);
  const page = await fetchLocal(svg.url);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /sandbox/);
  const raw = await fetchLocal(page.body.match(/src="([^"]+)"/)[1].replace(/^/, svg.url.replace(/\/[0-9a-f]{32}\/view$/, '')));
  assert.equal(raw.headers['content-type'], 'image/svg+xml');
  assert.match(raw.headers['content-security-policy'], /sandbox/);
  assert.match(raw.body, /<svg/);

  const pdf = await fetchLocal((await call('project/file-url', { dir, name: 'a.pdf' })).url);
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  assert.equal(pdf.headers['content-security-policy'], undefined);

  assert.equal((await fetchLocal(svg.url, 'evil.example:80')).status, 404);
  assert.equal((await fetchLocal(svg.url.replace(/\/[0-9a-f]{32}\//, `/${'0'.repeat(32)}/`))).status, 404);
  assert.match((await rpc('project/file-url', { dir, name: 'b.docx' })).error.message, /cannot be previewed/);
  assert.ok((await rpc('project/file-url', { dir, name: '../project.md' })).error);
});

test('用系统应用打开：文件名不合法或不存在时报错，不启动任何程序', async () => {
  const dir = await project();
  for (const name of ['../x.docx', 'missing.docx', 'notes.md', '']) {
    assert.ok((await rpc('project/open-file', { dir, name })).error, `should reject ${name}`);
  }
});

// ---------- 知识候选 ----------
const CANDIDATES = '.cindy/.knowledge-candidates/candidates.json';
const ARCH = { kind: 'architecture', file: 'arch.md', text: '写操作在 Node 进程里串行执行。', evidence: 'node/worker.cjs 的 serialized' };
const propose = (dir, fields) => call('project/propose-knowledge', { dir, ...ARCH, ...fields });
const pending = async (dir) => (await call('project/snapshot', { dir })).candidates;

test('提交候选：只进候选区、不碰知识库，目录自带 .gitignore，重复提交不多出一条', async () => {
  const dir = await project();
  const { id } = await propose(dir);
  assert.equal((await propose(dir)).id, id);
  const list = await pending(dir);
  assert.equal(list.length, 1);
  assert.deepEqual({ ...list[0], id: undefined, at: undefined }, { ...ARCH, replaces: null, id: undefined, at: undefined });
  assert.equal((await read(dir, '.cindy/.knowledge-candidates/.gitignore')).trim(), '*');
  await assert.rejects(fs.stat(path.join(dir, '.cindy/project-knowledge')), { code: 'ENOENT' });
  assert.equal((await call('project/summary', { dir })).candidates, 1);
});

test('不合规的候选被拒绝且不留记录', async () => {
  const dir = await project({ '.cindy/project-knowledge/arch.md': '旧说法\n旧说法\n' });
  for (const fields of [
    { kind: 'other' },
    { text: '   ' },
    { evidence: '  ' },
    { file: '../x.md' },
    { file: 'a/b.md' },
    { file: 'a b.md' },
    { file: 'x.txt' },
    { file: 'notes.md' },
    { file: 'TOC.md' },
    { file: '.hidden.md' },
    { replaces: '旧说法' }, // 只有修正才能替换原文
    { kind: 'correction' }, // 修正必须给出原文
    { kind: 'correction', replaces: '没有这段' },
    { kind: 'correction', replaces: '旧说法' }, // 出现两次，不猜
    { kind: 'correction', file: 'missing.md', replaces: '旧说法' },
  ]) {
    assert.ok((await rpc('project/propose-knowledge', { dir, ...ARCH, ...fields })).error, JSON.stringify(fields));
  }
  assert.deepEqual(await pending(dir), []);
});

test('候选文件是软链接时拒绝，不写到项目外', async (t) => {
  const outside = await project({ 'secret.md': '外面的文件\n' });
  const dir = await project({ '.cindy/project-knowledge/keep.md': '' });
  if (!(await symlink(t, path.join(outside, 'secret.md'), path.join(dir, '.cindy/project-knowledge/link.md')))) return;
  assert.ok((await rpc('project/propose-knowledge', { dir, ...ARCH, file: 'link.md' })).error);
  assert.equal(await read(outside, 'secret.md'), '外面的文件\n');
});

test('确认写入新文件：建好 TOC.md 让新任务能找到，候选随之消失', async () => {
  const dir = await project();
  const { id } = await propose(dir, { text: '# 架构\n\n写操作串行。' });
  assert.deepEqual(await call('project/accept-candidate', { dir, id }), { ok: true, file: 'arch.md' });
  assert.equal(await read(dir, '.cindy/project-knowledge/arch.md'), '# 架构\n\n写操作串行。\n');
  assert.equal(await read(dir, '.cindy/project-knowledge/TOC.md'), '# TOC\n\n- [arch.md](arch.md) - 架构\n');
  assert.deepEqual(await pending(dir), []);
});

test('确认写入已有文件：追加到末尾，沿用 CRLF，TOC 已列出时不重复；用户改过的文字优先', async () => {
  const toc = '| 文件 |\n| .cindy/project-knowledge/arch.md |\n| my-arch.md |\n';
  const dir = await project({ '.cindy/project-knowledge/arch.md': '# 架构\r\n', '.cindy/project-knowledge/TOC.md': toc });
  const { id } = await propose(dir, { text: 'AI 写的\n第二行' });
  await call('project/accept-candidate', { dir, id, text: '我改过的\n第二行' });
  assert.equal(await read(dir, '.cindy/project-knowledge/arch.md'), '# 架构\r\n\r\n我改过的\r\n第二行\r\n');
  assert.equal(await read(dir, '.cindy/project-knowledge/TOC.md'), toc);
});

test('文件名只是 TOC 里别的文件名的一部分时，仍然补上索引', async () => {
  const dir = await project({ '.cindy/project-knowledge/TOC.md': '# TOC\n\n- [my-arch.md](my-arch.md)\n' });
  const { id } = await propose(dir);
  await call('project/accept-candidate', { dir, id });
  assert.equal(await read(dir, '.cindy/project-knowledge/TOC.md'), '# TOC\n\n- [my-arch.md](my-arch.md)\n- [arch.md](arch.md)\n');
});

test('确认修正：只替换那段原文；原文写法含特殊字符也不走样', async () => {
  const dir = await project({ '.cindy/project-knowledge/arch.md': '# 架构\r\n旧\r\n说法\r\n末尾\r\n' });
  const { id } = await propose(dir, { kind: 'correction', replaces: '旧\n说法', text: '新$&说法' });
  await call('project/accept-candidate', { dir, id });
  assert.equal(await read(dir, '.cindy/project-knowledge/arch.md'), '# 架构\r\n新$&说法\r\n末尾\r\n');
});

test('提交后原文被改掉时，确认返回 STALE，文件和候选都不动', async () => {
  const dir = await project({ '.cindy/project-knowledge/arch.md': '旧说法\n' });
  const { id } = await propose(dir, { kind: 'correction', replaces: '旧说法', text: '新说法' });
  await fs.writeFile(path.join(dir, '.cindy/project-knowledge/arch.md'), '别人改过了\n');
  assert.deepEqual(await call('project/accept-candidate', { dir, id }), { ok: false, code: 'STALE' });
  assert.equal(await read(dir, '.cindy/project-knowledge/arch.md'), '别人改过了\n');
  assert.equal((await pending(dir)).length, 1);
});

test('忽略候选不碰知识库；已不存在的候选返回 CHANGED', async () => {
  const dir = await project();
  const { id } = await propose(dir);
  assert.deepEqual(await call('project/reject-candidate', { dir, id }), { ok: true });
  assert.deepEqual(await pending(dir), []);
  await assert.rejects(fs.stat(path.join(dir, '.cindy/project-knowledge')), { code: 'ENOENT' });
  assert.deepEqual(await call('project/reject-candidate', { dir, id }), { ok: false, code: 'CHANGED' });
  assert.deepEqual(await call('project/accept-candidate', { dir, id }), { ok: false, code: 'CHANGED' });
});

test('候选文件损坏时看板照常显示，下一次提交重新开始', async () => {
  const dir = await project({ [CANDIDATES]: '{坏了', '.cindy/todos.md': TODOS });
  const snap = await call('project/snapshot', { dir });
  assert.deepEqual(snap.candidates, []);
  assert.equal(snap.todos.length, 3);
  await propose(dir);
  assert.equal((await pending(dir)).length, 1);
});

// ---------- 从待办开始任务时的独立 worktree ----------
const { execFileSync } = require('node:child_process');
const gitIn = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();

async function repo(files = { 'a.txt': '原文\n' }) {
  const dir = await project(files);
  gitIn(dir, 'init', '-q');
  // Windows 上的 git 默认检出时把 LF 换成 CRLF，测试要比对原文，关掉。
  gitIn(dir, 'config', 'core.autocrlf', 'false');
  gitIn(dir, 'add', '.');
  gitIn(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  return dir;
}

test('同时开两个任务：各有独立 worktree 和分支，改同一个文件互不影响，主工作目录不变', async () => {
  const dir = await repo();
  const [one, two] = await Promise.all([
    call('project/create-worktree', { dir }),
    call('project/create-worktree', { dir }),
  ]);
  assert.notEqual(one.path, two.path);
  assert.notEqual(one.branch, two.branch);
  assert.equal(gitIn(one.path, 'rev-parse', '--abbrev-ref', 'HEAD'), one.branch);
  await fs.writeFile(path.join(one.path, 'a.txt'), '任务一\n');
  await fs.writeFile(path.join(two.path, 'a.txt'), '任务二\n');
  assert.equal(await read(one.path, 'a.txt'), '任务一\n');
  assert.equal(await read(two.path, 'a.txt'), '任务二\n');
  assert.equal(await read(dir, 'a.txt'), '原文\n');
  assert.equal(gitIn(dir, 'status', '--porcelain'), '');
});

test('建 worktree 不改 .gitignore，排除规则只写一次，已有文件内容保留', async () => {
  const dir = await repo();
  await fs.writeFile(path.join(dir, '.git/info/exclude'), '*.local');
  await call('project/create-worktree', { dir });
  await call('project/create-worktree', { dir });
  assert.equal(await read(dir, '.git/info/exclude'), '*.local\n/.cindy-worktrees/\n');
  await assert.rejects(read(dir, '.gitignore'));
});

test('项目目录是仓库子目录时，worktree 建在仓库根下，返回对应的子目录', async () => {
  const root = await repo({ 'sub/a.txt': '原文\n' });
  const made = await call('project/create-worktree', { dir: path.join(root, 'sub') });
  assert.equal(await read(made.path, 'a.txt'), '原文\n');
  assert.equal(path.basename(made.path), 'sub');
  assert.equal(path.dirname(path.dirname(made.path)), path.join(await fs.realpath(root), '.cindy-worktrees'));
});

test('不是 git 仓库或还没有提交时不建 worktree，返回 null', async () => {
  const plain = await project();
  assert.equal(await call('project/create-worktree', { dir: plain }), null);
  const empty = await project();
  gitIn(empty, 'init', '-q');
  assert.equal(await call('project/create-worktree', { dir: empty }), null);
});

test('快照能区分建不了 worktree 的项目：主视图据此提醒可能冲突', async () => {
  const empty = await project();
  gitIn(empty, 'init', '-q');
  assert.deepEqual((await call('project/snapshot', { dir: empty })).git.commits, []);
  assert.equal((await call('project/snapshot', { dir: await repo() })).git.commits.length, 1);
});

test('git 建不成 worktree 时把原因报出来', async () => {
  const dir = await repo();
  await fs.writeFile(path.join(dir, '.cindy-worktrees'), '占位，不是目录\n');
  const res = await rpc('project/create-worktree', { dir });
  assert.ok(res.error?.message);
});

test('撤销 worktree：干净的连分支一起删；有改动的拒绝，不丢东西；不合法的名字拒绝', async () => {
  const dir = await repo();
  const clean = await call('project/create-worktree', { dir });
  await call('project/remove-worktree', { dir, name: clean.name });
  await assert.rejects(fs.stat(clean.path));
  assert.equal(gitIn(dir, 'branch', '--list', clean.branch), '');

  const dirty = await call('project/create-worktree', { dir });
  await fs.writeFile(path.join(dirty.path, 'a.txt'), '任务已经改了\n');
  await assert.rejects(call('project/remove-worktree', { dir, name: dirty.name }));
  assert.equal(await read(dirty.path, 'a.txt'), '任务已经改了\n');

  await assert.rejects(call('project/remove-worktree', { dir, name: '../../a.txt' }), /invalid worktree name/);
});

test('全文搜索：不区分大小写、多个词都要出现，覆盖待办、资料和知识库 Markdown 文档', async () => {
  const dir = await project({
    '.cindy/todos.md': '# 待办\n\n## 工程\n- [ ] 支持 Search 搜索框\n- [x] search 结果跳转\n- [ ] 无关的待办\n',
    '.cindy/project-knowledge/notes.md': '## 2026-12-01 10:00 #aaaaaa\n\n第一条：关于 search 的想法\n\n## 2026-12-02 11:00 #bbbbbb\n\n第二条，和别的有关\n',
    '.cindy/project-knowledge/architecture.md': `# 架构\n\n${'很长的前文。'.repeat(20)}全文 SEARCH 只做关键词匹配。${'后文。'.repeat(60)}`,
    '.cindy/project-knowledge/data.json': '{"search": true}',
  });
  const { hits, more } = await call('project/search', { dir, query: '  SEARCH  ' });
  assert.equal(more, false);
  assert.deepEqual(hits.map((h) => h.kind), ['todo', 'todo', 'note', 'doc']); // 不搜 json 等非 Markdown 文件
  assert.deepEqual(hits[0], { kind: 'todo', line: 3, text: '支持 Search 搜索框', title: '支持 Search 搜索框', done: false, group: '工程', due: null, priority: null, repeat: null });
  assert.equal(hits[1].done, true);
  assert.deepEqual(hits[2], { kind: 'note', id: '2026-12-01 10:00 #aaaaaa', at: '2026-12-01 10:00', snippet: '第一条：关于 search 的想法' });
  assert.equal(hits[3].name, 'architecture.md');
  assert.equal(hits[3].title, '架构');
  // 长文档只交回命中处附近一段
  assert.match(hits[3].snippet, /^….*全文 SEARCH 只做关键词匹配。.*…$/);
  assert.ok(hits[3].snippet.length < 200);

  // 多个词：都出现才算
  assert.deepEqual((await call('project/search', { dir, query: 'search 跳转' })).hits.map((h) => h.text), ['search 结果跳转']);
  assert.deepEqual((await call('project/search', { dir, query: 'search 不存在的词' })).hits, []);
});

test('全文搜索：结果过多时截断并标出；空搜索词被拒绝；没有资料的项目返回空', async () => {
  const many = Array.from({ length: 120 }, (_, i) => `- [ ] 条目 ${i}`).join('\n');
  const dir = await project({ '.cindy/todos.md': many });
  const res = await call('project/search', { dir, query: '条目' });
  assert.equal(res.hits.length, 100);
  assert.equal(res.more, true);
  await assert.rejects(call('project/search', { dir, query: '   ' }), /query/);
  assert.deepEqual(await call('project/search', { dir: await project(), query: '任何' }), { hits: [], more: false });
});

// ---------- 软链接：指向项目外的拒绝，项目内的照常放行 ----------
const OUTSIDE = /OUTSIDE_PROJECT/;

test('.cindy 目录是指向项目外的软链接：看板读不到外面的内容，所有写入都拒绝，外面的文件不变', async (t) => {
  const outside = await project({ 'todos.md': '- [ ] 外面的待办\n', 'project.md': '外面的介绍', 'project-knowledge/notes.md': '## 2026-01-01 00:00 #abcdef\n\n外面\n', 'project-knowledge/a.md': '# 外面\n' });
  const dir = await project();
  if (!(await symlink(t, outside, path.join(dir, '.cindy'), 'dir'))) return;
  const snap = await call('project/snapshot', { dir });
  assert.equal(snap.docs.todos, null);
  assert.equal(snap.docs.intro, null);
  assert.deepEqual(snap.todos, []);
  assert.deepEqual(snap.notes, []);
  assert.deepEqual(snap.knowledge, []);
  assert.deepEqual(await call('project/brief', { dir }), { intro: null });
  assert.deepEqual((await call('project/search', { dir, query: '外面' })).hits, []);
  const writes = [
    ['project/add-todo', { text: '新待办' }],
    ['project/update-todo', { line: 0, text: '外面的待办', change: { done: true } }],
    ['project/add-note', { text: '新资料' }],
    ['project/edit-note', { id: '2026-01-01 00:00 #abcdef', text: '改', expected: '外面' }],
    ['project/remove-note', { id: '2026-01-01 00:00 #abcdef' }],
    ['project/write-doc', { id: 'intro', content: '改', expected: '外面的介绍' }],
    ['project/propose-knowledge', { kind: 'term', file: 'a.md', text: 'x', evidence: 'y' }],
    ['project/upload-begin', { name: 'b.txt', size: 1 }],
    ['project/read-knowledge', { name: 'a.md' }],
    ['project/file-url', { name: 'a.md' }],
    ['project/remove-file', { name: 'a.md' }],
  ];
  for (const [method, params] of writes) {
    assert.match((await rpc(method, { dir, ...params })).error?.message ?? 'no error', OUTSIDE, method);
  }
  assert.equal(await read(outside, 'todos.md'), '- [ ] 外面的待办\n');
  assert.equal(await read(outside, 'project.md'), '外面的介绍');
  assert.equal(await read(outside, 'project-knowledge/notes.md'), '## 2026-01-01 00:00 #abcdef\n\n外面\n');
  assert.deepEqual((await fs.readdir(outside)).sort(), ['project-knowledge', 'project.md', 'todos.md']);
  assert.deepEqual((await fs.readdir(path.join(outside, 'project-knowledge'))).sort(), ['a.md', 'notes.md']);
});

test('文件本身是指向项目外的软链接：读按不存在处理，写入和加入口都拒绝，外面的文件不变', async (t) => {
  const outside = await project({ 'AGENTS.md': '外面的规范\n', 'todos.md': '- [ ] 外面\n' });
  const dir = await project({ '.cindy/project.md': '介绍' });
  if (!(await symlink(t, path.join(outside, 'AGENTS.md'), path.join(dir, 'AGENTS.md')))) return;
  if (!(await symlink(t, path.join(outside, 'todos.md'), path.join(dir, '.cindy/todos.md')))) return;
  const snap = await call('project/snapshot', { dir });
  assert.equal(snap.docs.agents, null);
  assert.equal(snap.docs.todos, null);
  assert.equal(snap.docs.intro.content, '介绍');
  assert.match((await rpc('project/write-doc', { dir, id: 'agents', content: '改', expected: '外面的规范\n' })).error.message, OUTSIDE);
  assert.match((await rpc('project/add-entry', { dir, lang: 'en' })).error.message, OUTSIDE);
  assert.match((await rpc('project/add-todo', { dir, text: '新' })).error.message, OUTSIDE);
  assert.equal(await read(outside, 'AGENTS.md'), '外面的规范\n');
  assert.equal(await read(outside, 'todos.md'), '- [ ] 外面\n');
});

test('悬空的软链接指向项目外：拒绝写入，不会在外面新建文件', async (t) => {
  const outside = await project();
  const dir = await project({ '.cindy/project.md': '' });
  if (!(await symlink(t, path.join(outside, 'todos.md'), path.join(dir, '.cindy/todos.md')))) return;
  if (!(await symlink(t, path.join(outside, 'notes'), path.join(dir, '.cindy/project-knowledge'), 'dir'))) return;
  assert.match((await rpc('project/add-todo', { dir, text: '新' })).error.message, OUTSIDE);
  assert.match((await rpc('project/add-note', { dir, text: '新' })).error.message, OUTSIDE);
  assert.deepEqual(await fs.readdir(outside), []);
});

test('指向项目内的软链接照常读写，写到链接指向的真实文件', async (t) => {
  const dir = await project({ 'docs/cindy/todos.md': '- [ ] 原有\n', 'docs/cindy/project.md': '介绍' });
  if (!(await symlink(t, path.join(dir, 'docs', 'cindy'), path.join(dir, '.cindy'), 'dir'))) return;
  const snap = await call('project/snapshot', { dir });
  assert.equal(snap.docs.intro.content, '介绍');
  assert.equal(snap.todos.length, 1);
  await call('project/add-todo', { dir, text: '新待办' });
  await call('project/add-note', { dir, text: '新资料' });
  assert.equal(await read(dir, 'docs/cindy/todos.md'), '- [ ] 原有\n- [ ] 新待办\n');
  assert.match(await read(dir, 'docs/cindy/project-knowledge/notes.md'), /新资料/);
  assert.ok((await fs.lstat(path.join(dir, '.cindy'))).isSymbolicLink());
});

test('项目目录本身经软链接登记时照常读写', async (t) => {
  const real = await project({ '.cindy/todos.md': '- [ ] 原有\n' });
  const holder = await project();
  const dir = path.join(holder, 'link');
  if (!(await symlink(t, real, dir, 'dir'))) return;
  assert.equal((await call('project/snapshot', { dir })).todos.length, 1);
  await call('project/add-todo', { dir, text: '新待办' });
  assert.equal(await read(real, '.cindy/todos.md'), '- [ ] 原有\n- [ ] 新待办\n');
});

test('.cindy-worktrees 是指向仓库外的软链接时不建 worktree，外面不多出东西', async (t) => {
  const outside = await project();
  const dir = await repo();
  if (!(await symlink(t, outside, path.join(dir, '.cindy-worktrees'), 'dir'))) return;
  assert.match((await rpc('project/create-worktree', { dir })).error.message, OUTSIDE);
  assert.deepEqual(await fs.readdir(outside), []);
});

// ---------- 两次请求之间被换成软链接：预览和上传每次都重新核对 ----------
/** 把 project-knowledge 挪走，原地换成指向 target 的目录软链接。 */
async function swapKnowledge(t, dir, target) {
  await fs.rename(path.join(dir, KNOWLEDGE), path.join(dir, '.cindy/pk-old'));
  return symlink(t, target, path.join(dir, KNOWLEDGE), 'dir');
}

test('预览：发出地址后文件被换成指向项目外的软链接，再请求返回 404，读不到外面的内容', async (t) => {
  const outside = await project({ 'secret.txt': '外面的秘密' });
  const dir = await project({ [`${KNOWLEDGE}/a.txt`]: '项目里的' });
  const { url } = await call('project/file-url', { dir, name: 'a.txt' });
  assert.equal((await fetchLocal(url)).body, '项目里的');
  await fs.rm(path.join(dir, KNOWLEDGE, 'a.txt'));
  if (!(await symlink(t, path.join(outside, 'secret.txt'), path.join(dir, KNOWLEDGE, 'a.txt')))) return;
  const res = await fetchLocal(url);
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.body, /秘密/);
});

test('预览：发出地址后 project-knowledge 被换成指向项目外的软链接，再请求返回 404', async (t) => {
  const outside = await project({ 'a.txt': '外面的秘密', 'b.png': 'png' });
  const dir = await project({ [`${KNOWLEDGE}/a.txt`]: '项目里的', [`${KNOWLEDGE}/b.png`]: 'png' });
  const { url } = await call('project/file-url', { dir, name: 'a.txt' });
  const image = await call('project/file-url', { dir, name: 'b.png' });
  if (!(await swapKnowledge(t, dir, outside))) return;
  const res = await fetchLocal(url);
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.body, /秘密/);
  assert.equal((await fetchLocal(image.url)).status, 404);
});

const b64 = (text) => Buffer.from(text).toString('base64');
const DECOY = '外面的文件，不能被改或删';

test('上传：两个分块之间父目录被换成指向项目外的软链接，第二块被拒绝，外面不写入也不删除', async (t) => {
  const outside = await project();
  const dir = await project({ [`${KNOWLEDGE}/keep.md`]: '' });
  const { uploadId } = await call('project/upload-begin', { dir, name: 'b.txt', size: 4 });
  await call('project/upload-chunk', { dir, uploadId, offset: 0, data: b64('ab') });
  await fs.writeFile(path.join(outside, `.upload-${uploadId}.tmp`), DECOY);
  if (!(await swapKnowledge(t, dir, outside))) return;
  assert.match((await rpc('project/upload-chunk', { dir, uploadId, offset: 2, data: b64('cd') })).error.message, OUTSIDE);
  assert.deepEqual(await fs.readdir(outside), [`.upload-${uploadId}.tmp`]);
  assert.equal(await read(outside, `.upload-${uploadId}.tmp`), DECOY);
  // 这次上传已放弃，不能再继续
  assert.match((await rpc('project/upload-finish', { dir, uploadId })).error.message, /not found/);
  // 自己的临时文件经被换掉的路径删不安全，留在项目里原来的目录中
  assert.equal(await read(dir, `.cindy/pk-old/.upload-${uploadId}.tmp`), 'ab');
});

test('上传：改名前父目录被换成指向项目外的软链接，收尾被拒绝，外面不多出文件', async (t) => {
  const outside = await project();
  const dir = await project({ [`${KNOWLEDGE}/keep.md`]: '' });
  const { uploadId } = await call('project/upload-begin', { dir, name: 'b.txt', size: 2 });
  await call('project/upload-chunk', { dir, uploadId, offset: 0, data: b64('ab') });
  await fs.writeFile(path.join(outside, `.upload-${uploadId}.tmp`), DECOY);
  if (!(await swapKnowledge(t, dir, outside))) return;
  assert.match((await rpc('project/upload-finish', { dir, uploadId })).error.message, OUTSIDE);
  assert.deepEqual(await fs.readdir(outside), [`.upload-${uploadId}.tmp`]);
  assert.equal(await read(outside, `.upload-${uploadId}.tmp`), DECOY);
});

test('上传：放弃前父目录被换成指向项目外的软链接，清理被拒绝，外面的同名文件不被删', async (t) => {
  const outside = await project();
  const dir = await project({ [`${KNOWLEDGE}/keep.md`]: '' });
  const { uploadId } = await call('project/upload-begin', { dir, name: 'b.txt', size: 2 });
  await fs.writeFile(path.join(outside, `.upload-${uploadId}.tmp`), DECOY);
  if (!(await swapKnowledge(t, dir, outside))) return;
  assert.match((await rpc('project/upload-abort', { dir, uploadId })).error.message, OUTSIDE);
  assert.equal(await read(outside, `.upload-${uploadId}.tmp`), DECOY);
});

test('上传：临时文件被换成指向项目外的软链接，分块和收尾都不写穿过去', async (t) => {
  const outside = await project({ 'victim.txt': DECOY });
  const dir = await project({ [`${KNOWLEDGE}/keep.md`]: '' });
  const { uploadId } = await call('project/upload-begin', { dir, name: 'b.txt', size: 2 });
  const tmp = path.join(dir, KNOWLEDGE, `.upload-${uploadId}.tmp`);
  await fs.rm(tmp);
  if (!(await symlink(t, path.join(outside, 'victim.txt'), tmp))) return;
  assert.match((await rpc('project/upload-chunk', { dir, uploadId, offset: 0, data: b64('ab') })).error.message, OUTSIDE);
  assert.equal(await read(outside, 'victim.txt'), DECOY);
  // 项目内的软链接也不行：临时文件必须还是自己建的普通文件
  const second = (await call('project/upload-begin', { dir, name: 'c.txt', size: 2 })).uploadId;
  const tmp2 = path.join(dir, KNOWLEDGE, `.upload-${second}.tmp`);
  await fs.rm(tmp2);
  if (!(await symlink(t, 'keep.md', tmp2))) return;
  assert.match((await rpc('project/upload-chunk', { dir, uploadId: second, offset: 0, data: b64('ab') })).error.message, /UPLOAD_CHANGED/);
  assert.equal(await read(dir, `${KNOWLEDGE}/keep.md`), '');
});

test('临时文件名上预先放了软链接：原子写入和上传都独占新建，失败而不写穿过去', async (t) => {
  // 单独起一个工作进程，随机数固定成 0xab，临时文件名就能提前知道。
  const fixed = spawn(process.execPath, ['-r', path.join(__dirname, 'fixed-random.cjs'), WORKER], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => fixed.kill());
  const pending = new Map();
  readline.createInterface({ input: fixed.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  let id = 0;
  const fixedRpc = (method, params) => new Promise((resolve) => {
    pending.set(++id, resolve);
    fixed.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const hex = 'ab'.repeat(8);

  const outside = await project({ 'victim.md': DECOY });
  const dir = await project({ '.cindy/todos.md': '- [ ] 原有\n', [`${KNOWLEDGE}/keep.md`]: '' });
  // 指向已有文件的软链接
  if (!(await symlink(t, path.join(outside, 'victim.md'), path.join(dir, `.cindy/.todos.md.${hex}.tmp`)))) return;
  assert.match((await fixedRpc('project/add-todo', { dir, text: '新' })).error.message, /EEXIST/);
  // 悬空的软链接：也不会在外面新建文件
  if (!(await symlink(t, path.join(outside, 'new.md'), path.join(dir, KNOWLEDGE, `.notes.md.${hex}.tmp`)))) return;
  assert.match((await fixedRpc('project/add-note', { dir, text: '新' })).error.message, /EEXIST/);
  // 上传的临时文件
  if (!(await symlink(t, path.join(outside, 'victim.md'), path.join(dir, KNOWLEDGE, `.upload-${hex}.tmp`)))) return;
  assert.match((await fixedRpc('project/upload-begin', { dir, name: 'b.txt', size: 1 })).error.message, /EEXIST/);

  assert.deepEqual((await fs.readdir(outside)).sort(), ['victim.md']);
  assert.equal(await read(outside, 'victim.md'), DECOY);
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 原有\n');
});

// ---------- 0.12：截止日期、重要程度、完成日期、子待办 ----------
test('解析 Obsidian Tasks 标记：截止日期、重要程度、完成日期，title 去掉标记；没有标记的照旧', async () => {
  const dir = await project({ '.cindy/todos.md': '- [ ] 换螺丝孔 📅 2026-12-07 ⏫\n- [x] 底座第二版 ✅ 2026-12-03\n- [ ] 写文案 🔽 ➕ 2026-12-01\n- [ ] 普通一条\n' });
  const { todos } = await call('project/snapshot', { dir });
  assert.deepEqual(todos.map(({ title, due, priority, doneDate }) => ({ title, due, priority, doneDate })), [
    { title: '换螺丝孔', due: '2026-12-07', priority: 'high', doneDate: null },
    { title: '底座第二版', due: null, priority: null, doneDate: '2026-12-03' },
    { title: '写文案 ➕ 2026-12-01', due: null, priority: 'low', doneDate: null },
    { title: '普通一条', due: null, priority: null, doneDate: null },
  ]);
});

test('改截止日期和重要程度只动这两个标记；改文字（title）保留标记；非法日期和重要程度被拒绝', async () => {
  const dir = await project({ '.cindy/todos.md': '- [ ] 换螺丝孔 ➕ 2026-12-01\n' });
  await call('project/update-todo', { dir, line: 0, text: '换螺丝孔 ➕ 2026-12-01', change: { due: '2026-12-12', priority: 'medium' } });
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 换螺丝孔 ➕ 2026-12-01 📅 2026-12-12 🔼\n');
  await call('project/update-todo', { dir, line: 0, text: '换螺丝孔 ➕ 2026-12-01 📅 2026-12-12 🔼', change: { title: '换 M4 螺丝孔' } });
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 换 M4 螺丝孔 📅 2026-12-12 🔼\n');
  await call('project/update-todo', { dir, line: 0, text: '换 M4 螺丝孔 📅 2026-12-12 🔼', change: { due: null, priority: 'high' } });
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 换 M4 螺丝孔 ⏫\n');
  for (const change of [{ due: '12-12' }, { due: '2026-12-12; rm' }, { priority: 'urgent' }]) {
    const res = await rpc('project/update-todo', { dir, line: 0, text: '换 M4 螺丝孔 ⏫', change });
    assert.ok(res.error, JSON.stringify(change));
  }
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 换 M4 螺丝孔 ⏫\n');
});

test('看板里勾掉写上今天的 ✅ 完成日期，已有日期不覆盖；取消勾选去掉完成日期', async () => {
  const dir = await project({ '.cindy/todos.md': '- [ ] 甲 📅 2026-12-07\n- [ ] 乙 ✅ 2026-11-30\n' });
  await call('project/update-todo', { dir, line: 0, text: '甲 📅 2026-12-07', change: { done: true } });
  await call('project/update-todo', { dir, line: 1, text: '乙 ✅ 2026-11-30', change: { done: true } });
  assert.equal(await read(dir, '.cindy/todos.md'), `- [x] 甲 📅 2026-12-07 ✅ ${today()}\n- [x] 乙 ✅ 2026-11-30\n`);
  await call('project/update-todo', { dir, line: 0, text: `甲 📅 2026-12-07 ✅ ${today()}`, change: { done: false } });
  assert.equal((await read(dir, '.cindy/todos.md')).split('\n')[0], '- [ ] 甲 📅 2026-12-07');
});

test('子待办：缩进的待办挂在上一条缩进更少的待办下；分组标题和普通文字切断层级，空行不切断', async () => {
  const dir = await project({ '.cindy/todos.md': '- [ ] 父\n  - [x] 子一\n\n  - [ ] 子二\n    - [ ] 孙\n- [ ] 另一条\n\t- [ ] 制表符子项\n说明文字\n  - [ ] 没有父项\n## 组\n  - [ ] 组里第一条\n' });
  const { todos } = await call('project/snapshot', { dir });
  assert.deepEqual(todos.map((t) => [t.text, t.indent, t.parent]), [
    ['父', 0, null], ['子一', 2, 0], ['子二', 2, 0], ['孙', 4, 3], ['另一条', 0, null], ['制表符子项', 2, 5],
    ['没有父项', 2, null], ['组里第一条', 2, null],
  ]);
});

test('加子待办：接在父项已有的子项后面、多缩进两格并沿用列表符号；父项是没有换行的最后一行也行；父项变了返回 CHANGED', async () => {
  const dir = await project({ '.cindy/todos.md': '* [ ] 父\n  * [ ] 子一\n    * [ ] 孙\n* [ ] 别的\n' });
  const res = await call('project/add-todo', { dir, text: '子二', parent: { line: 0, text: '父' } });
  assert.deepEqual(res.item, { line: 3, text: '子二' });
  assert.equal(await read(dir, '.cindy/todos.md'), '* [ ] 父\n  * [ ] 子一\n    * [ ] 孙\n  * [ ] 子二\n* [ ] 别的\n');

  const last = await project({ '.cindy/todos.md': '- [ ] 只有一条' });
  await call('project/add-todo', { dir: last, text: '子项', parent: { line: 0, text: '只有一条' } });
  assert.equal(await read(last, '.cindy/todos.md'), '- [ ] 只有一条\n  - [ ] 子项');

  const gone = await call('project/add-todo', { dir: last, text: '子项', parent: { line: 0, text: '已经改名' } });
  assert.deepEqual(gone, { ok: false, code: 'CHANGED' });
});

test('删除父待办连同它的子待办一起删，后面的待办不动', async () => {
  const dir = await project({ '.cindy/todos.md': '- [ ] 留着\n- [ ] 父\n  - [ ] 子\n\n    - [ ] 孙\n- [ ] 也留着\n' });
  await call('project/update-todo', { dir, line: 1, text: '父', change: { remove: true } });
  assert.equal(await read(dir, '.cindy/todos.md'), '- [ ] 留着\n- [ ] 也留着\n');
});

test('移到别的项目：目标的 .cindy 指向项目外时拒绝写入，原条目留在原处，外面的文件不变', async (t) => {
  const outside = await project({ 'todos.md': '外面的\n' });
  const target = await project();
  if (!(await symlink(t, outside, path.join(target, '.cindy'), 'dir'))) return;
  const inbox = await project({ '.cindy/todos.md': '- [ ] 换舵机\n' });
  const res = await rpc('project/move-todo', { dir: inbox, to: target, line: 0, text: '换舵机' });
  assert.ok(res.error);
  assert.equal(await read(inbox, '.cindy/todos.md'), '- [ ] 换舵机\n');
  assert.equal(await read(outside, 'todos.md'), '外面的\n');
});

// ---------- 项目体检 ----------
test('体检：给出最近提交时间、未提交改动数和待办修改时间；不是仓库时 git 为 null', async () => {
  const dir = await repo({ 'a.txt': '原文\n', '.cindy/todos.md': '- [ ] 一\n' });
  await fs.writeFile(path.join(dir, 'a.txt'), '改了\n');
  await fs.writeFile(path.join(dir, 'b.txt'), '新文件\n');
  const res = await call('project/health', { dir, ports: [] });
  assert.equal(res.git.changedFiles, 2);
  assert.ok(Math.abs(res.git.lastCommitAt - Date.now()) < 60000);
  assert.ok(res.todosMtime > 0);
  assert.equal(res.notesMtime, null);
  assert.deepEqual(res.git.staleWorktrees, []);
  const plain = await project();
  assert.equal((await call('project/health', { dir: plain })).git, null);
});

test('体检：建了超过一天、分支已合入且没改动的 worktree，以及目录已不在的 worktree 算可清理；刚建的和有改动的不算', async () => {
  const dir = await repo();
  const old = new Date(Date.now() - 2 * 86400000);
  const merged = await call('project/create-worktree', { dir });
  const dirty = await call('project/create-worktree', { dir });
  const fresh = await call('project/create-worktree', { dir });
  const gone = await call('project/create-worktree', { dir });
  for (const wt of [merged, dirty, gone]) await fs.utimes(path.join(wt.path, '.git'), old, old);
  await fs.writeFile(path.join(dirty.path, 'a.txt'), '没提交\n');
  await fs.rm(gone.path, { recursive: true, force: true });
  const res = await call('project/health', { dir });
  const stale = res.git.staleWorktrees.map((w) => [w.branch, w.reason]).sort();
  assert.deepEqual(stale, [[gone.branch, 'missing'], [merged.branch, 'merged']].sort());
  assert.ok(!stale.some(([b]) => b === fresh.branch || b === dirty.branch));
  // 只读：什么都没删
  assert.equal(gitIn(dir, 'worktree', 'list').split('\n').length, 5);
});

test('体检：登记的端口在 127.0.0.1 上有没有程序监听；不合法的端口被忽略', async () => {
  const dir = await project();
  const server = require('node:net').createServer().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const up = server.address().port;
  const down = require('node:net').createServer().listen(0, '127.0.0.1');
  await new Promise((r) => down.once('listening', r));
  const free = down.address().port;
  await new Promise((r) => down.close(r));
  const res = await call('project/health', { dir, ports: [{ name: 'web', port: up }, { name: 'api', port: free }, { name: 'bad', port: 70000 }, { name: 'x', port: 'a' }] });
  server.close();
  assert.deepEqual(res.ports, [{ name: 'web', port: up, listening: true }, { name: 'api', port: free, listening: false }]);
});

// ---------- 日报和时间线的活动记录 ----------
const commitAt = (dir, when, email, message) => execFileSync('git', ['-c', 'user.name=t', '-c', `user.email=${email}`, 'commit', '-qam', message], {
  cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
});

test('活动记录：只算自己在所有本地分支上的提交，按时间段筛', async () => {
  const dir = await repo();
  gitIn(dir, 'config', 'user.email', 'me@x');
  await fs.writeFile(path.join(dir, 'a.txt'), '1\n');
  commitAt(dir, '2026-12-01T10:00:00', 'me@x', '我的提交');
  await fs.writeFile(path.join(dir, 'a.txt'), '2\n');
  commitAt(dir, '2026-12-01T11:00:00', 'other@x', '别人的提交');
  gitIn(dir, 'checkout', '-qb', 'side');
  await fs.writeFile(path.join(dir, 'a.txt'), '3\n');
  commitAt(dir, '2026-12-02T10:00:00', 'ME@x', '分支上的提交');
  await fs.writeFile(path.join(dir, 'a.txt'), '4\n');
  commitAt(dir, '2026-12-05T10:00:00', 'me@x', '范围外');
  gitIn(dir, 'checkout', '-q', '-');
  const since = new Date('2026-12-01T00:00:00').getTime();
  const until = new Date('2026-12-03T00:00:00').getTime();
  const res = await call('project/activity', { dir, since, until });
  assert.deepEqual(res.commits.map((c) => c.subject), ['分支上的提交', '我的提交']);
  assert.equal(res.commits[0].hash.length, 7);
  assert.equal(res.git, true);
  await assert.rejects(call('project/activity', { dir, since: until, until: since }), /INVALID_RANGE/);
  // 从 0 开始 = 全部历史（作品集摘要用），不能被 git 当成别的日期
  const all = await call('project/activity', { dir, since: 0, until: Date.now() + 86400000 });
  assert.deepEqual(all.commits.map((c) => c.subject), ['范围外', '分支上的提交', '我的提交']);
});

test('活动记录：勾掉的待办按 ✅ 日期；没写日期的从 git 历史里找变成 [x] 的那次提交，还没提交的算今天', async () => {
  const dir = await repo({ '.cindy/todos.md': '- [ ] 老的\n- [ ] 历史里勾的\n- [ ] 没提交就勾的\n' });
  await fs.writeFile(path.join(dir, '.cindy/todos.md'), '- [ ] 老的\n- [x] 历史里勾的\n- [ ] 没提交就勾的\n');
  commitAt(dir, '2026-12-02T09:00:00', 't@t', '勾掉一条');
  await fs.writeFile(path.join(dir, '.cindy/todos.md'), '- [x] 历史里勾的\n- [ ] 老的\n- [x] 没提交就勾的\n- [x] 标了日期的 ✅ 2026-12-01\n- [x] 范围外 ✅ 2026-11-01\n');
  commitAt(dir, '2026-12-04T09:00:00', 't@t', '挪了顺序');
  await fs.writeFile(path.join(dir, '.cindy/todos.md'), '- [x] 历史里勾的\n- [ ] 老的\n- [x] 没提交就勾的\n- [x] 标了日期的 ✅ 2026-12-01\n- [x] 范围外 ✅ 2026-11-01\n- [x] 刚勾的\n');
  const since = new Date('2026-12-01T00:00:00').getTime();
  const res = await call('project/activity', { dir, since, until: Date.now() + 86400000 });
  const byTitle = Object.fromEntries(res.todos.map((t) => [t.title, t]));
  assert.deepEqual(Object.keys(byTitle).sort(), ['历史里勾的', '刚勾的', '标了日期的', '没提交就勾的'].sort());
  assert.equal(byTitle['历史里勾的'].from, 'git');
  assert.equal(byTitle['历史里勾的'].at, new Date('2026-12-02T09:00:00').getTime()); // 不是后来挪顺序那次
  assert.equal(byTitle['没提交就勾的'].from, 'git'); // 第二次提交里以完成状态出现
  assert.equal(byTitle['刚勾的'].from, 'today');
  assert.equal(byTitle['标了日期的'].from, 'mark');
});

test('活动记录：不是 git 仓库时只看 ✅ 日期，没有提交', async () => {
  const dir = await project({ '.cindy/todos.md': `- [x] 今天的 ✅ ${new Date().toISOString().slice(0, 10)}\n  - [x] 子项 ✅ ${new Date().toISOString().slice(0, 10)}\n` });
  const res = await call('project/activity', { dir, since: Date.now() - 2 * 86400000, until: Date.now() + 2 * 86400000 });
  assert.equal(res.git, false);
  assert.deepEqual(res.commits, []);
  assert.deepEqual(res.todos.map((t) => [t.title, t.parent]), [['今天的', null], ['子项', '今天的']]);
});
