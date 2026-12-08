'use strict';
// 项目看板 Node 工作进程：读项目资料与 Git 状态，按用户操作改写 .cindy/project.md、.cindy/todos.md 与收集的资料。
// 项目目录由 main.js 校验（必须是 Cindy 已登记的项目）后传入。
const fs = require('node:fs/promises');
// 同步版的 fs：绑定到核对过的目录的操作必须同步执行（见下方「项目里的文件」）。经模块对象调用，测试可以挂上钩子。
const fsSync = require('node:fs');
const { constants } = fsSync;
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const os = require('node:os');

const KNOWLEDGE_DIR = '.cindy/project-knowledge';
const DOCS = {
  intro: '.cindy/project.md',
  todos: '.cindy/todos.md',
  readme: 'README.md',
  agents: 'AGENTS.md',
  claude: 'CLAUDE.md',
  notes: `${KNOWLEDGE_DIR}/notes.md`,
};
// 资料库文件只认 project-knowledge/ 直接下面的文件名：不带路径、不以点开头（点开头的是隐藏文件）。
// notes.md 单独按条解析，不算在文件清单里。
const FILE_NAME = /^[^./\\][^/\\\x00-\x1f]*$/;
const NOTES_NAME = 'notes.md';
const TOC_NAME = 'TOC.md';
// AI 提的知识候选先放这里，用户确认后才写进知识库。目录自带 .gitignore，没确认的内容不会随 git 提交。
const CANDIDATES_DIR = '.cindy/.knowledge-candidates';
const CANDIDATES_FILE = `${CANDIDATES_DIR}/candidates.json`;
const CANDIDATE_KINDS = new Set(['term', 'architecture', 'correction']);
// 候选的目标文件：不带空格和括号，才能直接写进 TOC.md 的链接。
const CANDIDATE_NAME = /^[^\s./\\()<>][^\s/\\()<>\x00-\x1f]*\.md$/i;
// 看板能在页面里预览的类型；其余（docx、xlsx 等）请用户在文件管理器里打开。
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

// ---------- 项目里的文件：只经过下面几个函数读写，每一步都绑定到核对过的目录 ----------
// 做法：同步地把工作进程的当前目录（cwd）从项目根逐级切进目标所在的目录，每进一级都核对 cwd 正是预期的真实路径，
// 然后只用单级文件名打开、建目录、读目录。cwd 指向目录本身（inode）而不是路径：核对之后路径上的目录被改名、被换成软链接，
// 后面的操作仍落在核对过的那个目录里，效果等同 openat 一类按目录句柄的调用。
// 整段是同步的，中间不会插进别的 JS 改 cwd；做完切回启动时的目录。fn 必须是同步函数。
// 每次操作开始时记下项目根目录的身份（真实路径和 dev/ino），每一步都和它比对，对不上就失败，不重新解析、不回退。
// 打开时不跟随软链接（O_NOFOLLOW），不等命名管道（O_NONBLOCK）。
//
// 只在 Linux 和 macOS 上读写项目文件：两者都有 O_NOFOLLOW，chdir 进去后 getcwd 返回内核按目录本身给出的真实路径，
// 逐级核对才有意义。Linux 另外用 /proc/self/fd 核对打开的文件在哪；macOS 没有 /proc，靠打开后再核对一次 cwd
// 和名字的 dev/ino 发现同样的替换（见测试里模拟 macOS 的几条）。
// Windows 没有 O_NOFOLLOW，当前目录按路径字符串记录，做不到上面的隔离，项目文件的读、写、预览一律停用。
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const READ_FLAGS = constants.O_RDONLY | NONBLOCK | NOFOLLOW;
const WRITE_FLAGS = constants.O_WRONLY | NONBLOCK | NOFOLLOW;
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW;
const OUTSIDE_PROJECT = 'OUTSIDE_PROJECT';
const HARD_LINKED = 'HARD_LINKED';
const PLATFORM_UNSUPPORTED = 'PLATFORM_UNSUPPORTED';
const ROOT_CHANGED = 'ROOT_CHANGED';
const MAX_LINK_HOPS = 40;
const START_DIR = process.cwd();

function outsideProject(rel) {
  return Object.assign(new Error(`${OUTSIDE_PROJECT}: ${rel} points outside the project`), { code: OUTSIDE_PROJECT });
}

function rootChanged(rel) {
  return Object.assign(new Error(`${OUTSIDE_PROJECT}: the project folder changed while ${rel} was being accessed`), { code: OUTSIDE_PROJECT });
}

// 有别的硬链接时，同一份内容可能也在项目外的某个名字下：读和写都拒绝，看板里当作不存在。
function hardLinked(rel) {
  return Object.assign(new Error(`${HARD_LINKED}: ${rel} has more than one hard link`), { code: HARD_LINKED });
}

/** 读写项目文件的前提见上：只在 Linux 和 macOS 上，并且有 O_NOFOLLOW。每次调用时判断（测试会模拟别的平台）。 */
function filesSupported() {
  return (process.platform === 'linux' || process.platform === 'darwin') && Boolean(constants.O_NOFOLLOW);
}

// ---------- 信任的项目根：第一次读写某个已登记项目时记下，之后每次操作都对照 ----------
// 记录存在插件自己的本机配置目录（和公开访问的设置同一处），不进项目目录：
// { [Cindy 登记的项目目录]: { real: 真实路径, dev, ino, trustedAt } }。
// 记录只在两种时候写：这个登记目录还没有记录时（插件第一次读写这个项目，通常是看板第一次显示它），
// 和用户在完整看板里亲手点「重新信任」时（project/retrust，只有主视图能调用，没有对应的 Agent 工具）。
// 之后重新解析出来的真实路径或 dev/ino 和记录不一致就报 ROOT_CHANGED，不自动更新记录、不回退。
function stateDir() {
  if (process.env.PROJECT_BOARD_STATE_DIR) return process.env.PROJECT_BOARD_STATE_DIR; // 测试用
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || home, 'cindy-project-board');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'cindy-project-board');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'cindy-project-board');
}
const TRUST_FILE = path.join(stateDir(), 'trusted-roots.json');

/** 读信任记录；文件不存在为 {}，读不懂为 null（这时所有项目都按「对不上」处理，等用户重新信任）。 */
function readTrust() {
  let text;
  try {
    text = fsSync.readFileSync(TRUST_FILE, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  try {
    const store = JSON.parse(text);
    return store && typeof store === 'object' && !Array.isArray(store) ? store : null;
  } catch {
    return null;
  }
}

/** 写信任记录：在插件自己的配置目录里先写临时文件再改名，只许本人读写。 */
function writeTrust(store) {
  fsSync.mkdirSync(path.dirname(TRUST_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${TRUST_FILE}.${process.pid}.tmp`;
  fsSync.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
  fsSync.renameSync(tmp, TRUST_FILE);
}

const identityOf = (real, stat) => ({ real, dev: String(stat.dev), ino: String(stat.ino) });
const sameIdentity = (a, b) => a.real === b.real && a.dev === b.dev && a.ino === b.ino;

function untrusted(dir, record, current) {
  return Object.assign(new Error(`${ROOT_CHANGED}: ${dir} is no longer the folder trusted as this project; the user must re-trust it in Project Board`), {
    code: ROOT_CHANGED, trusted: record?.real ?? null, current,
  });
}

/**
 * 登记目录 dir 此刻解析出的真实路径 real 和它的 stat 是否就是信任的那个项目根；返回记录。
 * 没有记录时记下当前的身份（同步读改写，中间不会插进别的请求）；记录读不懂时不新建，按对不上处理。
 */
function trustedRoot(dir, real, stat) {
  const store = readTrust();
  const now = identityOf(real, stat);
  if (store && !Object.hasOwn(store, dir)) {
    store[dir] = { ...now, trustedAt: new Date().toISOString() };
    writeTrust(store);
    return store[dir];
  }
  const record = store?.[dir];
  if (!record || !sameIdentity(record, now)) throw untrusted(dir, record, real);
  return record;
}

/** 解析登记目录并对照信任记录；返回记录（real 是信任的真实路径）。 */
async function trustedDir(dir) {
  const real = await fs.realpath(dir);
  const stat = await fs.lstat(real);
  if (!stat.isDirectory()) throw Object.assign(new Error(`${dir} is not a folder`), { code: 'ENOTDIR' });
  return trustedRoot(dir, real, stat);
}

/** 跑 Git 用的信任真实路径；项目目录不存在时为 null（看板照常显示空项目，和以前一样）。 */
async function trustedReal(dir) {
  try {
    return (await trustedDir(dir)).real;
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

/** 用户在完整看板里点「重新信任」：把登记目录此刻的真实路径和 dev/ino 记为这个项目。 */
async function retrust({ dir }) {
  if (!filesSupported()) throw platformUnsupported();
  const real = await fs.realpath(dir);
  const stat = await fs.lstat(real);
  if (!stat.isDirectory()) throw Object.assign(new Error(`${dir} is not a folder`), { code: 'ENOTDIR' });
  const store = readTrust() ?? {};
  store[dir] = { ...identityOf(real, stat), trustedAt: new Date().toISOString() };
  writeTrust(store);
  return { trusted: real };
}

const platformUnsupported = () => Object.assign(new Error(`${PLATFORM_UNSUPPORTED}: project files are not available on ${process.platform}`), { code: PLATFORM_UNSUPPORTED });

/** 项目里的相对路径：不能为空、不能是绝对路径、不能含「..」。 */
function checkRel(rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || path.win32.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
    throw Object.assign(new Error(`invalid project path: ${rel}`), { code: 'INVALID_PATH' });
  }
}

function notRegular(rel) {
  return Object.assign(new Error(`${rel} is not a regular file`), { code: 'NOT_FILE' });
}

/**
 * 项目里 rel 预期的真实绝对路径，只用来算出该进哪个目录、核对 cwd 时和谁比，不直接拿它读写：
 * root 是本次操作记下的项目根目录真实路径；目标已存在就对目标取 realpath，还不存在就对最近一级已存在的上级目录取 realpath
 * 再接上其余部分；悬空的软链接按它指向的位置算。结果用 path.relative 判断，落在 root 外就报 OUTSIDE_PROJECT。
 * 指向项目内的软链接照常放行，返回它指向的真实路径。
 */
async function projectPath(root, rel) {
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

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

/**
 * cwd 此刻真实在 expected。Node 会缓存 process.cwd()，只在 process.chdir 时清掉；
 * 先 chdir('.')（留在同一个目录里）清掉缓存，再向系统查询这个目录现在的真实路径。
 */
function checkCwd(expected, rel) {
  process.chdir('.');
  if (process.cwd() !== expected) throw outsideProject(rel);
}

// 本次操作记下的项目根目录 {path, stat}；只在 inProject 的同步段里有值。
let bound = null;

/** 项目根目录仍在记下的真实路径上、仍是同一个目录（dev/ino 一致）：被替换、挪走或换成软链接都失败。 */
function checkRoot(rel) {
  const now = fsSync.lstatSync(bound.path, { throwIfNoEntry: false });
  if (!now?.isDirectory() || !sameFile(now, bound.stat)) throw rootChanged(rel);
}

/**
 * 进入项目里的目录，在里面同步执行 fn(name, folder)。
 * leaf 为 true（默认）时进 rel 的上一级、name 是 rel 的最后一级；为 false 时进 rel 本身、name 为 null。
 * 开始时解析项目根目录，真实路径和 dev/ino 必须和信任记录一致（见 trustedRoot），之后以它为准；用 projectPath 算出目标的真实位置（项目内的软链接照常认）；
 * 再从项目根逐级 chdir，每进一级都核对 cwd 正是预期的真实路径、项目根目录仍是记下的那个，进到最后一级也一样；
 * 读和列目录在 fn 做完后再核对一次，对不上就丢掉结果报错；写入的最后一次核对在动数据之前（见 writeProjectFile）。
 * create 为 true 时，缺的目录在已核对的当前目录里用单级名字 mkdir，建好再进去核对。
 */
async function inProject(dir, rel, { create = false, leaf = true, identity = null } = {}, fn) {
  if (!filesSupported()) throw platformUnsupported();
  checkRel(rel);
  const root = await fs.realpath(dir);
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory()) throw Object.assign(new Error(`${dir} is not a folder`), { code: 'ENOTDIR' });
  // 先对照信任记录：解析出的项目根不是用户信任的那个就失败。预览地址还要求记录仍是发地址时的那份。
  const record = trustedRoot(dir, root, rootStat);
  if (identity && !sameIdentity(record, identity)) throw untrusted(dir, record, root);
  const target = await projectPath(root, rel);
  const folder = leaf ? path.dirname(target) : target;
  const parts = path.relative(root, folder).split(path.sep).filter(Boolean);
  try {
    bound = { path: root, stat: rootStat };
    process.chdir(root);
    checkCwd(root, rel);
    if (!sameFile(fsSync.statSync('.'), rootStat)) throw rootChanged(rel);
    checkRoot(rel);
    let current = root;
    for (const part of parts) {
      if (create) {
        try {
          fsSync.mkdirSync(part);
        } catch (err) {
          if (err.code !== 'EEXIST') throw err;
        }
      }
      process.chdir(part);
      current = path.join(current, part);
      checkCwd(current, rel);
      checkRoot(rel);
    }
    const result = fn(leaf ? path.basename(target) : null, current);
    if (!create) {
      checkCwd(current, rel);
      checkRoot(rel);
    }
    return result;
  } finally {
    bound = null;
    try {
      process.chdir(START_DIR);
    } catch {
      // 启动目录没了也不影响：后面的操作都会重新从项目根切进去
    }
  }
}

/** 在已核对的目录里按单级名字打开；名字此刻是软链接（打开时不跟随，报 ELOOP）说明有人换过，按项目外处理。 */
function openName(name, flags, rel) {
  try {
    return fsSync.openSync(name, flags, 0o666);
  } catch (err) {
    throw err.code === 'ELOOP' ? outsideProject(rel) : err;
  }
}

/**
 * 打开后核对：只有一个硬链接；cwd 没被挪走；项目根目录没变；Linux 上句柄的真实位置就是 folder/name；
 * name 仍指向这个句柄打开的文件（dev/ino 一致）。
 */
function checkOpened(folder, name, fd, stat, rel) {
  if (stat.nlink !== 1) throw hardLinked(rel);
  checkCwd(folder, rel);
  checkRoot(rel);
  if (process.platform === 'linux') {
    let opened = null;
    try {
      opened = fsSync.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      // 读不到 /proc 时只靠 dev/ino 比对
    }
    if (opened !== null && opened !== path.join(folder, name)) throw outsideProject(rel);
  }
  const now = fsSync.lstatSync(name, { throwIfNoEntry: false });
  if (!now || !sameFile(now, stat)) throw outsideProject(rel);
}

/** 在已核对的目录里打开一个已有的普通文件读，返回 {fd, stat}。 */
function openForRead(folder, name, rel) {
  const fd = openName(name, READ_FLAGS, rel);
  try {
    const stat = fsSync.fstatSync(fd);
    if (!stat.isFile()) throw notRegular(rel);
    checkOpened(folder, name, fd, stat, rel);
    return { fd, stat };
  } catch (err) {
    fsSync.closeSync(fd);
    throw err;
  }
}

/** 读项目里的文件，最多 max 字节，返回 {buffer, stat}；文件或它的上级目录不存在时为 null。 */
async function readProjectFile(dir, rel, max = Infinity) {
  try {
    return await inProject(dir, rel, {}, (name, folder) => {
      const { fd, stat } = openForRead(folder, name, rel);
      try {
        if (max === Infinity) return { buffer: fsSync.readFileSync(fd), stat };
        const buffer = Buffer.alloc(Math.min(stat.size, max));
        let read = 0;
        while (read < buffer.length) {
          const n = fsSync.readSync(fd, buffer, read, buffer.length - read, read);
          if (!n) break;
          read += n;
        }
        return { buffer: buffer.subarray(0, read), stat };
      } finally {
        fsSync.closeSync(fd);
      }
    });
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** 新建的文件核对不过时：仍在同一个已核对的目录（cwd）里，名字仍指向这个文件（dev/ino 一致）才删；否则留着这个空文件。 */
function discardCreated(fd, name) {
  try {
    const stat = fsSync.fstatSync(fd);
    const now = fsSync.lstatSync(name, { throwIfNoEntry: false });
    if (now && sameFile(now, stat)) fsSync.unlinkSync(name);
  } catch {
    // 删不掉就留着：它是这次刚建的空文件，没有写进任何内容
  }
}

/**
 * 覆写项目里的文件（不存在就新建），不用临时文件和改名。
 * 已有文件：在已核对的目录里用 O_NOFOLLOW 打开，核对是普通文件、只有一个硬链接、位置和 dev/ino 都对，再在这个句柄上 ftruncate + write。
 * 新文件：用 O_CREAT|O_EXCL|O_NOFOLLOW 新建，同样核对后再写。写完不再按路径做任何操作。
 * 缺的上级目录在已核对的目录里逐级建（见 inProject）。
 */
async function writeProjectFile(dir, rel, content) {
  const data = Buffer.from(content, 'utf8');
  await inProject(dir, rel, { create: true }, (name, folder) => {
    let fd;
    let created = false;
    try {
      fd = openName(name, WRITE_FLAGS, rel);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      fd = openName(name, CREATE_FLAGS, rel);
      created = true;
    }
    try {
      const stat = fsSync.fstatSync(fd);
      if (!stat.isFile()) throw notRegular(rel);
      checkOpened(folder, name, fd, stat, rel);
      fsSync.ftruncateSync(fd, 0);
      for (let at = 0; at < data.length;) at += fsSync.writeSync(fd, data, at, data.length - at, at);
    } catch (err) {
      if (created) discardCreated(fd, name);
      throw err;
    } finally {
      fsSync.closeSync(fd);
    }
  });
}

/** 读项目里的文本文件；不存在时为 null。 */
async function readText(dir, rel) {
  const file = await readProjectFile(dir, rel);
  return file && file.buffer.toString('utf8');
}

async function readDoc(dir, rel) {
  let file;
  try {
    file = await readProjectFile(dir, rel, MAX_BYTES);
  } catch (err) {
    // 指向项目外的文档按不存在处理：快照、项目简介、搜索里都不出现项目外的内容。
    // 有多个硬链接的文件同样当作不存在。
    if (['ENOTDIR', 'EISDIR', 'NOT_FILE', OUTSIDE_PROJECT, HARD_LINKED].includes(err.code)) return null;
    throw err;
  }
  if (!file) return null;
  return { content: file.buffer.toString('utf8'), truncated: file.stat.size > MAX_BYTES, mtimeMs: file.stat.mtimeMs };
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

// 只跑只读的 git 命令；status 带 --no-optional-locks，不顺手刷新 .git/index。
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
    git(dir, ['--no-optional-locks', 'status', '--porcelain=v1']),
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

/** 总览卡片用的轻量摘要：只读待办计数与分支、未提交改动数。 */
async function summary({ dir }) {
  const real = await trustedReal(dir);
  const todos = await readDoc(dir, DOCS.todos);
  const items = todos ? parseTodos(todos.content) : [];
  return { openTodos: items.filter((t) => !t.done).length, doneTodos: items.filter((t) => t.done).length, candidates: (await readCandidates(dir)).length, git: real && await repoSummary(real) };
}

async function repoSummary(dir) {
  if ((await git(dir, ['rev-parse', '--is-inside-work-tree'])) !== 'true') return null;
  const [branch, porcelain] = await Promise.all([
    git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(dir, ['--no-optional-locks', 'status', '--porcelain=v1']),
  ]);
  return { branch, changedFiles: porcelain ? porcelain.split('\n').length : 0 };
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
 * 核对资料库里的一个文件存在。只认 project-knowledge/ 直接下面的普通文件：
 * 文件名不合法、是 notes.md、是目录或软链接都报错；project-knowledge 目录（或它的上级）指向项目外时报 OUTSIDE_PROJECT。
 */
async function knowledgeFile(dir, name) {
  if (typeof name !== 'string' || !FILE_NAME.test(name) || name === NOTES_NAME) throw new Error('name must be a file name inside project-knowledge');
  const stat = await inProject(dir, KNOWLEDGE_DIR, { leaf: false }, () => fsSync.lstatSync(name, { throwIfNoEntry: false }))
    .catch((err) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    });
  if (!stat?.isFile()) throw new Error(`${name} not found`);
  // 有多个硬链接的文件：清单里不列，按名字读或预览时明确拒绝。
  if (stat.nlink !== 1) throw hardLinked(`${KNOWLEDGE_DIR}/${name}`);
}

const firstHeading = (markdown) => markdown.split(/\r?\n/).map((line) => /^#\s+(.*\S)\s*$/.exec(line)?.[1]).find(Boolean);

/** 资料库文件清单：TOC.md 排最前，其余按文件名；Markdown 的标题取第一个一级标题。 */
async function listKnowledge(dir) {
  let entries;
  try {
    // 在已核对的资料库目录里读目录、取各文件信息，都按单级名字。
    entries = await inProject(dir, KNOWLEDGE_DIR, { leaf: false }, () => fsSync.readdirSync('.', { withFileTypes: true })
      .filter((e) => e.isFile() && FILE_NAME.test(e.name) && e.name !== NOTES_NAME)
      .map((e) => [e.name, fsSync.lstatSync(e.name, { throwIfNoEntry: false })])
      .filter(([, stat]) => stat?.isFile() && stat.nlink === 1));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === OUTSIDE_PROJECT) return [];
    throw err;
  }
  entries.sort(([a], [b]) => (a === 'TOC.md' ? -1 : b === 'TOC.md' ? 1 : a.localeCompare(b)));
  return Promise.all(entries.map(async ([name, stat]) => {
    const [kind] = typeOf(name);
    const doc = kind === 'md' ? await readDoc(dir, `${KNOWLEDGE_DIR}/${name}`) : null;
    const title = doc && firstHeading(doc.content);
    return { name, kind, title: title ?? null, size: stat.size, mtimeMs: stat.mtimeMs };
  }));
}

/** 读一篇 Markdown 文档给看板查看。 */
async function readKnowledge({ dir, name }) {
  if (typeOf(String(name))[0] !== 'md') throw new Error('only Markdown files can be read as text');
  await knowledgeFile(dir, name);
  return readDoc(dir, `${KNOWLEDGE_DIR}/${name}`);
}

// ---------- 停用的功能 ----------
// 0.11.3 起停用上传、删除资料库文件、用系统应用打开：这几项要按路径改名、删除，或把路径交给别的程序打开，
// 没法绑定到核对过的目录，改为请用户在文件管理器里操作。旧版页面或别的调用方发来时明确拒绝。
const FEATURE_DISABLED = 'FEATURE_DISABLED';
const disabled = (what) => async () => {
  throw Object.assign(new Error(`${FEATURE_DISABLED}: ${what} is disabled; use the file manager instead`), { code: FEATURE_DISABLED });
};

// ---------- 预览：本机地址给看板页面里的预览框用 ----------
const LINK_TTL_MS = 30 * 60 * 1000;
const links = new Map(); // 随机令牌 → { dir, identity, type, name, expires }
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
  // 每次取文件都在已核对的资料库目录里按名字重新打开，发出地址之后目录被换成指向项目外的软链接也读不到。
  // 打开之后只从这个句柄读。
  let fd;
  try {
    const rel = `${KNOWLEDGE_DIR}/${link.name}`;
    if (!FILE_NAME.test(link.name) || link.name === NOTES_NAME) throw new Error('invalid name');
    ({ fd } = await inProject(link.dir, KNOWLEDGE_DIR, { leaf: false, identity: link.identity }, (_, folder) => openForRead(folder, link.name, rel)));
  } catch {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    fsSync.closeSync(fd);
    res.end();
  } else {
    fsSync.createReadStream('', { fd }).on('error', () => res.destroy()).pipe(res);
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
  // 地址绑定发出时信任的项目根；之后重新信任到别处，旧地址也取不到文件。
  const { real, dev, ino } = await trustedDir(dir);
  links.set(token, { dir, identity: { real, dev, ino }, type, name, expires: now + LINK_TTL_MS });
  return { url: `http://127.0.0.1:${server.address().port}/${token}/${kind === 'image' ? 'view' : encodeURIComponent(name)}`, kind };
}

async function snapshot({ dir }) {
  // git 在信任的真实路径里跑；项目根对不上时整份快照换成 rootChanged（见 boardRead）。
  const real = await trustedReal(dir);
  const entries = await Promise.all(Object.entries(DOCS).map(async ([id, rel]) => [id, await readDoc(dir, rel)]));
  const docs = Object.fromEntries(entries);
  return {
    docs,
    paths: { ...DOCS, knowledge: KNOWLEDGE_DIR },
    todos: docs.todos ? parseTodos(docs.todos.content) : [],
    notes: docs.notes ? parseNotes(docs.notes.content) : [],
    knowledge: await listKnowledge(dir),
    candidates: await readCandidates(dir),
    git: real && await gitStatus(real),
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
  await writeProjectFile(dir, DOCS.todos, content);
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
  await writeProjectFile(dir, DOCS.todos, next);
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
  await writeProjectFile(dir, DOCS[id], content);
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
  await writeProjectFile(dir, DOCS.notes, appendLines((await readText(dir, DOCS.notes)) ?? '', [`## ${id}`, '', ...body.split('\n')]));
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
  await writeProjectFile(dir, DOCS.notes, lines.join(''));
  return { ok: true };
}

// ---------- 知识候选 ----------
async function readCandidates(dir) {
  try {
    const list = JSON.parse((await readText(dir, CANDIDATES_FILE)) || '[]');
    return Array.isArray(list) ? list : [];
  } catch (err) {
    // 候选只是待确认的草稿，损坏了不该挡住整个看板；下一次提交会重写。指向项目外时不读，写的时候会报 OUTSIDE_PROJECT。
    if (err instanceof SyntaxError || [OUTSIDE_PROJECT, HARD_LINKED, 'ENOENT'].includes(err.code)) return [];
    throw err;
  }
}

const writeCandidates = (dir, list) => writeProjectFile(dir, CANDIDATES_FILE, JSON.stringify(list, null, 2) + '\n');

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
  const stat = await inProject(dir, KNOWLEDGE_DIR, { leaf: false }, () => fsSync.lstatSync(name, { throwIfNoEntry: false }))
    .catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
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
  await writeProjectFile(dir, `${CANDIDATES_DIR}/.gitignore`, '*\n');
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
  await writeProjectFile(dir, file, `${prefix}- [${name}](${name})${title ? ` - ${title}` : ''}${eol}`);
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
  await writeProjectFile(dir, file, next);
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
    await writeProjectFile(dir, DOCS.agents, appendLines(agents, ENTRY[lang] ?? ENTRY.en));
    agentsResult = agents === '' ? 'created' : 'added';
  }
  // 先写 AGENTS.md 再读 CLAUDE.md：两者是同一个文件（软链接）时，这里已能读到入口，不会重复写。
  const claude = (await readText(dir, DOCS.claude)) ?? '';
  let claudeResult = 'exists';
  if (!importsAgents(claude) && !hasEntry(claude)) {
    await writeProjectFile(dir, DOCS.claude, appendLines(claude, ['@AGENTS.md']));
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

// 汇总类的读取（快照、摘要、简介、@ 引用、本项目页）遇到下面两种情况不整个报错，项目文件部分为空，任务、端口和公开访问照常显示：
// - 不能读写项目文件的平台（见 filesSupported）：带 filesDisabled，Git 照常；
// - 项目根和信任记录对不上：带 rootChanged {trusted, current}，也不跑 Git（不在对不上的目录里读任何东西）。
// 单项的读、写、预览、导出、搜索直接报 PLATFORM_UNSUPPORTED / ROOT_CHANGED。
const filesDisabled = PLATFORM_UNSUPPORTED;
const NO_FILES = {
  snapshot: async (git) => ({
    docs: Object.fromEntries(Object.keys(DOCS).map((id) => [id, null])),
    paths: { ...DOCS, knowledge: KNOWLEDGE_DIR },
    todos: [], notes: [], knowledge: [], candidates: [],
    git: await git(gitStatus),
  }),
  summary: async (git) => ({ openTodos: 0, doneTodos: 0, candidates: 0, git: await git(repoSummary) }),
  brief: async () => ({ intro: null }),
  references: async () => ({ knowledge: [], notes: false, todos: [] }),
  panel: async () => ({ todos: [], doneCount: 0, knowledge: [], notes: [], noteCount: 0, candidates: 0 }),
};
/**
 * 会请 AI 改项目文件的入口（派任务、提取知识等）先问这里：这个平台能不能读写项目文件；
 * 带 dir 时再看项目根是否仍是信任的那个（rootChanged），对不上就不该请 AI 去改那个位置。
 */
async function filesStatus({ dir }) {
  if (!filesSupported()) return { filesDisabled, rootChanged: null };
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return { filesDisabled: null, rootChanged: null };
  try {
    await trustedDir(dir);
  } catch (err) {
    if (err.code === ROOT_CHANGED) return { filesDisabled: null, rootChanged: { trusted: err.trusted, current: err.current } };
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
  }
  return { filesDisabled: null, rootChanged: null };
}

const boardRead = (name, fn) => async (params) => {
  if (!filesSupported()) return { ...(await NO_FILES[name]((run) => run(params.dir))), filesDisabled };
  try {
    return await fn(params);
  } catch (err) {
    if (err.code !== ROOT_CHANGED) throw err;
    return { ...(await NO_FILES[name](async () => null)), rootChanged: { trusted: err.trusted, current: err.current } };
  }
};

const METHODS = {
  'project/snapshot': boardRead('snapshot', snapshot),
  'project/references': boardRead('references', references),
  'workdir/git-root': gitRoot,
  'project/panel': boardRead('panel', panel),
  'project/summary': boardRead('summary', summary),
  'project/brief': boardRead('brief', brief),
  'project/search': search,
  'project/read-knowledge': readKnowledge,
  'project/update-todo': serialized(updateTodo),
  'project/add-todo': serialized(addTodo),
  'project/add-note': serialized(addNote),
  'project/remove-note': serialized(removeNote),
  'project/write-doc': serialized(writeDoc),
  'project/remove-file': disabled('deleting knowledge files'),
  'project/upload-begin': disabled('uploading files'),
  'project/upload-chunk': disabled('uploading files'),
  'project/upload-finish': disabled('uploading files'),
  'project/upload-abort': disabled('uploading files'),
  'project/file-url': fileUrl,
  'project/open-file': disabled('opening files in another app'),
  'project/export': exportProject,
  'project/add-entry': serialized(addEntry),
  'project/propose-knowledge': serialized(proposeKnowledge),
  'project/accept-candidate': serialized(acceptCandidate),
  'project/reject-candidate': serialized(rejectCandidate),
  'project/retrust': serialized(retrust),
  // 不带项目：主视图和 Agent 入口据此决定是否停用会请 AI 改项目文件的操作。
  'files/status': filesStatus,
};
const NO_DIR = new Set(['files/status']);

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
    if (!NO_DIR.has(request.method) && (typeof dir !== 'string' || !path.isAbsolute(dir))) {
      reply({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'dir must be an absolute path' } });
      return;
    }
    try {
      reply({ jsonrpc: '2.0', id: request.id, result: await method(request.params ?? {}) });
    } catch (err) {
      reply({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: err.message } });
    }
  });
}
