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
process.env.PROJECT_BOARD_STATE_DIR = fssync.mkdtempSync(path.join(os.tmpdir(), 'project-board-race-state-'));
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

test('列资料库：进目录之后、读目录之前把资料库目录换成外链，读完发现目录已不在原位，整份清单丢掉，不列出任何文件', async () => {
  const outside = await outsideDir();
  const dir = await project({ [`${KNOWLEDGE}/keep.md`]: '# 留着\n' });
  const done = hookOnce(fssync, 'readdirSync', () => true, () => swapToOutside(dir, KNOWLEDGE, outside));
  const snap = await call('project/snapshot', { dir });
  assert.ok(done(), 'hook should fire');
  assert.deepEqual(snap.knowledge, []);
  assert.equal(process.cwd(), START);
});

// ---------- 项目目录本身在操作途中被替换或挪走 ----------
// 每次操作开头记下项目目录的真实路径和 dev/ino，之后每一步都对照；对不上就失败，不重新解析、不回退。

test('项目目录在核对之后、进入之前被换成同名的新目录：拒绝，新旧两份都不改', async () => {
  const dir = await fs.realpath(await project({ '.cindy/todos.md': '- [ ] 甲\n' }));
  const done = hookOnce(process, 'chdir', (to) => to === dir, () => {
    fssync.renameSync(dir, `${dir}.moved`);
    fssync.mkdirSync(path.join(dir, '.cindy'), { recursive: true });
    fssync.writeFileSync(path.join(dir, '.cindy/todos.md'), '- [ ] 替身\n');
  });
  await rejectsOutside(call('project/add-todo', { dir, text: '乙' }));
  assert.ok(done(), 'hook should fire');
  assert.equal(await fs.readFile(path.join(dir, '.cindy/todos.md'), 'utf8'), '- [ ] 替身\n');
  assert.equal(await fs.readFile(path.join(`${dir}.moved`, '.cindy/todos.md'), 'utf8'), '- [ ] 甲\n');
});

test('项目目录在逐级进入的途中被挪走：读和写都拒绝，原文件不改', async () => {
  // 写：第二次进 .cindy 是写入阶段
  const dir = await fs.realpath(await project({ '.cindy/todos.md': '- [ ] 甲\n' }));
  let entered = 0;
  let done = hookOnce(process, 'chdir', (to) => to === '.cindy' && ++entered === 2, () => fssync.renameSync(dir, `${dir}.moved`));
  await rejectsOutside(call('project/add-todo', { dir, text: '乙' }));
  assert.ok(done(), 'write hook should fire');
  assert.equal(await fs.readFile(path.join(`${dir}.moved`, '.cindy/todos.md'), 'utf8'), '- [ ] 甲\n');

  // 读：挪走后读不到，按不存在处理
  const dir2 = await fs.realpath(await project({ '.cindy/project.md': '里面的介绍\n' }));
  done = hookOnce(process, 'chdir', (to) => to === '.cindy', () => fssync.renameSync(dir2, `${dir2}.moved`));
  assert.deepEqual(await call('project/brief', { dir: dir2 }), { intro: null });
  assert.ok(done(), 'read hook should fire');
  assert.equal(process.cwd(), START);
});

test('项目目录在读完文件之后被挪走：这次读到的内容丢掉', async () => {
  const dir = await fs.realpath(await project({ '.cindy/project.md': '里面的介绍\n' }));
  const done = hookOnce(fssync, 'readSync', () => true, () => fssync.renameSync(dir, `${dir}.moved`));
  assert.deepEqual(await call('project/brief', { dir }), { intro: null });
  assert.ok(done(), 'hook should fire');
  assert.equal(process.cwd(), START);
});

// ---------- 平台：只在 Linux 和 macOS 上读写项目文件 ----------

async function asPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

test('Windows：项目文件的读、写、预览、导出、搜索一律返回 PLATFORM_UNSUPPORTED，不建任何文件；看板照常显示空资料', async () => {
  const dir = await project({ '.cindy/todos.md': '- [ ] 甲\n', '.cindy/project.md': '介绍\n', [`${KNOWLEDGE}/a.md`]: '# 甲\n', [`${KNOWLEDGE}/b.png`]: 'png' });
  const before = await tree(dir);
  await asPlatform('win32', async () => {
    const snap = await call('project/snapshot', { dir });
    assert.equal(snap.filesDisabled, 'PLATFORM_UNSUPPORTED');
    assert.deepEqual([snap.docs.todos, snap.docs.intro, snap.todos, snap.knowledge, snap.notes], [null, null, [], [], []]);
    assert.equal((await call('project/summary', { dir })).filesDisabled, 'PLATFORM_UNSUPPORTED');
    assert.deepEqual(await call('project/brief', { dir }), { intro: null, filesDisabled: 'PLATFORM_UNSUPPORTED' });
    assert.equal((await call('project/panel', { dir })).filesDisabled, 'PLATFORM_UNSUPPORTED');
    assert.equal((await call('project/references', { dir })).filesDisabled, 'PLATFORM_UNSUPPORTED');
    for (const [method, params] of [
      ['project/add-todo', { text: '乙' }],
      ['project/update-todo', { line: 0, text: '甲', change: { done: true } }],
      ['project/add-note', { text: '乙' }],
      ['project/write-doc', { id: 'intro', content: 'x', expected: '介绍\n' }],
      ['project/read-knowledge', { name: 'a.md' }],
      ['project/file-url', { name: 'b.png' }],
      ['project/export', { intro: true }],
      ['project/search', { query: '甲' }],
    ]) {
      await assert.rejects(call(method, { dir, ...params }), (err) => /^PLATFORM_UNSUPPORTED: /.test(err.message), method);
    }
  });
  assert.deepEqual(await tree(dir), before);
  assert.equal(process.cwd(), START);
});

test('macOS（没有 /proc）：照常读写，靠打开后重查当前目录和 dev/ino', async () => {
  const dir = await project({ '.cindy/todos.md': '- [ ] 甲\n' });
  await asPlatform('darwin', async () => {
    await call('project/add-todo', { dir, text: '乙' });
    assert.deepEqual((await call('project/snapshot', { dir })).todos.map((t) => t.text), ['甲', '乙']);
  });
  assert.equal(await fs.readFile(path.join(dir, '.cindy/todos.md'), 'utf8'), '- [ ] 甲\n- [ ] 乙\n');
});

test('macOS（没有 /proc）：核对过目录之后、打开文件之前把 .cindy 换成外链，同样拒绝写入', async () => {
  const outside = await outsideDir();
  const before = await tree(outside);
  const dir = await project({ '.cindy/todos.md': '- [ ] 甲\n' });
  await asPlatform('darwin', async () => {
    const done = hookOnce(fssync, 'openSync', (name, flags) => name === 'todos.md' && (flags & fssync.constants.O_WRONLY), () => swapToOutside(dir, '.cindy', outside));
    await rejectsOutside(call('project/add-todo', { dir, text: '乙' }));
    assert.ok(done(), 'hook should fire');
  });
  assert.deepEqual(await tree(outside), before);
  assert.equal(await fs.readFile(path.join(dir, '.cindy.moved/todos.md'), 'utf8'), '- [ ] 甲\n');
});
