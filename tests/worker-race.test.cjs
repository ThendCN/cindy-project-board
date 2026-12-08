'use strict';
// 操作途中替换父目录：在同一进程里加载 node/worker.cjs，挂在它要调用的 process.chdir 和同步 fs 上，
// 到指定的那一步把父目录换成指向项目外的软链接，然后断言项目外没有出现任何写入、删除或新建的文件。
// 运行：node --test tests/*.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fssync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

process.env.PROJECT_BOARD_WORKER_LIBRARY = '1';
const { METHODS } = require(path.join(__dirname, '..', 'project-board-plugin', 'node', 'worker.cjs'));
const call = (method, params) => METHODS[method](params);

const KNOWLEDGE = '.cindy/project-knowledge';
const START = process.cwd();

async function project(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-board-race-'));
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), content);
  }
  return dir;
}
const outsideDir = () => project({ 'secret.md': '项目外\n', 'todos.md': '- [ ] 外面的待办\n', 'a.png': '外面的 png' });

/** 目录里所有文件和子目录及内容，用来比对前后是否完全一样。 */
async function tree(dir) {
  const names = (await fs.readdir(dir, { recursive: true })).sort();
  return Promise.all(names.map(async (name) => {
    const stat = await fs.lstat(path.join(dir, name));
    return [name, stat.isFile() ? await fs.readFile(path.join(dir, name), 'utf8') : stat.isDirectory() ? 'dir' : 'other'];
  }));
}

/** 把项目里的 rel 挪到旁边（仍在项目里），原处换成指向 outside 的软链接。同步执行，好插在一次调用之间。 */
function swapToOutside(dir, rel, outside) {
  fssync.renameSync(path.join(dir, rel), path.join(dir, `${rel}.moved`));
  fssync.symlinkSync(outside, path.join(dir, rel));
}

/** 下一次满足 match 的同步调用 obj[method] 之前执行 action，只触发一次；返回一个函数，查询是否触发过并恢复原方法。 */
function hookOnce(obj, method, match, action) {
  const original = obj[method];
  let fired = false;
  obj[method] = function hooked(...args) {
    if (!fired && match(...args)) {
      fired = true;
      obj[method] = original;
      action();
    }
    return original.apply(this, args);
  };
  return () => {
    obj[method] = original;
    return fired;
  };
}

async function rejectsOutside(promise) {
  await assert.rejects(promise, (err) => /^OUTSIDE_PROJECT: /.test(err.message));
  assert.equal(process.cwd(), START, '做完要切回启动时的目录');
}

test('覆写已有文件：逐级进目录的途中把 .cindy 换成外链，拒绝写入，项目外不变', async () => {
  const outside = await outsideDir();
  const before = await tree(outside);
  const dir = await project({ '.cindy/todos.md': '- [ ] 甲\n' });
  // 新增待办先读后写，各进一次 .cindy；第二次是写。
  let entered = 0;
  const done = hookOnce(process, 'chdir', (to) => to === '.cindy' && ++entered === 2, () => swapToOutside(dir, '.cindy', outside));
  await rejectsOutside(call('project/add-todo', { dir, text: '乙' }));
  assert.ok(done(), 'hook should fire');
  assert.deepEqual(await tree(outside), before);
  assert.equal(await fs.readFile(path.join(dir, '.cindy.moved/todos.md'), 'utf8'), '- [ ] 甲\n');
});

test('覆写已有文件：核对过目录之后、打开文件之前把 .cindy 换成外链，不写项目外的同名文件，也不写挪走的原文件', async () => {
  const outside = await outsideDir();
  const before = await tree(outside);
  const dir = await project({ '.cindy/todos.md': '- [ ] 甲\n' });
  const done = hookOnce(fssync, 'openSync', (name, flags) => name === 'todos.md' && (flags & fssync.constants.O_WRONLY), () => swapToOutside(dir, '.cindy', outside));
  await rejectsOutside(call('project/add-todo', { dir, text: '乙' }));
  assert.ok(done(), 'hook should fire');
  assert.deepEqual(await tree(outside), before);
  // 打开的是核对过的目录（已挪到 .cindy.moved）里的文件，但目录已不在核对时的位置，所以一个字节也不写。
  assert.equal(await fs.readFile(path.join(dir, '.cindy.moved/todos.md'), 'utf8'), '- [ ] 甲\n');
});

test('新建文件：打开之前把 .cindy 换成外链，项目外不新建文件；刚建的空文件在原目录里按 dev/ino 核对后删掉', async () => {
  const outside = await project({ 'secret.md': '项目外\n' });
  const before = await tree(outside);
  const dir = await project({ '.cindy/project.md': '介绍\n' });
  const done = hookOnce(fssync, 'openSync', (name, flags) => name === 'todos.md' && (flags & fssync.constants.O_CREAT), () => swapToOutside(dir, '.cindy', outside));
  await rejectsOutside(call('project/add-todo', { dir, text: '乙' }));
  assert.ok(done(), 'hook should fire');
  assert.deepEqual(await tree(outside), before);
  assert.deepEqual(await fs.readdir(path.join(dir, '.cindy.moved')), ['project.md']);
});

test('建目录：mkdir 之前有人抢先放了指向项目外的同名软链接，不进去、不在外面建任何东西', async () => {
  const outside = await project({ 'secret.md': '项目外\n' });
  const before = await tree(outside);
  const dir = await project();
  const done = hookOnce(fssync, 'mkdirSync', (name) => name === '.cindy', () => fssync.symlinkSync(outside, path.join(dir, '.cindy')));
  await rejectsOutside(call('project/add-todo', { dir, text: '乙' }));
  assert.ok(done(), 'hook should fire');
  assert.deepEqual(await tree(outside), before);
});

test('覆写已有文件：核对通过、开始写之前把 .cindy 换成外链，内容写进核对过的那个文件（随目录挪到项目里的 .cindy.moved），项目外不变', async () => {
  const outside = await outsideDir();
  const before = await tree(outside);
  const dir = await project({ '.cindy/todos.md': '- [ ] 甲\n' });
  const done = hookOnce(fssync, 'ftruncateSync', () => true, () => swapToOutside(dir, '.cindy', outside));
  await call('project/add-todo', { dir, text: '乙' });
  assert.ok(done(), 'hook should fire');
  assert.equal(process.cwd(), START);
  assert.deepEqual(await tree(outside), before);
  assert.equal(await fs.readFile(path.join(dir, '.cindy.moved/todos.md'), 'utf8'), '- [ ] 甲\n- [ ] 乙\n');
});

test('勾选和删除待办、删除资料走同一条覆写路径：打开之前换掉 .cindy 时都拒绝，项目外不变', async () => {
  for (const [method, params, file] of [
    ['project/update-todo', { line: 0, text: '甲', change: { done: true } }, 'todos.md'],
    ['project/update-todo', { line: 0, text: '甲', change: { remove: true } }, 'todos.md'],
    ['project/remove-note', { id: '2026-01-01 00:00 #abcdef' }, 'notes.md'],
  ]) {
    const outside = await outsideDir();
    await fs.writeFile(path.join(outside, 'notes.md'), '## 2026-01-01 00:00 #abcdef\n\n外面\n');
    const before = await tree(outside);
    const dir = await project({ '.cindy/todos.md': '- [ ] 甲\n', [`${KNOWLEDGE}/notes.md`]: '## 2026-01-01 00:00 #abcdef\n\n里面\n' });
    const parent = file === 'notes.md' ? KNOWLEDGE : '.cindy';
    const done = hookOnce(fssync, 'openSync', (name, flags) => name === file && (flags & fssync.constants.O_WRONLY), () => swapToOutside(dir, parent, outside));
    await rejectsOutside(call(method, { dir, ...params }));
    assert.ok(done(), `${method} hook should fire`);
    assert.deepEqual(await tree(outside), before, method);
  }
});

test('读：逐级进目录的途中把 .cindy 换成外链，读不到项目外的内容', async () => {
  const outside = await project({ 'project.md': '外面的介绍\n' });
  const dir = await project({ '.cindy/project.md': '里面的介绍\n' });
  const done = hookOnce(process, 'chdir', (to) => to === '.cindy', () => swapToOutside(dir, '.cindy', outside));
  assert.deepEqual(await call('project/brief', { dir }), { intro: null });
  assert.ok(done(), 'hook should fire');
  assert.equal(process.cwd(), START);
});

test('列资料库：进目录之后、读目录之前把资料库目录换成外链，清单只有核对过的目录里的文件', async () => {
  const outside = await outsideDir();
  const dir = await project({ [`${KNOWLEDGE}/keep.md`]: '# 留着\n' });
  const done = hookOnce(fssync, 'readdirSync', () => true, () => swapToOutside(dir, KNOWLEDGE, outside));
  const snap = await call('project/snapshot', { dir });
  assert.ok(done(), 'hook should fire');
  assert.deepEqual(snap.knowledge.map((f) => f.name), ['keep.md']);
  assert.equal(process.cwd(), START);
});
