'use strict';
// 操作途中替换父目录：在同一进程里加载 node/worker.cjs，挂在它要调用的 fs / git 上，
// 到指定的那一步把父目录换成指向项目外的软链接，然后断言项目外没有出现任何写入、删除或新建的文件。
// 运行：node --test tests/*.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fssync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

// 先换掉 execFile 再加载工作进程：它在加载时取走 execFile，之后按 execHook（{match, action}）在 git 运行前插一步，只触发一次。
let execHook = null;
const realExecFile = childProcess.execFile;
childProcess.execFile = function execFile(file, args, ...rest) {
  if (execHook?.match(args)) {
    const { action } = execHook;
    execHook = null;
    action();
  }
  return realExecFile.call(this, file, args, ...rest);
};
process.env.PROJECT_BOARD_WORKER_LIBRARY = '1';
const { METHODS } = require(path.join(__dirname, '..', 'project-board-plugin', 'node', 'worker.cjs'));
const call = (method, params) => METHODS[method](params);

const KNOWLEDGE = '.cindy/project-knowledge';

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

/** 下一次满足 match 的 obj[method] 调用之前或之后执行 action，只触发一次；返回一个函数，查询是否触发过并恢复原方法。 */
function hookOnce(obj, method, when, match, action) {
  const original = obj[method];
  let fired = false;
  obj[method] = async function hooked(...args) {
    if (fired || !match(...args)) return original.apply(this, args);
    fired = true;
    obj[method] = original;
    if (when === 'before') {
      action();
      return original.apply(this, args);
    }
    const result = await original.apply(this, args);
    action();
    return result;
  };
  return () => {
    obj[method] = original;
    return fired;
  };
}

async function rejectsOutside(promise) {
  await assert.rejects(promise, (err) => /^OUTSIDE_PROJECT: /.test(err.message) || err.code === 'ENOENT');
}

test('上传多块：块与块之间、以及某一块打开前把资料库目录换成外链，后面的块、收尾、放弃都不碰项目外', async () => {
  const outside = await outsideDir();
  const dir = await project({ [`${KNOWLEDGE}/keep.md`]: '' });
  const { uploadId } = await call('project/upload-begin', { dir, name: 'big.txt', size: 6 });
  await call('project/upload-chunk', { dir, uploadId, offset: 0, data: Buffer.from('ab').toString('base64') });
  // 项目外恰好有同名的临时文件：打开它也要因为不是开始上传时建的那个而拒绝，一个字节都不写。
  const tmpName = `.upload-${uploadId}.tmp`;
  const done = hookOnce(fs, 'open', 'before', (file) => String(file).endsWith(tmpName), () => {
    swapToOutside(dir, KNOWLEDGE, outside);
    fssync.writeFileSync(path.join(outside, tmpName), 'XXXXXX');
  });
  await rejectsOutside(call('project/upload-chunk', { dir, uploadId, offset: 2, data: Buffer.from('cd').toString('base64') }));
  assert.ok(done(), 'hook should fire');
  const before = await tree(outside);
  assert.deepEqual(before.find(([name]) => name === tmpName), [tmpName, 'XXXXXX']);
  await rejectsOutside(call('project/upload-chunk', { dir, uploadId, offset: 4, data: Buffer.from('ef').toString('base64') }));
  await rejectsOutside(call('project/upload-finish', { dir, uploadId }));
  await rejectsOutside(call('project/upload-abort', { dir, uploadId }));
  assert.deepEqual(await tree(outside), before);
  // 已写进项目的那一块还在原来的临时文件里（随目录挪到了 .moved），没有被写到外面。
  assert.equal(await fs.readFile(path.join(dir, `${KNOWLEDGE}.moved`, tmpName), 'utf8'), 'ab');
});

test('writeAtomic：建临时文件前把 .cindy 换成外链，项目外不留下临时文件，也不改外面的同名文件', async () => {
  const outside = await outsideDir();
  const before = await tree(outside);
  const dir = await project({ '.cindy/todos.md': '- [ ] 甲\n' });
  const done = hookOnce(fs, 'open', 'before', (file) => /\.todos\.md\.\d+\.[0-9a-f]{8}\.tmp$/.test(String(file)), () => swapToOutside(dir, '.cindy', outside));
  await rejectsOutside(call('project/add-todo', { dir, text: '乙' }));
  assert.ok(done(), 'hook should fire');
  assert.deepEqual(await tree(outside), before);
  assert.equal(await fs.readFile(path.join(dir, '.cindy.moved/todos.md'), 'utf8'), '- [ ] 甲\n');
});

test('writeAtomic：写完数据、改名前把 .cindy 换成外链，不改名到项目外，临时文件也清掉', async () => {
  const outside = await outsideDir();
  const before = await tree(outside);
  const dir = await project({ '.cindy/todos.md': '- [ ] 甲\n' });
  const probe = await fs.open(__filename);
  const FileHandle = Object.getPrototypeOf(probe);
  await probe.close();
  const done = hookOnce(FileHandle, 'writeFile', 'after', () => true, () => swapToOutside(dir, '.cindy', outside));
  await rejectsOutside(call('project/add-todo', { dir, text: '乙' }));
  assert.ok(done(), 'hook should fire');
  assert.deepEqual(await tree(outside), before);
  assert.equal(await fs.readFile(path.join(dir, '.cindy.moved/todos.md'), 'utf8'), '- [ ] 甲\n');
  // Linux 能按句柄找到挪走后的临时文件并删掉；别的系统找不到时留下一个隐藏的临时文件，但仍在项目里。
  if (process.platform === 'linux') assert.deepEqual(await fs.readdir(path.join(dir, '.cindy.moved')), ['todos.md']);
});

test('删除：核对文件之后、删除之前把资料库目录换成外链，项目外的同名文件不被删', async () => {
  const outside = await outsideDir();
  const before = await tree(outside);
  const dir = await project({ [`${KNOWLEDGE}/a.png`]: '里面的 png' });
  const done = hookOnce(fs, 'lstat', 'after', (file) => String(file).endsWith(`${path.sep}a.png`), () => swapToOutside(dir, KNOWLEDGE, outside));
  await rejectsOutside(call('project/remove-file', { dir, name: 'a.png' }));
  assert.ok(done(), 'hook should fire');
  assert.deepEqual(await tree(outside), before);
  assert.equal(await fs.readFile(path.join(dir, `${KNOWLEDGE}.moved/a.png`), 'utf8'), '里面的 png');
});

// ---------- worktree ----------
const gitIn = (dir, ...args) => childProcess.execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
async function repo() {
  const dir = await project({ 'a.txt': '原文\n' });
  gitIn(dir, 'init', '-q');
  gitIn(dir, 'add', '.');
  gitIn(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  return dir;
}
const isGit = (args, sub) => Array.isArray(args) && args[0] === 'worktree' && args[1] === sub;

test('建 worktree：git 动手前把 .cindy-worktrees 换成外链，建好后发现不在仓库里就撤掉，项目外不留东西、分支删掉', async () => {
  const outside = await outsideDir();
  const before = await tree(outside);
  const dir = await repo();
  execHook = { match: (args) => isGit(args, 'add'), action: () => swapToOutside(dir, '.cindy-worktrees', outside) };
  await rejectsOutside(call('project/create-worktree', { dir }));
  assert.equal(execHook, null, 'hook should fire');
  assert.deepEqual(await tree(outside), before);
  assert.equal(gitIn(dir, 'branch', '--list', 'cindy/*'), '');
});

// 这一步的校验在 git 之前；git 动手时目录才被换掉，靠的是 git 自己的核对：外面的目录没有指回本仓库的 .git，git 拒绝删除。
test('撤销 worktree：git 动手前把 .cindy-worktrees 换成外链，项目外的同名目录不被删', async () => {
  const outside = await outsideDir();
  const dir = await repo();
  const made = await call('project/create-worktree', { dir });
  await fs.mkdir(path.join(outside, made.name));
  await fs.writeFile(path.join(outside, made.name, 'keep.txt'), '外面的\n');
  const before = await tree(outside);
  execHook = { match: (args) => isGit(args, 'remove'), action: () => swapToOutside(dir, '.cindy-worktrees', outside) };
  await assert.rejects(call('project/remove-worktree', { dir, name: made.name }));
  assert.equal(execHook, null, 'hook should fire');
  assert.deepEqual(await tree(outside), before);
  assert.equal(await fs.readFile(path.join(dir, '.cindy-worktrees.moved', made.name, 'a.txt'), 'utf8'), '原文\n');
});
