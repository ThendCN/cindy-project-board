'use strict';
// 项目看板 Node 工作进程：读项目资料与 Git 状态，按用户操作改写 .cindy/project.md、.cindy/todos.md 与收集的资料。
// 项目目录由 main.js 校验（必须是 Cindy 已登记的项目）后传入。
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { execFile, spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');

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
// AI 提的待办整理建议，同样只等用户确认、不随 git 提交。
const SUGGEST_DIR = '.cindy/.todo-suggestions';
const SUGGEST_FILE = `${SUGGEST_DIR}/suggestions.json`;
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
const MAX_BYTES = 100 * 1024; // 整篇拿去显示的文档最多读这么多，超出的部分页面会提示
const MAX_FILE = 20 * 1024 * 1024; // 待办和资料要逐条解析，整份读；只防误放的超大文件
const MAX_REPLY = 1000 * 1024; // 宿主一条回包最多 1 MiB，超了会断开整个工作进程
const BRIEF_CHARS = 240;
const MAX_DUE = 50; // 总览摘要里每个项目最多带回的有截止日期的待办
const TODO_LINE = /^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*\S)\s*$/;
const HEADING = /^#{1,6}\s+(.*\S)\s*$/;
// 待办行尾的标记，沿用 Obsidian Tasks 的写法：📅 截止日期、🔁 重复周期、⏫/🔼/🔽 重要程度（🔺 和 ⏬ 也认作高和低）、✅ 完成日期。
// 只有这几种由看板读写，其余文字（包括别的 Obsidian 标记）原样保留。
const DUE_MARK = /\s*📅\s*(\d{4}-\d{2}-\d{2})/u;
const DONE_MARK = /\s*✅\s*(\d{4}-\d{2}-\d{2})/u;
const REPEAT_MARK = /\s*🔁\s*([^\n📅✅🔺⏫🔼🔽⏬🔁]+?)(?=\s*(?:📅|✅|🔺|⏫|🔼|🔽|⏬|🔁|$))/u;
const PRIORITY_MARK = /\s*(🔺|⏫|🔼|🔽|⏬)\uFE0F?/u;
// 在等别人：⏸ 等张三（2026-12-20 起）。写在行尾那几个标记前面，Obsidian Tasks 照样认得后面的标记。没写日期的不认。
const WAIT_MARK = /\s*⏸\uFE0F?\s*(?:等待?|waiting for\s)?\s*([^\n⏸📅✅🔺⏫🔼🔽⏬🔁]{1,60}?)\s*[（(]?\s*(?:since\s+)?(\d{4}-\d{2}-\d{2})(?:\s*起)?(?:\s*[）)])?/u;
const PRIORITY_OF = { '🔺': 'high', '⏫': 'high', '🔼': 'medium', '🔽': 'low', '⏬': 'low' };
const PRIORITY_SIGN = { high: '⏫', medium: '🔼', low: '🔽' };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAYS = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
  wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5, sat: 6, saturday: 6,
};
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// 子待办：比上一条待办多缩进。制表符按 2 个空格算；新写的子项用 2 个空格。
const SUB_INDENT = '  ';
// 每条资料的标题：时间加随机后缀，后缀让同一分钟内的两条也能分开撤销。
const NOTE_HEADING = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} #[0-9a-f]{6}$/;

function reply(message) {
  let line = JSON.stringify(message);
  if (Buffer.byteLength(line) > 1024 * 1024 - 1024) line = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'TOO_LARGE' } });
  process.stdout.write(`${line}\n`);
}

// ---------- 项目里的路径：先换成真实路径，确认仍在项目目录里，再读写 ----------
const OUTSIDE_PROJECT = 'OUTSIDE_PROJECT';
const MAX_LINK_HOPS = 40;

function outsideProject(rel) {
  return Object.assign(new Error(`${OUTSIDE_PROJECT}: ${rel} points outside the project`), { code: OUTSIDE_PROJECT });
}

/**
 * root 下 rel 的真实绝对路径。所有按路径读写项目文件的地方都先经过这里：
 * root 取 realpath；目标已存在就对目标取 realpath，还不存在就对最近一级已存在的上级目录取 realpath 再接上其余部分；
 * 悬空的软链接按它指向的位置算。结果用 path.relative 判断，落在 root 外就报 OUTSIDE_PROJECT。
 * 指向 root 内的软链接照常放行，返回它指向的真实路径。
 */
async function projectPath(root, rel) {
  const base = await fs.realpath(root);
  let target = path.resolve(base, rel);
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
  const relative = path.relative(base, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw outsideProject(rel);
  return target;
}

/**
 * 独占新建一个文件（临时文件用）：名字上已有文件或软链接时报 EEXIST，不会写到链接指向的地方。
 * 先用 lstat 看一眼，是因为 Windows 上 wx 遇到悬空的软链接不报错，会在它指向的位置新建文件；lstat 连悬空的链接也能看到。
 */
async function createExclusive(file, content, options = {}) {
  if (await fs.lstat(file).then(() => true, () => false)) throw Object.assign(new Error(`EEXIST: ${path.basename(file)} already exists`), { code: 'EEXIST' });
  await fs.writeFile(file, content, { ...options, flag: 'wx' });
}

/** 超过 max 时只读开头，并切在最后一个换行处，不留半行。 */
async function readDoc(dir, rel, max = MAX_BYTES) {
  try {
    const file = await projectPath(dir, rel);
    const stat = await fs.stat(file);
    if (!stat.isFile()) return null;
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, max));
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      const truncated = stat.size > max;
      const end = truncated ? buffer.lastIndexOf(0x0a, size - 1) + 1 || size : size;
      return { content: buffer.toString('utf8', 0, end), truncated, mtimeMs: stat.mtimeMs };
    } finally {
      await handle.close();
    }
  } catch (err) {
    // 指向项目外的文档按不存在处理：快照、项目简介、搜索里都不出现项目外的内容。
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === OUTSIDE_PROJECT) return null;
    throw err;
  }
}

/** 整份读：要解析、统计、搜索或导出的内容都用它，不能只看开头。 */
const readWhole = (dir, rel) => readDoc(dir, rel, MAX_FILE);

const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value) ?? '');

/** 按顺序留下总大小不超过 budget 的条目。hidden 是没放进来的条数，页面和 AI 工具据此说明没给全。 */
function fitBytes(list, budget) {
  let bytes = 0;
  const items = [];
  for (const item of list) {
    bytes += jsonBytes(item) + 1;
    if (bytes > budget) break;
    items.push(item);
  }
  return { items, hidden: list.length - items.length };
}

/** 同上，给整份待办用：先保未完成的，仍按原来的先后排；上级没放进来的子待办当成顶层。 */
function fitTodos(todos, budget) {
  const { items, hidden } = fitBytes([...todos.filter((t) => !t.done), ...todos.filter((t) => t.done)], budget);
  if (!hidden) return { todos, hidden };
  const kept = new Set(items.map((t) => t.line));
  return { todos: items.sort((a, b) => a.line - b.line).map((t) => (t.parent !== null && !kept.has(t.parent) ? { ...t, parent: null } : t)), hidden };
}

/** 文件开头的一级标题是文档标题，不是分组。 */
function isDocTitle(lines, index) {
  return /^#\s/.test(lines[index]) && lines.slice(0, index).every((line) => !line.trim());
}

const indentOf = (prefix) => /^\s*/.exec(prefix)[0].replace(/\t/g, '  ').length;
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** 解析 Obsidian Tasks 风格的重复规则；不认识的返回 null。 */
function parseRepeatRule(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.replace(/\s+/g, ' ').trim();
  if (!text || text.length > 80) return null;
  let whenDone = false;
  if (/\s+when\s+done$/i.test(text)) {
    whenDone = true;
    text = text.replace(/\s+when\s+done$/i, '').trim();
  }
  const suffix = whenDone ? ' when done' : '';
  let m;
  if (/^every\s+day$/i.test(text)) return { kind: 'day', interval: 1, whenDone, normalized: `every day${suffix}` };
  if ((m = /^every\s+(\d+)\s+days?$/i.exec(text))) {
    const interval = Number(m[1]);
    if (interval < 1 || interval > 3650) return null;
    return { kind: 'day', interval, whenDone, normalized: `${interval === 1 ? 'every day' : `every ${interval} days`}${suffix}` };
  }
  if (/^every\s+weekday$/i.test(text)) return { kind: 'weekday', interval: 1, whenDone, normalized: `every weekday${suffix}` };
  if (/^every\s+week$/i.test(text)) return { kind: 'week', interval: 1, whenDone, normalized: `every week${suffix}` };
  if ((m = /^every\s+(\d+)\s+weeks?$/i.exec(text))) {
    const interval = Number(m[1]);
    if (interval < 1 || interval > 520) return null;
    return { kind: 'week', interval, whenDone, normalized: `${interval === 1 ? 'every week' : `every ${interval} weeks`}${suffix}` };
  }
  if ((m = /^every\s+(?:(\d+)\s+weeks?\s+on\s+|week\s+on\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues|tue|wed|thurs|thur|thu|fri|sat)$/i.exec(text))) {
    const interval = m[1] ? Number(m[1]) : 1;
    if (interval < 1 || interval > 520) return null;
    const weekday = WEEKDAYS[m[2].toLowerCase()];
    const dayName = WEEKDAY_NAMES[weekday];
    const head = interval === 1 ? `every week on ${dayName}` : `every ${interval} weeks on ${dayName}`;
    return { kind: 'week_on', interval, weekday, whenDone, normalized: `${head}${suffix}` };
  }
  if (/^every\s+month$/i.test(text)) return { kind: 'month', interval: 1, whenDone, normalized: `every month${suffix}` };
  if ((m = /^every\s+(\d+)\s+months?$/i.exec(text))) {
    const interval = Number(m[1]);
    if (interval < 1 || interval > 120) return null;
    return { kind: 'month', interval, whenDone, normalized: `${interval === 1 ? 'every month' : `every ${interval} months`}${suffix}` };
  }
  if (/^every\s+year$/i.test(text)) return { kind: 'year', interval: 1, whenDone, normalized: `every year${suffix}` };
  if ((m = /^every\s+(\d+)\s+years?$/i.exec(text))) {
    const interval = Number(m[1]);
    if (interval < 1 || interval > 50) return null;
    return { kind: 'year', interval, whenDone, normalized: `${interval === 1 ? 'every year' : `every ${interval} years`}${suffix}` };
  }
  return null;
}

function parseYmd(day) {
  if (typeof day !== 'string' || !DATE.test(day)) return null;
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return { y, m, d, ms: dt.getTime(), dow: dt.getUTCDay() };
}

function fmtUtc(ms) {
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function addDaysYmd(day, days) {
  return fmtUtc(parseYmd(day).ms + days * 86400000);
}

function addMonthsClamped(y, m, d, months) {
  const total = (y * 12 + (m - 1)) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12 + 12) % 12; // 0-based
  const lastDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return fmtUtc(Date.UTC(ny, nm, Math.min(d, lastDay)));
}

/**
 * 计算重复待办的下一期截止日期（方案 1A）：
 * - 带 when done 或原待办没有 📅：从今天往后推 1 个周期；
 * - 有 📅 且未写 when done：从原 📅 按周期递进，若已过期则顺延到严格晚于今天的最近一期（避免连续补勾）。
 */
function nextRepeatDate(ruleStr, currentDue, today = localDate()) {
  const parsed = parseRepeatRule(ruleStr);
  if (!parsed) return null;
  const todayObj = parseYmd(today);
  if (!todayObj) return null;
  const dueObj = !parsed.whenDone && currentDue ? parseYmd(currentDue) : null;
  const anchor = dueObj ? currentDue : today;
  const anchorObj = dueObj || todayObj;

  if (parsed.kind === 'day' || parsed.kind === 'week') {
    const stepDays = parsed.kind === 'day' ? parsed.interval : parsed.interval * 7;
    if (!dueObj) return addDaysYmd(today, stepDays);
    const diffDays = Math.floor((todayObj.ms - dueObj.ms) / 86400000);
    const steps = diffDays >= 0 ? Math.floor(diffDays / stepDays) + 1 : 1;
    return addDaysYmd(currentDue, steps * stepDays);
  }
  if (parsed.kind === 'weekday') {
    let cur = anchor;
    // 至少推 1 个工作日；如果原到期日已过期，直接从今天推到下一个工作日。
    if (dueObj && dueObj.ms <= todayObj.ms) cur = today;
    let next = addDaysYmd(cur, 1);
    while ([0, 6].includes(parseYmd(next).dow)) next = addDaysYmd(next, 1);
    return next;
  }
  if (parsed.kind === 'week_on') {
    const stepDays = parsed.interval * 7;
    const baseDow = anchorObj.dow;
    let delta = (parsed.weekday - baseDow + 7) % 7;
    if (delta === 0) delta = stepDays;
    else if (parsed.interval > 1) delta += (parsed.interval - 1) * 7;
    let next = addDaysYmd(anchor, delta);
    if (dueObj) {
      const nextMs = parseYmd(next).ms;
      if (nextMs <= todayObj.ms) {
        const diffDays = Math.floor((todayObj.ms - nextMs) / 86400000);
        const extra = Math.floor(diffDays / stepDays) + 1;
        next = addDaysYmd(next, extra * stepDays);
      }
    }
    return next;
  }
  if (parsed.kind === 'month' || parsed.kind === 'year') {
    const stepMonths = parsed.kind === 'month' ? parsed.interval : parsed.interval * 12;
    if (!dueObj) return addMonthsClamped(todayObj.y, todayObj.m, todayObj.d, stepMonths);
    let k = 1;
    let next = addMonthsClamped(dueObj.y, dueObj.m, dueObj.d, k * stepMonths);
    while (next <= today && k < 2400) {
      k += 1;
      next = addMonthsClamped(dueObj.y, dueObj.m, dueObj.d, k * stepMonths);
    }
    return next;
  }
  return null;
}

/** 从待办文字里拆出看板认识的标记；title 是去掉这些标记后的文字。waiting、short 只在有的时候才带。 */
function todoMarks(text) {
  const due = DUE_MARK.exec(text)?.[1] ?? null;
  const doneDate = DONE_MARK.exec(text)?.[1] ?? null;
  const repeat = REPEAT_MARK.exec(text)?.[1]?.trim() ?? null;
  const sign = PRIORITY_MARK.exec(text)?.[1];
  const wait = WAIT_MARK.exec(text);
  const title = text.replace(WAIT_MARK, '').replace(DUE_MARK, '').replace(DONE_MARK, '').replace(REPEAT_MARK, '').replace(PRIORITY_MARK, '').replace(/\s+/g, ' ').trim();
  return {
    title: title || text, due, doneDate, repeat, priority: sign ? PRIORITY_OF[sign] : null,
    ...(wait && parseYmd(wait[2]) ? { waiting: { who: wait[1].trim(), since: wait[2] } } : {}),
    ...headline(title || text),
  };
}

// ---------- 长待办的短标题：只用来显示，不改原文 ----------
const SHORT_WIDTH = 40; // 短标题最多约 40 个汉字宽（西文字母算半个）
const WHOLE_WIDTH = 48; // 去掉来源后不超过这个宽度就整条显示
const charWidth = (ch) => (/[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/.test(ch) ? 1 : 0.5);
const widthOf = (text) => [...text].reduce((n, ch) => n + charWidth(ch), 0);
// 开头的「来自微信·会话·人·01-05 08:30（#901）：」
const LEAD_SOURCE = /^(?:来自|來自|From )\s*[^·:：]{1,20}\s*·.{1,80}?\d{1,2}:\d{2}(?:\s*[–—~-]\s*\d{1,2}:\d{2})?(?:\s*[（(][^（）()]{0,60}[）)])?\s*[：:]\s*/u;
const LEAD_SOURCE_NO_TIME = /^(?:来自|來自|From )\s*[^·:：]{1,20}\s*·[^：:]{1,80}[：:]\s*/u;
// 夹在中间的「（来自微信·…）」和末尾带日期的「（收工回写 11-17）」
const INNER_SOURCE = /\s*[（(](?:来自|來自|From )[^（）()]{2,120}[）)]\s*([：:])?/u;
const TAIL_SOURCE = /\s*[（(][^（）()]{1,20}\s\d{1,2}-\d{1,2}(?:\s\d{1,2}:\d{2})?[）)]\s*$/u;

/** 截到最多 SHORT_WIDTH 宽：优先断在不在括号、引号里的标点处，断得太短就直接截。 */
function clip(text) {
  if (widthOf(text) <= SHORT_WIDTH) return text;
  let width = 0;
  let depth = 0;
  let cut = 0;
  let end = 0;
  for (const ch of text) {
    if (depth === 0 && /[，、,：:；;—]/u.test(ch) && width >= SHORT_WIDTH * 0.6) cut = end;
    if (/[（(「『【《“]/u.test(ch)) depth += 1;
    else if (/[）)」』】》”]/u.test(ch)) depth = Math.max(0, depth - 1);
    width += charWidth(ch);
    if (width > SHORT_WIDTH) break;
    end += ch.length;
  }
  return `${text.slice(0, cut || end).trimEnd()}…`;
}

/** 列表里显示的短标题：去掉来源，取第一句。本来就短、也没写来源的返回空对象，照原样显示。 */
function headline(title) {
  if (widthOf(title) <= WHOLE_WIDTH && !/来自|來自|From |[）)]\s*$/u.test(title)) return {};
  let rest = title;
  let head = null;
  const lead = LEAD_SOURCE.exec(rest) ?? LEAD_SOURCE_NO_TIME.exec(rest);
  const inner = lead ? null : INNER_SOURCE.exec(rest);
  const tail = lead || inner ? null : TAIL_SOURCE.exec(rest);
  if (lead) rest = rest.slice(lead[0].length);
  else if (inner) {
    const before = rest.slice(0, inner.index);
    if (inner[1] && widthOf(before) >= 4) head = before; // 「做什么（来自…）：细节」：冒号前面就是标题
    rest = before + (inner[1] ?? '') + rest.slice(inner.index + inner[0].length);
  } else if (tail) rest = rest.slice(0, tail.index);
  rest = rest.trim();
  if (!rest) return {};
  if (head === null && widthOf(rest) <= WHOLE_WIDTH) head = rest;
  if (head === null) {
    // 第一句；太短（不到 6 个字宽）就接上下一句。
    head = rest;
    for (const m of rest.matchAll(/[。！？!?；;](?=.)|\.(?=\s)/gu)) {
      if (widthOf(rest.slice(0, m.index)) >= 6) { head = rest.slice(0, m.index); break; }
    }
    // 还是长就先去掉括号里的补充说明，再截断。
    if (widthOf(head) > SHORT_WIDTH) head = head.replace(/\s*[（(][^（）()]*[）)]/gu, '') || head;
  }
  const open = (head.match(/「/g) ?? []).length - (head.match(/」/g) ?? []).length;
  if (head.startsWith('「') && open > 0) head = head.slice(1);
  const short = clip(head.replace(/[。；;，,\s]+$/u, '').trim());
  return short && short !== title ? { short } : {};
}

/** 按给定的截止日期、重复周期、重要程度、完成日期和等待重写标记，其余文字不动。值为 undefined 的保持原样。 */
function withMarks(text, { due, repeat, priority, doneDate, waiting }) {
  let rest = text;
  if (due !== undefined) rest = rest.replace(DUE_MARK, '');
  if (repeat !== undefined) rest = rest.replace(REPEAT_MARK, '');
  if (priority !== undefined) rest = rest.replace(PRIORITY_MARK, '');
  if (doneDate !== undefined) rest = rest.replace(DONE_MARK, '');
  if (waiting !== undefined) rest = rest.replace(WAIT_MARK, '');
  rest = rest.trim();
  if (waiting) {
    const at = [DUE_MARK, REPEAT_MARK, PRIORITY_MARK, DONE_MARK].map((re) => re.exec(rest)?.index ?? rest.length).reduce((a, b) => Math.min(a, b));
    const mark = waiting.zh ? `⏸ 等${waiting.who}（${waiting.since} 起）` : `⏸ waiting for ${waiting.who} (since ${waiting.since})`;
    rest = [rest.slice(0, at).trimEnd(), mark, rest.slice(at).trimStart()].filter(Boolean).join(' ');
  }
  const add = [];
  if (due !== undefined && due) add.push(`📅 ${due}`);
  if (repeat !== undefined && repeat) add.push(`🔁 ${repeat}`);
  if (priority !== undefined && priority) add.push(PRIORITY_SIGN[priority]);
  if (doneDate !== undefined && doneDate) add.push(`✅ ${doneDate}`);
  return [rest, ...add].join(' ');
}

/**
 * 勾选清单条目带行号；行号用于勾选时定位，改写前会重新核对。
 * parent 是上一条缩进更少的待办的行号（子待办）；分组标题和非待办的文字行会切断层级，空行不切断。
 */
function parseTodos(markdown) {
  const items = [];
  let group = '';
  let stack = []; // 当前层级链上的待办 { indent, line }
  markdown.split(/\r?\n/).forEach((line, index, lines) => {
    const heading = HEADING.exec(line);
    if (heading) {
      group = isDocTitle(lines, index) ? '' : heading[1];
      stack = [];
      return;
    }
    const todo = TODO_LINE.exec(line);
    if (!todo) {
      if (line.trim()) stack = [];
      return;
    }
    const indent = indentOf(todo[1]);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack.length ? stack[stack.length - 1].line : null;
    stack.push({ indent, line: index });
    items.push({ line: index, text: todo[4], done: todo[2] !== ' ', group, indent, parent, ...todoMarks(todo[4]) });
  });
  return items;
}

/** 某条待办和它下面所有子待办所占的行（含中间的空行，不含末尾空行）：[开始, 结束)。 */
function subtreeEnd(lines, start) {
  const base = indentOf(TODO_LINE.exec(lines[start])[1]);
  let end = start + 1;
  for (let i = start + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const todo = TODO_LINE.exec(lines[i]);
    if (!todo || indentOf(todo[1]) <= base) break;
    end = i + 1;
  }
  return end;
}

function git(dir, args, maxBuffer = 1024 * 1024) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: dir, timeout: 5000, maxBuffer, windowsHide: true },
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

// 和宿主一样写进 .git/info/exclude，不改项目的 .gitignore。写不进去（包括它在仓库目录外，比如项目本身是 worktree）只影响 git status 干不干净，不算失败。
async function excludeWorktreesDir(root) {
  if ((await git(root, ['check-ignore', '-q', `${WORKTREES_DIR}/`])) !== null) return;
  const file = await projectPath(root, await git(root, ['rev-parse', '--git-path', 'info/exclude']));
  await fs.mkdir(path.dirname(file), { recursive: true });
  const content = await readOrEmpty(file);
  await fs.appendFile(file, `${content && !content.endsWith('\n') ? '\n' : ''}/${WORKTREES_DIR}/\n`);
}

/** 给从待办开始的任务建独立 worktree，同时运行的任务互不踩文件。不是 git 仓库或还没有提交时返回 null。 */
async function createWorktree({ dir }) {
  const root = await git(dir, ['rev-parse', '--show-toplevel']);
  if (!root || (await git(dir, ['rev-parse', '--verify', '-q', 'HEAD'])) === null) return null;
  const prefix = await git(dir, ['rev-parse', '--show-prefix']);
  await excludeWorktreesDir(root).catch(() => {});
  const name = `todo-${randomBytes(4).toString('hex')}`;
  const branch = `cindy/${name}`;
  const worktree = await projectPath(root, path.join(WORKTREES_DIR, name));
  await gitOrThrow(root, ['worktree', 'add', '-q', '-b', branch, worktree, 'HEAD']);
  return { name, branch, path: path.resolve(worktree, prefix) };
}

/** 任务没发出去时撤掉刚建的 worktree。不加 --force、用 -d：里面有改动或分支有新提交时 git 会拒绝，不丢东西。 */
async function removeWorktree({ dir, name }) {
  if (!WORKTREE_NAME.test(name)) throw new Error('invalid worktree name');
  const root = await git(dir, ['rev-parse', '--show-toplevel']);
  if (!root) throw new Error('not a git repository');
  await gitOrThrow(root, ['worktree', 'remove', await projectPath(root, path.join(WORKTREES_DIR, name))]);
  await gitOrThrow(root, ['branch', '-d', `cindy/${name}`]);
  return { ok: true };
}

/** 各个列表里一条未完成待办要用到的字段。 */
const openFields = ({ line, text, group, title, short, due, priority, repeat, waiting }) => ({
  line, text, group, title, due, priority, repeat, ...(short ? { short } : {}), ...(waiting ? { waiting } : {}),
});

/** 总览卡片用的轻量摘要：只读待办计数与分支、未提交改动数。 */
async function summary({ dir }) {
  const todos = await readWhole(dir, DOCS.todos);
  const items = todos ? parseTodos(todos.content) : [];
  let repo = null;
  if ((await git(dir, ['rev-parse', '--is-inside-work-tree'])) === 'true') {
    const [branch, porcelain] = await Promise.all([
      git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
      git(dir, ['status', '--porcelain=v1']),
    ]);
    repo = { branch, changedFiles: porcelain ? porcelain.split('\n').length : 0 };
  }
  const suggestions = (await readSuggestions(dir)).length;
  const ruleStatus = await rulesStatus(dir);
  const rules = { verify: ruleStatus.verify.state, security: ruleStatus.security.state, drafts: (await readRuleDrafts(dir)).length };
  // 总览「到期」卡用：未完成且有截止日期的待办（今天到期、过期由页面按本机日期判断）。
  const due = items.filter((t) => !t.done && t.due).slice(0, MAX_DUE).map((t) => { const { group, ...rest } = openFields(t); return rest; });
  return { openTodos: items.filter((t) => !t.done).length, doneTodos: items.filter((t) => t.done).length, due, candidates: (await readCandidates(dir)).length, ...(suggestions ? { suggestions } : {}), rules, git: repo };
}

// ---------- 项目体检：只读，只给事实，提示规则在页面里 ----------
/** 127.0.0.1 上这个端口有没有程序在监听（连得上就算）。 */
function listening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(400, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const WORKTREE_GRACE = 24 * 3600 * 1000;

const mtimeOf = async (dir, rel) => {
  try {
    return (await fs.stat(await projectPath(dir, rel))).mtimeMs;
  } catch {
    return null;
  }
};

/**
 * 体检用的事实：最近一次提交时间（当前分支和所有分支）、未提交改动数、待办和资料文件的修改时间、
 * .cindy-worktrees/ 下可以清理的 worktree（建了超过一天、分支已合入主工作区所在的分支且没有改动，或目录已经不在），以及登记的端口有没有在监听。
 * 只跑只读的 git 命令，不删任何东西。
 */
async function health({ dir, ports }) {
  const portList = Array.isArray(ports) ? ports.filter((p) => Number.isInteger(p?.port) && p.port > 0 && p.port < 65536).slice(0, 20) : [];
  const [todosMtime, notesMtime, portStates] = await Promise.all([
    mtimeOf(dir, DOCS.todos), mtimeOf(dir, DOCS.notes),
    Promise.all(portList.map(async (p) => ({ name: String(p.name || ''), port: p.port, listening: await listening(p.port) }))),
  ]);
  const out = { git: null, todosMtime, notesMtime, ports: portStates };
  if ((await git(dir, ['rev-parse', '--is-inside-work-tree'])) !== 'true') return out;
  const root = await git(dir, ['rev-parse', '--show-toplevel']);
  const [head, any, porcelain, list] = await Promise.all([
    git(dir, ['log', '-1', '--format=%ct']),
    git(dir, ['log', '-1', '--all', '--format=%ct']),
    git(dir, ['status', '--porcelain=v1']),
    git(dir, ['worktree', 'list', '--porcelain']),
  ]);
  const blocks = (list ?? '').split('\n\n').filter(Boolean).map((block) => {
    const lines = block.split('\n');
    return {
      path: lines[0].replace(/^worktree /, ''),
      branch: lines.find((l) => l.startsWith('branch '))?.replace(/^branch refs\/heads\//, '') ?? null,
      prunable: lines.some((l) => l.startsWith('prunable')),
    };
  });
  // 第一个是主工作区；它所在的分支当作「主分支」。
  const mainBranch = blocks[0]?.branch ?? null;
  const merged = mainBranch ? new Set(((await git(dir, ['branch', '--merged', mainBranch, '--format=%(refname:short)'])) ?? '').split('\n').filter(Boolean)) : new Set();
  const wtRoot = root ? path.join(root, WORKTREES_DIR) + path.sep : null;
  const staleWorktrees = [];
  for (const wt of blocks.slice(1)) {
    if (!wtRoot || !path.resolve(wt.path).startsWith(wtRoot)) continue; // 只看看板和 Cindy 建在 .cindy-worktrees/ 下的
    if (wt.prunable) { staleWorktrees.push({ path: wt.path, branch: wt.branch, reason: 'missing' }); continue; }
    // 真实路径也要在仓库里（.cindy-worktrees 是指向外面的软链接时不进去跑 git）。
    const real = await fs.realpath(wt.path).catch(() => null);
    const realRoot = await fs.realpath(root).catch(() => null);
    if (!real || !realRoot || !real.startsWith(realRoot + path.sep)) continue;
    // 刚开的任务分支和主分支在同一个提交上，也算「已合入」；建好不到一天的不提示。
    const createdAt = (await fs.stat(path.join(real, '.git')).catch(() => null))?.mtimeMs ?? Date.now();
    if (Date.now() - createdAt < WORKTREE_GRACE) continue;
    if (wt.branch && wt.branch !== mainBranch && merged.has(wt.branch) && (await git(real, ['status', '--porcelain=v1'])) === '') {
      staleWorktrees.push({ path: wt.path, branch: wt.branch, reason: 'merged' });
    }
  }
  out.git = {
    lastCommitAt: head ? Number(head) * 1000 : null,
    lastAnyCommitAt: any ? Number(any) * 1000 : null,
    changedFiles: porcelain ? porcelain.split('\n').length : 0,
    mainBranch,
    staleWorktrees,
  };
  return out;
}

// ---------- 日报和时间线用的活动记录：现读现算，不存盘 ----------
const DONE_LINE = /^[-*+] \[[xX]\]\s+(.*)$/;
const OPEN_LINE = /^[-*+] \[ \]\s+(.*)$/;
const HISTORY_COMMITS = 300;
const MAX_COMMITS = 500;

/**
 * 没写 ✅ 日期的已完成待办，从 todos.md 的 git 历史里找它变成 [x] 的那次提交的日期：
 * 同一次提交里「- [ ] 标题」变成「- [x] 标题」的，取最近一次；找不到这种的，取第一次以完成状态出现的提交。
 * 返回 标题 → 提交时间（毫秒）。
 */
async function doneDatesFromHistory(dir) {
  const log = await git(dir, ['log', `-n${HISTORY_COMMITS}`, '--format=%x1e%ct', '-p', '--no-color', '--no-ext-diff', '-U0', '--', DOCS.todos], 8 * 1024 * 1024);
  const ticked = new Map(); // 有「未完成 → 完成」变化的，最近一次
  const appeared = new Map(); // 以完成状态出现的，最早一次
  for (const record of (log ?? '').split('\x1e').filter(Boolean)) {
    const [head, ...lines] = record.split('\n');
    const at = Number(head) * 1000;
    if (!at) continue;
    const removedOpen = new Set();
    const addedDone = [];
    for (const line of lines) {
      if (line.startsWith('---') || line.startsWith('+++')) continue;
      const body = line.slice(1).trim();
      if (line[0] === '-' && OPEN_LINE.test(body)) removedOpen.add(todoMarks(body.match(OPEN_LINE)[1]).title);
      if (line[0] === '+' && DONE_LINE.test(body)) addedDone.push(todoMarks(body.match(DONE_LINE)[1]).title);
    }
    for (const title of addedDone) {
      if (removedOpen.has(title) && !ticked.has(title)) ticked.set(title, at); // 日志从新到旧，第一次见到的就是最近一次
      appeared.set(title, at); // 一直覆盖，留下最早的
    }
  }
  return new Map([...appeared, ...ticked]);
}

/**
 * todos.md 每一行上次改动的时间（行号 → 毫秒），来自 git blame 的作者时间。
 * --no-textconv：不执行仓库里配置的文本转换命令。还没提交的行、和刚读到的内容对不上的行不给；不是 git 仓库、文件没提交过时返回空表。
 */
async function lineTimes(dir, lines) {
  const out = new Map();
  const blame = await git(dir, ['blame', '--no-textconv', '--line-porcelain', '--', DOCS.todos], 16 * 1024 * 1024);
  let hash = '';
  let index = -1;
  let at = 0;
  for (const row of (blame ?? '').split('\n')) {
    if (row[0] === '\t') {
      if (at > 0 && !/^0+$/.test(hash) && row.slice(1).trimEnd() === (lines[index] ?? '').trimEnd()) out.set(index, at);
      continue;
    }
    const head = /^([0-9a-f]{40,64}) \d+ (\d+)/.exec(row);
    if (head) { hash = head[1]; index = Number(head[2]) - 1; at = 0; }
    else if (row.startsWith('author-time ')) at = Number(row.slice(12)) * 1000;
  }
  return out;
}

/**
 * 清理旧待办用的原始依据，只读：每条未完成的顶层待办，连同它的子待办各自上次改动的时间。
 * 一行的内容最晚在文件修改时间之前就定了，所以取 git 时间和文件修改时间里较早的那个，不会把刚改的算成旧的。
 * 只在用户点开清理时调用（要跑 git），不能放进定时刷新。
 */
async function staleTodos({ dir }) {
  const doc = await readWhole(dir, DOCS.todos);
  const all = doc ? parseTodos(doc.content) : [];
  const tops = all.filter((t) => t.parent === null);
  if (doc?.truncated) tops.pop(); // 文件超过读取上限时，最后一条可能没读全，子待办数不准，不列
  if (!tops.some((t) => !t.done)) return { todos: [] };
  const lines = doc.content.split(/\r?\n/);
  const times = await lineTimes(dir, lines);
  const evidence = (t) => {
    const at = times.get(t.line);
    const own = { text: t.text, done: t.done, doneDate: t.doneDate };
    return at !== undefined && at <= doc.mtimeMs ? { ...own, at, from: 'git' } : { ...own, at: doc.mtimeMs, from: 'file' };
  };
  return {
    // 在等别人的有单独的催办提醒，不算放着没动。
    todos: tops.filter((t) => !t.done && !t.waiting).map((t) => {
      const end = subtreeEnd(lines, t.line);
      const subs = all.filter((x) => x.line > t.line && x.line < end);
      return { ...openFields(t), children: subs.length, parts: [t, ...subs].map(evidence) };
    }),
  };
}

/**
 * 「今天」页挑待办用，只读：没完成、没定日期、也不在等别人的顶层待办，和这个项目最近一次动静（待办或资料文件修改、当前分支最近一次提交）。
 * 只在打开「今天」页和点「换一批」时调用，不进定时刷新。
 */
async function pickable({ dir }) {
  const doc = await readWhole(dir, DOCS.todos);
  const all = doc ? parseTodos(doc.content) : [];
  const tops = all.filter((t) => t.parent === null);
  if (doc?.truncated) tops.pop(); // 同 staleTodos：最后一条可能没读全
  const todos = tops.filter((t) => !t.done && !t.due && !t.waiting);
  if (!todos.length) return { todos: [], at: 0 };
  const [notesAt, commit] = await Promise.all([mtimeOf(dir, DOCS.notes), git(dir, ['log', '-1', '--format=%ct'])]);
  return {
    todos: todos.map(openFields),
    at: Math.max(doc.mtimeMs, notesAt ?? 0, commit ? Number(commit) * 1000 : 0),
  };
}

/**
 * 一段时间内这个项目的活动：自己在所有本地分支上的提交（作者邮箱等于仓库的 user.email，没配置时不分作者），
 * 和这段时间勾掉的待办（✅ 日期；没写日期的从 git 历史补，历史里也没有的——还没提交——算今天）。
 * since / until 是毫秒时间戳，until 不含。
 */
async function activity({ dir, since, until }) {
  if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) throw new Error('INVALID_RANGE');
  const doc = await readWhole(dir, DOCS.todos);
  const items = doc ? parseTodos(doc.content) : [];
  const inRange = (ms) => ms >= since && ms < until;
  const isRepo = (await git(dir, ['rev-parse', '--is-inside-work-tree'])) === 'true';
  const history = isRepo && items.some((t) => t.done && !t.doneDate) ? await doneDatesFromHistory(dir) : new Map();
  const todos = [];
  for (const t of items) {
    if (!t.done) continue;
    let at;
    let from;
    if (t.doneDate) { at = new Date(`${t.doneDate}T12:00:00`).getTime(); from = 'mark'; }
    else if (history.has(t.title)) { at = history.get(t.title); from = 'git'; }
    else { at = Date.now(); from = 'today'; }
    if (inRange(at)) todos.push({ title: t.title, at, from, parent: t.parent === null ? null : items.find((x) => x.line === t.parent)?.title ?? null });
  }
  let commits = [];
  if (isRepo) {
    const email = await git(dir, ['config', 'user.email']);
    const args = ['log', '--branches', `-n${MAX_COMMITS}`, ...(since > 0 ? [`--since=${Math.floor(since / 1000)}`] : []), `--until=${Math.floor(until / 1000)}`, '--format=%H%x1f%ct%x1f%ae%x1f%s'];
    commits = ((await git(dir, args, 4 * 1024 * 1024)) ?? '').split('\n').filter(Boolean).map((row) => {
      const [hash, ct, author, ...subject] = row.split('\x1f');
      return { hash, at: Number(ct) * 1000, author, subject: subject.join('\x1f') };
    }).filter((c) => inRange(c.at) && (!email || c.author.toLowerCase() === email.toLowerCase()))
      .map(({ hash, at, subject }) => ({ hash: hash.slice(0, 7), at, subject }));
  }
  return { todos, commits, git: isRepo };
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
async function search({ dir, query, kinds }) {
  const terms = searchTerms(query);
  const want = (kind) => !Array.isArray(kinds) || kinds.includes(kind);
  const hits = [];
  const todos = want('todo') && await readWhole(dir, DOCS.todos);
  for (const t of todos ? parseTodos(todos.content) : []) {
    const snippet = snippetOf(t.text, terms);
    // 命中的字被短标题折叠掉时，带上命中处的一段，看得出为什么搜到它。
    if (snippet) hits.push({ kind: 'todo', done: t.done, ...openFields(t), ...(t.short && snippetOf(t.short, terms) === null ? { snippet } : {}) });
  }
  const notes = want('note') && await readWhole(dir, DOCS.notes);
  for (const note of notes ? parseNotes(notes.content) : []) {
    const snippet = snippetOf(note.text, terms);
    if (snippet) hits.push({ kind: 'note', id: note.id, at: note.at, snippet });
  }
  for (const file of want('doc') ? await listKnowledge(dir) : []) {
    if (file.kind !== 'md') continue;
    const doc = await readWhole(dir, `${KNOWLEDGE_DIR}/${file.name}`);
    const snippet = doc && snippetOf(doc.content, terms);
    if (snippet) hits.push({ kind: 'doc', name: file.name, title: file.title, snippet });
  }
  const { items } = fitBytes(hits.slice(0, MAX_HITS), MAX_REPLY / 2);
  return { hits: items, more: hits.length > items.length };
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
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === OUTSIDE_PROJECT) return [];
    throw err;
  }
  const names = entries.filter((e) => e.isFile() && FILE_NAME.test(e.name) && e.name !== NOTES_NAME).map((e) => e.name);
  names.sort((a, b) => (a === 'TOC.md' ? -1 : b === 'TOC.md' ? 1 : a.localeCompare(b)));
  const files = await Promise.all(names.map(async (name) => {
    const [kind] = typeOf(name);
    const stat = await fs.stat(path.join(folder, name)).catch(() => null);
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
  const { file } = await knowledgeFile(dir, name);
  await fs.unlink(file);
  return { ok: true };
}

// ---------- 上传：看板分块发来文件内容（单次请求有大小上限），先写临时文件，收齐后改成正式文件名 ----------
// 只记项目和临时文件名，不记绝对路径：每一步都重新经 projectPath 找到并核对位置。
const uploads = new Map(); // uploadId → { dir, tmpName, name, size }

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
  const folder = await projectPath(dir, KNOWLEDGE_DIR);
  await fs.mkdir(folder, { recursive: true });
  const uploadId = randomBytes(8).toString('hex');
  const tmpName = `.upload-${uploadId}.tmp`;
  await createExclusive(path.join(folder, tmpName), '');
  uploads.set(uploadId, { dir, tmpName, name: finalName, size });
  return { uploadId };
}

function upload(dir, uploadId) {
  const entry = uploads.get(uploadId);
  if (!entry || entry.dir !== dir) throw new Error('upload not found');
  return entry;
}

/**
 * 重新找到并核对上传的临时文件：project-knowledge 和临时文件都必须还在项目里（指向项目外报 OUTSIDE_PROJECT），
 * 临时文件还得是普通文件，被换成软链接时报 UPLOAD_CHANGED。
 */
async function uploadTmp(entry) {
  const folder = await projectPath(entry.dir, KNOWLEDGE_DIR);
  const tmp = path.join(folder, entry.tmpName);
  await projectPath(entry.dir, `${KNOWLEDGE_DIR}/${entry.tmpName}`);
  if (!(await fs.lstat(tmp)).isFile()) throw Object.assign(new Error('UPLOAD_CHANGED: the upload file was replaced'), { code: 'UPLOAD_CHANGED' });
  return { folder, tmp };
}

/**
 * 核对失败时放弃这次上传，并删掉自己建的临时文件。只在 project-knowledge 仍在项目里、临时文件仍是普通文件时才删；
 * 目录已被换成指向项目外时，经这个路径删的会是项目外的文件，所以不删，临时文件留在项目里原来的目录中。
 */
async function discardUpload(uploadId, entry) {
  uploads.delete(uploadId);
  try {
    const tmp = path.join(await projectPath(entry.dir, KNOWLEDGE_DIR), entry.tmpName);
    if ((await fs.lstat(tmp)).isFile()) await fs.unlink(tmp);
  } catch {
    // 找不到或不在项目里：不删
  }
}

/** 核对临时文件；核对不过就放弃这次上传再报错。 */
async function checkedUploadTmp(uploadId, entry) {
  try {
    return await uploadTmp(entry);
  } catch (err) {
    await discardUpload(uploadId, entry);
    throw err;
  }
}

/** 写入一块。按 offset 写，看板重发同一块也不会写重。 */
async function uploadChunk({ dir, uploadId, offset, data }) {
  const entry = upload(dir, uploadId);
  const bytes = Buffer.from(String(data ?? ''), 'base64');
  if (!Number.isInteger(offset) || offset < 0 || offset + bytes.length > entry.size) throw new Error('chunk is outside the file');
  const { tmp } = await checkedUploadTmp(uploadId, entry);
  const handle = await fs.open(tmp, 'r+');
  try {
    await handle.write(bytes, 0, bytes.length, offset);
  } finally {
    await handle.close();
  }
  return { ok: true };
}

async function uploadFinish({ dir, uploadId }) {
  const entry = upload(dir, uploadId);
  const { folder, tmp } = await checkedUploadTmp(uploadId, entry);
  if ((await fs.lstat(tmp)).size !== entry.size) throw new Error('upload is incomplete');
  const name = await freeName(folder, entry.name);
  let target;
  try {
    target = await projectPath(dir, `${KNOWLEDGE_DIR}/${name}`);
  } catch (err) {
    await discardUpload(uploadId, entry);
    throw err;
  }
  await fs.rename(tmp, target);
  uploads.delete(uploadId);
  return { ok: true, name };
}

/** 放弃上传：先重新核对，临时文件还在项目里才删；指向项目外时报错，不删任何东西。 */
async function uploadAbort({ dir, uploadId }) {
  const entry = upload(dir, uploadId);
  uploads.delete(uploadId);
  let tmp;
  try {
    ({ tmp } = await uploadTmp(entry));
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: true };
    throw err;
  }
  await fs.unlink(tmp);
  return { ok: true };
}

// ---------- 预览：在本机回环地址上提供文件，看板页面用 iframe 显示（宿主只放行本插件页面嵌入回环地址） ----------
const LINK_TTL_MS = 30 * 60 * 1000;
// 只记项目和文件名，不记绝对路径：每次取文件都重新核对位置，发出地址之后被换成指向项目外的软链接也读不到。
const links = new Map(); // 随机令牌 → { dir, name, type, expires }
let server = null;

async function serve(req, res) {
  const [, token, part] = req.url.split('/');
  const link = links.get(token);
  // 只认 127.0.0.1:端口 这个 Host，挡住借别的域名指向本机的网页来读文件。
  if (req.headers.host !== `127.0.0.1:${server.address().port}` || !['GET', 'HEAD'].includes(req.method) || !link || link.expires < Date.now()) {
    res.writeHead(404).end();
    return;
  }
  let file;
  try {
    ({ file } = await knowledgeFile(link.dir, link.name));
  } catch {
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
  res.writeHead(200, headers);
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).on('error', () => res.destroy()).pipe(res);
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
  links.set(token, { dir, name, type, expires: now + LINK_TTL_MS });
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
  const docs = Object.fromEntries(await Promise.all(Object.entries(DOCS).filter(([id]) => id !== 'todos' && id !== 'notes').map(async ([id, rel]) => [id, await readDoc(dir, rel)])));
  const [todosDoc, notesDoc] = await Promise.all([readWhole(dir, DOCS.todos), readWhole(dir, DOCS.notes)]);
  const todos = todosDoc ? parseTodos(todosDoc.content) : [];
  const notes = notesDoc ? parseNotes(notesDoc.content) : [];
  const out = {
    // 待办和资料只给解析好的条目，不再带一份原文：两份加起来，大文件会撑破回包上限。
    docs: { ...docs, todos: todosDoc && { truncated: todosDoc.truncated }, notes: notesDoc && { truncated: notesDoc.truncated } },
    paths: { ...DOCS, knowledge: KNOWLEDGE_DIR },
    knowledge: await listKnowledge(dir),
    candidates: await readCandidates(dir),
    suggestions: await listSuggestions(dir, todosDoc?.content ?? ''),
    rules: { ...(await rulesStatus(dir)), drafts: await readRuleDrafts(dir) },
    git: await gitStatus(dir),
  };
  // 待办和资料用剩下的空间：待办优先，但给资料至少留四分之一。
  const room = Math.max(MAX_REPLY - jsonBytes(out), MAX_REPLY / 4);
  const fitted = fitTodos(todos, Math.max(room - jsonBytes(notes), room * 0.75));
  const shown = fitBytes(notes, room - jsonBytes(fitted.todos));
  return { ...out, todos: fitted.todos, notes: shown.items, hidden: { todos: fitted.hidden, notes: shown.hidden } };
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


/** 导出：标题、可选的项目介绍、待办按完成状态分组（保留原来的分组）、收集的资料（最新在前）。 */
async function exportProject({ dir, title, lang, intro }) {
  const L = EXPORT[lang] || EXPORT.en;
  const name = typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : path.basename(dir);
  const date = localDate(new Date());
  const out = [`# ${name}`, '', `> ${L.exported.replace('{d}', date)}`, ''];

  const introDoc = intro ? await readWhole(dir, DOCS.intro) : null;
  if (introDoc?.content.trim()) {
    // 介绍开头的一级标题就是项目名，和导出文件的标题重复，去掉。
    const lines = introDoc.content.split(/\r?\n/);
    const first = lines.findIndex((line) => line.trim());
    if (first >= 0 && isDocTitle(lines, first)) lines.splice(first, 1);
    out.push(`## ${L.intro}`, '', demote(lines.join('\n'), 1).trim(), '');
  }

  const todosDoc = await readWhole(dir, DOCS.todos);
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

  const notesDoc = await readWhole(dir, DOCS.notes);
  const notes = notesDoc ? parseNotes(notesDoc.content) : [];
  out.push(`## ${L.notes}`, '');
  if (!notes.length) out.push(L.none, '');
  for (const note of notes) out.push(`### ${note.at}`, '', demote(note.text, 3), '');

  return { name: `${name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '-')}-${date}.md`, content: out.join('\n') };
}

// 先写临时文件再改名：AI 同时读这个文件时不会读到写了一半的内容。
// 临时文件名带随机数猜不到，并且独占新建：名字上已有文件或软链接时失败，不会写到别处。
async function writeAtomic(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(8).toString('hex')}.tmp`);
  await createExclusive(tmp, content, { encoding: 'utf8' });
  await fs.rename(tmp, file);
}

async function readOrEmpty(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

const MAX_TODO = 500;

/** 用户或 AI 新写的待办文字。max 只在改已有的长待办时放宽到它原来的长度。 */
function todoText(value, max = MAX_TODO) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!text || text.length > max) throw new Error(`to-do text must be 1-${max} characters`);
  return text;
}

/**
 * 修改一条待办：change 为 {done} 勾选、{text} 改文字或 {remove:true} 删除。
 * AI 可能同时改写这个文件，所以重新读取并核对：
 * 原行号上仍是同一条待办才改；否则在全文里找唯一一条同文本待办；找不到或不唯一就报 CHANGED。
 */
/**
 * 在 lines 里找到这条待办：原行号上仍是同一条就用它，否则在全文里找唯一一条同文本待办；
 * 若 matchTitle 为 true，还找不到时允许按去掉标记后的 title 做唯一匹配（preferOpen 时优先在未完成项里找唯一匹配）；
 * 找不到或不唯一返回 -1。
 */
function findTodo(lines, line, text, { matchTitle = false, preferOpen = false } = {}) {
  const sameTodo = (index) => {
    const match = TODO_LINE.exec(lines[index] ?? '');
    return match && match[4] === text;
  };
  if (Number.isInteger(line) && sameTodo(line)) return line;
  const candidates = lines.map((_, i) => i).filter(sameTodo);
  if (candidates.length === 1) return candidates[0];
  if (!matchTitle || typeof text !== 'string' || !text.trim()) return -1;
  const wantTitle = todoMarks(text).title;
  const byTitle = [];
  const openByTitle = [];
  lines.forEach((raw, i) => {
    const match = TODO_LINE.exec(raw);
    if (!match) return;
    if (todoMarks(match[4]).title === wantTitle) {
      byTitle.push(i);
      if (match[2] === ' ') openByTitle.push(i);
    }
  });
  if (preferOpen && openByTitle.length === 1) return openByTitle[0];
  if (preferOpen && openByTitle.length > 1) return -1;
  return byTitle.length === 1 ? byTitle[0] : -1;
}

/** 删掉 [start, end) 这些行（parts 是带换行符拆开的数组）；两边都是空行时只留一个。 */
function removeLines(parts, start, end) {
  const lines = parts.filter((_, i) => i % 2 === 0);
  // 连同换行符一起删；删到最后一行（没有换行符）时删掉前一个换行符。
  if (end < lines.length) parts.splice(start * 2, (end - start) * 2);
  else parts.splice(Math.max(start * 2 - 1, 0), (end - start) * 2);
  if (start > 0 && lines[start - 1].trim() === '' && lines[end]?.trim() === '') parts.splice(start * 2, 2);
}

function checkedChange(change) {
  const out = {};
  if (change?.due !== undefined) {
    if (change.due !== null && !parseYmd(change.due)) throw new Error('due must be YYYY-MM-DD or null');
    out.due = change.due;
  }
  if (change?.priority !== undefined) {
    if (change.priority !== null && !PRIORITY_SIGN[change.priority]) throw new Error('priority must be high, medium, low or null');
    out.priority = change.priority;
  }
  if (change?.repeat !== undefined) {
    if (change.repeat === null || change.repeat === '') out.repeat = null;
    else {
      const parsed = parseRepeatRule(change.repeat);
      if (!parsed) throw new Error('repeat must be a valid rule like "every day", "every weekday", "every week", "every 2 weeks", "every month", "every year" (optional "when done")');
      out.repeat = parsed.normalized;
    }
  }
  if (change?.waiting !== undefined) out.waiting = change.waiting === null ? null : checkedWaiting(change.waiting);
  return out;
}

/** 在等谁、从哪天起。who 里不能有标记符号和日期，否则写进去就认不回来。 */
function checkedWaiting({ who, since, zh }) {
  const name = typeof who === 'string' ? who.replace(/\s+/g, ' ').trim().replace(/^(?:等待?|waiting for\s+)(?=\S)/u, '') : '';
  if (!name || name.length > 40 || /[⏸📅✅🔺⏫🔼🔽⏬🔁]|\d{4}-\d{2}-\d{2}/u.test(name)) throw new Error('waiting.who must be 1-40 characters without marks or dates');
  if (since !== undefined && since !== null && !parseYmd(since)) throw new Error('waiting.since must be YYYY-MM-DD');
  return { who: name, since: since ?? localDate(), zh: zh === true };
}

/**
 * 修改一条待办：change 为 {done} 勾选、{text} 改整行文字、{title} 只改文字保留标记、{due}/{priority}/{repeat}/{waiting} 改标记，
 * 或 {remove:true} 删除（连同它的子待办，先留底，返回 deletedId）。在看板里勾掉时行尾写上 ✅ 完成日期，取消勾选时去掉。
 * 若原待办未完成且带有可识别的 🔁 重复规则，勾掉时自动在原行紧上方生成下一期未完成待办（子待办一并重置为未完成）。
 * AI 可能同时改写这个文件，所以重新读取并核对；找不到或不唯一就报 CHANGED。
 * before 是改之前这条待办的文字，AI 用它说清从什么改成什么，关联记录用它跟着改名。
 */
async function updateTodo({ dir, line, text, change, matchTitle = false, preferOpen = false, today }) {
  const locate = (lines) => findTodo(lines, line, text, { matchTitle: matchTitle === true, preferOpen: preferOpen === true || change?.done === true });
  if (change?.remove === true) {
    const res = await deleteTodos(dir, (lines) => [locate(lines)].filter((at) => at >= 0));
    if (!res.deleted.length) return { ok: false, code: 'CHANGED' };
    const [{ id, text: oldText }] = res.deleted;
    return { ok: true, todos: replyTodos(parseTodos(res.content)), before: { text: oldText, ...todoMarks(oldText) }, deletedId: id };
  }
  const file = await projectPath(dir, DOCS.todos);
  // 保留每行原有的换行符，避免改一行就让整份文件在 git 里出现 diff。
  const raw = await fs.readFile(file, 'utf8');
  const parts = raw.split(/(\r?\n)/);
  const target = locate(linesOf(parts));
  if (target < 0) return { ok: false, code: 'CHANGED' };
  const { before, completedLine, nextRecurring } = applyTodoChange(parts, target, change, today && parseYmd(today) ? today : localDate());
  const content = parts.join('');
  await writeAtomic(file, content);
  const todos = parseTodos(content);
  const item = todos.find((t) => t.line === completedLine) ?? null;
  return { ok: true, todos: replyTodos(todos), before, ...(item ? { item } : {}), ...(nextRecurring ? { nextRecurring } : {}) };
}

// 改完带回最新的待办；文件特别大时只带得下前面的，页面会接着重读。
const replyTodos = (todos) => fitTodos(todos, MAX_REPLY * 0.9).todos;
const linesOf = (parts) => parts.filter((_, i) => i % 2 === 0);

/** 在 parts（带换行符拆开的数组）里改第 target 行的待办；勾掉重复待办时在它上方插入下一期。文字不合法时抛错。 */
function applyTodoChange(parts, target, change, todayStr) {
  const eol = parts.includes('\r\n') ? '\r\n' : '\n';
  const lines = linesOf(parts);
  let nextRecurring = null;
  let completedLine = target;
  const marks = checkedChange(change);
  const oldMatch = TODO_LINE.exec(lines[target]);
  const wasOpen = oldMatch[2] === ' ';
  const oldRest = oldMatch[4];
  const oldMarks = todoMarks(oldRest);
  const before = { text: oldRest, ...oldMarks };

  parts[target * 2] = lines[target].replace(TODO_LINE, (_, a, mark, b, rest) => {
    let next = change?.text === undefined ? rest : todoText(change.text, Math.max(MAX_TODO, rest.length));
    if (change?.title !== undefined) {
      const old = todoMarks(rest);
      // 等待标记原样接回去，不换写法。
      next = withMarks([todoText(change.title, Math.max(MAX_TODO, old.title.length)), WAIT_MARK.exec(rest)?.[0].trim()].filter(Boolean).join(' '), { due: old.due, repeat: old.repeat, priority: old.priority, doneDate: old.doneDate });
    }
    if (typeof change?.done === 'boolean') {
      const had = todoMarks(next).doneDate;
      marks.doneDate = change.done ? had || todayStr : null;
    }
    return `${a}${typeof change?.done === 'boolean' ? (change.done ? 'x' : ' ') : mark}${b}${withMarks(next, marks)}`;
  });

  // 重复待办从 [ ] 勾成 [x] 时，在原行紧上方生成下一期未完成待办（含重置后的子待办）。
  const effectiveRepeat = marks.repeat !== undefined ? marks.repeat : oldMarks.repeat;
  if (wasOpen && change?.done === true && effectiveRepeat) {
    const nextDue = nextRepeatDate(effectiveRepeat, marks.due !== undefined ? marks.due : oldMarks.due, todayStr);
    if (nextDue) {
      const nextParentText = withMarks(oldRest, {
        due: nextDue,
        repeat: effectiveRepeat,
        priority: marks.priority !== undefined ? marks.priority : oldMarks.priority,
        doneDate: null,
        waiting: null,
      });
      const nextParentLine = `${oldMatch[1]} ${oldMatch[3]}${nextParentText}`;
      const end = subtreeEnd(lines, target);
      const childRows = [];
      for (let i = target + 1; i < end; i++) {
        const cm = TODO_LINE.exec(lines[i]);
        if (!cm) continue;
        const resetBody = withMarks(cm[4], { doneDate: null, waiting: null });
        childRows.push(`${cm[1]} ${cm[3]}${resetBody}`);
      }
      const inserted = [nextParentLine, ...childRows];
      parts.splice(target * 2, 0, ...inserted.flatMap((row) => [row, eol]));
      completedLine = target + inserted.length;
      const parsedNext = todoMarks(nextParentText);
      nextRecurring = { line: target, text: nextParentText, title: parsedNext.title, due: nextDue, repeat: parsedNext.repeat };
    }
  }
  return { before, completedLine, nextRecurring };
}

// ---------- 批量处理：一次读取、逐条核对、一次写入 ----------
const MAX_BATCH = 1000;

/**
 * 给每条要改的待办找到现在的行号，找不到的为 -1。先认行号和原文都对得上的，剩下的再按唯一原文找；
 * 同一行只给一条，已经勾掉的不算，所以对不上时只会报告，不会改到别的行。
 */
function locateBatch(lines, items) {
  const claimed = new Set();
  const targets = items.map(() => -1);
  const claim = (i, at) => {
    if (at < 0 || claimed.has(at) || TODO_LINE.exec(lines[at])[2] !== ' ') return;
    claimed.add(at);
    targets[i] = at;
  };
  const exact = items.map(({ line, text }) => TODO_LINE.exec(lines[line] ?? '')?.[4] === text);
  items.forEach(({ line }, i) => { if (exact[i]) claim(i, line); });
  items.forEach(({ line, text }, i) => { if (!exact[i]) claim(i, findTodo(lines, line, text)); });
  return targets;
}

/**
 * 对多条未完成待办做同一个改动：{due}、{priority}、{done:true} 或 {remove:true}。
 * 能改的改，改不了的在 results 里逐条说明（顺序和 items 一致）；写文件只有一次。
 */
async function batchTodos({ dir, items, change, today }) {
  if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH || items.some((x) => !Number.isInteger(x?.line) || typeof x.text !== 'string')) throw new Error(`items must be 1-${MAX_BATCH} to-dos with line and text`);
  const failed = { ok: false, code: 'CHANGED' };
  if (change?.remove === true) {
    let targets = [];
    const res = await deleteTodos(dir, (lines) => {
      targets = locateBatch(lines, items);
      // 父项和它的子待办都选中时，删父项就带走了子待办。
      const covered = new Set(targets.filter((at) => at >= 0).flatMap((at) => Array.from({ length: subtreeEnd(lines, at) - at - 1 }, (_, i) => at + 1 + i)));
      return targets.filter((at) => at >= 0 && !covered.has(at));
    });
    const ids = new Map(res.deleted.map((x) => [x.line, x.id]));
    return { ok: true, results: targets.map((at, i) => (at < 0 || !res.deleted.length ? failed : { ok: true, before: items[i].text, ...(ids.has(at) ? { deletedId: ids.get(at) } : {}) })) };
  }
  const todayStr = today && parseYmd(today) ? today : localDate();
  checkedChange(change); // 日期、重要程度不合法时整批不做
  const file = await projectPath(dir, DOCS.todos);
  let parts = (await fs.readFile(file, 'utf8')).split(/(\r?\n)/);
  const targets = locateBatch(linesOf(parts), items);
  const results = targets.map(() => failed);
  // 从下往上改：生成下一期会插入新行，不影响上面还没改的行号。
  for (const i of targets.map((_, n) => n).filter((n) => targets[n] >= 0).sort((a, b) => targets[b] - targets[a])) {
    const trial = [...parts];
    try {
      const { completedLine, nextRecurring } = applyTodoChange(trial, targets[i], change, todayStr);
      parts = trial;
      results[i] = { ok: true, before: items[i].text, after: TODO_LINE.exec(trial[completedLine * 2])[4], ...(nextRecurring ? { nextDue: nextRecurring.due } : {}) };
    } catch (err) {
      results[i] = { ok: false, code: 'FAILED', message: err.message };
    }
  }
  if (results.some((r) => r.ok)) await writeAtomic(file, parts.join(''));
  return { ok: true, results };
}

// ---------- 删除的待办留底：只存在这台电脑的插件状态目录（和隧道设置同一个），不进项目、不进 git ----------
// 每条一个文件 deleted-todos/<删除时间毫秒>-<随机>.json，只许本人读写，满 30 天清掉。
const DELETED_DIR = 'deleted-todos';
const DELETED_ID = /^\d{13}-[0-9a-f]{8}$/;
const KEEP_DELETED_MS = 30 * 24 * 3600 * 1000;
const MAX_DELETED_LIST = 1000;

// 和 tunnel.cjs 的 stateDir 一致。
function stateDir() {
  if (process.env.PROJECT_BOARD_STATE_DIR) return process.env.PROJECT_BOARD_STATE_DIR; // 测试用
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || home, 'cindy-project-board');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'cindy-project-board');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'cindy-project-board');
}

/** 留底文件的真实路径，和项目文件走同一套核对：目录被换成指向别处的软链接时报 OUTSIDE_PROJECT。 */
async function deletedPath(id) {
  if (id !== undefined && !DELETED_ID.test(id)) throw new Error('invalid deleted to-do id');
  const root = stateDir();
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  return projectPath(root, id === undefined ? DELETED_DIR : `${DELETED_DIR}/${id}.json`);
}

const expired = (id) => Date.now() - Number(id.slice(0, 13)) >= KEEP_DELETED_MS;

async function saveDeleted(entries) {
  const ids = [];
  try {
    await fs.mkdir(await deletedPath(), { recursive: true, mode: 0o700 });
    for (const entry of entries) {
      const id = `${entry.at}-${randomBytes(4).toString('hex')}`;
      await createExclusive(await deletedPath(id), JSON.stringify(entry), { encoding: 'utf8', mode: 0o600 });
      ids.push(id);
    }
  } catch (err) {
    await dropDeleted(ids);
    throw new Error(`KEEP_FAILED: ${err.message}`);
  }
  return ids;
}

async function dropDeleted(ids) {
  for (const id of ids) await deletedPath(id).then((file) => fs.unlink(file)).catch(() => {});
}

/** 读一条留底；过期、不存在、不是普通文件或内容不对时返回 null。 */
async function readDeleted(id) {
  if (typeof id !== 'string' || !DELETED_ID.test(id) || expired(id)) return null;
  try {
    const file = await deletedPath(id);
    if (!(await fs.lstat(file)).isFile()) return null;
    const entry = JSON.parse(await fs.readFile(file, 'utf8'));
    const text = (v) => typeof v === 'string' && !/[\r\n]/.test(v);
    const valid = path.isAbsolute(entry.dir) && Number.isInteger(entry.line) && text(entry.group)
      && [entry.parent, entry.prev].every((v) => v === null || text(v))
      && Array.isArray(entry.rows) && entry.rows.every(text) && TODO_LINE.test(entry.rows[0]);
    return valid ? entry : null;
  } catch {
    return null;
  }
}

/** 清掉满 30 天的留底，返回还在的 id。 */
async function purgeDeleted() {
  const folder = await deletedPath();
  const names = (await fs.readdir(folder).catch((err) => { if (err.code === 'ENOENT') return []; throw err; }))
    .filter((name) => name.endsWith('.json') && DELETED_ID.test(name.slice(0, -5))).map((name) => name.slice(0, -5));
  await dropDeleted(names.filter(expired));
  return { ids: names.filter((id) => !expired(id)) };
}

/** 最近删除的待办，新删的在前；同一次删除的按原来的先后。 */
async function listDeleted() {
  const ids = (await purgeDeleted()).ids.sort().reverse().slice(0, MAX_DELETED_LIST);
  const items = [];
  for (const id of ids) {
    const entry = await readDeleted(id);
    if (!entry) continue;
    const todos = entry.rows.map((row) => TODO_LINE.exec(row)).filter(Boolean);
    const at = Number(id.slice(0, 13));
    items.push({ id, at, left: Math.ceil((at + KEEP_DELETED_MS - Date.now()) / 86400000), dir: entry.dir, line: entry.line, group: entry.group, title: todoMarks(todos[0][4]).title.slice(0, 200), children: todos.length - 1 });
  }
  return { items: items.sort((a, b) => b.at - a.at || a.dir.localeCompare(b.dir) || a.line - b.line) };
}

/**
 * 删除若干条待办（连同子待办）。locate(lines) 给出互不包含的行号。先留底再删：留底存不下就不删；
 * 留底期间文件被别处改过就撤掉留底、重新读取和核对。一条都没找到时 deleted 为空，不写文件。
 */
async function deleteTodos(dir, locate) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const file = await projectPath(dir, DOCS.todos);
    const raw = await fs.readFile(file, 'utf8');
    const parts = raw.split(/(\r?\n)/);
    const lines = linesOf(parts);
    const targets = locate(lines);
    if (!targets.length) break;
    const todos = parseTodos(raw);
    const at = Date.now();
    const entries = targets.map((line) => {
      const todo = todos.find((t) => t.line === line);
      const prev = todos.filter((t) => t.line < line && t.parent === todo.parent && t.group === todo.group).at(-1);
      return { at, dir, line, group: todo.group, parent: todos.find((t) => t.line === todo.parent)?.text ?? null, prev: prev?.text ?? null, rows: lines.slice(line, subtreeEnd(lines, line)) };
    });
    const ids = await saveDeleted(entries);
    try {
      const again = await projectPath(dir, DOCS.todos);
      if (again === file && (await fs.readFile(file, 'utf8')) === raw) {
        for (const line of [...targets].sort((a, b) => b - a)) removeLines(parts, line, subtreeEnd(linesOf(parts), line));
        const content = parts.join('');
        await writeAtomic(file, content);
        return { content, deleted: entries.map((e, i) => ({ id: ids[i], line: e.line, text: TODO_LINE.exec(e.rows[0])[4] })) };
      }
    } catch (err) {
      await dropDeleted(ids);
      throw err;
    }
    await dropDeleted(ids);
  }
  return { content: null, deleted: [] };
}

/** 在一组待办里找唯一一条原文相同的，没有时找唯一一条标题相同的（日期等标记可能改过）。 */
function onlyTodo(todos, text) {
  const exact = todos.filter((t) => t.text === text);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const { title } = todoMarks(text);
  const same = todos.filter((t) => t.title === title);
  return same.length === 1 ? same[0] : null;
}

/** 一条待办连同子待办、以及紧跟着的缩进说明文字之后的行号。 */
function afterTodo(lines, line) {
  let end = subtreeEnd(lines, line);
  while (end < lines.length && /^\s+\S/.test(lines[end]) && !TODO_LINE.test(lines[end])) end++;
  return end;
}

/**
 * 把一条留底放回 parts：父待办还在就放回它下面，否则放回原来的分组；前一条待办还在就紧跟在它后面，不在就放到末尾。
 * 分组已不存在时放到最上面，返回 'top'。缩进跟着新位置的待办走，子待办保留相对缩进。
 */
function putBack(parts, { group, parent, prev, rows }) {
  const eol = parts.includes('\r\n') ? '\r\n' : '\n';
  const lines = linesOf(parts);
  const todos = parseTodos(parts.join(''));
  const isGroup = (i) => HEADING.test(lines[i]) && !isDocTitle(lines, i);
  const heading = group === '' ? -1 : lines.findIndex((l, i) => isGroup(i) && HEADING.exec(l)[1] === group);
  const top = group !== '' && heading < 0;
  const inGroup = todos.filter((t) => t.group === (top ? '' : group));
  const owner = parent === null ? null : onlyTodo(inGroup, parent) ?? onlyTodo(todos, parent);
  const siblings = owner ? todos.filter((t) => t.parent === owner.line) : inGroup.filter((t) => t.parent === null);
  const home = owner ? true : parent === null && !top; // 回到了原来的位置，前一条待办才有参考意义
  const leadOf = (line) => /^\s*/.exec(lines[line])[0];
  let at;
  let lead = '';
  let above = [];
  let below = [];
  if (siblings.length) {
    const first = (top && !owner) || (home && prev === null);
    const anchor = first ? siblings[0] : (home && prev !== null && onlyTodo(siblings, prev)) || siblings.at(-1);
    at = first ? anchor.line : afterTodo(lines, anchor.line);
    lead = leadOf(anchor.line);
  } else if (owner) {
    at = afterTodo(lines, owner.line);
    lead = leadOf(owner.line) + SUB_INDENT;
  } else {
    // 分组里一条待办也没有：放在这一段的末尾，和标题、文字各隔一个空行。
    const next = lines.findIndex((_, i) => i > heading && isGroup(i));
    at = next < 0 ? lines.length : next;
    while (at > heading + 1 && !lines[at - 1].trim()) at--;
    above = at > 0 ? [''] : [];
    below = lines[at]?.trim() ? [''] : [];
  }
  const base = /^\s*/.exec(rows[0])[0].length;
  const block = [...above, ...rows.map((r) => (r.trim() ? lead + r.slice(Math.min(base, /^\s*/.exec(r)[0].length)) : '')), ...below];
  if (at < lines.length) parts.splice(at * 2, 0, ...block.flatMap((r) => [r, eol]));
  else parts.push(...block.flatMap((r) => [eol, r]));
  return top && !owner ? 'top' : 'group';
}

/** 把留底的待办放回原项目，写进去之后才删留底。后删的先放回，前后关系才对得上。 */
async function restoreTodos({ dir, ids }) {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BATCH) throw new Error(`ids must be 1-${MAX_BATCH} deleted to-dos`);
  const entries = [];
  for (const id of new Set(ids)) {
    const entry = await readDeleted(id);
    if (entry && path.resolve(entry.dir) === path.resolve(dir)) entries.push({ ...entry, id, at: Number(id.slice(0, 13)) });
  }
  entries.sort((a, b) => b.at - a.at || a.line - b.line);
  const placed = new Map();
  if (entries.length) {
    const file = await projectPath(dir, DOCS.todos);
    const parts = (await readOrEmpty(file)).split(/(\r?\n)/);
    for (const entry of entries) placed.set(entry.id, putBack(parts, entry));
    await writeAtomic(file, parts.join(''));
    await dropDeleted(entries.map((e) => e.id));
  }
  return { ok: true, results: ids.map((id) => (placed.has(id) ? { id, ok: true, placed: placed.get(id) } : { id, ok: false, code: 'NOT_FOUND' })) };
}

/**
 * 新增一条未完成待办；文件不存在时创建。
 * 支持可选 due / priority / repeat / waiting 参数（Obsidian Tasks 标记）。
 * 有分组时放在第一个分组之前：不知道它属于哪组，就不落进任何一组。没有分组时追加到末尾。
 */
async function addTodo({ dir, text, parent, due, priority, repeat, waiting }) {
  const file = await projectPath(dir, DOCS.todos);
  const content = await readOrEmpty(file);
  const eol = /\r\n/.test(content) ? '\r\n' : '\n';
  const saved = withMarks(todoText(text), checkedChange({ due, priority, repeat, waiting }));
  const row = `- [ ] ${saved}`;
  // 同 updateTodo：保留每行原有的换行符。
  const parts = content.split(/(\r?\n)/);
  const lines = parts.filter((_, i) => i % 2 === 0);
  if (parent) {
    // 子待办：接在父项和它已有的子项后面，比父项多缩进一级，沿用父项的列表符号。
    const at = findTodo(lines, parent.line, parent.text);
    if (at < 0) return { ok: false, code: 'CHANGED' };
    const end = subtreeEnd(lines, at);
    const [, lead] = TODO_LINE.exec(lines[at]);
    const sub = `${/^\s*/.exec(lead)[0]}${SUB_INDENT}${lead.trimStart().replace(/\[$/, '')}[ ] ${saved}`;
    // 后面还有行就插在它前面；父项（或最后一个子项）是没有换行符的最后一行时，接在末尾。
    if (end < lines.length) parts.splice(end * 2, 0, sub, eol);
    else parts.splice(end * 2 - 1, 0, eol, sub);
    const next = parts.join('');
    await writeAtomic(file, next);
    return { ok: true, todos: replyTodos(parseTodos(next)), item: { line: end, text: saved } };
  }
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
  await writeAtomic(file, next);
  return { ok: true, todos: replyTodos(parseTodos(next)), item: { line, text: saved } };
}

/**
 * 保存项目介绍或根目录的配置文件。expected 是页面打开编辑时读到的内容；文件已被别处改过就报 CHANGED，不覆盖。
 * AGENTS.md / CLAUDE.md 是软链接时写到它指向的真实文件。
 */
async function writeDoc({ dir, id, content, expected }) {
  if (!EDITABLE.has(id)) throw new Error('this document cannot be edited');
  if (typeof content !== 'string' || typeof expected !== 'string') throw new Error('content and expected must be strings');
  const file = await projectPath(dir, DOCS[id]);
  if ((await readOrEmpty(file)) !== expected) return { ok: false, code: 'CHANGED' };
  await writeAtomic(file, content);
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

function noteText(value, max = 10000) {
  const text = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
  if (!text || text.length > max) throw new Error(`note text must be 1-${max} characters`);
  return text;
}

/** 在资料文件末尾追加一条，保留原文的换行；返回的 id 用于撤销。文件不存在时创建。 */
async function addNote({ dir, text }) {
  const body = noteText(text);
  const file = await projectPath(dir, DOCS.notes);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const id = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())} #${randomBytes(3).toString('hex')}`;
  await writeAtomic(file, appendLines(await readOrEmpty(file), [`## ${id}`, '', ...body.split('\n')]));
  return { ok: true, id };
}

/**
 * 改一条资料的正文，标题（时间和编号）不变。原文和打开编辑时读到的 expected 对不上就报 CHANGED，不改文件，
 * 并带回现在的正文（条目不在了为 null）。原本就超过一万字的，改完不能比原来更长。
 */
async function editNote({ dir, id, text, expected }) {
  const file = await projectPath(dir, DOCS.notes);
  const content = await readOrEmpty(file);
  const note = parseNotes(content).find((n) => n.id === id);
  if (!note || note.text !== expected) return { ok: false, code: 'CHANGED', text: note?.text ?? null };
  const body = noteText(text, Math.max(10000, note.text.length));
  const eol = /\r\n/.test(content) ? '\r\n' : '\n';
  const lines = content.split(/(?<=\n)/);
  // 编号重复时 parseNotes 先给出文件里靠后的那条，这里定位同一条。
  const start = lines.findLastIndex((line) => line.trimEnd() === `## ${id}`);
  const next = lines.findIndex((line, i) => i > start && NOTE_HEADING.test(line.trimEnd()));
  let end = next < 0 ? lines.length : next;
  while (end > start + 1 && !lines[end - 1].trim()) end--; // 与下一条之间的空行留着
  lines.splice(start, end - start, ...[`## ${id}`, '', ...body.split('\n')].map((line) => line + eol));
  await writeAtomic(file, lines.join(''));
  return { ok: true };
}

/** 删除一条资料：从它的标题删到下一条的标题。找不到就报 CHANGED，不改文件。 */
async function removeNote({ dir, id }) {
  const file = await projectPath(dir, DOCS.notes);
  const lines = (await readOrEmpty(file)).split(/(?<=\n)/);
  const start = lines.findIndex((line) => line.trimEnd() === `## ${id}`);
  if (start < 0) return { ok: false, code: 'CHANGED' };
  const next = lines.findIndex((line, i) => i > start && NOTE_HEADING.test(line.trimEnd()));
  const end = next < 0 ? lines.length : next;
  // 删的是最后一条时，连它前面那个分隔空行一起删，文件回到追加之前的样子。
  const from = end === lines.length && start > 0 && !lines[start - 1].trim() ? start - 1 : start;
  lines.splice(from, end - from);
  await writeAtomic(file, lines.join(''));
  return { ok: true };
}

// ---------- 收集箱分拣：把待办（连同子项）或一条资料移到另一个项目 ----------
// 先写进目标项目，再从原项目删掉；删之前重新读一遍核对，原文刚被改过就不删（返回 removed:false），条目不会丢。

/** 把一组待办行（相对缩进保留）放进目标项目：放在第一个分组之前，和 addTodo 的位置规则一致。 */
async function appendTodoBlock(dir, rows) {
  const file = await projectPath(dir, DOCS.todos);
  const content = await readOrEmpty(file);
  const eol = /\r\n/.test(content) ? '\r\n' : '\n';
  const parts = content.split(/(\r?\n)/);
  const lines = parts.filter((_, i) => i % 2 === 0);
  const firstGroup = lines.findIndex((line, i) => HEADING.test(line) && !isDocTitle(lines, i));
  let next;
  if (firstGroup < 0) {
    const prefix = content === '' || content.endsWith('\n') ? content : content + eol;
    next = `${prefix}${rows.join(eol)}${eol}`;
  } else {
    let at = firstGroup;
    while (at > 0 && !lines[at - 1].trim()) at--;
    const above = at > 0 && !TODO_LINE.test(lines[at - 1]) ? [''] : [];
    const below = at === firstGroup ? [''] : [];
    parts.splice(at * 2, 0, ...[...above, ...rows, ...below].flatMap((l) => [l, eol]));
    next = parts.join('');
  }
  await writeAtomic(file, next);
}

async function moveTodo({ dir, line, text, to }) {
  if (typeof to !== 'string' || !path.isAbsolute(to) || path.resolve(to) === path.resolve(dir)) throw new Error('to must be another absolute project path');
  const file = await projectPath(dir, DOCS.todos);
  const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/);
  const at = findTodo(lines, line, text);
  if (at < 0) return { ok: false, code: 'CHANGED' };
  const end = subtreeEnd(lines, at);
  const base = /^\s*/.exec(lines[at])[0].length;
  // 去掉父项原有的缩进，子项保留相对缩进；中间的空行不带过去。
  const rows = lines.slice(at, end).filter((l) => l.trim()).map((l) => l.slice(Math.min(base, /^\s*/.exec(l)[0].length)));
  await appendTodoBlock(to, rows);
  // 写进目标后再删原处：重新读、重新定位，对不上就不删。
  const parts = (await fs.readFile(file, 'utf8')).split(/(\r?\n)/);
  const now = parts.filter((_, i) => i % 2 === 0);
  const again = findTodo(now, at, text);
  if (again < 0 || subtreeEnd(now, again) - again !== end - at) return { ok: true, moved: rows.length, removed: false };
  removeLines(parts, again, subtreeEnd(now, again));
  await writeAtomic(file, parts.join(''));
  return { ok: true, moved: rows.length, removed: true };
}

async function moveNote({ dir, id, to }) {
  if (typeof to !== 'string' || !path.isAbsolute(to) || path.resolve(to) === path.resolve(dir)) throw new Error('to must be another absolute project path');
  if (typeof id !== 'string' || !NOTE_HEADING.test(`## ${id}`)) throw new Error('invalid note id');
  const file = await projectPath(dir, DOCS.notes);
  const note = parseNotes(await readOrEmpty(file)).find((n) => n.id === id);
  if (!note) return { ok: false, code: 'CHANGED' };
  // 沿用原来的标题（时间和随机后缀），目标里已有同一条就不重复写。
  const target = await projectPath(to, DOCS.notes);
  const existing = await readOrEmpty(target);
  if (!parseNotes(existing).some((n) => n.id === id)) {
    await writeAtomic(target, appendLines(existing, [`## ${id}`, '', ...note.text.split('\n')]));
  }
  const removed = await removeNote({ dir, id });
  return { ok: true, removed: removed.ok };
}

// ---------- 知识候选 ----------
async function readCandidates(dir) {
  try {
    const list = JSON.parse((await readOrEmpty(await projectPath(dir, CANDIDATES_FILE))) || '[]');
    return Array.isArray(list) ? list : [];
  } catch (err) {
    // 候选只是待确认的草稿，损坏了不该挡住整个看板；下一次提交会重写。候选区指向项目外时当作没有候选。
    if (err instanceof SyntaxError || err.code === OUTSIDE_PROJECT) return [];
    throw err;
  }
}

const writeCandidates = async (dir, list) => writeAtomic(await projectPath(dir, CANDIDATES_FILE), JSON.stringify(list, null, 2) + '\n');

function candidateText(value, label, max) {
  const text = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
  if (!text || text.length > max) throw new Error(`${label} must be 1-${max} characters`);
  return text;
}

/** 候选要写入的文件：可以还不存在；已存在时必须是普通文件，不许是软链接；project-knowledge 指向项目外时报 OUTSIDE_PROJECT。 */
async function candidateTarget(dir, name) {
  if (typeof name !== 'string' || !CANDIDATE_NAME.test(name) || [NOTES_NAME, TOC_NAME.toLowerCase()].includes(name.toLowerCase())) {
    throw new Error(`file must be a Markdown file name directly inside project-knowledge, without spaces or brackets, and not ${NOTES_NAME} or ${TOC_NAME}`);
  }
  const file = path.join(await projectPath(dir, KNOWLEDGE_DIR), name);
  const stat = await fs.lstat(file).catch(() => null);
  if (stat && !stat.isFile()) throw new Error(`file ${name} is not a regular file`);
  return file;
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
    if (replaceOnce(await readOrEmpty(file), passage, body) === null) throw new Error(`replaces must appear exactly once in ${name}`);
  } else if (replaces !== undefined && replaces !== null) {
    throw new Error('replaces is only for kind correction');
  }
  const list = await readCandidates(dir);
  const same = list.find((c) => c.file === name && c.text === body && c.replaces === passage);
  if (same) return { ok: true, id: same.id };
  const id = randomBytes(4).toString('hex');
  await writeAtomic(await projectPath(dir, `${CANDIDATES_DIR}/.gitignore`), '*\n');
  await writeCandidates(dir, [...list, { id, kind, file: name, text: body, replaces: passage, evidence: reason, at: Date.now() }]);
  return { ok: true, id };
}

/** Cindy 只把 TOC.md 的入口告诉新任务，不在索引里的文件基本读不到，所以写入知识时一并补上。 */
async function indexInToc(dir, name, content) {
  const file = await projectPath(dir, `${KNOWLEDGE_DIR}/${TOC_NAME}`);
  const toc = await readOrEmpty(file);
  if (toc.split(/[\s()`<>|[\]/]+/).includes(name)) return;
  const eol = /\r\n/.test(toc) ? '\r\n' : '\n';
  const prefix = toc === '' ? `# TOC${eol}${eol}` : toc.endsWith('\n') ? toc : toc + eol;
  const title = firstHeading(content);
  await writeAtomic(file, `${prefix}- [${name}](${name})${title ? ` - ${title}` : ''}${eol}`);
}

/** 用户确认一条候选：写进知识文件和索引，再从候选区移除。text 是用户改过的内容。 */
async function acceptCandidate({ dir, id, text }) {
  const list = await readCandidates(dir);
  const candidate = list.find((c) => c.id === id);
  if (!candidate) return { ok: false, code: 'CHANGED' };
  const body = text === undefined ? candidate.text : candidateText(text, 'text', 10000);
  const file = await candidateTarget(dir, candidate.file);
  const content = await readOrEmpty(file);
  const next = candidate.replaces ? replaceOnce(content, candidate.replaces, body) : appendLines(content, body.split('\n'));
  if (next === null) return { ok: false, code: 'STALE' };
  await writeAtomic(file, next);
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

// ---------- AI 的待办整理建议：只写进建议区，用户在看板里确认后才改待办 ----------
const SUGGEST_ACTIONS = new Set(['done', 'remove', 'duplicate', 'move', 'due']);
const MAX_SUGGESTIONS = 300;

async function readSuggestions(dir) {
  try {
    const list = JSON.parse((await readOrEmpty(await projectPath(dir, SUGGEST_FILE))) || '[]');
    // 文件谁都能改，格式不对的不显示。
    return Array.isArray(list) ? list.filter((s) => typeof s?.id === 'string' && SUGGEST_ACTIONS.has(s.action) && Number.isInteger(s.line) && typeof s.text === 'string' && typeof s.reason === 'string') : [];
  } catch (err) {
    if (err instanceof SyntaxError || err.code === OUTSIDE_PROJECT) return []; // 同 readCandidates
    throw err;
  }
}

async function writeSuggestions(dir, list) {
  await writeAtomic(await projectPath(dir, `${SUGGEST_DIR}/.gitignore`), '*\n');
  await writeAtomic(await projectPath(dir, SUGGEST_FILE), JSON.stringify(list, null, 2) + '\n');
}

/** 行号和原文都对得上、或原文唯一的未完成待办；否则 -1，不猜。 */
const locateOpen = (lines, todo) => locateBatch(lines, [{ line: todo?.line, text: todo?.text }])[0];

/** 「重复」要留下的那一条现在在哪：必须还没完成，而且不是要删的这条或它的子待办。找不到返回 -1。 */
function locateKeep(lines, target, keep) {
  const at = locateOpen(lines, keep);
  return at >= target && at < subtreeEnd(lines, target) ? -1 : at;
}

/** 给看板显示的建议：带上短标题，待办已被改过、对不上的标 changed。 */
async function listSuggestions(dir, content) {
  const list = await readSuggestions(dir);
  if (!list.length) return [];
  const lines = content.split(/\r?\n/);
  return list.map((s) => {
    const at = locateOpen(lines, s);
    const changed = at < 0 || (s.action === 'duplicate' && locateKeep(lines, at, s.keep) < 0);
    const { title, short } = todoMarks(s.text);
    const children = at < 0 ? 0 : lines.slice(at + 1, subtreeEnd(lines, at)).filter((l) => TODO_LINE.test(l)).length;
    return { ...s, title, ...(short ? { short } : {}), ...(children ? { children } : {}), ...(s.keep ? { keepTitle: ((k) => k.short ?? k.title)(todoMarks(s.keep.text)) } : {}), ...(changed ? { changed } : {}) };
  });
}

/** 提交一批建议，逐条核对；不合格的在 rejected 里说明原因，其余照收。同一条待办只留最新的一条建议。 */
async function suggestTodos({ dir, suggestions, today }) {
  if (!Array.isArray(suggestions) || !suggestions.length || suggestions.length > 50) throw new Error('suggestions must be 1-50 items');
  const lines = (await readOrEmpty(await projectPath(dir, DOCS.todos))).split(/\r?\n/);
  let list = await readSuggestions(dir);
  const rejected = [];
  let accepted = 0;
  suggestions.forEach((raw, index) => {
    try {
      if (!SUGGEST_ACTIONS.has(raw?.action)) throw new Error(`action must be one of ${[...SUGGEST_ACTIONS].join(', ')}`);
      const reason = candidateText(raw.reason, 'reason', 500);
      const at = locateOpen(lines, raw.todo);
      if (at < 0) throw new Error('todo was not found among the open to-dos; pass line and text exactly as list_todos returned them');
      const entry = { id: randomBytes(4).toString('hex'), action: raw.action, line: at, text: TODO_LINE.exec(lines[at])[4], reason, at: Date.now() };
      if (raw.action === 'due') {
        if (!parseYmd(raw.due) || raw.due < (today ?? localDate())) throw new Error('due must be YYYY-MM-DD, today or later');
        entry.due = raw.due;
      } else if (raw.action === 'move') {
        if (typeof raw.to?.id !== 'string' || path.resolve(raw.to.id) === path.resolve(dir)) throw new Error('to must be the id of another project');
        entry.to = { id: raw.to.id, label: String(raw.to.label ?? '') };
      } else if (raw.action === 'duplicate') {
        const keep = locateKeep(lines, at, raw.duplicate_of);
        if (keep < 0) throw new Error('duplicate_of must be another open to-do of the same project');
        entry.keep = { line: keep, text: TODO_LINE.exec(lines[keep])[4] };
        if (list.some((s) => s.action !== 'due' && s.line === keep && s.text === entry.keep.text)) throw new Error('duplicate_of already has a suggestion that would close, delete or move it');
      }
      if (entry.action !== 'due' && list.some((s) => s.keep?.line === at && s.keep.text === entry.text)) throw new Error('another suggestion keeps this to-do as the one to stay');
      const next = [...list.filter((s) => s.line !== at || s.text !== entry.text), entry];
      if (next.length > MAX_SUGGESTIONS) throw new Error(`at most ${MAX_SUGGESTIONS} suggestions can wait for confirmation`);
      list = next;
      accepted += 1;
    } catch (err) {
      rejected.push({ index, message: err.message });
    }
  });
  if (accepted) await writeSuggestions(dir, list);
  return { ok: true, accepted, waiting: list.length, rejected };
}

/**
 * 用户确认了若干条建议：照一次读到的内容核对全部，再从下往上逐条做，上面还没做的行号不变。
 * 对不上的、目标项目已不在 projects 里的都不动，逐条交回；做成的从建议区移除。
 */
async function applySuggestions({ dir, ids, projects = [], today }) {
  if (!Array.isArray(ids) || !ids.length) throw new Error('ids must not be empty');
  const list = await readSuggestions(dir);
  const chosen = list.filter((s) => ids.includes(s.id));
  const lines = (await readOrEmpty(await projectPath(dir, DOCS.todos))).split(/\r?\n/);
  const targets = locateBatch(lines, chosen);
  // 这一批里会被勾掉、删掉或移走的行（连同子待办）：不能再当作「留下的那条」。
  const leaving = new Set();
  chosen.forEach((s, i) => { if (targets[i] >= 0 && s.action !== 'due') for (let at = targets[i]; at < subtreeEnd(lines, targets[i]); at++) leaving.add(at); });
  const results = ids.filter((id) => !chosen.some((s) => s.id === id)).map((id) => ({ id, ok: false, code: 'CHANGED' }));
  for (const i of chosen.map((_, n) => n).sort((a, b) => targets[b] - targets[a])) {
    const s = chosen[i];
    const line = targets[i];
    const base = { id: s.id, action: s.action, title: todoMarks(s.text).title.slice(0, 180), before: s.text };
    const run = async () => {
      if (line < 0) return { ok: false, code: 'CHANGED' };
      if (s.action === 'move') {
        if (!projects.includes(s.to?.id)) return { ok: false, code: 'NO_PROJECT' };
        const moved = await moveTodo({ dir, line, text: s.text, to: s.to.id });
        return moved.ok && !moved.removed ? { ok: false, code: 'NOT_REMOVED' } : moved;
      }
      if (s.action === 'duplicate') {
        const keep = locateKeep(lines, line, s.keep);
        if (keep < 0 || leaving.has(keep)) return { ok: false, code: 'KEEP_GONE' };
      }
      const change = s.action === 'due' ? { due: s.due } : s.action === 'done' ? { done: true } : { remove: true };
      return (await batchTodos({ dir, items: [{ line, text: s.text }], change, today })).results[0];
    };
    results.push({ ...base, ...(await run().catch((err) => ({ ok: false, code: 'FAILED', message: err.message }))) });
  }
  const finished = new Set(results.filter((r) => r.ok || r.code === 'NOT_REMOVED').map((r) => r.id));
  if (finished.size) await writeSuggestions(dir, list.filter((s) => !finished.has(s.id)));
  return { ok: true, results };
}

/** 不采纳：只从建议区移除，待办不动。 */
async function dismissSuggestions({ dir, ids }) {
  if (!Array.isArray(ids)) throw new Error('ids must be an array');
  await writeSuggestions(dir, (await readSuggestions(dir)).filter((s) => !ids.includes(s.id)));
  return { ok: true };
}

// ---------- 项目守则：验收步骤和安全底线 ----------
// 和知识候选同一套流程：AI 只提交草稿，用户逐条确认、修改或忽略。不同的是每条都定完后才一次写成一个新文件：
// 目标文件已存在就不写，绝不往已有的守则里追加或覆盖。草稿和知识候选放同一个目录（自带 .gitignore）。
const RULES_FILE = `${CANDIDATES_DIR}/rules.json`;
const RULE_TARGETS = { verify: '.agents/skills/verify/SKILL.md', security: 'docs/SECURITY.md' };
const CLAUDE_VERIFY = '.claude/skills/verify'; // Claude Code 只从 .claude/skills 找技能
const RULE_SECTIONS = ['never', 'ask', 'allowed']; // 安全底线固定三栏；验收步骤的小标题由草稿自己写
const MAX_RULES = 60; // 每份守则最多等着确认的条数
const MAX_SIMILAR = 5;
const SKILL_DIRS = ['.agents/skills', '.claude/skills', '.codex/skills'];
const DOC_DIRS = ['.', '.github', 'docs', 'doc', KNOWLEDGE_DIR];
// 名字像、但不在标准位置的文件只当「可能是」，交给用户自己看，不判成有，也不判成没有。
const RULE_LIKE = {
  verify: /verif|acceptance|smoke|^testing\b|test[-_ ]?(?:plan|guide)|验收|驗收|测试(?:步骤|说明|指南|流程)|測試(?:步驟|說明|指南|流程)|検証|검증/i,
  security: /security|guardrail|安全|底线|底線|红线|紅線|セキュリティ|보안/i,
};
const RULE_HEADING = {
  verify: /verif|acceptance|test|验收|驗收|验证|驗證|测试|測試|検証|テスト|검증|테스트/i,
  security: /security|guardrail|never|安全|底线|底線|红线|紅線|禁止|セキュリティ|보안/i,
};

// 写进守则文件的固定文字，跟界面语言走。
const RULES_TEXT = {
  'zh-CN': { pointers: '项目守则', verify: '验收步骤', security: '安全底线', description: '改完这个项目、准备回报或上线前，照这里的步骤验收。', never: '绝对不做', ask: '先问再做', allowed: '可以直接做', source: (e) => `（出处：${e}）`, answered: (d) => `用户 ${d} 确认`, readVerify: '改完照着验', readSecurity: '动手前先读', stub: (f) => `完整步骤在 \`${f}\`，读那个文件并照做。` },
  'zh-TW': { pointers: '專案守則', verify: '驗收步驟', security: '安全底線', description: '改完這個專案、準備回報或上線前，照這裡的步驟驗收。', never: '絕對不做', ask: '先問再做', allowed: '可以直接做', source: (e) => `（出處：${e}）`, answered: (d) => `使用者 ${d} 確認`, readVerify: '改完照著驗', readSecurity: '動手前先讀', stub: (f) => `完整步驟在 \`${f}\`，讀那個檔案並照做。` },
  en: { pointers: 'Project Rules', verify: 'Verification steps', security: 'Safety rules', description: 'Follow these steps to verify a change in this project before reporting it done or releasing it.', never: 'Never do', ask: 'Ask first', allowed: 'Fine to do', source: (e) => ` (source: ${e})`, answered: (d) => `confirmed by the user on ${d}`, readVerify: 'follow after every change', readSecurity: 'read before you start', stub: (f) => `The full steps are in \`${f}\`. Read that file and follow it.` },
  ja: { pointers: 'プロジェクトのルール', verify: '検証手順', security: '安全ルール', description: 'このプロジェクトの変更を報告・公開する前に、この手順で検証する。', never: '絶対にしない', ask: '先に確認する', allowed: 'そのまま進めてよい', source: (e) => `（出典：${e}）`, answered: (d) => `${d} ユーザー確認`, readVerify: '変更後にこの手順で検証', readSecurity: '作業前に読む', stub: (f) => `手順の全文は \`${f}\` にあります。そのファイルを読んで従ってください。` },
  ko: { pointers: '프로젝트 규칙', verify: '검증 절차', security: '안전 규칙', description: '이 프로젝트의 변경을 보고하거나 배포하기 전에 이 절차로 검증한다.', never: '절대 하지 않음', ask: '먼저 물어보기', allowed: '바로 해도 됨', source: (e) => ` (출처: ${e})`, answered: (d) => `${d} 사용자 확인`, readVerify: '변경 후 이 절차로 검증', readSecurity: '작업 전에 읽기', stub: (f) => `전체 절차는 \`${f}\`에 있습니다. 그 파일을 읽고 따르세요.` },
  es: { pointers: 'Reglas del proyecto', verify: 'Pasos de verificación', security: 'Reglas de seguridad', description: 'Sigue estos pasos para verificar un cambio en este proyecto antes de darlo por terminado o publicarlo.', never: 'No hacer nunca', ask: 'Preguntar antes', allowed: 'Se puede hacer directamente', source: (e) => ` (fuente: ${e})`, answered: (d) => `confirmado por el usuario el ${d}`, readVerify: 'síguelos después de cada cambio', readSecurity: 'léelas antes de empezar', stub: (f) => `Los pasos completos están en \`${f}\`. Lee ese archivo y síguelo.` },
  fr: { pointers: 'Règles du projet', verify: 'Étapes de vérification', security: 'Règles de sécurité', description: 'Suivre ces étapes pour vérifier une modification de ce projet avant de la déclarer terminée ou de la publier.', never: 'Ne jamais faire', ask: 'Demander avant', allowed: 'Possible directement', source: (e) => ` (source : ${e})`, answered: (d) => `confirmé par l’utilisateur le ${d}`, readVerify: 'à suivre après chaque modification', readSecurity: 'à lire avant de commencer', stub: (f) => `Les étapes complètes sont dans \`${f}\`. Lisez ce fichier et suivez-le.` },
  de: { pointers: 'Projektregeln', verify: 'Prüfschritte', security: 'Sicherheitsregeln', description: 'Mit diesen Schritten eine Änderung an diesem Projekt prüfen, bevor sie als fertig gemeldet oder veröffentlicht wird.', never: 'Niemals tun', ask: 'Vorher fragen', allowed: 'Direkt erlaubt', source: (e) => ` (Quelle: ${e})`, answered: (d) => `vom Nutzer am ${d} bestätigt`, readVerify: 'nach jeder Änderung befolgen', readSecurity: 'vor Beginn lesen', stub: (f) => `Die vollständigen Schritte stehen in \`${f}\`. Lies diese Datei und halte dich daran.` },
  'pt-BR': { pointers: 'Regras do projeto', verify: 'Etapas de verificação', security: 'Regras de segurança', description: 'Siga estas etapas para verificar uma alteração neste projeto antes de dá-la como concluída ou publicá-la.', never: 'Nunca fazer', ask: 'Perguntar antes', allowed: 'Pode fazer direto', source: (e) => ` (fonte: ${e})`, answered: (d) => `confirmado pelo usuário em ${d}`, readVerify: 'siga após cada alteração', readSecurity: 'leia antes de começar', stub: (f) => `As etapas completas estão em \`${f}\`. Leia esse arquivo e siga-o.` },
  'pt-PT': { pointers: 'Regras do projeto', verify: 'Passos de verificação', security: 'Regras de segurança', description: 'Siga estes passos para verificar uma alteração neste projeto antes de a dar como concluída ou de a publicar.', never: 'Nunca fazer', ask: 'Perguntar antes', allowed: 'Pode fazer diretamente', source: (e) => ` (fonte: ${e})`, answered: (d) => `confirmado pelo utilizador em ${d}`, readVerify: 'siga após cada alteração', readSecurity: 'leia antes de começar', stub: (f) => `Os passos completos estão em \`${f}\`. Leia esse ficheiro e siga-o.` },
};

// 守则会随 git 提交，草稿里不许带账号口令和个人信息。只认明显的写法，提示词里另外要求 AI 自己避开。
const SENSITIVE = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|LTAI\w{12,}|xox[abprs]-[\w-]{10,}|eyJ[\w-]{10,}\.[\w-]{10,}\.)/, 'an access key'],
  [/:\/\/[^\s/:@]+:[^\s/@]+@/, 'credentials in a URL'],
  [/(?:passw(?:or)?d|pwd|passphrase|secret|token|api[-_ ]?key|access[-_ ]?key|密码|密碼|口令|密钥|密鑰|秘钥)["'`”」]?\s*(?:[:：=]|是|为|為)\s*["'`“「]?(?=[\w!@#$%^&*+.~-]*\d)[\w!@#$%^&*+.~-]{6,}/i, 'a password or token'],
  [/(?:passw(?:or)?d|pwd|passphrase|密码|密碼|口令)\s+["'`“「]?(?=[\w!@#$%^&*+.~-]*\d)(?=[\w!@#$%^&*+.~-]*[a-z])[\w!@#$%^&*+.~-]{6,}/i, 'a password'],
  [/(?<!\d)1[3-9]\d{9}(?!\d)/, 'a phone number'],
  [/(?<!\d)\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\w)/, 'an ID number'],
  [/(?<![\w.+-])(?!git@)[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/i, 'an email address'],
];
const sensitiveIn = (text) => SENSITIVE.find(([re]) => re.test(text))?.[1] ?? null;

/** rel 处有没有东西。悬空链接、目录、指向项目外的都算「有但读不了」：不能当成没有，更不能往上写。 */
async function ruleEntry(dir, rel) {
  try {
    await fs.lstat(path.join(dir, rel));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    return { path: rel, unreadable: true };
  }
  const stat = await projectPath(dir, rel).then((file) => fs.stat(file)).catch(() => null);
  return stat?.isFile() ? { path: rel, ...(stat.size ? {} : { empty: true }) } : { path: rel, unreadable: true };
}

const namesIn = (dir, rel) => projectPath(dir, rel).then((p) => fs.readdir(p, { withFileTypes: true })).catch(() => []);

/** 名字或标题相近的内容：别处的技能、文档，以及 AGENTS.md / CLAUDE.md 里的小节。 */
async function similarRules(dir, docs) {
  const out = { verify: [], security: [] };
  const add = (rel, name) => {
    for (const id of Object.keys(out)) if (RULE_LIKE[id].test(name) && !out[id].some((x) => x.path === rel)) out[id].push({ path: rel });
  };
  for (const base of SKILL_DIRS) {
    for (const entry of await namesIn(dir, base)) {
      const rel = `${base}/${entry.name}/SKILL.md`;
      if (Object.values(RULE_LIKE).some((re) => re.test(entry.name)) && (await ruleEntry(dir, rel))) add(rel, entry.name);
    }
  }
  for (const base of DOC_DIRS) {
    for (const entry of await namesIn(dir, base)) {
      if (!entry.isDirectory() && /\.(?:md|markdown|txt)$/i.test(entry.name)) add(base === '.' ? entry.name : `${base}/${entry.name}`, entry.name);
    }
  }
  for (const [rel, content] of docs) {
    for (const line of content.split(/\r?\n/)) {
      const heading = HEADING.exec(line)?.[1];
      if (!heading) continue;
      for (const id of Object.keys(out)) if (RULE_HEADING[id].test(heading) && !out[id].some((x) => x.path === rel)) out[id].push({ path: rel, heading: heading.slice(0, 80) });
    }
  }
  return out;
}

// 指向认路径，不认标题：用户或 AI 自己写的说法不一样，也算有。
const mentionsRule = (content, id) => content.includes(RULE_TARGETS[id]) || (id === 'verify' && /\.(?:agents|claude)\/skills\/verify\b/.test(content));

/** 每份守则的情况：ready 有 / unreadable 有但读不了 / similar 只找到相近的 / none 没有。pointed 是新任务从说明文件里能不能找到它。 */
async function rulesStatus(dir) {
  const [agents, claude] = (await Promise.all([readWhole(dir, DOCS.agents), readWhole(dir, DOCS.claude)])).map((doc) => doc?.content ?? '');
  const similar = await similarRules(dir, [[DOCS.agents, agents], [DOCS.claude, claude]]);
  const out = {};
  for (const id of Object.keys(RULE_TARGETS)) {
    const found = [];
    for (const rel of [RULE_TARGETS[id], ...(id === 'verify' ? [`${CLAUDE_VERIFY}/SKILL.md`] : [])]) {
      const entry = await ruleEntry(dir, rel);
      if (entry) found.push(entry);
    }
    const hit = found.find((x) => !x.unreadable) ?? found[0];
    if (hit) {
      const pointed = mentionsRule(agents, id) && (importsAgents(claude) || mentionsRule(claude, id));
      out[id] = { state: hit.unreadable ? 'unreadable' : 'ready', path: hit.path, pointed, ...(hit.empty ? { empty: true } : {}) };
    } else {
      const list = similar[id];
      out[id] = { state: list.length ? 'similar' : 'none', path: RULE_TARGETS[id], similar: list.slice(0, MAX_SIMILAR), more: Math.max(0, list.length - MAX_SIMILAR) };
    }
  }
  return out;
}

/** 只能打开状态里列出来的文件，页面传别的路径不读。 */
async function readRule({ dir, path: rel }) {
  const status = await rulesStatus(dir);
  const listed = Object.values(status).flatMap((s) => (s.state === 'ready' ? [s.path] : (s.similar || []).map((x) => x.path)));
  const doc = listed.includes(rel) ? await readDoc(dir, rel) : null;
  if (!doc) throw new Error(`${rel} cannot be opened`);
  return doc;
}

async function readRuleDrafts(dir) {
  try {
    const list = JSON.parse((await readOrEmpty(await projectPath(dir, RULES_FILE))) || '[]');
    const text = (v) => typeof v === 'string';
    return Array.isArray(list) ? list.filter((r) => text(r?.id) && Object.hasOwn(RULE_TARGETS, r.target) && text(r.section) && text(r.evidence) && (text(r.text) || text(r.question))) : [];
  } catch (err) {
    if (err instanceof SyntaxError || err.code === OUTSIDE_PROJECT) return []; // 同 readCandidates
    throw err;
  }
}

async function writeRuleDrafts(dir, list) {
  await writeAtomic(await projectPath(dir, `${CANDIDATES_DIR}/.gitignore`), '*\n');
  await writeAtomic(await projectPath(dir, RULES_FILE), JSON.stringify(list, null, 2) + '\n');
}

function ruleSection(target, value) {
  if (target === 'security') {
    if (!RULE_SECTIONS.includes(value)) throw new Error(`section must be one of ${RULE_SECTIONS.join(', ')} for target security`);
    return value;
  }
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').replace(/^[#\s]+/, '').trim() : '';
  if (!text || text.length > 60) throw new Error('section must be a heading of 1-60 characters');
  return text;
}

/** AI 提交守则草稿：能用的留下，不能用的逐条说明原因。守则文件已经有了就整批不收。 */
async function proposeRules({ dir, target, items = [], questions = [] }) {
  if (!Object.hasOwn(RULE_TARGETS, target)) throw new Error('target must be verify or security');
  if (!Array.isArray(items) || !Array.isArray(questions) || !(items.length + questions.length)) throw new Error('pass at least one entry in items or questions');
  const now = (await rulesStatus(dir))[target];
  if (now.state === 'ready' || now.state === 'unreadable') throw new Error(`${now.path} already exists in this project and is never overwritten; nothing was proposed`);
  const list = await readRuleDrafts(dir);
  const rejected = [];
  let accepted = 0;
  const take = (kind, index, build) => {
    try {
      const entry = build();
      // 只说是哪一类，不把内容再带回对话里
      const found = sensitiveIn([entry.section, entry.text, entry.question, entry.evidence].filter(Boolean).join('\n'));
      if (found) throw new Error(`it looks like it contains ${found}; leave out credentials and personal data, in evidence too`);
      if (list.some((r) => r.target === target && (entry.question ? r.question === entry.question : r.text === entry.text))) return;
      if (list.filter((r) => r.target === target).length >= MAX_RULES) throw new Error(`at most ${MAX_RULES} entries can wait for confirmation`);
      list.push({ id: randomBytes(4).toString('hex'), target, ...entry, at: Date.now() });
      accepted += 1;
    } catch (err) {
      rejected.push({ kind, index, message: err.message });
    }
  };
  items.forEach((raw, i) => take('item', i, () => ({ section: ruleSection(target, raw?.section), text: candidateText(raw?.text, 'text', 2000), evidence: candidateText(raw?.evidence, 'evidence', 500) })));
  questions.forEach((raw, i) => take('question', i, () => ({
    section: ruleSection(target, raw?.section),
    question: candidateText(raw?.question, 'question', 500),
    evidence: raw?.evidence === undefined ? '' : candidateText(raw.evidence, 'evidence', 500),
  })));
  if (accepted) await writeRuleDrafts(dir, list);
  return { ok: true, accepted, waiting: list.filter((r) => r.target === target && !r.accepted).length, rejected };
}

/** 用户定一条草稿：确认（text、section 是改过的内容；问题必须给出回答）。 */
async function acceptRule({ dir, id, text, section, today }) {
  const list = await readRuleDrafts(dir);
  const rule = list.find((r) => r.id === id);
  if (!rule) return { ok: false, code: 'CHANGED' };
  if (text !== undefined || rule.text === undefined) rule.text = candidateText(text, 'text', 2000);
  if (section !== undefined) rule.section = ruleSection(rule.target, section);
  if (sensitiveIn(`${rule.section}\n${rule.text}`)) return { ok: false, code: 'SENSITIVE' };
  rule.accepted = true;
  if (rule.question) rule.answered = DATE.test(today) ? today : localDate();
  await writeRuleDrafts(dir, list);
  return { ok: true };
}

async function rejectRules({ dir, ids }) {
  if (!Array.isArray(ids)) throw new Error('ids must be an array');
  const list = await readRuleDrafts(dir);
  const rest = list.filter((r) => !ids.includes(r.id));
  if (rest.length === list.length) return { ok: false, code: 'CHANGED' };
  await writeRuleDrafts(dir, rest);
  return { ok: true };
}

/** 确认过的条目排成文件。一行的写成列表项；带命令块的多行内容原样成段，出处跟在后面。 */
function ruleContent(target, rules, lang) {
  const T = RULES_TEXT[lang] ?? RULES_TEXT.en;
  const sections = target === 'security' ? RULE_SECTIONS : [...new Set(rules.map((r) => r.section))];
  const blocks = target === 'verify' ? [`---\nname: verify\ndescription: ${T.description}\n---`] : [];
  blocks.push(`# ${T[target]}`);
  for (const section of sections) {
    const rows = rules.filter((r) => r.section === section);
    if (!rows.length) continue;
    blocks.push(`## ${target === 'security' ? T[section] : section}`);
    let list = null;
    for (const r of rows) {
      const source = T.source((r.answered ? T.answered(r.answered) : r.evidence).replace(/\s+/g, ' '));
      // 回答常常只有「可以」两个字，连同问题一起写才看得懂
      const body = r.question ? `${r.question}${r.text.includes('\n') ? '\n\n' : ' '}${r.text}` : r.text;
      if (body.includes('\n')) {
        blocks.push(`${body}\n\n${source.trim()}`);
        list = null;
      } else {
        const row = `- ${body.replace(/^(?:[-*+]|\d+[.)])\s+/, '')}${source}`;
        if (list === null) list = blocks.push(row) - 1;
        else blocks[list] += `\n${row}`;
      }
    }
  }
  return `${blocks.join('\n\n')}\n`;
}

/** 说明文件的原文。不是 UTF-8 的读出来再写回去会弄坏原有内容，宁可不动。 */
async function guideText(file) {
  const raw = await fs.readFile(file).catch((err) => { if (err.code === 'ENOENT') return Buffer.alloc(0); throw err; });
  const text = raw.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(raw)) throw new Error(`${path.basename(file)} is not UTF-8 text, so it was left unchanged`);
  return text;
}

/** 往说明文件里加指向，只加没有的。已有另一份守则的指向时紧跟在它后面，不再起一节。没有要加的返回 null。 */
function addRuleLines(content, rules, lang) {
  const T = RULES_TEXT[lang] ?? RULES_TEXT.en;
  const missing = rules.filter(({ id }) => !mentionsRule(content, id));
  if (!missing.length) return null;
  const colon = /^zh|^ja/.test(lang) ? '：' : ': ';
  const rows = missing.map(({ id, path: rel }) => `- ${T[id]}${colon}\`${rel}\`${/^zh|^ja/.test(lang) ? `（${T[id === 'verify' ? 'readVerify' : 'readSecurity']}）` : ` (${T[id === 'verify' ? 'readVerify' : 'readSecurity']})`}`);
  const parts = content.split(/(\r?\n)/);
  const title = parts.findIndex((line) => line === `## ${T.pointers}`);
  const at = title < 0 ? -1 : parts.findIndex((line, i) => i > title && i % 2 === 0 && /^- /.test(line) && Object.keys(RULE_TARGETS).some((id) => mentionsRule(line, id)));
  if (at < 0) {
    const lines = [`## ${T.pointers}`, '', ...rows];
    return { lines, next: appendLines(content, lines) };
  }
  const eol = parts[at + 1] || (/\r\n/.test(content) ? '\r\n' : '\n');
  parts[at] += rows.map((row) => eol + row).join('');
  return { lines: rows, next: parts.join('') };
}

/** AGENTS.md 和 CLAUDE.md 各要加什么。CLAUDE.md 已导入 AGENTS.md，或两者是同一个文件时不用再加。 */
async function pointerPlan(dir, rules, lang) {
  const agentsFile = await projectPath(dir, DOCS.agents);
  const claudeFile = await projectPath(dir, DOCS.claude);
  const [agents, claude] = await Promise.all([guideText(agentsFile), guideText(claudeFile)]);
  const plan = [];
  const push = (rel, file, content, change) => change && plan.push({ path: rel, file, action: content === '' ? 'create' : 'add', ...change });
  push(DOCS.agents, agentsFile, agents, addRuleLines(agents, rules, lang));
  if (claudeFile !== agentsFile && !importsAgents(claude)) {
    push(DOCS.claude, claudeFile, claude, claude === '' ? { lines: ['@AGENTS.md'], next: '@AGENTS.md\n' } : addRuleLines(claude, rules, lang));
  }
  return plan;
}

/**
 * 算出要写什么、写到哪。target 是要新建的守则；不传就只给已有的守则补指向。
 * 返回的 token 盖住全部内容：写入时重算一遍，对不上就说明预览之后又变了。
 */
async function rulePlan(dir, target, lang) {
  const status = await rulesStatus(dir);
  let content = null;
  let link = false;
  let rules;
  if (target) {
    if (!Object.hasOwn(RULE_TARGETS, target)) throw new Error('target must be verify or security');
    if (status[target].state === 'ready' || status[target].state === 'unreadable') return { ok: false, code: 'EXISTS', path: status[target].path };
    const drafts = (await readRuleDrafts(dir)).filter((r) => r.target === target);
    if (!drafts.length || drafts.some((r) => !r.accepted)) return { ok: false, code: 'PENDING' };
    content = ruleContent(target, drafts, lang);
    // .claude/skills 本身就链接到 .agents/skills 时，写好后那边自然就有，不用再建
    link = target === 'verify' && !(await ruleEntry(dir, CLAUDE_VERIFY)) && (await projectPath(dir, path.dirname(CLAUDE_VERIFY))) !== (await projectPath(dir, '.agents/skills'));
    rules = [{ id: target, path: RULE_TARGETS[target] }];
  } else {
    rules = Object.entries(status).filter(([, s]) => s.state === 'ready' && !s.pointed).map(([id, s]) => ({ id, path: s.path }));
  }
  const pointers = await pointerPlan(dir, rules, lang);
  const file = content === null ? null : { path: RULE_TARGETS[target], content };
  const token = createHash('sha256').update(JSON.stringify([file, link, pointers.map((p) => [p.path, p.next])])).digest('hex');
  return { ok: true, file, link, pointers, token };
}

async function previewRules({ dir, target = null, lang }) {
  const plan = await rulePlan(dir, target, lang);
  if (!plan.ok) return plan;
  return { ...plan, link: plan.link ? { path: CLAUDE_VERIFY, to: path.posix.dirname(RULE_TARGETS.verify) } : null, pointers: plan.pointers.map(({ path: rel, action, lines }) => ({ path: rel, action, lines })) };
}

/** 让 Claude Code 也读到验收步骤：用相对软链接；系统不让建（多见于 Windows）就放一份只写着去哪读的 SKILL.md。 */
async function linkClaudeVerify(dir, lang) {
  const parent = await projectPath(dir, path.dirname(CLAUDE_VERIFY));
  await fs.mkdir(parent, { recursive: true });
  const target = await projectPath(dir, path.dirname(RULE_TARGETS.verify));
  const at = path.join(parent, path.basename(CLAUDE_VERIFY));
  try {
    await fs.symlink(path.relative(parent, target), at, 'dir');
  } catch (err) {
    if (err.code === 'EEXIST') return;
    const T = RULES_TEXT[lang] ?? RULES_TEXT.en;
    await fs.mkdir(at);
    await createExclusive(path.join(at, 'SKILL.md'), `---\nname: verify\ndescription: ${T.description}\n---\n\n${T.stub(RULE_TARGETS.verify)}\n`, { encoding: 'utf8' });
  }
}

/** 用户看过预览后写入。守则文件只新建，已存在时 createExclusive 会失败；说明文件只加行。 */
async function writeRules({ dir, target = null, lang, token }) {
  const plan = await rulePlan(dir, target, lang);
  if (!plan.ok) return plan;
  if (plan.token !== token) return { ok: false, code: 'CHANGED' };
  if (plan.file) {
    const folder = await projectPath(dir, path.dirname(plan.file.path));
    await fs.mkdir(folder, { recursive: true });
    await createExclusive(path.join(folder, path.basename(plan.file.path)), plan.file.content, { encoding: 'utf8' });
    // 文件已经写好，草稿就算用完；后面加指向万一失败，看板上还能单独补。
    await writeRuleDrafts(dir, (await readRuleDrafts(dir)).filter((r) => r.target !== target));
    if (plan.link) await linkClaudeVerify(dir, lang);
  }
  for (const p of plan.pointers) await writeAtomic(p.file, p.next);
  return { ok: true, files: [plan.file?.path, ...plan.pointers.map((p) => p.path)].filter(Boolean) };
}

/** 在 AGENTS.md 加入项目资料入口，并确保 CLAUDE.md 导入 AGENTS.md；已有的不重复加。 */
async function addEntry({ dir, lang }) {
  // CLAUDE.md / AGENTS.md 常是互相指向的软链接：projectPath 给出链接指向的真实文件，写到那里，不把链接替换成普通文件。
  const agentsFile = await projectPath(dir, DOCS.agents);
  const agents = await readOrEmpty(agentsFile);
  let agentsResult = 'exists';
  if (!hasEntry(agents)) {
    await writeAtomic(agentsFile, appendLines(agents, ENTRY[lang] ?? ENTRY.en));
    agentsResult = agents === '' ? 'created' : 'added';
  }
  // 先写 AGENTS.md 再读 CLAUDE.md：两者是同一个文件（软链接）时，这里已能读到入口，不会重复写。
  const claudeFile = await projectPath(dir, DOCS.claude);
  const claude = await readOrEmpty(claudeFile);
  let claudeResult = 'exists';
  if (!importsAgents(claude) && !hasEntry(claude)) {
    await writeAtomic(claudeFile, appendLines(claude, ['@AGENTS.md']));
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

/** 输入框 @ 引用的候选：资料库文档和未完成的待办（顺带返回资料和知识候选条数供首页推荐复用）。只读文件，不跑 git，保证 2 秒内答完。 */
async function references({ dir }) {
  const [todos, knowledge, notes, candidates] = await Promise.all([
    readWhole(dir, DOCS.todos),
    listKnowledge(dir),
    readWhole(dir, DOCS.notes),
    readCandidates(dir),
  ]);
  const hasNotes = Boolean(notes?.content.trim());
  const noteCount = hasNotes ? parseNotes(notes.content).length : 0;
  const open = fitBytes(todos ? parseTodos(todos.content).filter((t) => !t.done).map(openFields) : [], MAX_REPLY * 0.8);
  return {
    knowledge: knowledge.map(({ name, title }) => ({ name, title })),
    notes: hasNotes,
    noteCount,
    candidateCount: candidates.length,
    todos: open.items,
    hidden: open.hidden,
  };
}

const LIST_BYTES = 40 * 1024; // 一次给 AI 太多会被它的客户端截掉，分页给

/** 给 AI list_todos 工具用的结构化待办查询。只读文件，不跑 git。没给全时 truncated 为真，nextOffset 是下一页的起点。 */
async function listTodos({ dir, status = 'open', includeSubtodos = true, limit = 50, offset = 0 }) {
  if (!['open', 'waiting', 'done', 'all'].includes(status)) throw new Error('status must be open, waiting, done or all');
  const max = Number.isInteger(limit) ? Math.max(1, Math.min(200, limit)) : 50;
  const start = Number.isInteger(offset) && offset > 0 ? offset : 0;
  const doc = await readWhole(dir, DOCS.todos);
  let items = doc ? parseTodos(doc.content) : [];
  if (status === 'open') items = items.filter((t) => !t.done);
  else if (status === 'waiting') items = items.filter((t) => !t.done && t.waiting);
  else if (status === 'done') items = items.filter((t) => t.done);
  if (includeSubtodos === false) items = items.filter((t) => t.parent === null);
  // 短标题只给页面用；AI 拿原文。单独一条就超过上限时也照给，免得翻不过去。
  const page = items.slice(start, start + max).map(({ short, ...t }) => t);
  const todos = fitBytes(page, LIST_BYTES).items;
  if (!todos.length && page.length) todos.push(page[0]);
  const next = start + todos.length;
  return { total: items.length, truncated: next < items.length, nextOffset: next < items.length ? next : null, todos };
}

/** 不切开多字节字符的截断位置。 */
function cutUtf8(buf, max) {
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return end;
}

/** 读单条收集的资料（手机端轻看板按需展开全文用），限制在 28 KB 内。 */
async function readNote({ dir, id }) {
  if (typeof id !== 'string' || !NOTE_HEADING.test(`## ${id}`)) throw new Error('invalid note id');
  const doc = await readWhole(dir, DOCS.notes);
  const note = doc ? parseNotes(doc.content).find((n) => n.id === id) : null;
  if (!note) return null;
  const max = 28 * 1024;
  const buf = Buffer.from(note.text, 'utf8');
  if (buf.length <= max) return { id: note.id, at: note.at, text: note.text, truncated: false };
  return { id: note.id, at: note.at, text: buf.toString('utf8', 0, cutUtf8(buf, max)), truncated: true };
}

/** 对上查找词的待办，连同它们的各级父项和子待办（只是带出来的标 ctx）。规则和桌面的筛选一致：每个词都要对上，分组名也算。 */
function findTodos(todos, terms) {
  const byLine = new Map(todos.map((t) => [t.line, t]));
  const hits = new Set(todos.filter((t) => snippetOf(`${t.text}\n${t.group || ''}`, terms) !== null).map((t) => t.line));
  const shown = new Set(hits);
  for (const t of todos) {
    for (let p = byLine.get(t.parent); p; p = byLine.get(p.parent)) {
      if (hits.has(t.line)) shown.add(p.line);
      else if (hits.has(p.line)) shown.add(t.line);
    }
  }
  const list = todos.filter((t) => shown.has(t.line)).map((t) => {
    if (!hits.has(t.line)) return { ...t, ctx: true };
    // 命中的字被短标题折叠掉时，带上命中处的一段。
    const snippet = t.short && snippetOf(`${t.short}\n${t.group || ''}`, terms) === null ? snippetOf(t.text, terms) : null;
    return snippet ? { ...t, snippet } : t;
  });
  return { list, count: hits.size };
}

/** 知识库文件：文件名、标题或 Markdown 正文对上查找词的，正文对上时带一段原文。 */
async function findKnowledge(dir, files, terms) {
  const out = [];
  for (const file of files) {
    const doc = file.kind === 'md' ? await readWhole(dir, `${KNOWLEDGE_DIR}/${file.name}`) : null;
    const snippet = doc && snippetOf(doc.content, terms);
    if (snippet) out.push({ ...file, snippet });
    else if (snippetOf(`${file.name}\n${file.title || ''}`, terms) !== null) out.push(file);
  }
  return out;
}

const findTerms = (find) => String(find ?? '').slice(0, 200).toLowerCase().split(/\s+/).filter(Boolean);
const matchNotes = (notes, terms) => (terms.length ? notes.filter((n) => snippetOf(`${n.at}\n${n.text}`, terms) !== null) : notes);
/** 手机资料列表里的一条：开头一段；在查找时露出对上的那一段。 */
const noteRow = ({ id, at, text }, terms) => ({ id, at, preview: (terms.length && snippetOf(text, terms)) || text.slice(0, 180), more: !terms.length && text.length > 180 });

/** 手机端资料列表往下翻：接着 after 那一条往下；它刚被删掉时按已经列出的条数 from 接着。more 是这一页之后还有几条。 */
async function mobileNotes({ dir, from = 0, after = '', limit = 60, find = '' }) {
  const max = Number.isInteger(limit) ? Math.max(1, Math.min(80, limit)) : 60; // main.js 再按大小分页
  const terms = findTerms(find);
  const doc = await readWhole(dir, DOCS.notes);
  const notes = matchNotes(doc ? parseNotes(doc.content) : [], terms);
  const count = Number.isInteger(from) && from > 0 ? from : 0;
  const start = notes[count - 1]?.id === after ? count : notes.findLastIndex((n) => n.id === after) + 1 || count;
  const page = notes.slice(start, start + max).map((n) => noteRow(n, terms));
  return { notes: page, more: Math.max(0, notes.length - start - page.length) };
}

/** 手机端轻看板单项目快照：裁剪体量，确保 JSON 远低于 40 KiB。find 有内容时只交回对上的待办、资料和文档。 */
async function mobileSnapshot({ dir, offset = 0, limit = 60, find = '' }) {
  const start = Number.isInteger(offset) && offset >= 0 ? offset : 0;
  const max = Number.isInteger(limit) ? Math.max(1, Math.min(80, limit)) : 60; // main.js 再按大小分页
  const terms = findTerms(find);
  const [todosDoc, notesDoc, files, candidates] = await Promise.all([
    readWhole(dir, DOCS.todos), readWhole(dir, DOCS.notes), listKnowledge(dir), readCandidates(dir),
  ]);
  const allTodos = todosDoc ? parseTodos(todosDoc.content) : [];
  const openTodos = allTodos.filter((t) => !t.done);
  const doneTodos = allTodos.filter((t) => t.done);
  let ordered = [...openTodos.filter((t) => !t.waiting), ...openTodos.filter((t) => t.waiting), ...doneTodos];
  let notes = notesDoc ? parseNotes(notesDoc.content) : [];
  let knowledge = files;
  let found = null;
  if (terms.length) {
    const todos = findTodos(ordered, terms);
    ordered = todos.list;
    notes = matchNotes(notes, terms);
    knowledge = await findKnowledge(dir, files, terms);
    found = { todos: todos.count, docs: notes.length + knowledge.length };
  }
  let repo = null;
  if (!start && (await git(dir, ['rev-parse', '--is-inside-work-tree'])) === 'true') { // 往后翻只要待办，不再查 Git
    const [branchName, porcelain] = await Promise.all([
      git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
      git(dir, ['status', '--porcelain=v1']),
    ]);
    repo = { branch: branchName, changedFiles: porcelain ? porcelain.split('\n').length : 0 };
  }
  return {
    todos: ordered.slice(start, start + max),
    totalTodos: ordered.length,
    todosRev: createHash('sha256').update(todosDoc?.content ?? '').digest('hex').slice(0, 16), // 手机靠它认出几页是不是同一份清单
    openCount: openTodos.length,
    doneCount: doneTodos.length,
    notes: notes.slice(0, 20).map((n) => noteRow(n, terms)),
    totalNotes: notes.length,
    knowledge: knowledge.slice(0, 60).map(({ name, kind, title, size, snippet }) => ({ name, kind, title, size, ...(snippet ? { snippet } : {}) })),
    totalKnowledge: knowledge.length,
    ...(found ? { found } : {}),
    candidates: candidates.length,
    git: repo,
  };
}

// ---------- 定时日报 / 周报：写进收集箱的 .cindy/reports/，不放进资料库 ----------
const REPORTS_DIR = '.cindy/reports';
// 文件名：类型-日期.md，类型是界面语言的「日报」「周报」等（字母、数字、空格、下划线、连字符），日期是 YYYY-MM-DD。
const REPORT_NAME = /^[\p{L}\p{N}_ -]{1,30}-\d{4}-\d{2}-\d{2}\.md$/u;
const MAX_REPORT = 512 * 1024;

function reportFile(name) {
  if (typeof name !== 'string' || !REPORT_NAME.test(name) || name !== name.trim()) throw new Error('name must look like daily-2026-12-10.md');
  return path.join(REPORTS_DIR, name);
}

/**
 * 写一份报告。同名文件已存在就不写（用户可能改过），返回 existed:true。
 * 每一步都重新核对路径：reports 目录建好后再算一次真实路径，确认仍在项目里；文件本身独占新建，名字上已有文件或软链接都不覆盖。
 */
async function writeReport({ dir, name, content }) {
  const rel = reportFile(name);
  if (typeof content !== 'string' || !content || Buffer.byteLength(content) > MAX_REPORT) throw new Error('content must be 1 byte to 512 KB');
  await fs.mkdir(await projectPath(dir, REPORTS_DIR), { recursive: true });
  const folder = await projectPath(dir, REPORTS_DIR);
  const file = await projectPath(dir, rel);
  if (path.dirname(file) !== folder) throw outsideProject(rel);
  try {
    await createExclusive(file, content, { encoding: 'utf8' });
  } catch (err) {
    if (err.code === 'EEXIST') return { ok: true, existed: true };
    throw err;
  }
  return { ok: true, existed: false };
}

/** 读一份报告；不存在返回 null。 */
async function readReport({ dir, name }) {
  const doc = await readDoc(dir, reportFile(name));
  return doc && { content: doc.content, truncated: doc.truncated };
}

/** 本项目看板页：未完成的待办、资料库文档、最近 3 条收集的资料、待确认的知识数。只读文件，不跑 git。 */
async function panel({ dir }) {
  const [todosDoc, notesDoc, knowledge, candidates] = await Promise.all([
    readWhole(dir, DOCS.todos), readWhole(dir, DOCS.notes), listKnowledge(dir), readCandidates(dir),
  ]);
  const todos = todosDoc ? parseTodos(todosDoc.content) : [];
  const notes = notesDoc ? parseNotes(notesDoc.content) : [];
  const open = fitBytes(todos.filter((t) => !t.done).map(openFields), MAX_REPLY / 2);
  return {
    todos: open.items,
    hidden: open.hidden,
    doneCount: todos.filter((t) => t.done).length,
    knowledge: knowledge.map(({ name, title, mtimeMs }) => ({ name, title, mtimeMs })),
    notes: notes.slice(0, 3).map(({ id, at, text }) => ({ id, at, text: text.slice(0, 300) })),
    noteCount: notes.length,
    candidates: candidates.length,
  };
}

/** 任务工作目录的当前分支（本项目看板页标题下显示）。只在登记的项目目录里面跑 git；不是 git 仓库时为 null。 */
async function branch({ dir, workdir }) {
  const rel = typeof workdir === 'string' && path.isAbsolute(workdir) ? path.relative(dir, workdir) : null;
  if (rel === null || rel.startsWith('..') || path.isAbsolute(rel)) return { branch: null };
  return { branch: (await git(workdir, ['rev-parse', '--abbrev-ref', 'HEAD'])) || null };
}

const METHODS = {
  'project/references': references,
  'project/todos': listTodos,
  'project/stale-todos': staleTodos,
  'project/pickable': pickable,
  'project/read-note': readNote,
  'project/mobile-snapshot': mobileSnapshot,
  'project/mobile-notes': mobileNotes,
  'project/panel': panel,
  'project/branch': branch,
  'project/snapshot': snapshot,
  'project/summary': summary,
  'project/health': health,
  'project/activity': activity,
  'project/brief': brief,
  'project/search': search,
  'project/read-knowledge': readKnowledge,
  'project/update-todo': serialized(updateTodo),
  'project/batch-todos': serialized(batchTodos),
  'project/restore-todos': serialized(restoreTodos),
  'project/add-todo': serialized(addTodo),
  'project/add-note': serialized(addNote),
  'project/move-todo': serialized(moveTodo),
  'project/move-note': serialized(moveNote),
  'project/edit-note': serialized(editNote),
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
  'project/read-rule': readRule,
  'project/propose-rules': serialized(proposeRules),
  'project/accept-rule': serialized(acceptRule),
  'project/reject-rules': serialized(rejectRules),
  'project/preview-rules': serialized(previewRules),
  'project/write-rules': serialized(writeRules),
  'project/suggest-todos': serialized(suggestTodos),
  'project/apply-suggestions': serialized(applySuggestions),
  'project/dismiss-suggestions': serialized(dismissSuggestions),
  'project/create-worktree': serialized(createWorktree),
  'project/write-report': serialized(writeReport),
  'project/read-report': readReport,
  'project/remove-worktree': serialized(removeWorktree),
  // 下面两个不针对某个项目，不带 dir
  'deleted/list': serialized(listDeleted),
  'deleted/purge': serialized(purgeDeleted),
};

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
  if (request.method.startsWith('project/') && (typeof dir !== 'string' || !path.isAbsolute(dir))) {
    reply({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'dir must be an absolute path' } });
    return;
  }
  try {
    reply({ jsonrpc: '2.0', id: request.id, result: await method(request.params) });
  } catch (err) {
    reply({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: err.message } });
  }
});
