'use strict';
// 项目看板 Node 工作进程：读项目资料与 Git 状态，按用户操作改写 .cindy/project.md、.cindy/todos.md 与收集的资料。
// 项目目录由 main.js 校验（必须是 Cindy 已登记的项目）后传入。
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');
const { execFile, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');

const KNOWLEDGE_DIR = '.cindy/project-knowledge';
const DOCS = {
  intro: '.cindy/project.md',
  todos: '.cindy/todos.md',
  readme: 'README.md',
  agents: 'AGENTS.md',
  claude: 'CLAUDE.md',
  notes: `${KNOWLEDGE_DIR}/notes.md`,
};
// 资料库文件只认 project-knowledge/ 直接下面的文件名：不带路径、不以点开头（点开头的是隐藏文件和上传中的临时文件）。
// notes.md 单独按条解析，不算在文件清单里。
const FILE_NAME = /^[^./\\][^/\\\x00-\x1f]*$/;
const NOTES_NAME = 'notes.md';
const TOC_NAME = 'TOC.md';
// AI 提的知识候选先放这里，用户确认后才写进知识库。目录自带 .gitignore，没确认的内容不会随 git 提交。
const CANDIDATES_DIR = '.cindy/.knowledge-candidates';
const CANDIDATES_FILE = `${CANDIDATES_DIR}/candidates.json`;
const CANDIDATE_KINDS = new Set(['term', 'architecture', 'correction']);
// 和 Cindy 自己建的 worktree 放在同一目录、同一分支前缀（cindy/）。宿主只回收自己登记过的 worktree，不会动这些。
const WORKTREES_DIR = '.cindy-worktrees';
const WORKTREE_NAME = /^todo-[0-9a-f]{8}$/;
// 候选的目标文件：不带空格和括号，才能直接写进 TOC.md 的链接。
const CANDIDATE_NAME = /^[^\s./\\()<>][^\s/\\()<>\x00-\x1f]*\.md$/i;
const MAX_UPLOAD = 50 * 1024 * 1024;
// 看板能在页面里预览的类型；其余（docx、xlsx 等）用系统应用打开。
const TYPES = {
  md: ['md', 'text/markdown; charset=utf-8'],
  png: ['image', 'image/png'], jpg: ['image', 'image/jpeg'], jpeg: ['image', 'image/jpeg'], gif: ['image', 'image/gif'],
  webp: ['image', 'image/webp'], svg: ['image', 'image/svg+xml'], bmp: ['image', 'image/bmp'], avif: ['image', 'image/avif'],
  pdf: ['pdf', 'application/pdf'],
  txt: ['text', 'text/plain; charset=utf-8'], csv: ['text', 'text/plain; charset=utf-8'], tsv: ['text', 'text/plain; charset=utf-8'],
  json: ['text', 'text/plain; charset=utf-8'], log: ['text', 'text/plain; charset=utf-8'], yaml: ['text', 'text/plain; charset=utf-8'],
  yml: ['text', 'text/plain; charset=utf-8'], xml: ['text', 'text/plain; charset=utf-8'],
  mp4: ['media', 'video/mp4'], webm: ['media', 'video/webm'], mp3: ['media', 'audio/mpeg'], wav: ['media', 'audio/wav'],
  ogg: ['media', 'audio/ogg'], m4a: ['media', 'audio/mp4'],
};
const typeOf = (name) => TYPES[path.extname(name).slice(1).toLowerCase()] ?? ['other', 'application/octet-stream'];
// 看板里可以编辑的文档：项目介绍和根目录的配置文件。
const EDITABLE = new Set(['intro', 'readme', 'agents', 'claude']);
const MAX_BYTES = 100 * 1024;
const BRIEF_CHARS = 240;
const TODO_LINE = /^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*\S)\s*$/;
const HEADING = /^#{1,6}\s+(.*\S)\s*$/;
// 每条资料的标题：时间加随机后缀，后缀让同一分钟内的两条也能分开撤销。
const NOTE_HEADING = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} #[0-9a-f]{6}$/;

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

// ---------- 项目里的文件：只经过下面几个函数读写，每一步都绑定到核对过的项目目录 ----------
// 打开时不跟随最后一级的软链接；读的时候不等命名管道（Windows 没有这两个选项，为 0）。
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
const OUTSIDE_PROJECT = 'OUTSIDE_PROJECT';
const MAX_LINK_HOPS = 40;

function outsideProject(rel) {
  return Object.assign(new Error(`${OUTSIDE_PROJECT}: ${rel} points outside the project`), { code: OUTSIDE_PROJECT });
}

/**
 * 项目里 rel 的真实绝对路径。所有按项目路径读、写、上传、删除的地方都先经过这里：
 * 项目目录取 realpath；目标已存在就对目标取 realpath，还不存在就对最近一级已存在的上级目录取 realpath 再接上其余部分；
 * 悬空的软链接按它指向的位置算。结果用 path.relative 判断，落在项目目录外就报 OUTSIDE_PROJECT。
 * 指向项目内的软链接照常放行，返回它指向的真实路径。
 */
async function projectPath(dir, rel) {
  const root = await fs.realpath(dir);
  let target = path.resolve(root, rel);
  const rest = [];
  for (let hops = 0; ;) {
    const real = await fs.realpath(target).catch((err) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    });
    if (real !== null) {
      target = path.join(real, ...rest);
      break;
    }
    const link = await fs.readlink(target).catch(() => null);
    if (link !== null) {
      if (++hops > MAX_LINK_HOPS) throw Object.assign(new Error(`${rel}: too many symbolic links`), { code: 'ELOOP' });
      target = path.resolve(await fs.realpath(path.dirname(target)), link);
      continue;
    }
    rest.unshift(path.basename(target));
    target = path.dirname(target);
  }
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw outsideProject(rel);
  return target;
}

/** folder 的真实路径还是它自己：这条路径上没有被换进软链接。 */
async function checkRealDir(folder) {
  if ((await fs.realpath(folder)) !== folder) throw outsideProject(folder);
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

/** 打开的文件此刻真实在哪：Linux 上读 /proc/self/fd；别的系统读不到，为 null，只靠 dev/ino 比对。 */
async function openedPath(handle) {
  if (process.platform !== 'linux') return null;
  return fs.readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
}

/**
 * 核对 file（projectPath 给出的真实路径）此刻仍是项目里的同一个位置、同一个文件：
 * 重新解析 rel 还是 file；file 上的文件和 stat 是同一个（dev/ino 一致）；给了句柄时，句柄打开的确实是 file。
 */
async function checkStill(dir, rel, file, stat, handle) {
  if (handle) {
    const opened = await openedPath(handle);
    if (opened !== null && opened !== file) throw outsideProject(rel);
  }
  if ((await projectPath(dir, rel)) !== file) throw outsideProject(rel);
  const now = await fs.lstat(file).catch(() => null);
  if (!now || !sameFile(now, stat)) throw outsideProject(rel);
}

/** 删掉自己刚建的文件：按句柄此刻的真实位置（读得到时）和原路径找，只删 dev/ino 对得上的那个。 */
async function discardOpened(handle, file) {
  const stat = await handle.stat();
  for (const candidate of new Set([await openedPath(handle), file].filter(Boolean))) {
    const found = await fs.lstat(candidate).catch(() => null);
    if (found && sameFile(found, stat)) {
      await fs.unlink(candidate);
      return;
    }
  }
}

/**
 * 打开项目里的文件：先校验位置，打开后再确认打开的就是校验过的那个文件，确认之前不读写任何数据。
 * flags 带 O_EXCL 时是新建：确认失败就把刚建的空文件删掉。返回 {handle, file, stat}。
 */
async function openInProject(dir, rel, flags) {
  const file = await projectPath(dir, rel);
  const handle = await fs.open(file, flags | NOFOLLOW, 0o666);
  try {
    const stat = await handle.stat();
    await checkStill(dir, rel, file, stat, handle);
    return { handle, file, stat };
  } catch (err) {
    if (flags & constants.O_EXCL) await discardOpened(handle, file).catch(() => {});
    await handle.close().catch(() => {});
    throw err;
  }
}

/** 建项目里的目录：从项目根往下逐层建，每建一层前确认上一层的真实路径没变，不会顺着途中换进来的软链接建到项目外。 */
async function ensureDir(dir, rel) {
  const root = await fs.realpath(dir);
  const folder = await projectPath(dir, rel);
  let current = root;
  for (const part of path.relative(root, folder).split(path.sep).filter(Boolean)) {
    await checkRealDir(current);
    current = path.join(current, part);
    await fs.mkdir(current).catch((err) => {
      if (err.code !== 'EEXIST') throw err;
    });
  }
  await checkRealDir(folder);
  return folder;
}

/** 读项目里的文本文件；不存在时为 null。 */
async function readText(dir, rel) {
  let opened;
  try {
    opened = await openInProject(dir, rel, READ_FLAGS);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    if (!opened.stat.isFile()) throw new Error(`${rel} is not a regular file`);
    return await opened.handle.readFile('utf8');
  } finally {
    await opened.handle.close();
  }
}

async function readDoc(dir, rel) {
  let opened;
  try {
    opened = await openInProject(dir, rel, READ_FLAGS);
  } catch (err) {
    // 指向项目外的文档按不存在处理：快照、项目简介、搜索里都不出现项目外的内容。
    if (['ENOENT', 'ENOTDIR', 'EISDIR', OUTSIDE_PROJECT].includes(err.code)) return null;
    throw err;
  }
  const { handle, stat } = opened;
  try {
    if (!stat.isFile()) return null;
    const size = Math.min(stat.size, MAX_BYTES);
    const buffer = Buffer.alloc(size);
    await handle.read(buffer, 0, size, 0);
    return { content: buffer.toString('utf8'), truncated: stat.size > MAX_BYTES, mtimeMs: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

/** 文件开头的一级标题是文档标题，不是分组。 */
function isDocTitle(lines, index) {
  return /^#\s/.test(lines[index]) && lines.slice(0, index).every((line) => !line.trim());
}

/** 勾选清单条目带行号；行号用于勾选时定位，改写前会重新核对。 */
function parseTodos(markdown) {
  const items = [];
  let group = '';
  markdown.split(/\r?\n/).forEach((line, index, lines) => {
    const heading = HEADING.exec(line);
    if (heading) {
      group = isDocTitle(lines, index) ? '' : heading[1];
      return;
    }
    const todo = TODO_LINE.exec(line);
    if (todo) items.push({ line: index, text: todo[4], done: todo[2] !== ' ', group });
  });
  return items;
}

function git(dir, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: dir, timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout) => resolve(err ? null : stdout.trim()));
  });
}

async function gitStatus(dir) {
  if ((await git(dir, ['rev-parse', '--is-inside-work-tree'])) !== 'true') return null;
  const [branch, porcelain, log, worktrees] = await Promise.all([
    git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(dir, ['status', '--porcelain=v1']),
    git(dir, ['log', '-5', '--format=%h%x09%cs%x09%s']),
    git(dir, ['worktree', 'list', '--porcelain']),
  ]);
  const commits = (log ?? '').split('\n').filter(Boolean).map((row) => {
    const [hash, date, ...subject] = row.split('\t');
    return { hash, date, subject: subject.join('\t') };
  });
  const worktreeList = (worktrees ?? '').split('\n\n').filter(Boolean).map((block) => {
    const lines = block.split('\n');
    const branchLine = lines.find((l) => l.startsWith('branch '));
    return {
      path: lines[0].replace(/^worktree /, ''),
      branch: branchLine ? branchLine.replace(/^branch refs\/heads\//, '') : '(detached)',
    };
  });
  let cindyWorktreesUnignored = false;
  try {
    await fs.stat(path.join(dir, '.cindy-worktrees'));
    cindyWorktreesUnignored = (await git(dir, ['check-ignore', '-q', '.cindy-worktrees'])) === null;
  } catch {
    // 没有 .cindy-worktrees 目录
  }
  return {
    branch,
    changedFiles: porcelain ? porcelain.split('\n').length : 0,
    commits,
    worktrees: worktreeList,
    cindyWorktreesUnignored,
  };
}

// 和 git() 不同：失败时带上 git 的报错，时间也放宽（大仓库检出文件慢）。
function gitOrThrow(dir, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: dir, timeout: 25000, windowsHide: true },
      (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout.trim())));
  });
}

// 和宿主一样写进 .git/info/exclude，不改项目的 .gitignore。写不进去只影响 git status 干不干净，不算失败。
// 这个文件在 git 的公共目录里（worktree 里也指向主仓库的 .git），只在那个目录里面读写，不顺着软链接写到外面。
async function excludeWorktreesDir(root) {
  if ((await git(root, ['check-ignore', '-q', `${WORKTREES_DIR}/`])) !== null) return;
  const common = path.resolve(root, await git(root, ['rev-parse', '--git-common-dir']));
  const file = path.resolve(root, await git(root, ['rev-parse', '--git-path', 'info/exclude']));
  const content = (await readText(common, file)) ?? '';
  await writeAtomic(common, file, `${content}${content && !content.endsWith('\n') ? '\n' : ''}/${WORKTREES_DIR}/\n`);
}

/** 给从待办开始的任务建独立 worktree，同时运行的任务互不踩文件。不是 git 仓库或还没有提交时返回 null。 */
async function createWorktree({ dir }) {
  const root = await git(dir, ['rev-parse', '--show-toplevel']);
  if (!root || (await git(dir, ['rev-parse', '--verify', '-q', 'HEAD'])) === null) return null;
  const prefix = await git(dir, ['rev-parse', '--show-prefix']);
  await excludeWorktreesDir(root).catch(() => {});
  const name = `todo-${randomBytes(4).toString('hex')}`;
  const branch = `cindy/${name}`;
  // .cindy-worktrees 必须在仓库根目录里（指向外面的软链接报 OUTSIDE_PROJECT），逐层核对着建好。
  const worktree = path.join(await ensureDir(root, WORKTREES_DIR), name);
  await gitOrThrow(root, ['worktree', 'add', '-q', '-b', branch, worktree, 'HEAD']);
  // git 按路径建目录，建好后再核对它确实落在仓库根目录里；不在就撤掉（目录和分支都删）。
  const real = await fs.realpath(worktree).catch(() => null);
  if (real !== worktree || (await projectPath(root, worktree).catch(() => null)) !== worktree) {
    await gitOrThrow(root, ['worktree', 'remove', '--force', worktree]).catch(() => {});
    await gitOrThrow(root, ['branch', '-D', branch]).catch(() => {});
    throw outsideProject(WORKTREES_DIR);
  }
  return { name, branch, path: path.resolve(worktree, prefix) };
}

/** 任务没发出去时撤掉刚建的 worktree。不加 --force、用 -d：里面有改动或分支有新提交时 git 会拒绝，不丢东西。 */
async function removeWorktree({ dir, name }) {
  if (!WORKTREE_NAME.test(name)) throw new Error('invalid worktree name');
  const root = await git(dir, ['rev-parse', '--show-toplevel']);
  if (!root) throw new Error('not a git repository');
  // 只撤仓库根目录里的：.cindy-worktrees 或这个 worktree 指向外面时报 OUTSIDE_PROJECT，不交给 git。
  const worktree = path.join(await projectPath(root, WORKTREES_DIR), name);
  await checkRealDir(worktree);
  await gitOrThrow(root, ['worktree', 'remove', worktree]);
  await gitOrThrow(root, ['branch', '-d', `cindy/${name}`]);
  return { ok: true };
}

/** 总览卡片用的轻量摘要：只读待办计数与分支、未提交改动数。 */
async function summary({ dir }) {
  const todos = await readDoc(dir, DOCS.todos);
  const items = todos ? parseTodos(todos.content) : [];
  let repo = null;
  if ((await git(dir, ['rev-parse', '--is-inside-work-tree'])) === 'true') {
    const [branch, porcelain] = await Promise.all([
      git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
      git(dir, ['status', '--porcelain=v1']),
    ]);
    repo = { branch, changedFiles: porcelain ? porcelain.split('\n').length : 0 };
  }
  return { openTodos: items.filter((t) => !t.done).length, doneTodos: items.filter((t) => t.done).length, candidates: (await readCandidates(dir)).length, git: repo };
}

/** 判断消息归属用的项目简介：只读 project.md 开头一段，不跑 git，项目多时也快。 */
async function brief({ dir }) {
  const intro = await readDoc(dir, DOCS.intro);
  return { intro: intro ? intro.content.replace(/\s+/g, ' ').trim().slice(0, BRIEF_CHARS) : null };
}

// ---------- 全文搜索：逐个文件现读现比，不建索引 ----------
const MAX_HITS = 100; // 单个项目最多交回的条数，超出时标 more
const SNIPPET_BEFORE = 40;
const SNIPPET_AFTER = 120;

/** 搜索词：按空白拆开、转小写，最多 10 个。 */
function searchTerms(query) {
  const terms = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length || terms.length > 10 || String(query).length > 200) throw new Error('query must be 1-10 words, at most 200 characters');
  return terms;
}

/** 每个词都出现（不区分大小写）才算命中；命中时交回第一个词附近的一段原文，否则 null。 */
function snippetOf(text, terms) {
  const lower = text.toLowerCase();
  if (!terms.every((term) => lower.includes(term))) return null;
  const at = lower.indexOf(terms[0]);
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(text.length, at + terms[0].length + SNIPPET_AFTER);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
}

/** 在一个项目的待办、收集的资料和知识库 Markdown 文档里找关键词。 */
async function search({ dir, query }) {
  const terms = searchTerms(query);
  const hits = [];
  const todos = await readDoc(dir, DOCS.todos);
  for (const t of todos ? parseTodos(todos.content) : []) {
    if (snippetOf(t.text, terms)) hits.push({ kind: 'todo', text: t.text, done: t.done, group: t.group });
  }
  const notes = await readDoc(dir, DOCS.notes);
  for (const note of notes ? parseNotes(notes.content) : []) {
    const snippet = snippetOf(note.text, terms);
    if (snippet) hits.push({ kind: 'note', id: note.id, at: note.at, snippet });
  }
  for (const file of await listKnowledge(dir)) {
    if (file.kind !== 'md') continue;
    const doc = await readDoc(dir, `${KNOWLEDGE_DIR}/${file.name}`);
    const snippet = doc && snippetOf(doc.content, terms);
    if (snippet) hits.push({ kind: 'doc', name: file.name, title: file.title, snippet });
  }
  return { hits: hits.slice(0, MAX_HITS), more: hits.length > MAX_HITS };
}

/** 收集的资料按条拆开，最新的在前。每条的 id 是标题（时间 + 随机后缀），撤销和删除都用它。 */
function parseNotes(markdown) {
  const notes = [];
  for (const line of markdown.split(/\r?\n/)) {
    if (NOTE_HEADING.test(line.trimEnd())) notes.push({ id: line.trimEnd().slice(3), lines: [] });
    else notes.at(-1)?.lines.push(line);
  }
  return notes.map(({ id, lines }) => ({ id, at: id.slice(0, 16), text: lines.join('\n').trim() })).reverse();
}

/**
 * 资料库里的一个文件的绝对路径。只认 project-knowledge/ 直接下面的普通文件：
 * 文件名不合法、是 notes.md、是目录或软链接都报错；project-knowledge 目录（或它的上级）指向项目外时报 OUTSIDE_PROJECT。
 * 文件本身不许是软链接：删除时删的是链接，不能变成删它指向的文件。
 */
async function knowledgeFile(dir, name) {
  if (typeof name !== 'string' || !FILE_NAME.test(name) || name === NOTES_NAME) throw new Error('name must be a file name inside project-knowledge');
  const file = path.join(await projectPath(dir, KNOWLEDGE_DIR), name);
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile()) throw new Error(`${name} not found`);
  return { file, stat };
}

const firstHeading = (markdown) => markdown.split(/\r?\n/).map((line) => /^#\s+(.*\S)\s*$/.exec(line)?.[1]).find(Boolean);

/** 资料库文件清单：TOC.md 排最前，其余按文件名；Markdown 的标题取第一个一级标题。 */
async function listKnowledge(dir) {
  let folder;
  let entries;
  try {
    folder = await projectPath(dir, KNOWLEDGE_DIR);
    entries = await fs.readdir(folder, { withFileTypes: true });
    // 读目录期间被换掉就不认这份清单。
    if ((await projectPath(dir, KNOWLEDGE_DIR)) !== folder) return [];
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === OUTSIDE_PROJECT) return [];
    throw err;
  }
  const names = entries.filter((e) => e.isFile() && FILE_NAME.test(e.name) && e.name !== NOTES_NAME).map((e) => e.name);
  names.sort((a, b) => (a === 'TOC.md' ? -1 : b === 'TOC.md' ? 1 : a.localeCompare(b)));
  const files = await Promise.all(names.map(async (name) => {
    const [kind] = typeOf(name);
    const stat = await fs.lstat(path.join(folder, name)).catch(() => null);
    if (!stat) return null;
    const doc = kind === 'md' ? await readDoc(dir, `${KNOWLEDGE_DIR}/${name}`) : null;
    const title = doc && firstHeading(doc.content);
    return { name, kind, title: title ?? null, size: stat.size, mtimeMs: stat.mtimeMs };
  }));
  return files.filter(Boolean);
}

/** 读一篇 Markdown 文档给看板查看。 */
async function readKnowledge({ dir, name }) {
  if (typeOf(String(name))[0] !== 'md') throw new Error('only Markdown files can be read as text');
  await knowledgeFile(dir, name);
  return readDoc(dir, `${KNOWLEDGE_DIR}/${name}`);
}

/** 删除资料库里的一个文件。 */
async function removeFile({ dir, name }) {
  const { file, stat } = await knowledgeFile(dir, name);
  // 删除前最后核对一次：资料库目录和文件都还是刚才核对过的那个。
  await checkStill(dir, `${KNOWLEDGE_DIR}/${name}`, file, stat);
  await fs.unlink(file);
  return { ok: true };
}

// ---------- 上传：看板分块发来文件内容（单次请求有大小上限），先写临时文件，收齐后改成正式文件名 ----------
const uploads = new Map(); // uploadId → { dir, rel, name, size, stat }

function uploadName(value) {
  const base = String(value ?? '').split(/[\\/]/).pop().replace(/[\x00-\x1f]/g, '').trim().replace(/^\.+/, '');
  if (!base || base.length > 200) throw new Error('file name must be 1-200 characters');
  return base;
}

/** 同名文件已存在时加序号：报告.pdf → 报告 (2).pdf。notes.md 留给收集的资料，上传的同名文件也加序号。 */
async function freeName(folder, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${stem} (${n})${ext}`;
    if (candidate === NOTES_NAME) continue;
    const taken = await fs.lstat(path.join(folder, candidate)).then(() => true, () => false);
    if (!taken) return candidate;
  }
}

async function uploadBegin({ dir, name, size }) {
  const finalName = uploadName(name);
  if (!Number.isInteger(size) || size < 0 || size > MAX_UPLOAD) throw new Error(`file size must be at most ${MAX_UPLOAD} bytes`);
  await ensureDir(dir, KNOWLEDGE_DIR);
  const uploadId = randomBytes(8).toString('hex');
  const rel = `${KNOWLEDGE_DIR}/.upload-${uploadId}.tmp`;
  const { handle, stat } = await openInProject(dir, rel, CREATE_FLAGS);
  await handle.close();
  // 只记项目里的相对位置和文件身份（dev/ino），不记路径和句柄：之后每一步都重新校验。
  uploads.set(uploadId, { dir, rel, name: finalName, size, stat });
  return { uploadId };
}

function upload(dir, uploadId) {
  const entry = uploads.get(uploadId);
  if (!entry || entry.dir !== dir) throw new Error('upload not found');
  return entry;
}

/** 每次碰上传中的临时文件都重新按项目路径打开并核对：位置仍在项目里，而且仍是开始上传时建的那个文件。 */
async function openUpload(entry, flags) {
  const opened = await openInProject(entry.dir, entry.rel, flags);
  if (!sameFile(opened.stat, entry.stat)) {
    await opened.handle.close();
    throw outsideProject(entry.rel);
  }
  return opened;
}

/** 写入一块。按 offset 写，看板重发同一块也不会写重。 */
async function uploadChunk({ dir, uploadId, offset, data }) {
  const entry = upload(dir, uploadId);
  const bytes = Buffer.from(String(data ?? ''), 'base64');
  if (!Number.isInteger(offset) || offset < 0 || offset + bytes.length > entry.size) throw new Error('chunk is outside the file');
  const { handle } = await openUpload(entry, constants.O_RDWR);
  try {
    await handle.write(bytes, 0, bytes.length, offset);
  } finally {
    await handle.close();
  }
  return { ok: true };
}

async function uploadFinish({ dir, uploadId }) {
  const entry = upload(dir, uploadId);
  const { handle, file, stat } = await openUpload(entry, READ_FLAGS);
  await handle.close();
  if (stat.size !== entry.size) throw new Error('upload is incomplete');
  const folder = path.dirname(file);
  const name = await freeName(folder, entry.name);
  // 改名前最后核对一次：临时文件和资料库目录都还在原处。
  await checkStill(dir, entry.rel, file, stat);
  if ((await projectPath(dir, KNOWLEDGE_DIR)) !== folder) throw outsideProject(KNOWLEDGE_DIR);
  await fs.rename(file, path.join(folder, name));
  uploads.delete(uploadId);
  return { ok: true, name };
}

async function uploadAbort({ dir, uploadId }) {
  const entry = upload(dir, uploadId);
  uploads.delete(uploadId);
  const file = await projectPath(dir, entry.rel);
  const found = await fs.lstat(file).catch(() => null);
  if (found && sameFile(found, entry.stat)) await fs.unlink(file);
  return { ok: true };
}

// ---------- 预览：在本机回环地址上提供文件，看板页面用 iframe 显示（宿主只放行本插件页面嵌入回环地址） ----------
const LINK_TTL_MS = 30 * 60 * 1000;
const links = new Map(); // 随机令牌 → { dir, type, name, expires }
let server = null;

async function serve(req, res) {
  const [, token, part] = req.url.split('/');
  const link = links.get(token);
  // 只认 127.0.0.1:端口 这个 Host，挡住借别的域名指向本机的网页来读文件。
  if (req.headers.host !== `127.0.0.1:${server.address().port}` || !['GET', 'HEAD'].includes(req.method) || !link || link.expires < Date.now()) {
    res.writeHead(404).end();
    return;
  }
  const headers = {
    'Content-Type': link.type,
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(link.name)}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  // 文件内容不可信（SVG 可以带脚本）：除 PDF 外都放进沙箱，不许运行脚本。PDF 阅读器在沙箱里打不开。
  if (link.type !== 'application/pdf') headers['Content-Security-Policy'] = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
  // 图片包一层页面，按弹窗大小缩放；直接打开图片在 iframe 里是原尺寸。
  if (part === 'view' && link.type.startsWith('image/')) {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': 'inline' });
    res.end(`<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%}body{display:flex;align-items:center;justify-content:center}img{max-width:100%;max-height:100%;object-fit:contain}</style><img src="/${token}/raw" alt="">`);
    return;
  }
  // 每次取文件都重新核对位置，发出地址之后目录被换成指向项目外的软链接也读不到。
  let handle;
  try {
    await knowledgeFile(link.dir, link.name);
    ({ handle } = await openInProject(link.dir, `${KNOWLEDGE_DIR}/${link.name}`, READ_FLAGS));
  } catch {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    await handle.close();
    res.end();
  } else {
    handle.createReadStream().on('error', () => res.destroy()).pipe(res);
  }
}

async function fileUrl({ dir, name }) {
  await knowledgeFile(dir, name);
  const [kind, type] = typeOf(name);
  if (kind === 'other') throw new Error('this file type cannot be previewed');
  if (!server) {
    server = http.createServer((req, res) => serve(req, res).catch(() => res.destroy()));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  }
  const now = Date.now();
  for (const [token, link] of links) if (link.expires < now) links.delete(token);
  const token = randomBytes(16).toString('hex');
  links.set(token, { dir, type, name, expires: now + LINK_TTL_MS });
  return { url: `http://127.0.0.1:${server.address().port}/${token}/${kind === 'image' ? 'view' : encodeURIComponent(name)}`, kind };
}

/** 用电脑上的默认应用打开（docx、xlsx 等页面里预览不了的文件）。 */
async function openFile({ dir, name }) {
  const { file } = await knowledgeFile(dir, name);
  const [command, args] = process.platform === 'darwin' ? ['open', [file]]
    : process.platform === 'win32' ? ['explorer.exe', [file]]
      : ['xdg-open', [file]];
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
  return { ok: true };
}

async function snapshot({ dir }) {
  const entries = await Promise.all(Object.entries(DOCS).map(async ([id, rel]) => [id, await readDoc(dir, rel)]));
  const docs = Object.fromEntries(entries);
  return {
    docs,
    paths: { ...DOCS, knowledge: KNOWLEDGE_DIR },
    todos: docs.todos ? parseTodos(docs.todos.content) : [],
    notes: docs.notes ? parseNotes(docs.notes.content) : [],
    knowledge: await listKnowledge(dir),
    candidates: await readCandidates(dir),
    git: await gitStatus(dir),
  };
}

// ---------- 导出：把一个项目的待办和资料整理成一份 Markdown ----------
const EXPORT = {
  'zh-CN': { exported: '导出于 {d}', intro: '项目介绍', todos: '待办', open: '未完成', done: '已完成', notes: '收集的资料', none: '无' },
  'zh-TW': { exported: '匯出於 {d}', intro: '專案介紹', todos: '待辦', open: '未完成', done: '已完成', notes: '收集的資料', none: '無' },
  ja: { exported: '{d} にエクスポート', intro: 'プロジェクト紹介', todos: 'ToDo', open: '未完了', done: '完了', notes: '集めたメモ', none: 'なし' },
  ko: { exported: '{d} 내보냄', intro: '프로젝트 소개', todos: '할 일', open: '미완료', done: '완료', notes: '모은 자료', none: '없음' },
  es: { exported: 'Exportado el {d}', intro: 'Presentación del proyecto', todos: 'Pendientes', open: 'Por hacer', done: 'Hechos', notes: 'Notas recopiladas', none: 'Ninguno' },
  fr: { exported: 'Exporté le {d}', intro: 'Présentation du projet', todos: 'Tâches', open: 'À faire', done: 'Terminées', notes: 'Notes recueillies', none: 'Aucune' },
  de: { exported: 'Exportiert am {d}', intro: 'Projektbeschreibung', todos: 'To-dos', open: 'Offen', done: 'Erledigt', notes: 'Gesammelte Notizen', none: 'Keine' },
  'pt-BR': { exported: 'Exportado em {d}', intro: 'Apresentação do projeto', todos: 'Pendências', open: 'Abertas', done: 'Concluídas', notes: 'Notas coletadas', none: 'Nenhuma' },
  'pt-PT': { exported: 'Exportado em {d}', intro: 'Apresentação do projeto', todos: 'Tarefas pendentes', open: 'Por fazer', done: 'Concluídas', notes: 'Notas recolhidas', none: 'Nenhuma' },
  en: { exported: 'Exported on {d}', intro: 'Project introduction', todos: 'To-dos', open: 'Open', done: 'Done', notes: 'Collected notes', none: 'None' },
};

/** 标题整体降级，嵌进导出文件后不和外层的标题抢层级；代码块里的 # 不动。 */
function demote(markdown, by) {
  let fenced = false;
  return markdown.split(/\r?\n/).map((line) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) return line;
    return line.replace(/^(#{1,6})(?=\s)/, (marks) => '#'.repeat(Math.min(6, marks.length + by)));
  }).join('\n');
}

const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** 导出：标题、可选的项目介绍、待办按完成状态分组（保留原来的分组）、收集的资料（最新在前）。 */
async function exportProject({ dir, title, lang, intro }) {
  const L = EXPORT[lang] || EXPORT.en;
  const name = typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : path.basename(dir);
  const date = localDate(new Date());
  const out = [`# ${name}`, '', `> ${L.exported.replace('{d}', date)}`, ''];

  const introDoc = intro ? await readDoc(dir, DOCS.intro) : null;
  if (introDoc?.content.trim()) {
    // 介绍开头的一级标题就是项目名，和导出文件的标题重复，去掉。
    const lines = introDoc.content.split(/\r?\n/);
    const first = lines.findIndex((line) => line.trim());
    if (first >= 0 && isDocTitle(lines, first)) lines.splice(first, 1);
    out.push(`## ${L.intro}`, '', demote(lines.join('\n'), 1).trim(), '');
  }

  const todosDoc = await readDoc(dir, DOCS.todos);
  const todos = todosDoc ? parseTodos(todosDoc.content) : [];
  out.push(`## ${L.todos}`, '');
  for (const [heading, done] of [[L.open, false], [L.done, true]]) {
    const items = todos.filter((t) => t.done === done);
    out.push(`### ${heading}`, '');
    if (!items.length) out.push(L.none, '');
    let group = '';
    let list = [];
    const flush = () => { if (list.length) out.push(...list, ''); list = []; };
    for (const t of items) {
      if (t.group !== group) {
        flush();
        group = t.group;
        if (group) out.push(`#### ${group}`, '');
      }
      list.push(`- [${done ? 'x' : ' '}] ${t.text}`);
    }
    flush();
  }

  const notesDoc = await readDoc(dir, DOCS.notes);
  const notes = notesDoc ? parseNotes(notesDoc.content) : [];
  out.push(`## ${L.notes}`, '');
  if (!notes.length) out.push(L.none, '');
  for (const note of notes) out.push(`### ${note.at}`, '', demote(note.text, 3), '');

  return { name: `${name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '-')}-${date}.md`, content: out.join('\n') };
}

// 先写临时文件再改名：AI 同时读这个文件时不会读到写了一半的内容。
// 顺序：逐层核对着建目录 → 新建临时文件（O_EXCL，不跟随软链接）→ 确认打开的临时文件就在项目里 → 写数据
// → 改名前再核对一次临时文件和目标位置。确认位置之前不写任何数据；任一步核对不过就删掉临时文件并报 OUTSIDE_PROJECT。
async function writeAtomic(dir, rel, content) {
  const file = await projectPath(dir, rel);
  const folder = await ensureDir(dir, path.dirname(file));
  const tmp = path.join(folder, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const { handle, stat } = await openInProject(dir, tmp, CREATE_FLAGS);
  try {
    await handle.writeFile(content, 'utf8');
    await checkStill(dir, tmp, tmp, stat, handle);
    if ((await projectPath(dir, rel)) !== file) throw outsideProject(rel);
  } catch (err) {
    await discardOpened(handle, tmp).catch(() => {});
    await handle.close();
    throw err;
  }
  await handle.close();
  await fs.rename(tmp, file);
}

function todoText(value) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!text || text.length > 500) throw new Error('to-do text must be 1-500 characters');
  return text;
}

/**
 * 修改一条待办：change 为 {done} 勾选、{text} 改文字或 {remove:true} 删除。
 * AI 可能同时改写这个文件，所以重新读取并核对：
 * 原行号上仍是同一条待办才改；否则在全文里找唯一一条同文本待办；找不到或不唯一就报 CHANGED。
 */
async function updateTodo({ dir, line, text, change }) {
  const current = await readText(dir, DOCS.todos);
  if (current === null) throw Object.assign(new Error(`${DOCS.todos} not found`), { code: 'ENOENT' });
  // 保留每行原有的换行符，避免改一行就让整份文件在 git 里出现 diff。
  const parts = current.split(/(\r?\n)/);
  const lines = parts.filter((_, i) => i % 2 === 0);
  const sameTodo = (index) => {
    const match = TODO_LINE.exec(lines[index] ?? '');
    return match && match[4] === text;
  };
  let target = sameTodo(line) ? line : -1;
  if (target < 0) {
    const candidates = lines.map((_, i) => i).filter(sameTodo);
    if (candidates.length !== 1) return { ok: false, code: 'CHANGED' };
    target = candidates[0];
  }
  if (change?.remove === true) {
    // 连同这一行的换行符一起删；最后一行没有换行符时删掉前一个换行符。
    if (target * 2 + 1 < parts.length) parts.splice(target * 2, 2);
    else parts.splice(Math.max(target * 2 - 1, 0), 2);
    // 两边都是空行时只留一个。
    if (target > 0 && lines[target - 1].trim() === '' && lines[target + 1]?.trim() === '') parts.splice(target * 2, 2);
  } else {
    const nextText = change?.text === undefined ? null : todoText(change.text);
    parts[target * 2] = lines[target].replace(TODO_LINE, (_, a, mark, b, rest) =>
      `${a}${typeof change?.done === 'boolean' ? (change.done ? 'x' : ' ') : mark}${b}${nextText ?? rest}`);
  }
  const content = parts.join('');
  await writeAtomic(dir, DOCS.todos, content);
  return { ok: true, todos: parseTodos(content) };
}

/**
 * 新增一条未完成待办；文件不存在时创建。
 * 有分组时放在第一个分组之前：不知道它属于哪组，就不落进任何一组。没有分组时追加到末尾。
 */
async function addTodo({ dir, text }) {
  const content = (await readText(dir, DOCS.todos)) ?? '';
  const eol = /\r\n/.test(content) ? '\r\n' : '\n';
  const saved = todoText(text);
  const row = `- [ ] ${saved}`;
  // 同 updateTodo：保留每行原有的换行符。
  const parts = content.split(/(\r?\n)/);
  const lines = parts.filter((_, i) => i % 2 === 0);
  const firstGroup = lines.findIndex((line, i) => HEADING.test(line) && !isDocTitle(lines, i));
  let next;
  let line;
  if (firstGroup < 0) {
    const prefix = content === '' || content.endsWith('\n') ? content : content + eol;
    next = `${prefix}${row}${eol}`;
    line = prefix.split('\n').length - 1;
  } else {
    // 接在分组前最后一个非空行之后；和上面的标题或文字、下面的分组各隔一个空行。
    let at = firstGroup;
    while (at > 0 && !lines[at - 1].trim()) at--;
    const above = at > 0 && !TODO_LINE.test(lines[at - 1]) ? [''] : [];
    const below = at === firstGroup ? [''] : [];
    parts.splice(at * 2, 0, ...[...above, row, ...below].flatMap((l) => [l, eol]));
    next = parts.join('');
    line = at + above.length;
  }
  await writeAtomic(dir, DOCS.todos, next);
  return { ok: true, todos: parseTodos(next), item: { line, text: saved } };
}

/**
 * 保存项目介绍或根目录的配置文件。expected 是页面打开编辑时读到的内容；文件已被别处改过就报 CHANGED，不覆盖。
 * AGENTS.md / CLAUDE.md 是指向项目内的软链接时写到它指向的真实文件，指向项目外时报 OUTSIDE_PROJECT。
 */
async function writeDoc({ dir, id, content, expected }) {
  if (!EDITABLE.has(id)) throw new Error('this document cannot be edited');
  if (typeof content !== 'string' || typeof expected !== 'string') throw new Error('content and expected must be strings');
  if (((await readText(dir, DOCS[id])) ?? '') !== expected) return { ok: false, code: 'CHANGED' };
  await writeAtomic(dir, DOCS[id], content);
  return { ok: true };
}

// AGENTS.md 里的「项目资料」入口：Codex 读 AGENTS.md，Claude Code 读 CLAUDE.md（经 @AGENTS.md 导入）。
const ENTRY = {
  'zh-CN': ['## 项目资料', '', `- 项目介绍：\`${DOCS.intro}\``, `- 待办清单：\`${DOCS.todos}\`（完成一条就把该行的 \`- [ ]\` 改成 \`- [x]\`）`],
  'zh-TW': ['## 專案資料', '', `- 專案介紹：\`${DOCS.intro}\``, `- 待辦清單：\`${DOCS.todos}\`（完成一條就把該行的 \`- [ ]\` 改成 \`- [x]\`）`],
  ja: ['## プロジェクト資料', '', `- プロジェクト紹介：\`${DOCS.intro}\``, `- ToDo リスト：\`${DOCS.todos}\`（完了した項目は行頭の \`- [ ]\` を \`- [x]\` に変更）`],
  ko: ['## 프로젝트 자료', '', `- 프로젝트 소개: \`${DOCS.intro}\``, `- 할 일 목록: \`${DOCS.todos}\` (완료한 항목은 \`- [ ]\`를 \`- [x]\`로 변경)`],
  es: ['## Notas del proyecto', '', `- Presentación del proyecto: \`${DOCS.intro}\``, `- Lista de pendientes: \`${DOCS.todos}\` (al terminar un elemento, cambia su \`- [ ]\` por \`- [x]\`)`],
  fr: ['## Notes du projet', '', `- Présentation du projet : \`${DOCS.intro}\``, `- Liste des tâches à faire : \`${DOCS.todos}\` (remplacez \`- [ ]\` par \`- [x]\` quand un élément est terminé)`],
  de: ['## Projektnotizen', '', `- Projektbeschreibung: \`${DOCS.intro}\``, `- To-do-Liste: \`${DOCS.todos}\` (erledigte Einträge von \`- [ ]\` auf \`- [x]\` ändern)`],
  'pt-BR': ['## Notas do projeto', '', `- Apresentação do projeto: \`${DOCS.intro}\``, `- Lista de pendências: \`${DOCS.todos}\` (ao concluir um item, troque \`- [ ]\` por \`- [x]\`)`],
  'pt-PT': ['## Notas do projeto', '', `- Apresentação do projeto: \`${DOCS.intro}\``, `- Lista de tarefas pendentes: \`${DOCS.todos}\` (ao concluir um item, troque \`- [ ]\` por \`- [x]\`)`],
  en: ['## Project Notes', '', `- Project introduction: \`${DOCS.intro}\``, `- To-do list: \`${DOCS.todos}\` (change an item's \`- [ ]\` to \`- [x]\` when it is done)`],
};
const hasEntry = (content) => content.includes(DOCS.intro) && content.includes(DOCS.todos);
const importsAgents = (content) => /^\s*@AGENTS\.md\s*$/m.test(content);

// 在文件末尾追加几行，沿用文件原有的换行符，并与前文空一行。
function appendLines(content, lines) {
  const eol = /\r\n/.test(content) ? '\r\n' : '\n';
  const body = lines.join(eol) + eol;
  if (content === '') return body;
  const prefix = content.endsWith('\n') ? content : content + eol;
  return prefix + eol + body;
}

function noteText(value) {
  const text = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
  if (!text || text.length > 10000) throw new Error('note text must be 1-10000 characters');
  return text;
}

/** 在资料文件末尾追加一条，保留原文的换行；返回的 id 用于撤销。文件不存在时创建。 */
async function addNote({ dir, text }) {
  const body = noteText(text);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const id = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())} #${randomBytes(3).toString('hex')}`;
  await writeAtomic(dir, DOCS.notes, appendLines((await readText(dir, DOCS.notes)) ?? '', [`## ${id}`, '', ...body.split('\n')]));
  return { ok: true, id };
}

/** 删除一条资料：从它的标题删到下一条的标题。找不到就报 CHANGED，不改文件。 */
async function removeNote({ dir, id }) {
  const lines = ((await readText(dir, DOCS.notes)) ?? '').split(/(?<=\n)/);
  const start = lines.findIndex((line) => line.trimEnd() === `## ${id}`);
  if (start < 0) return { ok: false, code: 'CHANGED' };
  const next = lines.findIndex((line, i) => i > start && NOTE_HEADING.test(line.trimEnd()));
  const end = next < 0 ? lines.length : next;
  // 删的是最后一条时，连它前面那个分隔空行一起删，文件回到追加之前的样子。
  const from = end === lines.length && start > 0 && !lines[start - 1].trim() ? start - 1 : start;
  lines.splice(from, end - from);
  await writeAtomic(dir, DOCS.notes, lines.join(''));
  return { ok: true };
}

// ---------- 知识候选 ----------
async function readCandidates(dir) {
  try {
    const list = JSON.parse((await readText(dir, CANDIDATES_FILE)) || '[]');
    return Array.isArray(list) ? list : [];
  } catch (err) {
    // 候选只是待确认的草稿，损坏了不该挡住整个看板；下一次提交会重写。指向项目外时不读，写的时候会报 OUTSIDE_PROJECT。
    if (err instanceof SyntaxError || err.code === OUTSIDE_PROJECT || err.code === 'ENOENT') return [];
    throw err;
  }
}

const writeCandidates = (dir, list) => writeAtomic(dir, CANDIDATES_FILE, JSON.stringify(list, null, 2) + '\n');

function candidateText(value, label, max) {
  const text = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
  if (!text || text.length > max) throw new Error(`${label} must be 1-${max} characters`);
  return text;
}

/** 候选要写入的文件（返回项目里的相对路径）：可以还不存在；已存在时必须是普通文件，不能是软链接；project-knowledge 指向项目外时报 OUTSIDE_PROJECT。 */
async function candidateTarget(dir, name) {
  if (typeof name !== 'string' || !CANDIDATE_NAME.test(name) || [NOTES_NAME, TOC_NAME.toLowerCase()].includes(name.toLowerCase())) {
    throw new Error(`file must be a Markdown file name directly inside project-knowledge, without spaces or brackets, and not ${NOTES_NAME} or ${TOC_NAME}`);
  }
  const stat = await fs.lstat(path.join(await projectPath(dir, KNOWLEDGE_DIR), name)).catch(() => null);
  if (stat && !stat.isFile()) throw new Error(`file ${name} is not a regular file`);
  return `${KNOWLEDGE_DIR}/${name}`;
}

// 替换前把原文的换行符对齐文件；原文出现的次数不是一次就不猜，返回 null。
function replaceOnce(content, passage, next) {
  const align = (value) => (/\r\n/.test(content) ? value.replace(/\n/g, '\r\n') : value);
  const parts = content.split(align(passage));
  return parts.length === 2 ? parts.join(align(next)) : null;
}

/** 提交一条候选，只写进候选区。同样的内容已在等待确认时不多出一条。 */
async function proposeKnowledge({ dir, kind, file: name, text, replaces, evidence }) {
  if (!CANDIDATE_KINDS.has(kind)) throw new Error('kind must be term, architecture or correction');
  const body = candidateText(text, 'text', 10000);
  const reason = candidateText(evidence, 'evidence', 500);
  const file = await candidateTarget(dir, name);
  let passage = null;
  if (kind === 'correction') {
    passage = candidateText(replaces, 'replaces', 10000);
    if (replaceOnce((await readText(dir, file)) ?? '', passage, body) === null) throw new Error(`replaces must appear exactly once in ${name}`);
  } else if (replaces !== undefined && replaces !== null) {
    throw new Error('replaces is only for kind correction');
  }
  const list = await readCandidates(dir);
  const same = list.find((c) => c.file === name && c.text === body && c.replaces === passage);
  if (same) return { ok: true, id: same.id };
  const id = randomBytes(4).toString('hex');
  await writeAtomic(dir, `${CANDIDATES_DIR}/.gitignore`, '*\n');
  await writeCandidates(dir, [...list, { id, kind, file: name, text: body, replaces: passage, evidence: reason, at: Date.now() }]);
  return { ok: true, id };
}

/** Cindy 只把 TOC.md 的入口告诉新任务，不在索引里的文件基本读不到，所以写入知识时一并补上。 */
async function indexInToc(dir, name, content) {
  const file = `${KNOWLEDGE_DIR}/${TOC_NAME}`;
  const toc = (await readText(dir, file)) ?? '';
  if (toc.split(/[\s()`<>|[\]/]+/).includes(name)) return;
  const eol = /\r\n/.test(toc) ? '\r\n' : '\n';
  const prefix = toc === '' ? `# TOC${eol}${eol}` : toc.endsWith('\n') ? toc : toc + eol;
  const title = firstHeading(content);
  await writeAtomic(dir, file, `${prefix}- [${name}](${name})${title ? ` - ${title}` : ''}${eol}`);
}

/** 用户确认一条候选：写进知识文件和索引，再从候选区移除。text 是用户改过的内容。 */
async function acceptCandidate({ dir, id, text }) {
  const list = await readCandidates(dir);
  const candidate = list.find((c) => c.id === id);
  if (!candidate) return { ok: false, code: 'CHANGED' };
  const body = text === undefined ? candidate.text : candidateText(text, 'text', 10000);
  const file = await candidateTarget(dir, candidate.file);
  const content = (await readText(dir, file)) ?? '';
  const next = candidate.replaces ? replaceOnce(content, candidate.replaces, body) : appendLines(content, body.split('\n'));
  if (next === null) return { ok: false, code: 'STALE' };
  await writeAtomic(dir, file, next);
  await indexInToc(dir, candidate.file, next);
  await writeCandidates(dir, list.filter((c) => c.id !== id));
  return { ok: true, file: candidate.file };
}

async function rejectCandidate({ dir, id }) {
  const list = await readCandidates(dir);
  if (!list.some((c) => c.id === id)) return { ok: false, code: 'CHANGED' };
  await writeCandidates(dir, list.filter((c) => c.id !== id));
  return { ok: true };
}

/**
 * 在 AGENTS.md 加入项目资料入口，并确保 CLAUDE.md 导入 AGENTS.md；已有的不重复加。
 * CLAUDE.md / AGENTS.md 常是互相指向的软链接：写到链接指向的真实文件，不把链接替换成普通文件。
 */
async function addEntry({ dir, lang }) {
  const agents = (await readText(dir, DOCS.agents)) ?? '';
  let agentsResult = 'exists';
  if (!hasEntry(agents)) {
    await writeAtomic(dir, DOCS.agents, appendLines(agents, ENTRY[lang] ?? ENTRY.en));
    agentsResult = agents === '' ? 'created' : 'added';
  }
  // 先写 AGENTS.md 再读 CLAUDE.md：两者是同一个文件（软链接）时，这里已能读到入口，不会重复写。
  const claude = (await readText(dir, DOCS.claude)) ?? '';
  let claudeResult = 'exists';
  if (!importsAgents(claude) && !hasEntry(claude)) {
    await writeAtomic(dir, DOCS.claude, appendLines(claude, ['@AGENTS.md']));
    claudeResult = claude === '' ? 'created' : 'added';
  }
  return { agents: agentsResult, claude: claudeResult };
}

// 写操作串行执行：两次勾选几乎同时到达时，后一次必须读到前一次写入的结果。
let writeQueue = Promise.resolve();
function serialized(fn) {
  return (params) => {
    const run = writeQueue.then(() => fn(params));
    writeQueue = run.catch(() => {});
    return run;
  };
}

/** 输入框 @ 引用的候选：资料库文档和未完成的待办。只读文件，不跑 git，保证 2 秒内答完。 */
async function references({ dir }) {
  const todos = await readDoc(dir, DOCS.todos);
  const knowledge = await listKnowledge(dir);
  const notes = await readDoc(dir, DOCS.notes);
  return {
    knowledge: knowledge.map(({ name, title }) => ({ name, title })),
    notes: Boolean(notes?.content.trim()),
    todos: todos ? parseTodos(todos.content).filter((t) => !t.done).map(({ line, text, group }) => ({ line, text, group })) : [],
  };
}

/**
 * 任务工作目录的 git 信息：主仓库目录（--git-common-dir 的上一级，用来认出项目目录之外的 worktree）和当前分支。
 * 不是 git 仓库时都是 null。
 */
async function gitRoot({ dir }) {
  const [common, branch] = await Promise.all([
    git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
  ]);
  if (!common) return { root: null, branch: null };
  return { root: path.basename(common) === '.git' ? path.dirname(common) : null, branch: branch || null };
}

/** 本项目看板页：未完成的待办、资料库文档、最近 3 条收集的资料、待确认的知识数。只读文件，不跑 git。 */
async function panel({ dir }) {
  const [todosDoc, notesDoc, knowledge, candidates] = await Promise.all([
    readDoc(dir, DOCS.todos), readDoc(dir, DOCS.notes), listKnowledge(dir), readCandidates(dir),
  ]);
  const todos = todosDoc ? parseTodos(todosDoc.content) : [];
  return {
    todos: todos.filter((t) => !t.done).map(({ line, text, group }) => ({ line, text, group })),
    doneCount: todos.filter((t) => t.done).length,
    knowledge: knowledge.map(({ name, title, mtimeMs }) => ({ name, title, mtimeMs })),
    notes: (notesDoc ? parseNotes(notesDoc.content) : []).slice(0, 3).map(({ id, at, text }) => ({ id, at, text: text.slice(0, 300) })),
    noteCount: notesDoc ? parseNotes(notesDoc.content).length : 0,
    candidates: candidates.length,
  };
}

const METHODS = {
  'project/snapshot': snapshot,
  'project/references': references,
  'workdir/git-root': gitRoot,
  'project/panel': panel,
  'project/summary': summary,
  'project/brief': brief,
  'project/search': search,
  'project/read-knowledge': readKnowledge,
  'project/update-todo': serialized(updateTodo),
  'project/add-todo': serialized(addTodo),
  'project/add-note': serialized(addNote),
  'project/remove-note': serialized(removeNote),
  'project/write-doc': serialized(writeDoc),
  'project/remove-file': serialized(removeFile),
  'project/upload-begin': uploadBegin,
  'project/upload-chunk': uploadChunk,
  'project/upload-finish': serialized(uploadFinish),
  'project/upload-abort': uploadAbort,
  'project/file-url': fileUrl,
  'project/open-file': openFile,
  'project/export': exportProject,
  'project/add-entry': serialized(addEntry),
  'project/propose-knowledge': serialized(proposeKnowledge),
  'project/accept-candidate': serialized(acceptCandidate),
  'project/reject-candidate': serialized(rejectCandidate),
  'project/create-worktree': serialized(createWorktree),
  'project/remove-worktree': serialized(removeWorktree),
};

// 测试在同一进程里直接调用方法（好在操作途中替换目录），不接 stdin。
if (process.env.PROJECT_BOARD_WORKER_LIBRARY === '1') module.exports = { METHODS };
else serveStdio();

function serveStdio() {
  // 预览服务器会让进程一直活着；宿主关掉 stdin（空闲回收、停用插件）时主动退出。
  process.stdin.on('end', () => process.exit(0));

  readline.createInterface({ input: process.stdin }).on('line', async (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const method = METHODS[request.method];
    if (!method) {
      reply({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    const dir = request.params?.dir;
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
      reply({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'dir must be an absolute path' } });
      return;
    }
    try {
      reply({ jsonrpc: '2.0', id: request.id, result: await method(request.params) });
    } catch (err) {
      reply({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: err.message } });
    }
  });
}
