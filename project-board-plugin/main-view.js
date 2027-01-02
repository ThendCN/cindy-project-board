'use strict';
// 项目看板主视图。所有宿主能力经电子脑（main.js）代办；这里只画界面、发请求。

// 界面文案在 main-view-i18n.js（STRINGS）。
const FILES = ['readme', 'agents', 'claude']; // 折叠在资料库底部的配置文件
const ALL = '__all__'; // 项目下拉框里「全部项目」一项的值
const LINKS_KEY = 'project-board:links';
const DISMISS_KEY = 'project-board:tick-dismissed'; // 「这次不勾」的记录，只存本机
const TODAY = '__today__'; // 项目栏和下拉框里「今天」一项的值
const AI_FILES = new Set(['agents', 'claude']);
const RECENT_NOTES = 3; // 资料库默认露出的资料条数，其余折叠
const UPLOAD_CHUNK = 160 * 1024; // 每次发给工作进程的字节数：base64 后要在宿主单次请求 256 KB 的上限以内
const MAX_UPLOAD = 50 * 1024 * 1024; // 资料随 git 提交，太大的文件不收

let S = STRINGS.en;
let lang = 'en';
let projects = [];
let current = null; // { id, label }：正在看的项目（总览时保留上次看的项目）
let view = 'project'; // 'project' 单个项目 / 'all' 全部项目总览 / 'today' 今天
let snap = null;
let taskList = null; // null = 尚未读到；{ error } = 读取失败
let layout = { groups: [], of: {}, archived: {} }; // 分组和归档（存在这台电脑上）
const isArchived = (p) => Boolean(layout.archived[p.id]);
const stats = new Map(); // 项目 id → { tasks, summary }：项目栏和总览用；读不到为 null（旧版 Cindy 没有任务接口）
let ask = null; // { heading, title, text }
let selected = null; // 多选模式下为选中待办的 key 集合（见 selectKeys），不在多选模式时为 null
let todoFilter = ''; // 待办列表的筛选词；切换项目时清空
let noteFilter = ''; // 收集的资料的筛选词；切换项目时清空
let editingIntro = null; // 正在编辑时为打开编辑时读到的内容，保存时用来核对文件是否被别处改过
let introOpen = false; // 项目介绍是否展开全文；切换项目时收起
// 收集箱分拣：key 是「t:待办文字」或「n:资料 id」
let suggestions = new Map(); // key → { project, why }：本机比对出的建议项目
const picks = new Map(); // key → 用户选定的项目 id（没改过就用建议）
const checked = new Set(); // 勾选了要一起移的条目
let suggestSeq = 0;
let suggestedKeys = ''; // 上次比对过的条目；条目没变就不重新比对（自动刷新时省掉读各项目资料）

// 文言文界面用简体 / 繁体中文，其他没有翻译的语言按语种前缀找，最后回退到英文。
function pickLang(locale) {
  const value = String(locale || '');
  if (STRINGS[value]) return value;
  if (value === 'zh-Hans-x-lzh') return 'zh-CN';
  if (/^zh-(Hant|TW|HK|MO)/.test(value)) return 'zh-TW';
  const base = value.split('-')[0];
  return Object.keys(STRINGS).find((k) => k.split('-')[0] === base) || 'en';
}

const $ = (id) => document.getElementById(id);
const fmt = (s, vars) => s.replace(/\{(\w+)\}/g, (_, k) => vars[k]);
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------- 与电子脑通信：按 reqId 重发直到收到回执（电子脑按 reqId 去重） ----------
const channel = new BroadcastChannel('project-board');
const pending = new Map();
channel.onmessage = ({ data }) => {
  if (data?.type === 'event' && data.name === 'tunnel-changed') {
    // 隧道连上、断开：只重读隧道状态，不重读任务和资料。
    loadShare(false).then(() => { if (view === 'all') redrawOverview(); }).catch(() => {});
    return;
  }
  if (data?.type === 'event') {
    // 一轮结束、任务新建 / 归档时 AI 可能改了文件，连资料一起重读；其余（开始、审批、提问）只重读任务。
    // board-changed 是 Agent 经插件工具记了待办或资料。
    scheduleRefresh(data.dropped > 0 || /^(did-(turn-end|session-)|board-changed$)/.test(data.name));
    return;
  }
  const p = data?.type === 'res' && pending.get(data.reqId);
  if (!p) return;
  pending.delete(data.reqId);
  clearInterval(p.timer);
  if (data.ok) p.resolve(data.data);
  else p.reject(Object.assign(new Error(data.message || data.code), { code: data.code }));
};
async function call(op, args) {
  await fetch('/wake');
  const reqId = `${op}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    const post = () => channel.postMessage({ type: 'req', reqId, op, args });
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > 45000) {
        clearInterval(timer);
        pending.delete(reqId);
        reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }));
      } else post();
    }, 600);
    pending.set(reqId, { resolve, reject, timer });
    post();
  });
}

// ---------- 极简 Markdown 渲染（先转义，再加有限的格式） ----------
// 只认 https：插件页里点 https 链接时，Cindy 会先显示完整网址请用户确认，再用浏览器打开；别的地址宿主不放行。
// 网址只取到 ASCII 为止：中文里网址后面常常直接跟着正文或全角标点。
const LINK = /\[([^\]]+)\]\((https:\/\/(?:[^\s()]|\([^\s()]*\))+)\)|https:\/\/[a-z0-9[][!#-;=?-_a-~]*/gi;
/** 去掉网址末尾属于句子的标点和多出来的右括号。 */
function trimUrl(url) {
  const cut = url.replace(/[.,;:!?'*]+$/, '');
  const open = { ')': '(', ']': '[' }[cut.at(-1)];
  return open && cut.split(cut.at(-1)).length > cut.split(open).length ? trimUrl(cut.slice(0, -1)) : cut;
}
function inline(s, links = true) {
  const held = []; // 先把代码和链接标签换成占位，免得后面的加粗把网址拆开
  const hold = (html) => `\0${held.push(html) - 1}\0`;
  const anchor = (url) => hold(`<a href="${esc(url)}" title="${esc(url)}">`);
  const text = s.replace(/\0/g, '').replace(/`([^`]+)`/g, (_, code) => hold(`<code>${esc(code)}</code>`));
  return esc(links ? text.replace(LINK, (all, label, url) => {
    if (label) return `${anchor(url)}${label}${hold('</a>')}`;
    const bare = trimUrl(all);
    return `${anchor(bare)}${hold(esc(bare))}${hold('</a>')}${all.slice(bare.length)}`;
  }) : text)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\0(\d+)\0/g, (_, i) => held[i]);
}
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

function markdown(src) {
  const out = [];
  let list = null;
  let code = null;
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  const lines = src.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (code !== null) {
      if (/^```/.test(line)) { out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`); code = null; } else code.push(line);
      continue;
    }
    if (/^```/.test(line)) { closeList(); code = []; continue; }
    // 表格：表头行后紧跟分隔行（|---|---|）才算表格
    if (TABLE_ROW.test(line) && TABLE_SEP.test(lines[i + 1] ?? '')) {
      closeList();
      const head = cells(line).map((c) => `<th>${inline(c)}</th>`).join('');
      const body = [];
      for (i += 2; i < lines.length && TABLE_ROW.test(lines[i]); i++)
        body.push(`<tr>${cells(lines[i]).map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`);
      i--;
      out.push(`<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body.join('')}</tbody></table></div>`);
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (h) { closeList(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); }
    else if (ul || ol) {
      const kind = ul ? 'ul' : 'ol';
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline((ul || ol)[1])}</li>`);
    } else if (/^>\s?/.test(line)) { closeList(); out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`); }
    else if (line.trim()) { closeList(); out.push(`<p>${inline(line)}</p>`); }
    else closeList();
  }
  closeList();
  if (code !== null) out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
  return out.join('');
}

// ---------- 刷新时保留界面状态：折叠区是否展开、各列表的滚动位置 ----------
// 需要保留的元素带 data-keep；重绘前记下、重绘后恢复。切换项目时清空。
const kept = new Map();
function withKept(draw) {
  for (const el of document.querySelectorAll('[data-keep]')) kept.set(el.dataset.keep, { open: el.open, scroll: el.scrollTop });
  const pageScroll = document.scrollingElement.scrollTop;
  draw();
  for (const el of document.querySelectorAll('[data-keep]')) {
    const state = kept.get(el.dataset.keep);
    if (!state) continue;
    if (el.tagName === 'DETAILS') el.open = state.open;
    el.scrollTop = state.scroll;
  }
  document.scrollingElement.scrollTop = pageScroll;
}

// ---------- 待办与任务的对应：持久化在本机插件 /kv（不写进项目 todos.md，重启 Cindy 或关看板也不丢） ----------
// 结构：{ [项目目录]: { [待办文字]: { taskId, createdAt, dismissedAt? } } }。
let todoLinksMap = {}; // 从 main.js 的 /kv 同步而来

function linksFor(dir) {
  const bucket = todoLinksMap[dir] || {};
  const out = {};
  for (const [text, entry] of Object.entries(bucket)) {
    if (entry?.taskId) out[text] = entry.taskId;
  }
  return out;
}

function linkEntryFor(dir, todo) {
  const bucket = todoLinksMap[dir] || {};
  if (bucket[todo.text]) return { key: todo.text, entry: bucket[todo.text] };
  const want = todoTitle(todo);
  const hits = Object.entries(bucket).filter(([k]) => stripMarks(k) === want);
  return hits.length === 1 ? { key: hits[0][0], entry: hits[0][1] } : null;
}

const WAIT_MARK = /\s*⏸\uFE0F?\s*[^\n⏸📅✅🔺⏫🔼🔽⏬🔁]{1,80}?\s*[（(]?\s*(?:since\s+)?\d{4}-\d{2}-\d{2}(?:\s*起)?(?:\s*[）)])?/u; // 和 main.js 的 LINK_WAIT_MARK 一致
function stripMarks(text) {
  return String(text || '')
    .replace(WAIT_MARK, '')
    .replace(/\s*📅\s*\d{4}-\d{2}-\d{2}/u, '')
    .replace(/\s*✅\s*\d{4}-\d{2}-\d{2}/u, '')
    .replace(/\s*🔁\s*[^\n📅✅🔺⏫🔼🔽⏬🔁]+?(?=\s*(?:📅|✅|🔺|⏫|🔼|🔽|⏬|🔁|$))/u, '')
    .replace(/\s*(?:🔺|⏫|🔼|🔽|⏬)\uFE0F?/u, '')
    .replace(/\s+/g, ' ').trim();
}

async function syncTodoLinks() {
  try {
    todoLinksMap = await call('todoLinks');
  } catch { /* 读不到时沿用缓存 */ }
}

/** 0.13 升级到 0.14 时，把旧 localStorage 里的关联和忽略记录一次性迁移进插件 /kv 并清掉旧键。 */
async function migrateLegacyLinks() {
  let legacyLinks = null;
  let legacyDismissed = null;
  try {
    legacyLinks = JSON.parse(localStorage.getItem(LINKS_KEY) || 'null');
    legacyDismissed = JSON.parse(localStorage.getItem(DISMISS_KEY) || 'null');
  } catch { /* 忽略损坏数据 */ }
  const hasLinks = legacyLinks && typeof legacyLinks === 'object' && Object.keys(legacyLinks).length > 0;
  if (hasLinks) {
    try {
      const res = await call('migrateTodoLinks', { links: legacyLinks, dismissed: legacyDismissed || {} });
      if (res?.todoLinks) todoLinksMap = res.todoLinks;
      localStorage.removeItem(LINKS_KEY);
      localStorage.removeItem(DISMISS_KEY);
      return;
    } catch { /* 迁移失败时保留旧键，下次再试 */ }
  }
  await syncTodoLinks();
}

// ---------- 渲染 ----------
// action：{ label, run } 时带一个按钮（撤销），多留几秒。
function toast(text, action) {
  const el = $('toast');
  el.textContent = text;
  if (action) el.append(todoButton(action.label, () => { el.hidden = true; action.run(); }));
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, action ? 12000 : 5000);
}
function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

function renderIntro() {
  if (editingIntro !== null) return; // 编辑中不被自动刷新冲掉
  const intro = snap.docs.intro;
  $('intro-edit').disabled = Boolean(intro?.truncated);
  $('intro-body').innerHTML = intro ? markdown(intro.content) : `<p class="empty">${esc(S.introEmpty)}</p>`;
  document.querySelector('[data-ai="intro"]').textContent = intro ? S.update : S.generate;
  fitIntro();
}

// 收起时只露出开头；内容本来就短就不显示「展开全文」。
function fitIntro() {
  const body = $('intro-body');
  document.querySelector('.card.intro').classList.toggle('collapsed', !introOpen);
  $('intro-more').hidden = !introOpen && body.scrollHeight <= body.clientHeight + 4;
  $('intro-more').textContent = introOpen ? S.introLess : S.introMore;
}

function startIntroEdit() {
  editingIntro = snap.docs.intro?.content ?? '';
  const box = document.createElement('div');
  box.className = 'intro-edit';
  const area = document.createElement('textarea');
  area.value = editingIntro;
  const acts = document.createElement('div');
  acts.className = 'actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'ghost';
  cancel.textContent = S.cancel;
  cancel.addEventListener('click', () => { editingIntro = null; renderIntro(); });
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'primary';
  save.textContent = S.save;
  save.addEventListener('click', () => saveIntro(area.value, save));
  acts.append(cancel, save);
  box.append(area, acts);
  $('intro-body').replaceChildren(box);
  document.querySelector('.card.intro').classList.remove('collapsed');
  $('intro-more').hidden = true;
  $('intro-edit').disabled = true;
  area.focus();
  area.setSelectionRange(0, 0);
  area.scrollTop = 0;
}

async function saveIntro(content, button) {
  button.disabled = true;
  try {
    const res = await call('writeDoc', { dir: current.id, id: 'intro', content, expected: editingIntro });
    if (!res.ok) {
      // 记下最新内容：用户再点保存就是有意覆盖
      const latest = await call('snapshot', { dir: current.id });
      editingIntro = latest.docs.intro?.content ?? '';
      toast(S.introChanged);
      return;
    }
    editingIntro = null;
    toast(S.introSaved);
    await load();
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  } finally {
    button.disabled = false;
  }
}

function todoButton(label, onClick, className = 'ghost') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = className;
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

// ---------- 待办的截止日期、重要程度（写在 todos.md 行尾，Obsidian Tasks 写法）----------
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const PRIORITY_ICON = { high: '⏫', medium: '🔼', low: '🔽' };
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
const todoTitle = (t) => t.title || t.text;
const shortTitle = (t) => t.short || todoTitle(t); // 列表里只显示短标题，worker 算好的；本来就短的没有 short
const opened = new Set(); // 点开过「全文」的待办（按原文记）

/** 短标题 + 「全文」：点开后在下面显示这条待办的全部文字。本来就短的只有标题。 */
function foldedTitle(t) {
  const title = h('span', 'short');
  title.innerHTML = inline(shortTitle(t), !t.short); // 短标题可能把网址截断，截断的不能点，看全文再点
  if (!t.short) return [title, null];
  const full = h('div', 'full-text');
  full.innerHTML = inline(todoTitle(t));
  const toggle = todoButton('', (e) => {
    e.preventDefault(); // 在 label 里，别顺带勾选
    if (!opened.delete(t.text)) opened.add(t.text);
    sync();
  }, 'fold');
  const sync = () => {
    const on = opened.has(t.text);
    full.hidden = !on;
    toggle.textContent = on ? S.lessText : S.fullText;
    toggle.setAttribute('aria-expanded', String(on));
  };
  sync();
  title.append(' ', toggle);
  return [title, full];
}

// ---------- 等别人：写在待办里的「⏸ 等张三（2026-12-20 起）」 ----------
const NUDGE_DAYS = 7; // 和 main.js 的 NUDGE_DAYS 一致
const dayDiff = (from, to) => Math.max(0, Math.round((new Date(`${to}T12:00:00`) - new Date(`${from}T12:00:00`)) / 86400000));

function waitBadge(waiting) {
  if (!waiting) return null;
  const days = dayDiff(waiting.since, localDate());
  const span = h('span', `due wait${days >= NUDGE_DAYS ? ' today' : ''}`, `⏸ ${fmt(S.wait.badge, { w: waiting.who, n: days })}`);
  span.title = `${S.wait.since} ${waiting.since}`;
  return span;
}

/** 填在等谁、从哪天开始等；已经在等的可以改，也可以「不等了」。dir 是待办所在的项目。 */
function openWaitMenu(anchor, dir, t, after) {
  const W = S.wait;
  const save = async (waiting) => {
    closeMenu();
    try {
      const res = await call('updateTodo', { dir, line: t.line, text: t.text, change: { waiting } });
      toast(!res.ok ? S.changed : waiting ? fmt(W.set, { w: waiting.who }) : W.cleared);
      await syncTodoLinks();
    } catch (err) {
      toast(fmt(S.failed, { m: err.message }));
    }
    after();
  };
  const form = h('form', 'menu-date menu-wait');
  const who = document.createElement('input');
  who.maxLength = 40;
  who.required = true;
  who.value = t.waiting?.who || '';
  const since = document.createElement('input');
  since.type = 'date';
  since.required = true;
  since.max = localDate();
  since.value = t.waiting?.since || localDate();
  const field = (label, input) => { const l = h('label', '', label); l.append(input); return l; };
  form.append(field(W.who, who), field(W.since, since), h('button', 'primary', W.ok));
  form.addEventListener('submit', (e) => { e.preventDefault(); if (who.value.trim()) save({ who: who.value.trim(), since: since.value }); });
  const items = [form];
  if (t.waiting) {
    const clear = h('button', '', W.clear);
    clear.type = 'button';
    clear.addEventListener('click', () => save(null));
    items.push(h('hr', ''), clear);
  }
  openMenuAt(anchor, items);
  who.focus();
}

function waitButton(dir, t, after) {
  const b = todoButton(`${S.wait.btn} ▾`, (e) => { e.stopPropagation(); openWaitMenu(b, dir, t, after); });
  return b;
}

/** 截止日期小标签：过期标红、今天到期标黄，其余只写日期。没有截止日期时返回 null。 */
function dueBadge(due, done) {
  if (!due) return null;
  const today = localDate();
  const span = document.createElement('span');
  const state = done ? '' : due < today ? ' over' : due === today ? ' today' : '';
  span.className = `due${state}`;
  span.textContent = state === ' over' ? fmt(S.due.overdue, { d: due.slice(5) }) : state === ' today' ? S.due.today : due.slice(5);
  span.title = due;
  return span;
}

function priorityBadge(priority) {
  if (!priority) return null;
  const span = document.createElement('span');
  span.className = `prio prio-${priority}`;
  span.textContent = PRIORITY_ICON[priority];
  span.title = S.prio[priority];
  return span;
}

const REPEAT_PRESETS = [
  ['', 'none'],
  ['every day', 'day'],
  ['every weekday', 'weekday'],
  ['every week', 'week'],
  ['every 2 weeks', 'biweek'],
  ['every month', 'month'],
  ['every year', 'year'],
];

function repeatLabel(rule) {
  if (!rule) return '';
  const low = String(rule).trim().toLowerCase();
  const hit = REPEAT_PRESETS.find(([v]) => v && v === low);
  return hit ? S.repeat[hit[1]] : rule;
}

function repeatBadge(repeat) {
  if (!repeat) return null;
  const span = document.createElement('span');
  span.className = 'rep';
  span.textContent = `🔁 ${repeatLabel(repeat)}`;
  span.title = `🔁 ${repeat}`;
  return span;
}

/** 编辑一条待办：文字（标记保留在原处）、截止日期、重要程度和重复周期。只提交改动过的字段。 */
function editTodo(todo, row) {
  const form = document.createElement('form');
  form.className = 'todo-edit';
  const input = document.createElement('textarea');
  input.className = 'edit';
  input.value = todoTitle(todo);
  input.maxLength = Math.max(500, input.value.length); // 原来就更长的不截断
  input.rows = Math.min(8, Math.ceil(input.value.length / 40));
  const date = document.createElement('input');
  date.type = 'date';
  date.value = todo.due || '';
  date.title = S.due.label;
  const prio = document.createElement('select');
  prio.title = S.prio.label;
  for (const value of ['', 'high', 'medium', 'low']) prio.append(new Option(value ? `${PRIORITY_ICON[value]} ${S.prio[value]}` : S.prio.none, value));
  prio.value = todo.priority || '';
  const rep = document.createElement('select');
  rep.title = S.repeat.label;
  for (const [value, key] of REPEAT_PRESETS) rep.append(new Option(value ? `🔁 ${S.repeat[key]}` : S.repeat[key], value));
  const curRep = todo.repeat || '';
  if (curRep && !REPEAT_PRESETS.some(([v]) => v === curRep.toLowerCase())) rep.append(new Option(`🔁 ${curRep}`, curRep));
  rep.value = REPEAT_PRESETS.find(([v]) => v && v === curRep.toLowerCase())?.[0] ?? curRep;
  const cancel = todoButton(S.cancel, () => form.replaceWith(row));
  const save = document.createElement('button');
  save.className = 'primary';
  save.textContent = S.save;
  form.append(input, date, prio, rep, save, cancel);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const change = {};
    const title = input.value.trim();
    if (title && title !== todoTitle(todo)) change.title = title;
    if ((date.value || null) !== (todo.due || null)) change.due = date.value || null;
    if ((prio.value || null) !== (todo.priority || null)) change.priority = prio.value || null;
    if ((rep.value || null) !== (todo.repeat || null)) change.repeat = rep.value || null;
    if (Object.keys(change).length) updateTodo(todo, change);
    else form.replaceWith(row);
  });
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') form.replaceWith(row);
    else if (e.key === 'Enter' && e.target === input && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } // 待办只有一行，回车就是保存
  });
  row.replaceWith(form);
  input.focus();
}

/** 在父待办下面加一条子待办：父项下方出现一个输入框，回车添加。 */
function addSubTodo(parent, row) {
  const form = document.createElement('form');
  form.className = 'todo-add sub';
  const input = document.createElement('input');
  input.maxLength = 500;
  input.placeholder = S.subNew;
  form.append(input);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.disabled = true;
    try {
      const res = await call('addTodo', { dir: current.id, text, parent: { line: parent.line, text: parent.text } });
      if (res && res.ok === false) toast(S.changed);
      await load();
    } catch (err) {
      toast(fmt(S.failed, { m: err.message }));
      input.disabled = false;
    }
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') form.remove(); });
  input.addEventListener('blur', () => { if (!input.value.trim()) form.remove(); });
  row.after(form);
  input.focus();
}

/**
 * 多选时每条未完成待办的 key（行号 → key）。按文字记，AI 改动文件导致行号变化时不丢；
 * 同一个项目里有几条文字完全相同的，加上「第几条 / 共几条」，只选中点的那条，条数变了就不再算选中。
 */
function selectKeys(todos) {
  const open = todos.filter((t) => !t.done);
  return new Map(open.map((t) => {
    const same = open.filter((x) => x.text === t.text);
    return [t.line, same.length > 1 ? `${t.text}\n${same.indexOf(t) + 1}/${same.length}` : t.text];
  }));
}

function selectedTodos() {
  const keys = selectKeys(snap.todos);
  return snap.todos.filter((t) => !t.done && selected.has(keys.get(t.line)));
}

// ---------- 筛选这个项目的待办：只改显示，不动文件 ----------
const FILTER_FROM = 10; // 待办、资料多于这个数才显示筛选框，少的一眼看得完

/** 对上筛选词的待办行号；没在筛选时为 null。多个词都要对上，分组名、日期、在等谁也算。 */
function filterHits() {
  const terms = todoFilter.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return null;
  return new Set(snap.todos.filter((t) => {
    const text = `${t.text}\n${t.group || ''}`.toLowerCase();
    return terms.every((x) => text.includes(x));
  }).map((t) => t.line));
}

/** 筛选时要显示的行号：对上的，加上它们的各级父项和子待办。hits 为 null 时全部显示，返回 null。 */
function filterShown(hits) {
  if (!hits) return null;
  const byLine = new Map(snap.todos.map((t) => [t.line, t]));
  const parentOf = (t) => byLine.get(t.parent);
  const out = new Set(hits);
  for (const t of snap.todos) {
    if (hits.has(t.line)) for (let p = parentOf(t); p; p = parentOf(p)) out.add(p.line);
    else for (let p = parentOf(t); p; p = parentOf(p)) if (hits.has(p.line)) { out.add(t.line); break; }
  }
  return out;
}

function setTodoFilter(value) {
  todoFilter = value.trim();
  if ($('todo-filter').value.trim() !== todoFilter) $('todo-filter').value = todoFilter;
}

function applyTodoFilter(value) {
  setTodoFilter(value);
  if (!snap) return;
  withKept(renderTodos);
  $('todo-body').scrollTop = 0;
}

/** 「全选」管的待办：未完成、对上筛选词的；带出来的父项和子待办不算，已完成那组多选时不显示，里面的也不算。 */
function selectable() {
  const hits = filterHits();
  const byLine = new Map(snap.todos.map((t) => [t.line, t]));
  const top = (t) => { while (byLine.has(t.parent)) t = byLine.get(t.parent); return t; };
  return snap.todos.filter((t) => !t.done && !top(t).done && (!hits || hits.has(t.line)));
}

function toggleSelectAll() {
  const keys = selectKeys(snap.todos);
  const list = selectable().map((t) => keys.get(t.line));
  const all = list.every((k) => selected.has(k));
  for (const k of list) if (all) selected.delete(k); else selected.add(k);
  withKept(renderTodos);
}

function renderFilterBar(hits) {
  const open = snap.todos.filter((t) => !t.done);
  $('todo-filter-bar').hidden = !(snap.todos.length > FILTER_FROM || todoFilter || (selected && open.length));
  $('todo-filter-count').textContent = hits ? `${open.filter((t) => hits.has(t.line)).length} / ${open.length}` : '';
}

function renderSelectBar() {
  $('todo-select-bar').hidden = !selected;
  $('todo-all').hidden = !selected;
  if (!selected) return;
  const list = selectable();
  const keys = selectKeys(snap.todos);
  $('todo-all').disabled = !list.length;
  $('todo-all').textContent = list.length && list.every((t) => selected.has(keys.get(t.line))) ? S.filter.none : fmt(S.filter.all, { n: list.length });
  const shown = filterShown(filterHits());
  const off = shown ? selectedTodos().filter((t) => !shown.has(t.line)).length : 0;
  $('todo-select-off').hidden = !off;
  $('todo-select-off').textContent = fmt(S.filter.off, { n: off });
  $('todo-select-task').textContent = fmt(S.selectedTask, { n: selected.size });
  $('todo-select-task').disabled = selected.size === 0;
  const dir = current.id;
  const picked = () => selectedTodos().map((t) => ({ dir, line: t.line, text: t.text, title: todoTitle(t), repeat: t.repeat, children: subCount(t) }));
  $('todo-select-acts').replaceChildren(...batchButtons(selected.size, picked, (res) => { if (res) selected = null; return load(); }));
}

/** 一条待办下面各级子待办的总数。 */
const subCount = (t) => snap.todos.filter((c) => c.parent === t.line).reduce((n, c) => n + 1 + subCount(c), 0);

function toggleSelecting() {
  selected = selected ? null : new Set();
  renderTodos();
}

function askForSelected() {
  const items = selectedTodos();
  if (!items.length) return;
  const first = items[0].text.length > 40 ? `${items[0].text.slice(0, 40)}…` : items[0].text;
  openAsk({
    heading: S.todoTaskHeading,
    hint: S.todoAskHint,
    title: items.length === 1 ? first : fmt(S.manyTitle, { t: first, n: items.length }),
    text: fmt(S.todosPrompt, { list: items.map((t) => `- ${t.text}`).join('\n') }),
    todos: items.map((t) => t.text),
    onSent: () => { selected = null; },
  });
}

// ---------- 收集箱分拣 ----------
const INBOX_NAME = /^(收集箱|inbox)$/i;
const baseName = (dir) => dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
const isInbox = (p) => Boolean(p) && (INBOX_NAME.test(String(p.label || '').trim()) || INBOX_NAME.test(baseName(p.id)));
const inboxMode = () => view === 'project' && isInbox(current) && !selected;
const targetOf = (key) => picks.get(key) ?? suggestions.get(key)?.project?.id ?? '';

/** 收集箱里要分拣的条目：未完成的顶层待办和收集的资料。 */
function inboxItems() {
  if (!snap) return [];
  return [
    ...snap.todos.filter((t) => !t.done && (t.parent === null || t.parent === undefined)).map((t) => ({ key: `t:${t.text}`, text: todoTitle(t), item: { kind: 'todo', line: t.line, text: t.text } })),
    ...snap.notes.map((n) => ({ key: `n:${n.id}`, text: n.text, item: { kind: 'note', id: n.id } })),
  ];
}

async function loadSuggestions() {
  const dir = current.id;
  const seq = ++suggestSeq;
  const items = inboxItems();
  const keys = items.map((x) => x.key).join('\n');
  if (!items.length || keys === suggestedKeys) return;
  suggestedKeys = keys;
  try {
    const { suggestions: list } = await call('inboxSuggest', { items: items.map(({ key, text }) => ({ key, text })) });
    if (seq !== suggestSeq || current?.id !== dir) return;
    const before = new Set(suggestions.keys());
    suggestions = new Map(list.map((x) => [x.key, x]));
    // 新出现的、建议明确的条目默认勾上
    for (const x of list) if (x.project && !before.has(x.key)) checked.add(x.key);
    withKept(() => { renderTodos(); renderLibrary(); });
  } catch (err) {
    suggestedKeys = '';
    toast(fmt(S.failed, { m: err.message }));
  }
}

/** 条目下方的分拣行：勾选、目标项目（默认建议的）、命中的词、移过去。 */
function sortChip(key, item) {
  const chip = h('div', 'sug');
  const pick = document.createElement('input');
  pick.type = 'checkbox';
  pick.checked = checked.has(key);
  pick.title = S.inbox.pick;
  const select = document.createElement('select');
  select.append(new Option(S.inbox.choose, ''));
  for (const p of projects) if (!isInbox(p) && !isArchived(p)) select.append(new Option(p.label, p.id));
  select.value = targetOf(key);
  const sug = suggestions.get(key);
  const why = h('span', 'why', sug?.project ? fmt(S.inbox.why, { w: sug.why.join('、') }) : suggestions.has(key) ? S.inbox.unsure : '');
  const move = todoButton(S.inbox.move, () => moveItems([{ key, item }]));
  const sync = () => {
    move.disabled = !select.value;
    pick.disabled = !select.value;
    if (!select.value) checked.delete(key);
  };
  select.addEventListener('change', () => {
    picks.set(key, select.value);
    if (select.value) checked.add(key);
    pick.checked = checked.has(key);
    sync();
    renderInboxBar();
  });
  pick.addEventListener('change', () => {
    if (pick.checked) checked.add(key);
    else checked.delete(key);
    renderInboxBar();
  });
  sync();
  chip.append(pick, select, why, move);
  return chip;
}

function renderInboxBar() {
  const bar = $('inbox-bar');
  // 筛掉没显示的待办和资料不一起移
  const shown = inboxMode() ? filterShown(filterHits()) : null;
  const hits = inboxMode() ? noteHits() : null;
  const visible = (item) => (item.kind === 'todo' ? !shown || shown.has(item.line) : !hits || hits.some((n) => n.id === item.id));
  const items = inboxMode() ? inboxItems().filter((x) => checked.has(x.key) && targetOf(x.key) && visible(x.item)) : [];
  bar.hidden = !items.length;
  if (!items.length) return;
  bar.replaceChildren(h('span', '', fmt(S.inbox.picked, { n: items.length })), todoButton(fmt(S.inbox.moveN, { n: items.length }), () => moveItems(items), 'primary'));
}

/** 逐条移到选定的项目：先写进目标再从收集箱删；删不掉的（刚被改过）提示手动处理。 */
async function moveItems(items) {
  const dir = current.id;
  let moved = 0;
  const kept = [];
  for (const { key, item } of items) {
    const to = targetOf(key);
    if (!to) continue;
    try {
      const res = await call('moveItem', { dir, to, item });
      if (!res.ok) { toast(S.changed); continue; }
      moved += 1;
      checked.delete(key);
      picks.delete(key);
      if (!res.removed) kept.push(projects.find((p) => p.id === to)?.label || to);
    } catch (err) {
      toast(fmt(S.failed, { m: err.message }));
      break;
    }
  }
  if (kept.length) toast(fmt(S.inbox.partial, { p: kept.join('、') }));
  else if (moved) toast(fmt(S.inbox.moved, { n: moved }));
  await load();
  loadStats(true).catch(() => {});
}

/** 一条待办的其余操作收在「⋯」里，标题才放得下一整行。 */
function todoMenuButton(t, row, depth) {
  const more = todoButton('⋯', (e) => {
    e.stopPropagation();
    const entry = (label, run, className = '') => {
      const b = h('button', className, label);
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.addEventListener('click', (ev) => { ev.stopPropagation(); closeMenu(); run(); });
      return b;
    };
    openMenuAt(more, [
      entry(S.edit, () => editTodo(t, row)),
      ...(t.done ? [] : [entry(`${S.wait.btn}…`, () => openWaitMenu(more, current.id, t, load))]),
      ...(t.done || depth ? [] : [entry(S.addSub, () => addSubTodo(t, row))]),
      h('hr', ''),
      entry(S.remove, () => updateTodo(t, { remove: true }), 'danger'),
    ]);
  });
  more.title = S.todoMore;
  more.setAttribute('aria-label', S.todoMore);
  more.setAttribute('aria-haspopup', 'menu');
  return more;
}

function renderTodos() {
  // 子待办跟着父项显示；顶层（没有父项）的按完成状态分成两组。
  const top = snap.todos.filter((t) => t.parent === null || t.parent === undefined);
  const open = top.filter((t) => !t.done && !t.waiting);
  const waiting = top.filter((t) => !t.done && t.waiting).sort((a, b) => a.waiting.since.localeCompare(b.waiting.since));
  const done = top.filter((t) => t.done);
  const childrenOf = (t) => snap.todos.filter((c) => c.parent === t.line);
  const hits = filterHits();
  const shown = filterShown(hits);
  const visible = (items) => (shown ? items.filter((t) => shown.has(t.line)) : items);
  renderFilterBar(hits);
  $('todo-count').textContent = snap.todos.length ? String(snap.todos.filter((t) => !t.done).length) : '';
  $('todo-select').textContent = selected ? S.cancel : S.select;
  $('todo-select').hidden = !open.length && !waiting.length && !selected;
  $('todo-clean').hidden = !open.length && !waiting.length;
  renderClean();
  const body = $('todo-body');
  body.replaceChildren();
  if (!snap.todos.length) {
    selected = null;
    renderSelectBar();
    renderInboxBar(); // 没有待办时，收集的资料也要能一起移
    body.innerHTML = `<p class="empty">${esc(S.todosEmpty)}</p>`;
    return;
  }
  const keys = selected && selectKeys(snap.todos);
  const list = (items, into, depth = 0, grouped = true) => {
    let group = null;
    for (const t of items) {
      if (grouped && depth === 0 && t.group && t.group !== group) {
        group = t.group;
        const g = document.createElement('div');
        g.className = 'group';
        g.textContent = group;
        into.append(g);
      }
      const row = document.createElement('div');
      row.className = `todo${t.done ? ' done' : ''}${depth ? ' sub' : ''}${hits && !hits.has(t.line) ? ' ctx' : ''}`;
      row.style.setProperty('--depth', depth);
      row.dataset.todo = t.text;
      const children = childrenOf(t);
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      if (selected) {
        box.checked = selected.has(keys.get(t.line));
        box.disabled = t.done; // 已完成的子待办不参加批量处理
        box.addEventListener('change', () => {
          if (box.checked) selected.add(keys.get(t.line));
          else selected.delete(keys.get(t.line));
          renderSelectBar();
        });
      } else {
        box.checked = t.done;
        box.addEventListener('change', () => updateTodo(t, { done: box.checked }, box));
      }
      const text = document.createElement('span');
      text.className = 'text';
      const [title, full] = foldedTitle(t);
      text.append(title);
      const meta = [];
      if (children.length) {
        const n = children.filter((c) => c.done).length;
        const prog = document.createElement('span');
        prog.className = 'prog';
        prog.textContent = `${n}/${children.length}`;
        prog.title = fmt(S.progress, { n, total: children.length });
        const bar = document.createElement('i');
        bar.style.width = `${Math.round((n / children.length) * 100)}%`;
        prog.append(bar);
        meta.push(prog);
      }
      meta.push(...[t.done ? null : waitBadge(t.waiting), dueBadge(t.due, t.done), repeatBadge(t.repeat), priorityBadge(t.priority)].filter(Boolean));
      if (meta.length) text.append(' ', ...meta);
      if (full) text.append(full);
      label.append(box, text);
      const hit = linkEntryFor(current.id, t);
      const chip = linkChip(hit?.entry?.taskId);
      const finished = selected ? null : finishedTask(current.id, t, taskList);
      const tick = finished && tickChip(current.id, t, finished, () => updateTodo(t, { done: true }), () => withKept(renderTodos));
      const acts = document.createElement('span');
      acts.className = 'acts';
      if (selected) {
        // 多选时不显示单条操作
      } else if (!t.done) {
        acts.append(todoButton(S.newTask, () => openAsk({
          heading: S.todoTaskHeading,
          hint: S.todoAskHint,
          title: t.text.length > 60 ? `${t.text.slice(0, 60)}…` : t.text,
          text: fmt(S.todoPrompt, { t: t.text }),
          todos: [t.text],
        }), 'ai'));
      }
      if (!selected) acts.append(todoMenuButton(t, row, depth));
      row.append(...[label, chip, tick, acts].filter(Boolean));
      if (inboxMode() && depth === 0 && !t.done) label.querySelector('.text').append(sortChip(`t:${t.text}`, { kind: 'todo', line: t.line, text: t.text }));
      into.append(row);
      if (children.length) list(visible(children), into, depth + 1);
    }
  };
  if (shown && !shown.size) {
    const none = h('p', 'empty', `${fmt(S.filter.empty, { q: todoFilter })} `);
    none.append(todoButton(S.filter.clear, () => applyTodoFilter(''), 'ghost small'));
    body.append(none);
  }
  list(visible(open), body);
  const waits = visible(waiting);
  if (waits.length) {
    body.append(h('div', 'group wait-group', `⏸ ${S.wait.title} · ${waits.length}`));
    list(waits, body, 0, false); // 等得最久的在前，不再按原来的分组排
  }
  if (snap.hidden?.todos) body.append(h('p', 'meta', fmt(S.hiddenTodos, { n: snap.hidden.todos, f: '.cindy/todos.md' })));
  if (selected) {
    // 刷新后已不存在的待办不再算选中
    const live = new Set(keys.values());
    for (const key of selected) if (!live.has(key)) selected.delete(key);
  }
  renderSelectBar();
  renderInboxBar();
  const finished = visible(done);
  if (finished.length && !selected) {
    const details = document.createElement('details');
    details.className = 'done-list';
    details.dataset.keep = shown ? 'todos:done-found' : 'todos:done';
    details.open = Boolean(shown); // 筛选时直接展开对上的
    const summary = document.createElement('summary');
    summary.textContent = fmt(S.doneCount, { n: finished.length });
    details.append(summary);
    list(finished, details);
    body.append(details);
  }
}

// ---------- AI 清积压：AI 只提交建议，在这里逐条或批量确认后才改待办 ----------
let cleanPicked = new Set(); // 勾上的建议 id
let cleanBusy = false;

function openCleanAsk() {
  openAsk({ heading: S.tidy.heading, hint: S.tidy.hint, title: S.tidy.heading, text: fmt(S.tidy.prompt, { dir: current.id }) });
}

const cleanAction = (s) => (s.action === 'move' ? fmt(S.tidy.move, { p: projects.find((p) => p.id === s.to.id)?.label || s.to.label })
  : s.action === 'due' ? fmt(S.tidy.due, { d: s.due }) : S.tidy[s.action]);

function renderClean() {
  const list = snap.suggestions || [];
  const box = $('clean-box');
  box.hidden = !list.length;
  const usable = list.filter((s) => !s.changed).map((s) => s.id);
  cleanPicked = new Set(usable.filter((id) => cleanPicked.has(id)));
  if (!list.length) return;
  const C = S.tidy;
  const bar = h('div', 'clean-bar');
  const picked = [...cleanPicked];
  const accept = todoButton(fmt(C.acceptN, { n: picked.length }), () => applyClean(picked), 'primary');
  const reject = todoButton(C.rejectN, () => dismissClean(picked));
  accept.disabled = reject.disabled = !picked.length || cleanBusy;
  const all = document.createElement('input');
  all.type = 'checkbox';
  all.checked = Boolean(usable.length) && picked.length === usable.length;
  all.disabled = !usable.length;
  all.addEventListener('change', () => { cleanPicked = new Set(all.checked ? usable : []); withKept(renderClean); });
  const allLabel = h('label', '');
  allLabel.append(all, ` ${C.all}`);
  bar.append(allLabel, reject, accept);
  const body = h('div', 'clean-list');
  body.dataset.keep = 'todos:clean';
  body.append(...list.map((s) => {
    const row = h('div', `clean-row${s.changed ? ' stale' : ''}`);
    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.checked = cleanPicked.has(s.id);
    pick.disabled = Boolean(s.changed);
    pick.setAttribute('aria-label', shortTitle(s));
    pick.addEventListener('change', () => { if (pick.checked) cleanPicked.add(s.id); else cleanPicked.delete(s.id); withKept(renderClean); });
    const main = h('div', 'clean-main');
    const [title, full] = foldedTitle(s);
    main.append(h('span', `clean-action ${s.action}`, cleanAction(s)), title);
    if (s.children) main.append(h('small', 'meta', ` · ${fmt(S.batch.subs, { n: s.children })}`));
    if (full) main.append(full);
    if (s.keepTitle) main.append(h('div', 'evidence clamp', fmt(C.keep, { t: s.keepTitle })));
    main.append(h('div', 'evidence', fmt(C.reason, { r: s.reason })));
    if (s.changed) main.append(h('div', 'warn', C.changed));
    const acts = h('span', 'clean-acts');
    const yes = todoButton(C.accept, () => applyClean([s.id]));
    const no = todoButton(C.reject, () => dismissClean([s.id]));
    yes.disabled = Boolean(s.changed) || cleanBusy;
    no.disabled = cleanBusy;
    acts.append(no, yes);
    row.append(pick, main, acts);
    return row;
  }));
  box.replaceChildren(h('div', 'lib-head', `✦ ${C.box} · ${list.length}`), h('p', 'meta', fmt(C.note, { d: KEEP_DAYS })), body, bar);
}

/** 照选中的建议改；没做成的弹窗逐条列出原因，仍留在建议区里。 */
async function applyClean(ids) {
  if (cleanBusy || !ids.length) return;
  const C = S.tidy;
  cleanBusy = true;
  renderClean();
  try {
    const res = await call('applySuggestions', { dir: current.id, ids });
    const done = [fmt(C.applied, { n: res.changed }), res.spawned ? fmt(S.batch.spawned, { n: res.spawned }) : ''].filter(Boolean).join(' · ');
    if (res.failed.length) {
      const why = (f) => ({ CHANGED: C.changed, KEEP_GONE: C.keepGone, NO_PROJECT: C.noProject, NOT_REMOVED: fmt(S.inbox.partial, { p: f.title }) })[f.code]
        || (/KEEP_FAILED/.test(f.message) ? S.trash.keepFailed : fmt(S.batch.whyFail, { m: f.message || f.code }));
      showPartial(res, done, why);
    } else if (res.deleted.length) toastDeleted(done, res.deleted);
    else toast(done);
    await syncTodoLinks();
  } catch (err) {
    toast(writeError(err));
  }
  cleanBusy = false;
  await load();
  loadStats(true).catch(() => {}); // 移到别的项目的，那边的待办数也变了
}

async function dismissClean(ids) {
  try {
    await call('dismissSuggestions', { dir: current.id, ids });
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
  await load();
}

function renderCandidates() {
  const { candidates } = snap;
  $('candidates').hidden = !candidates.length;
  $('candidate-count').textContent = String(candidates.length);
  $('candidate-body').replaceChildren(...candidates.map((c) => {
    const div = document.createElement('div');
    div.className = 'note candidate';
    const head = document.createElement('div');
    head.className = 'note-head';
    head.textContent = `${S.candidateKinds[c.kind]} · ${c.file} · ${ago(c.at)}`;
    const body = document.createElement('div');
    body.className = 'md';
    body.innerHTML = markdown(c.text);
    const evidence = document.createElement('div');
    evidence.className = 'evidence';
    evidence.textContent = fmt(S.candidateEvidence, { e: c.evidence });
    const acts = document.createElement('div');
    acts.className = 'candidate-acts';
    acts.append(
      todoButton(S.candidateReject, () => rejectCandidate(c)),
      todoButton(S.edit, () => editCandidate(c)),
      todoButton(S.candidateAccept, () => acceptCandidate(c), 'primary'),
    );
    div.append(head);
    if (c.replaces) {
      const old = document.createElement('div');
      old.className = 'old';
      old.textContent = fmt(S.candidateReplaces, { t: c.replaces });
      div.append(old);
    }
    div.append(body, evidence, acts);
    return div;
  }));
}

// text 是用户改过的内容；不传就按候选原文写入。
async function acceptCandidate(candidate, text) {
  try {
    const res = await call('acceptCandidate', { dir: current.id, id: candidate.id, text });
    toast(res.ok ? fmt(S.candidateSaved, { f: `${snap.paths.knowledge}/${res.file}` }) : res.code === 'STALE' ? S.candidateStale : S.candidateChanged);
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
  await load();
}

async function rejectCandidate(candidate) {
  try {
    const res = await call('rejectCandidate', { dir: current.id, id: candidate.id });
    if (!res.ok) toast(S.candidateChanged);
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
  await load();
}

function editCandidate(candidate) {
  const area = document.createElement('textarea');
  area.className = 'doc-edit';
  area.value = candidate.text;
  const accept = todoButton(S.candidateAccept, () => {
    $('viewer').close();
    acceptCandidate(candidate, area.value);
  }, 'primary');
  showViewer(`${snap.paths.knowledge}/${candidate.file}`, area, [todoButton(S.cancel, () => $('viewer').close()), accept]);
  area.focus();
}

// ---------- 项目守则：验收步骤和安全底线有没有；没有的让 AI 起草，逐条定完、看过预览才写进项目 ----------
const RULE_IDS = ['verify', 'security'];
let rulesBusy = false;

function renderRules() {
  const R = S.rules;
  $('rules-title').textContent = R.title;
  $('rules-list').replaceChildren(...RULE_IDS.map(ruleRow));
  $('rules-drafts').replaceChildren(...RULE_IDS.map(ruleDrafts).filter(Boolean));
}

function ruleRow(id) {
  const R = S.rules;
  const status = snap.rules[id];
  const missing = status.state === 'none' || status.state === 'similar';
  const li = h('li', 'rule-row');
  const name = h('div', 'name', R[id]);
  name.append(h('small', '', status.state === 'none' ? R.none
    : status.state === 'similar' ? R.similar
      : `${status.state === 'unreadable' ? R.unreadable : status.empty ? R.empty : R.ready} · ${status.path}`));
  if (status.state === 'similar') {
    const list = h('div', 'rule-similar');
    for (const x of status.similar) list.append(todoButton(x.heading ? `${x.path} › ${x.heading}` : x.path, () => viewRule(x.path), 'ghost small'));
    if (status.more) list.append(h('small', '', fmt(R.more, { n: status.more })));
    name.append(list);
  }
  if (status.state === 'ready' && !status.pointed) name.append(h('small', '', R.unpointed));
  li.append(name);
  if (status.state === 'ready') {
    if (!status.pointed) li.append(todoButton(R.addPointer, () => previewRules(null)));
    li.append(todoButton(S.view, () => viewRule(status.path)));
  } else if (missing && !snap.rules.drafts.some((r) => r.target === id)) li.append(todoButton(R.draft, () => askRules(id), 'ai'));
  return li;
}

function askRules(id) {
  const R = S.rules;
  const { path, similar } = snap.rules[id];
  const near = similar.length ? `\n\n${fmt(R.promptSimilar, { f: similar.map((x) => x.path).join(S.joiner) })}` : '';
  openAsk({ heading: R.askTitle[id], hint: R.askHint, title: R.askTitle[id], text: fmt(R.prompt[id], { dir: current.id, f: path }) + near });
}

async function viewRule(path) {
  try {
    showViewer(path, mdBody(await call('readRule', { dir: current.id, path })), [closeButton()]);
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
}

function ruleDrafts(id) {
  const R = S.rules;
  const list = snap.rules.drafts.filter((r) => r.target === id);
  if (!list.length) return null;
  const left = list.filter((r) => !r.accepted).length;
  const box = h('div', 'rule-drafts');
  const head = h('div', 'lib-head');
  head.append(h('span', '', `✦ ${fmt(R.draftOf, { r: R[id] })}`), h('span', '', left ? fmt(R.left, { n: left }) : R.settled));
  const body = h('div', 'notes');
  body.dataset.keep = `rules:${id}`;
  body.append(...list.map(ruleCard));
  const foot = h('div', 'candidate-acts');
  const preview = todoButton(R.preview, () => previewRules(id), 'primary');
  preview.disabled = left > 0 || rulesBusy;
  foot.append(todoButton(R.discard, () => askConfirm(R.discardAsk, text(fmt(R.draftOf, { r: R[id] })), () => ruleCall('rejectRules', { ids: list.map((r) => r.id) }))), preview);
  box.append(head, body, h('p', 'meta', fmt(R.writeTo, { f: snap.rules[id].path })), foot);
  return box;
}

const ruleSectionName = (r) => (r.target === 'security' ? S.rules[r.section] : r.section);

function ruleCard(r) {
  const R = S.rules;
  const div = h('div', `note candidate${r.accepted ? ' settled' : ''}`);
  const head = h('div', 'note-head');
  head.append(h('span', '', [ruleSectionName(r), r.question ? R.question : ''].filter(Boolean).join(' · ')), h('span', 'rule-ok', r.accepted ? `✓ ${R.accepted}` : ''));
  div.append(head);
  if (r.question) div.append(h('div', 'rule-question', r.question));
  if (r.text) {
    const body = h('div', 'md');
    body.innerHTML = markdown(r.text);
    div.append(body);
  }
  if (r.evidence) div.append(h('div', 'evidence', fmt(R.source, { e: r.evidence })));
  const acts = h('div', 'candidate-acts');
  acts.append(todoButton(S.candidateReject, () => ruleCall('rejectRules', { ids: [r.id] })));
  acts.append(todoButton(r.question && !r.text ? R.answer : S.edit, () => editRule(r)));
  if (!r.accepted && !r.question) acts.append(todoButton(R.accept, () => ruleCall('acceptRule', { id: r.id }), 'primary'));
  div.append(acts);
  return div;
}

/** 定一条或几条草稿。返回是否成功；失败时说明原因，编辑框里的内容不丢。 */
async function ruleCall(op, args) {
  let done = false;
  try {
    const res = await call(op, { dir: current.id, today: localDate(), ...args });
    done = res.ok;
    if (!done) toast(res.code === 'SENSITIVE' ? S.rules.sensitive : S.candidateChanged);
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
  await load();
  return done;
}

function editRule(r) {
  const R = S.rules;
  const box = h('div', 'rule-edit');
  if (r.question) box.append(h('p', '', r.question));
  let section = null;
  if (r.target === 'security') {
    section = h('select');
    section.append(...['never', 'ask', 'allowed'].map((v) => new Option(R[v], v, false, v === r.section)));
    const label = h('label', 'meta', `${R.section} `);
    label.append(section);
    box.append(label);
  }
  const area = h('textarea', 'doc-edit');
  area.value = r.text ?? '';
  area.maxLength = 2000;
  box.append(area);
  const accept = todoButton(R.accept, async () => {
    accept.disabled = true;
    if (await ruleCall('acceptRule', { id: r.id, text: area.value, ...(section ? { section: section.value } : {}) })) $('viewer').close();
    accept.disabled = !area.value.trim();
  }, 'primary');
  accept.disabled = !area.value.trim();
  area.addEventListener('input', () => { accept.disabled = !area.value.trim(); });
  showViewer(`${R[r.target]} · ${ruleSectionName(r)}`, box, [todoButton(S.cancel, () => $('viewer').close()), accept]);
  area.focus();
}

/** 写入前把每个文件要写的内容原样摆出来。target 为 null 时只补指向。 */
async function previewRules(target) {
  const R = S.rules;
  const args = { dir: current.id, target, lang };
  const failed = async (res) => {
    toast(res.code === 'EXISTS' ? fmt(R.exists, { f: res.path }) : R.changed);
    await load();
  };
  let plan;
  try {
    plan = await call('previewRules', args);
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
    return;
  }
  if (!plan.ok) return failed(plan);
  const body = h('div', 'scroll rule-preview');
  const part = (title, content) => {
    body.append(h('h4', '', title));
    if (content) body.append(h('pre', '', content));
  };
  if (plan.file) part(fmt(R.create, { f: plan.file.path }), plan.file.content);
  if (plan.link) part(fmt(R.link, { f: plan.link.path, t: plan.link.to }));
  for (const p of plan.pointers) part(fmt(p.action === 'create' ? R.create : R.add, { f: p.path }), p.lines.join('\n'));
  const save = todoButton(R.write, async () => {
    if (rulesBusy) return;
    rulesBusy = save.disabled = true;
    try {
      const res = await call('writeRules', { ...args, token: plan.token });
      $('viewer').close();
      rulesBusy = false;
      if (!res.ok) return await failed(res);
      toast(fmt(R.written, { f: res.files.join(S.joiner) }));
    } catch (err) {
      $('viewer').close();
      toast(fmt(S.failed, { m: err.message }));
    } finally {
      rulesBusy = false;
    }
    await load();
  }, 'primary');
  showViewer(R.previewTitle, body, [todoButton(S.cancel, () => $('viewer').close()), save]);
}

/** 对上筛选词的资料；没在筛选时为 null。多个词都要对上，记下的日期也算。 */
function noteHits() {
  const terms = noteFilter.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return null;
  return snap.notes.filter((n) => {
    const text = `${n.at}\n${n.text}`.toLowerCase();
    return terms.every((x) => text.includes(x));
  });
}

function setNoteFilter(value) {
  noteFilter = value.trim();
  if ($('note-filter').value.trim() !== noteFilter) $('note-filter').value = noteFilter;
}

function applyNoteFilter(value) {
  setNoteFilter(value);
  if (!snap) return;
  withKept(renderLibrary);
  renderInboxBar();
  $('note-body').scrollTop = 0;
}

function renderLibrary() {
  const { knowledge, notes } = snap;
  document.querySelector('[data-ai="knowledge"]').textContent = knowledge.length ? S.update : S.create;
  $('knowledge-count').textContent = knowledge.length ? String(knowledge.length) : '';
  const list = $('knowledge-list');
  list.replaceChildren();
  if (!knowledge.length) list.innerHTML = `<li><p class="empty">${esc(S.knowledgeEmpty)}</p></li>`;
  for (const file of knowledge) {
    const li = document.createElement('li');
    li.innerHTML = `<div class="name">${esc(file.name)}<small>${esc([file.title, bytes(file.size), ago(file.mtimeMs)].filter(Boolean).join(' · '))}</small></div>`;
    const acts = document.createElement('span');
    acts.className = 'acts';
    acts.append(todoButton(S.remove, () => askConfirm(S.fileRemoveAsk, text(file.name), () => removeFile(file))));
    li.append(acts, file.kind === 'other' ? todoButton(S.openFile, () => openFile(file.name)) : todoButton(S.view, () => viewFile(file)));
    list.append(li);
  }

  $('note-count').textContent = notes.length ? String(notes.length) : '';
  const hits = noteHits();
  $('note-filter-bar').hidden = !(notes.length > FILTER_FROM || noteFilter);
  $('note-filter-count').textContent = hits ? `${hits.length} / ${notes.length}` : '';
  const body = $('note-body');
  body.replaceChildren();
  if (!notes.length) {
    body.innerHTML = `<p class="empty">${esc(S.notesEmpty)}</p>`;
    return;
  }
  const item = (note) => {
    const div = document.createElement('div');
    div.className = 'note';
    div.dataset.note = note.id;
    const head = document.createElement('div');
    head.className = 'note-head';
    const at = document.createElement('span');
    at.textContent = note.at;
    const acts = document.createElement('span');
    acts.className = 'acts';
    acts.append(todoButton(S.edit, () => editNote(note), 'ghost note-edit'), todoButton(S.remove, () => askConfirm(S.noteRemoveAsk, mdBody({ content: note.text }), () => removeNote(note))));
    head.append(at, acts);
    const text = document.createElement('div');
    text.className = 'md';
    text.innerHTML = markdown(note.text);
    div.append(head, text);
    if (inboxMode()) div.append(sortChip(`n:${note.id}`, { kind: 'note', id: note.id }));
    return div;
  };
  if (snap.hidden?.notes) body.append(h('p', 'meta', fmt(S.hiddenNotes, { n: snap.hidden.notes, f: `${snap.paths.knowledge}/notes.md` })));
  if (hits) {
    if (!hits.length) {
      const none = h('p', 'empty', `${fmt(S.noteFilter.empty, { q: noteFilter })} `);
      none.append(todoButton(S.filter.clear, () => applyNoteFilter(''), 'ghost small'));
      body.append(none);
    }
    body.append(...hits.map(item)); // 筛选时对上的都直接列出，不折叠
    return;
  }
  body.append(...notes.slice(0, RECENT_NOTES).map(item));
  const rest = notes.slice(RECENT_NOTES);
  if (rest.length) {
    const details = document.createElement('details');
    details.className = 'done-list';
    details.dataset.keep = 'library:more';
    const summary = document.createElement('summary');
    summary.textContent = fmt(S.moreNotes, { n: rest.length });
    details.append(summary, ...rest.map(item));
    body.append(details);
  }
}

const bytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
function text(value) {
  const p = document.createElement('p');
  p.textContent = value;
  return p;
}

// Markdown 在弹窗里渲染；图片、PDF、文本、音视频由工作进程在本机回环地址提供，用 iframe 显示。
async function viewFile(file) {
  const title = `${snap.paths.knowledge}/${file.name}`;
  try {
    if (file.kind === 'md') {
      showViewer(title, mdBody(await call('readKnowledge', { dir: current.id, name: file.name })), [closeButton()]);
      return;
    }
    const { url } = await call('fileUrl', { dir: current.id, name: file.name });
    const frame = document.createElement('iframe');
    frame.className = 'viewer-frame';
    frame.title = file.name;
    frame.src = url;
    showViewer(title, frame, [todoButton(S.openFile, () => openFile(file.name)), closeButton()]);
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
}

async function openFile(name) {
  try {
    await call('openFile', { dir: current.id, name });
    toast(S.opened);
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
}

async function removeFile(file) {
  try {
    await call('removeFile', { dir: current.id, name: file.name });
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
  await load();
}

function toBase64(buffer) {
  const view = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < view.length; i += 0x8000) binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(binary);
}

// 逐个文件分块上传到 .cindy/project-knowledge/；一个失败就停下，已传完的保留。
async function uploadFiles(files) {
  const dir = current.id;
  const tooLarge = files.filter((f) => f.size > MAX_UPLOAD).map((f) => f.name);
  let done = 0;
  $('file-upload').disabled = true;
  try {
    for (const file of files.filter((f) => f.size <= MAX_UPLOAD)) {
      let uploadId = null;
      try {
        ({ uploadId } = await call('uploadBegin', { dir, name: file.name, size: file.size }));
        for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK) {
          toast(fmt(S.uploading, { f: file.name, p: Math.floor((offset * 100) / file.size) }));
          const data = toBase64(await file.slice(offset, offset + UPLOAD_CHUNK).arrayBuffer());
          await call('uploadChunk', { dir, uploadId, offset, data });
        }
        await call('uploadFinish', { dir, uploadId });
        done += 1;
      } catch (err) {
        if (uploadId) call('uploadAbort', { dir, uploadId }).catch(() => {});
        toast(fmt(S.failed, { m: `${file.name}: ${err.message}` }));
        return;
      }
    }
    toast([done ? fmt(S.uploaded, { n: done }) : '', tooLarge.length ? fmt(S.uploadTooLarge, { f: tooLarge.join(S.joiner) }) : ''].filter(Boolean).join(' '));
  } finally {
    $('file-upload').disabled = false;
    if (done && view === 'project' && current?.id === dir) await load();
  }
}

async function addNote(event) {
  event.preventDefault();
  const input = $('note-new');
  const text = input.value.trim();
  if (!text || !current) return;
  input.disabled = true;
  try {
    await call('addNote', { dir: current.id, text });
    input.value = '';
    setNoteFilter(''); // 同待办：清掉才看得见新加的
    await load();
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  } finally {
    input.disabled = false;
    input.focus();
  }
}

// 删除前让用户看一眼要删的内容再确认；资料可能很长，误删不像待办那样一眼能发现。
function askConfirm(title, body, onOk) {
  $('confirm-title').textContent = title;
  $('confirm-body').replaceChildren(body);
  const dialog = $('confirm');
  dialog.returnValue = '';
  dialog.addEventListener('close', () => { if (dialog.returnValue === 'ok') onOk(); }, { once: true });
  dialog.showModal();
}

function editNote(note) {
  const dir = current.id;
  let expected = note.text; // 打开编辑时的原文；被别处改过时换成最新内容，再点保存就是有意覆盖
  const area = h('textarea', 'doc-edit');
  area.value = note.text;
  area.maxLength = Math.max(10000, note.text.length);
  const save = todoButton(S.save, async () => {
    const text = area.value.trim();
    if (text === expected) return $('viewer').close();
    save.disabled = true;
    try {
      const res = await call('editNote', { dir, id: note.id, text, expected });
      if (res.ok) {
        $('viewer').close();
        toast(fmt(S.docSaved, { f: `${snap.paths.knowledge}/notes.md` }));
      } else {
        expected = res.text ?? expected;
        toast(res.text === null ? S.noteChanged : S.docChanged);
      }
      await load();
    } catch (err) {
      toast(fmt(S.failed, { m: err.message }));
    } finally {
      save.disabled = !area.value.trim();
    }
  }, 'primary');
  area.addEventListener('input', () => { save.disabled = !area.value.trim(); });
  showViewer(`${S.edit} · ${note.at}`, area, [todoButton(S.cancel, () => $('viewer').close()), save]);
  area.focus();
}

async function removeNote(note) {
  try {
    const res = await call('removeNote', { dir: current.id, id: note.id });
    if (!res.ok) toast(S.noteChanged);
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
  await load();
}

function renderFiles() {
  const ul = $('file-list');
  ul.replaceChildren();
  for (const id of FILES) {
    const doc = snap.docs[id];
    const li = document.createElement('li');
    // AGENTS.md 已写有项目介绍与待办的路径，就算已加入资料入口
    const entryReady = id === 'agents' && doc && doc.content.includes(snap.paths.intro) && doc.content.includes(snap.paths.todos);
    li.innerHTML = `<div class="name">${esc(S[id])}<small>${esc(snap.paths[id])} · ${esc(doc ? S.ready : S.missing)}${entryReady ? ` · ${esc(S.entryReady)}` : ''}</small></div>`;
    if (doc) {
      const view = document.createElement('button');
      view.type = 'button';
      view.className = 'ghost';
      view.textContent = S.view;
      view.addEventListener('click', () => openViewer(id));
      li.append(view);
    }
    if (id === 'agents' && !entryReady) {
      const entry = document.createElement('button');
      entry.type = 'button';
      entry.textContent = S.addEntry;
      entry.addEventListener('click', () => addEntry(entry));
      li.append(entry);
    }
    if (AI_FILES.has(id)) {
      const ai = document.createElement('button');
      ai.type = 'button';
      ai.className = 'ai';
      ai.textContent = doc ? S.update : S.create;
      ai.addEventListener('click', () => openAiAsk(id));
      li.append(ai);
    }
    ul.append(li);
  }
}

async function addEntry(button) {
  button.disabled = true;
  try {
    const res = await call('addEntry', { dir: current.id, lang });
    toast([S.entryDone[res.agents], S.claudeDone[res.claude]].filter(Boolean).join(S.joiner) + S.period);
    await load();
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
    button.disabled = false;
  }
}

function renderGit() {
  const g = snap.git;
  const body = $('git-body');
  if (!g) {
    body.innerHTML = `<p class="empty">${esc(S.notGit)}</p>`;
    return;
  }
  const commits = g.commits.map((c) => `<li><code>${esc(c.hash)}</code>${esc(c.date)} ${esc(c.subject)}</li>`).join('');
  const worktrees = g.worktrees.length > 1
    ? `<dt>${esc(S.worktrees)}</dt><dd>${g.worktrees.slice(1).map((w) => esc(w.branch)).join(', ')}</dd>` : '';
  body.innerHTML = `<dl>
      <dt>${esc(S.branch)}</dt><dd>${esc(g.branch || '-')}</dd>
      <dt>${esc(S.changes)}</dt><dd>${g.changedFiles ? esc(fmt(S.changesN, { n: g.changedFiles })) : esc(S.clean)}</dd>
      ${worktrees}
    </dl>
    ${commits ? `<div class="group">${esc(S.commits)}</div><ul class="commits">${commits}</ul>` : ''}
    ${g.cindyWorktreesUnignored ? `<p class="warn">${esc(S.worktreesWarn)}</p>` : ''}`;
}

const AGENT_NAMES = { cc: 'Claude Code', codex: 'Codex', pi: 'Pi' };
const COLUMN_OF = { error: 'attention', awaiting: 'attention', running: 'running', done: 'done', idle: 'idle' };

function ago(ms) {
  const min = Math.floor((Date.now() - ms) / 60000);
  if (min < 1) return S.ago.now;
  if (min < 60) return fmt(S.ago.m, { n: min });
  if (min < 1440) return fmt(S.ago.h, { n: Math.floor(min / 60) });
  return fmt(S.ago.d, { n: Math.floor(min / 1440) });
}

// 待办旁的任务状态：只在任务还能查到时显示，点一下打开任务。
function linkChip(taskId) {
  const task = taskId && Array.isArray(taskList) ? taskList.find((x) => x.id === taskId) : null;
  if (!task) return null;
  const state = task.archived ? 'archived' : task.status;
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = `link-chip s-${state}`;
  chip.textContent = S.link[state] || S.link.idle;
  chip.title = `${S.link.open}: ${task.title}`;
  chip.addEventListener('click', () => openTask(task.id));
  return chip;
}

const openTask = (taskId) => call('openTask', { taskId }).catch((err) => toast(fmt(S.failed, { m: err.message })));

function taskItem(task) {
  const li = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ghost task-item';
  button.title = task.title;
  const title = document.createElement('span');
  title.className = 't';
  title.textContent = task.title;
  const meta = document.createElement('small');
  meta.textContent = `${AGENT_NAMES[task.agentKind] || task.agentKind} · ${ago(task.lastActivityAt)}`;
  if (task.status === 'error') {
    const err = document.createElement('span');
    err.className = 'err';
    err.textContent = ` · ${S.errored}`;
    meta.append(err);
  }
  button.append(title, meta);
  button.addEventListener('click', () => openTask(task.id));
  li.append(button);
  return li;
}

function renderTasks() {
  renderAskWarn();
  const body = $('task-body');
  body.replaceChildren();
  $('task-count').textContent = '';
  if (!taskList) return;
  if (taskList.error) {
    const message = taskList.error === 'OBSERVE_UNSUPPORTED' ? S.tasksUnsupported
      : taskList.error === 'PERMISSION_DENIED' ? S.tasksDenied : fmt(S.failed, { m: taskList.error });
    body.innerHTML = `<p class="empty">${esc(message)}</p>`;
    return;
  }
  const active = taskList.filter((t) => !t.archived);
  const archived = taskList.filter((t) => t.archived);
  $('task-count').textContent = String(active.length);
  if (!taskList.length) {
    body.innerHTML = `<p class="empty">${esc(S.tasksEmpty)}</p>`;
    return;
  }
  const columns = document.createElement('div');
  columns.className = 'columns';
  for (const key of ['attention', 'running', 'done', 'idle']) {
    const items = active.filter((t) => COLUMN_OF[t.status] === key);
    const column = document.createElement('div');
    column.className = 'column';
    const head = document.createElement('h3');
    head.textContent = `${S.columns[key]} ${items.length}`;
    const ul = document.createElement('ul');
    ul.dataset.keep = `tasks:${key}`;
    if (items.length) ul.append(...items.map(taskItem));
    else ul.innerHTML = `<li class="empty">${esc(S.columnEmpty)}</li>`;
    column.append(head, ul);
    columns.append(column);
  }
  body.append(columns);
  if (archived.length) {
    const details = document.createElement('details');
    details.className = 'archived';
    details.dataset.keep = 'tasks:archived';
    const summary = document.createElement('summary');
    summary.textContent = fmt(S.archivedN, { n: archived.length });
    const ul = document.createElement('ul');
    ul.className = 'archived-list';
    ul.dataset.keep = 'tasks:archived-list';
    ul.append(...archived.map(taskItem));
    details.append(summary, ul);
    body.append(details);
  }
}

function render() {
  $('board').hidden = false;
  withKept(() => {
    renderTasks();
    renderIntro();
    renderTodos();
    renderRules();
    renderCandidates();
    renderLibrary();
    renderFiles();
    renderPorts();
    renderShare();
    renderGit();
  });
  showFocusedTodo();
}

// ---------- 操作 ----------
async function load() {
  if (view === 'all') return loadOverview();
  if (view === 'today') return loadToday();
  if (!current) return;
  $('overview').hidden = true;
  $('today').hidden = true;
  $('path').hidden = false;
  $('path').textContent = current.id;
  const dir = current.id;
  // 任务列表失败（旧版 Cindy、未授权）不影响项目资料的展示。
  const [snapshot, tasks] = await Promise.allSettled([call('snapshot', { dir }), call('tasks', { dir })]);
  if (current?.id !== dir) return;
  taskList = tasks.status === 'fulfilled' ? tasks.value : { error: tasks.reason.code || tasks.reason.message };
  if (snapshot.status === 'rejected') {
    notice(fmt(S.failed, { m: snapshot.reason.message }));
    return;
  }
  snap = snapshot.value;
  notice('');
  render();
  if (tl.dir !== dir) { tl = { dir, days: TIMELINE_DAYS, filter: 'all', data: null, error: null }; renderTimeline(); }
  loadTimeline();
  if (isInbox(current)) loadSuggestions();
  loadShare(false).catch(() => {});
  // 当前项目的待办数和改动数直接用刚读到的资料，不再跑一遍 git
  const open = snap.todos.filter((t) => !t.done).length;
  stats.set(dir, { tasks: Array.isArray(taskList) ? taskList : null, health: stats.get(dir)?.health ?? null, summary: { openTodos: open, due: snap.todos.filter((t) => !t.done && t.due), candidates: snap.candidates.length, suggestions: snap.suggestions.length, rules: { verify: snap.rules.verify.state, security: snap.rules.security.state, drafts: snap.rules.drafts.length }, git: snap.git && { branch: snap.git.branch, changedFiles: snap.git.changedFiles } } });
  loadStats(false).catch(() => {});
}

// 只重读任务（任务事件触发时用）；资料和 Git 不动，省掉 Node 进程读文件和跑 git。
async function loadTasks() {
  if (view === 'all') return loadOverview();
  if (view === 'today') return loadToday();
  if (!current || !snap) return load();
  const dir = current.id;
  let next;
  try {
    next = await call('tasks', { dir });
  } catch (err) {
    next = { error: err.code || err.message };
  }
  loadStats(false).catch(() => {});
  if (view !== 'project' || current?.id !== dir) return;
  taskList = next;
  withKept(() => {
    renderTasks();
    renderTodos();
  });
}

// change：{done} 勾选、{text} 改文字、{remove:true} 删除。box 是触发勾选的复选框，失败时恢复原状。
async function updateTodo(todo, change, box) {
  if (box) box.disabled = true;
  try {
    const dir = current.id;
    const res = await call('updateTodo', { dir, line: todo.line, text: todo.text, change });
    if (!res.ok) toast(S.changed);
    else {
      if (res.nextRecurring) toast(fmt(S.repeat.spawned, { d: res.nextRecurring.due }));
      if (res.deletedId) toastDeleted(S.stale.removed, [{ dir, ids: [res.deletedId] }]);
      await syncTodoLinks(); // 改名、清除都在后台跟着做完了，这里只重读
    }
  } catch (err) {
    if (box) box.checked = !box.checked;
    toast(writeError(err));
  } finally {
    if (box) box.disabled = false;
  }
  await load();
}

// ---------- 多选批量处理：项目的待办列表和「放了很久的待办」共用 ----------
let batchBusy = false;
const writeError = (err) => (/KEEP_FAILED/.test(err.message) ? S.trash.keepFailed : fmt(S.failed, { m: err.message }));

/** 四个批量按钮。n 是选中的条数；items() 给出 [{dir,line,text,title,repeat,children}]；处理完（含部分失败）调 after(结果)。 */
function batchButtons(n, items, after) {
  const B = S.batch;
  const button = (label, onClick, className) => {
    const b = todoButton(label, (e) => { e.stopPropagation(); onClick(b); }, className);
    b.disabled = !n || batchBusy;
    return b;
  };
  return [
    button(`${B.due} ▾`, (b) => {
      const list = items();
      openDateMenu(b, { today: true, repeat: list.some((t) => t.repeat), save: (due) => runBatch(list, { due }, after) });
    }),
    button(`${B.prio} ▾`, (b) => openMenuAt(b, ['high', 'medium', 'low', null].map((value) => {
      const item = h('button', '', value ? `${PRIORITY_ICON[value]} ${S.prio[value]}` : S.prio.none);
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.addEventListener('click', () => { closeMenu(); runBatch(items(), { priority: value }, after); });
      return item;
    }))),
    button(B.done, () => runBatch(items(), { done: true }, after)),
    button(S.remove, () => {
      const list = items();
      const body = h('div', 'scroll', '');
      body.append(titleList(list.map((t) => [t.title, t.children ? fmt(B.subs, { n: t.children }) : ''])), h('p', 'meta', fmt(B.sureNote, { d: KEEP_DAYS })));
      askConfirm(fmt(B.sure, { n: list.length }), body, () => runBatch(list, { remove: true }, after));
    }, 'ghost danger'),
  ];
}

function titleList(rows) {
  const ul = h('ul', '');
  for (const [title, note] of rows) {
    const li = h('li', '', title);
    if (note) li.append(h('small', 'meta', ` · ${note}`));
    ul.append(li);
  }
  return ul;
}

/** 有没改成的：弹窗逐条列出。done 说明做成了什么，why(失败项) 给出原因。 */
function showPartial(res, done, why) {
  const B = S.batch;
  const body = h('div', 'md scroll');
  if (res.changed) body.append(h('p', '', done));
  body.append(h('p', '', B.partHint), titleList(res.failed.map((f) => [f.title, why(f)])));
  const undo = res.deleted.length ? [todoButton(S.trash.undo, () => { $('viewer').close(); restoreDeleted(res.deleted); })] : [];
  showViewer(fmt(B.partTitle, { ok: res.changed, bad: res.failed.length }), body, [...undo, closeButton()]);
}

/** 执行一次批量改动并说明结果：全部成功用提示条，有没改成的就弹窗逐条列出。 */
async function runBatch(items, change, after) {
  if (batchBusy || !items.length) return;
  const B = S.batch;
  batchBusy = true;
  document.querySelectorAll('.batch-acts button').forEach((b) => { b.disabled = true; });
  let res = null;
  try {
    res = await call('batchTodos', { items: items.map(({ dir, line, text }) => ({ dir, line, text })), change });
    const done = [fmt(change.remove ? B.removedN : change.done ? B.doneN : B.changedN, { n: res.changed }), res.spawned ? fmt(B.spawned, { n: res.spawned }) : ''].filter(Boolean).join(' · ');
    if (res.failed.length) {
      showPartial(res, done, (f) => (f.code === 'CHANGED' ? B.why : /KEEP_FAILED/.test(f.message) ? S.trash.keepFailed : fmt(B.whyFail, { m: f.message || f.code })));
    } else if (res.deleted.length) toastDeleted(done, res.deleted);
    else toast(done);
    await syncTodoLinks();
  } catch (err) {
    toast(writeError(err));
  }
  batchBusy = false;
  await after(res);
}

// ---------- 删除的待办：删完可以马上撤销，30 天内可以在「最近删除的待办」里恢复 ----------
const KEEP_DAYS = 30; // 和 node/worker.cjs 的 KEEP_DELETED_MS 一致
let trashOpen = false;
let trashSeq = 0;

const toastDeleted = (text, groups) => toast(text, { label: S.trash.undo, run: () => restoreDeleted(groups) });

async function restoreDeleted(groups) {
  const T = S.trash;
  try {
    const res = await call('restoreTodos', { groups });
    toast([res.restored ? fmt(T.restored, { n: res.restored }) : '', res.top ? T.top : '', res.failed ? fmt(T.lost, { n: res.failed }) : ''].filter(Boolean).join(' · '));
  } catch (err) {
    toast(err.code === 'UNKNOWN_PROJECT' ? T.gone : fmt(S.failed, { m: err.message }));
  }
  if (trashOpen) return openTrash();
  return staleOpen ? openStale() : load();
}

function trashEntry() {
  const card = h('section', 'card stale-entry');
  const text = h('div', 'stale-text', S.trash.title);
  text.append(h('small', '', fmt(S.trash.entry, { d: KEEP_DAYS })));
  card.append(text, todoButton(S.trash.open, () => openTrash()));
  return card;
}

async function openTrash() {
  trashOpen = true;
  const seq = ++trashSeq;
  if (!$('today').querySelector('.trash-row')) renderTrash(null, S.trash.loading);
  try {
    const { items } = await call('deletedTodos');
    if (trashOpen && seq === trashSeq) withKept(() => renderTrash(items));
  } catch (err) {
    if (trashOpen && seq === trashSeq) renderTrash(null, fmt(S.failed, { m: err.message }));
  }
}

function renderTrash(items, message) {
  const T = S.trash;
  const head = h('div', 'stale-head');
  head.append(todoButton(`‹ ${S.stale.back}`, () => { trashOpen = false; loadToday(); }), h('b', '', T.title), h('span', 'count', items ? String(items.length) : ''));
  const card = h('section', 'card today-card');
  if (!items?.length) card.append(h('p', 'empty', message || T.empty));
  for (const t of items || []) {
    const row = h('div', 'today-row trash-row');
    const text = h('div', 'today-title', t.title);
    const at = new Date(t.at);
    const when = fmt(T.meta, { d: `${dayLabel(localDate(at))} ${at.toTimeString().slice(0, 5)}`, n: t.left });
    text.append(h('small', 'today-sub', [t.label ?? t.folder, t.group, t.children ? fmt(S.batch.subs, { n: t.children }) : '', t.label === null ? T.gone : when].filter(Boolean).join(' · ')));
    const restore = todoButton(T.restore, () => { restore.disabled = true; restoreDeleted([{ dir: t.dir, ids: [t.id] }]); });
    restore.disabled = t.label === null;
    row.append(text, restore);
    card.append(row);
  }
  $('today').replaceChildren(head, h('p', 'meta stale-hint', fmt(T.hint, { d: KEEP_DAYS })), card);
}

async function addTodo(event) {
  event.preventDefault();
  const input = $('todo-new');
  const text = input.value.trim();
  if (!text || !current) return;
  input.disabled = true;
  try {
    await call('addTodo', { dir: current.id, text });
    input.value = '';
    setTodoFilter(''); // 新加的多半对不上筛选词，清掉才看得见
    await load();
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  } finally {
    input.disabled = false;
    input.focus();
  }
}

// 查看弹窗：body 是要显示的节点，acts 是底部按钮。
function showViewer(title, body, acts) {
  $('viewer-title').textContent = title;
  $('viewer-body').replaceChildren(body);
  $('viewer-actions').replaceChildren(...acts);
  if (!$('viewer').open) $('viewer').showModal();
}
function closeButton() {
  const b = document.createElement('button');
  b.value = 'close';
  b.className = 'ghost';
  b.textContent = S.close;
  return b;
}
function mdBody(doc) {
  const div = document.createElement('div');
  div.className = 'md scroll';
  div.innerHTML = markdown(doc.content) + (doc.truncated ? `<p class="empty">${esc(S.truncated)}</p>` : '');
  return div;
}

// README、AGENTS.md、CLAUDE.md：查看时可以切到编辑。超过 100 KB 只读到一部分，不让编辑，免得保存时截断。
function openViewer(id) {
  const doc = snap.docs[id];
  showViewer(snap.paths[id], mdBody(doc), [...(doc.truncated ? [] : [todoButton(S.edit, () => editDoc(id, doc.content))]), closeButton()]);
}

function editDoc(id, content) {
  let expected = content; // 打开编辑时读到的内容；文件被别处改过时换成最新内容，再点保存就是有意覆盖
  const area = document.createElement('textarea');
  area.className = 'doc-edit';
  area.value = content;
  const save = todoButton(S.save, async () => {
    save.disabled = true;
    try {
      const res = await call('writeDoc', { dir: current.id, id, content: area.value, expected });
      if (!res.ok) {
        expected = (await call('snapshot', { dir: current.id })).docs[id]?.content ?? '';
        toast(S.docChanged);
        return;
      }
      toast(fmt(S.docSaved, { f: snap.paths[id] }));
      $('viewer').close();
      await load();
    } catch (err) {
      toast(fmt(S.failed, { m: err.message }));
    } finally {
      save.disabled = false;
    }
  }, 'primary');
  showViewer(snap.paths[id], area, [todoButton(S.cancel, () => openViewer(id)), save]);
  area.focus();
  area.setSelectionRange(0, 0);
}

// ---------- 导出：把当前项目的待办和资料整理成一份 Markdown，保存到用户选的位置 ----------
async function openExport() {
  const dir = current.id;
  const hasIntro = Boolean(snap?.docs.intro?.content.trim());
  const box = h('input');
  box.type = 'checkbox';
  box.checked = hasIntro;
  box.disabled = !hasIntro;
  const option = h('label', 'export-opt');
  option.append(box, h('span', '', S.export.intro));
  const preview = h('div', 'md scroll');
  const body = h('div');
  body.append(option, preview);
  let file = null;
  const save = todoButton(S.export.save, () => saveExport(file), 'primary');
  const refresh = async () => {
    save.disabled = true;
    try {
      file = await call('exportProject', { dir, title: current.label, lang, intro: box.checked });
      preview.innerHTML = markdown(file.content);
      save.disabled = false;
    } catch (err) {
      preview.replaceChildren(text(fmt(S.failed, { m: err.message })));
    }
  };
  box.addEventListener('change', refresh);
  showViewer(fmt(S.export.title, { p: current.label }), body, [closeButton(), save]);
  await refresh();
}

// 能弹「另存为」就让用户选位置；嵌入页里不让弹（或旧版内核没有这个接口）时退回下载。
async function saveExport(file) {
  const blob = new Blob([file.content], { type: 'text/markdown;charset=utf-8' });
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: file.name, types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md'] } }] });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      $('viewer').close();
      toast(fmt(S.export.saved, { f: handle.name }));
      return;
    } catch (err) {
      if (err.name === 'AbortError') return; // 用户在选择窗口里点了取消
    }
  }
  const a = h('a');
  a.href = URL.createObjectURL(blob);
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  $('viewer').close();
  toast(fmt(S.export.downloaded, { f: file.name }));
}

function openAsk(next) {
  ask = next;
  $('ask-title').textContent = next.heading;
  $('ask-hint').textContent = next.hint || S.askHint;
  $('ask-text').value = next.text;
  $('ask-send').disabled = !next.text.trim();
  $('ask').showModal();
  renderAskWarn(); // 先按手上的任务列表显示，再重读一次；之后任务状态变化时由 renderTasks 更新
  loadTasks().catch(() => {});
}

// 新任务可能和哪些任务共用目录时才提醒。从待办开始的任务在 git 项目里有独立 worktree，既不用提醒，
// 也不算手写任务的冲突对象。待确认的任务确认后还会接着改文件，也算没结束。读不到任务列表时不提醒。
function askWarnText() {
  if (!$('ask').open || !snap || !Array.isArray(taskList)) return '';
  if (!ask.todos && !ask.manual) return '';
  // 和 createWorktree 同一判据：不是 git 仓库或还没有提交时建不了 worktree。
  const canIsolate = snap.git?.commits.length > 0;
  if (ask.todos && canIsolate) return '';
  const inWorktree = new Set(canIsolate ? Object.values(linksFor(current.id)) : []);
  const n = taskList.filter((t) => !t.archived && (t.status === 'running' || t.status === 'awaiting') && !inWorktree.has(t.id)).length;
  if (!n) return '';
  return fmt(ask.todos ? S.noWorktreeWarn : canIsolate ? S.manualGitWarn : S.manualNoGitWarn, { n });
}

function renderAskWarn() {
  const text = askWarnText();
  $('ask-warn').textContent = text;
  $('ask-warn').hidden = !text;
}
const openAiAsk = (kind) => openAsk({ heading: S.titles[kind], title: S.titles[kind], text: fmt(S.prompts[kind], { dir: current.id }) });

$('ask').addEventListener('close', async () => {
  // ask.project：发到指定项目（总览里汇总作品集发到收集箱），不是当前打开的项目
  if ($('ask').returnValue !== 'send' || !ask || !(ask.project || current)) return;
  const text = $('ask-text').value.trim();
  if (!text) return;
  const project = ask.project || current;
  const sending = ask; // 发送期间可能又打开新的提问框，这里固定本次的内容
  const firstLine = text.split('\n')[0];
  let worktree = null;
  try {
    // 宿主不能指定新任务的工作目录，只能在提示词里告诉任务去哪做。建不成就报错，不退回共用主工作目录。
    if (sending.todos) worktree = await call('createWorktree', { dir: project.id });
    const res = await call('askAi', {
      dir: project.id,
      title: sending.title || (firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine),
      text: worktree ? `${text}\n\n${fmt(S.worktreePrompt, { ...worktree, dir: project.id })}` : text,
      requestKey: `ask-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    });
    if (sending.todos && res?.taskId) {
      const saved = await call('linkTodoTask', { dir: project.id, todos: sending.todos, taskId: res.taskId }).catch(() => null);
      if (saved?.todoLinks) todoLinksMap = saved.todoLinks;
    }
    toast(fmt(S.sent, { p: project.label }));
    sending.onSent?.();
    if (view === 'project' && current?.id === project.id) loadTasks();
  } catch (err) {
    // 任务可能已经建好时（结果不确定）留着 worktree，别把它脚下的目录抽走。
    if (worktree && err.code !== 'DELIVERY_UNCERTAIN' && err.code !== 'TIMEOUT')
      call('removeWorktree', { dir: project.id, name: worktree.name }).catch(() => {});
    toast(S.sendErrors[err.code] || fmt(S.failed, { m: err.message }));
  }
});

// ---------- 公开访问：把项目的本地端口映射到公网 ----------
// 隧道用这台电脑上已装的 cloudflared / tailscale 建立（在 node/tunnel.cjs 里）；这里只选方式、填参数、显示地址。
// 只走 HTTPS 的方式；没装的工具只提示需要用户自己先装好，插件不提供安装。
const SHARE_MODES = [['cloudflare-quick', 'cloudflared'], ['tailscale', 'tailscale']];
const TOOL_OF = Object.fromEntries(SHARE_MODES);
let share = null; // 这台电脑上的隧道 { tunnels, projects }；读不到时为 { error }
let shareTools = null; // 检测到的工具；null = 需要重新检测
let shareDraft = null; // 当前项目表单里填的内容；切换项目时清空
let shareBusy = false;

const tunnelOf = (dir) => share?.tunnels?.find((t) => t.dir === dir);
const portsOf = (dir) => share?.ports?.[dir] || [];
const isPublic = (dir) => tunnelOf(dir)?.state === 'online';

async function loadShare(withTools) {
  const [state, tools] = await Promise.allSettled([call('tunnelList'), withTools || !shareTools ? call('tunnelTools') : shareTools]);
  share = state.status === 'fulfilled' ? state.value : { error: state.reason.message };
  if (tools.status === 'fulfilled') shareTools = tools.value;
  renderRail();
  if (view === 'project' && snap) {
    renderPorts();
    renderShare();
  }
}

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function copyText(value, message = S.share.copied) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    // 嵌入页里剪贴板接口可能不可用，退回旧办法
    const area = h('textarea');
    area.value = value;
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  toast(message);
}
const openLink = (url) => call('openUrl', { url }).catch((err) => toast(fmt(S.failed, { m: err.message })));

function shareField(label, input) {
  const box = h('label', 'share-field');
  box.append(h('span', '', label), input);
  return box;
}
function draftInput(key, { type = 'text', placeholder = '', onInput } = {}) {
  const input = h('input');
  input.type = type;
  input.placeholder = placeholder;
  input.value = shareDraft[key] ?? '';
  input.addEventListener('input', () => {
    shareDraft[key] = input.value;
    onInput?.();
  });
  return input;
}

const shareError = (error) => S.share.errors[error?.code] || S.share.errors.TOOL_FAILED;

// 正在填写时不被自动刷新冲掉；用户自己的操作传 force。
function renderShare(force) {
  const body = $('share-body');
  if (!force && body.contains(document.activeElement) && document.activeElement.matches('input, select')) return;
  const tunnel = tunnelOf(current.id);
  $('share-state').textContent = tunnel?.state === 'online' ? S.share.online : '';
  body.replaceChildren();
  if (share?.error) body.append(h('p', 'empty', fmt(S.failed, { m: share.error })));
  else if (!share || !shareTools) body.append(h('p', 'empty', S.share.checking));
  else if (tunnel) renderTunnel(body, tunnel);
  else renderShareForm(body);
}

function renderTunnel(body, t) {
  const mode = S.share.modes[t.mode];
  const acts = h('div', 'actions');
  if (t.state === 'starting') {
    body.append(h('p', 'meta', fmt(S.share.starting, { mode: mode.name })));
    acts.append(todoButton(S.share.stop, stopShare));
  } else if (t.state === 'online') {
    const row = h('div', 'share-url');
    const link = h('button', 'share-link', t.url);
    link.type = 'button';
    link.title = S.share.openInBrowser;
    link.addEventListener('click', () => openLink(t.url));
    row.append(link, todoButton(S.share.copy, () => copyText(t.url), 'ghost small'));
    body.append(row);
    const codeRow = h('div', 'share-key');
    codeRow.append(h('span', '', fmt(S.share.code, { c: t.code })), todoButton(S.share.copyCode, () => copyText(t.code), 'ghost small'));
    const inviteRow = h('div', 'share-acts');
    inviteRow.append(todoButton(S.share.invite, copyInvite));
    body.append(codeRow, inviteRow, h('p', 'meta', S.share.accessHint));
    body.append(h('p', 'meta', fmt(S.share.onlineMeta, { port: t.port, mode: mode.name, t: ago(t.startedAt) })));
    if (mode.note) body.append(h('p', 'meta', mode.note));
    acts.append(todoButton(S.share.stop, stopShare));
  } else {
    body.append(h('p', 'warn', shareError(t.error)));
    if (t.error?.actionUrl) acts.append(todoButton(S.share.openAction, () => openLink(t.error.actionUrl)));
    if (t.error?.message && t.error.message !== t.error.code) {
      const details = h('details', 'share-log');
      details.append(h('summary', '', S.share.details), h('pre', '', t.error.message));
      body.append(details);
    }
    acts.append(todoButton(S.share.dismiss, stopShare), todoButton(S.share.retry, () => confirmShare(t.mode, share.projects?.[t.dir]?.port ?? t.port), 'primary'));
  }
  body.append(acts);
}

function defaultMode() {
  return (SHARE_MODES.find(([, tool]) => shareTools[tool]?.installed) || SHARE_MODES[0])[0];
}

function renderShareForm(body) {
  const saved = share.projects?.[current.id] || {};
  shareDraft ||= {
    // 上次公开过的端口优先；没有就用这个项目分配的第一个端口
    mode: TOOL_OF[saved.mode] ? saved.mode : defaultMode(), port: String(saved.port || portsOf(current.id)[0]?.port || ''),
  };
  const d = shareDraft;
  // 表单建好之后才分配的端口（在端口卡片里或 AI 申请的）也补进空着的端口栏
  if (!d.port && portsOf(current.id)[0]) d.port = String(portsOf(current.id)[0].port);
  const tool = TOOL_OF[d.mode];
  const info = shareTools[tool];
  const form = h('div', 'share-form');
  body.append(form);

  const select = h('select');
  for (const [id, t] of SHARE_MODES) {
    select.append(new Option(shareTools[t]?.installed ? S.share.modes[id].name : fmt(S.share.notInstalledTag, { m: S.share.modes[id].name }), id));
  }
  select.value = d.mode;
  select.addEventListener('change', () => { d.mode = select.value; renderShare(true); });
  form.append(shareField(S.share.mode, select), h('p', 'meta', S.share.modes[d.mode].hint));

  if (!info?.installed) {
    const acts = h('div', 'share-acts');
    acts.append(todoButton(S.share.recheck, () => loadShare(true)));
    form.append(h('p', 'warn', fmt(S.share.notInstalled, { t: tool })), acts);
    return;
  }

  const start = todoButton(shareBusy ? S.share.startingShort : S.share.start, () => confirmShare(d.mode, d.port), 'primary');
  const ready = () => {
    const port = Number(d.port);
    let ok = Number.isInteger(port) && port > 0 && port < 65536;
    if (d.mode === 'tailscale') ok &&= shareTools.tailscale.running;
    start.disabled = shareBusy || !ok;
  };
  form.append(shareField(S.share.port, draftInput('port', { type: 'number', placeholder: '5173', onInput: ready })));
  const assigned = portsOf(current.id);
  if (assigned.length) {
    // 项目分配了几个端口时点一下切换
    const chips = h('div', 'share-acts');
    chips.append(h('span', 'meta', S.share.assigned), ...assigned.map((p) => todoButton(`${p.name} ${p.port}`, () => {
      d.port = String(p.port);
      renderShare(true);
    }, String(p.port) === d.port ? 'small' : 'ghost small')));
    form.append(chips);
  }

  if (d.mode === 'tailscale') {
    form.append(shareTools.tailscale.running
      ? h('p', 'meta', fmt(S.share.tsHost, { h: shareTools.tailscale.host || '' }))
      : h('p', 'warn', S.share.tsNotRunning));
  }

  const acts = h('div', 'actions');
  acts.append(start);
  form.append(acts);
  ready();
}

// 公开前说清楚经哪家服务商、公开的是哪个本地服务（先探明回环地址和协议）、有什么风险，用户勾选并点确认后才开始。
// 取消或关掉弹窗什么都不做。开始请求带上确认过的本地服务地址，隧道进程会再核对一次。
async function confirmShare(mode, port) {
  const dir = current.id;
  let local;
  try {
    ({ local } = await call('tunnelProbe', { dir, port: Number(port) }));
  } catch (err) {
    toast(S.share.errors[err.code] || fmt(S.failed, { m: err.message }));
    return;
  }
  if (current?.id !== dir) return;
  const text = shareConfirmText(S, { mode, local });
  $('share-confirm-title').textContent = text.title;
  $('share-confirm-body').replaceChildren(...text.points.map((point) => h('li', '', point)));
  $('share-confirm-check').checked = false;
  $('share-confirm-ok').disabled = true;
  $('share-confirm').returnValue = '';
  $('share-confirm').onclose = () => {
    if ($('share-confirm').returnValue === 'ok' && $('share-confirm-check').checked) startShare(mode, local);
  };
  $('share-confirm').showModal();
}

async function copyInvite() {
  try {
    const { url } = await call('tunnelInvite', { dir: current.id });
    await copyText(url, S.share.inviteCopied);
  } catch (err) {
    toast(S.share.errors[err.code] || fmt(S.failed, { m: err.message }));
  }
}

async function startShare(mode, local) {
  const dir = current.id;
  const saved = share.projects?.[dir] || {};
  // 重试时表单不在页面上，用上次保存的设置。
  const d = shareDraft && shareDraft.mode === mode ? shareDraft : { ...saved, mode };
  shareBusy = true;
  renderShare(true);
  try {
    const res = await call('tunnelStart', {
      dir, mode, port: Number(d.port), confirmed: true, local,
    });
    if (res.state === 'online') toast(S.share.started);
  } catch (err) {
    // 等待超时只说明还没连上，隧道还在建，状态变化时会刷新。
    if (err.code !== 'TIMEOUT') toast(S.share.errors[err.code] || fmt(S.failed, { m: err.message }));
  } finally {
    shareBusy = false;
  }
  if (current?.id === dir) shareDraft = null;
  await loadShare(false);
}

async function stopShare() {
  try {
    await call('tunnelStop', { dir: current.id });
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
  await loadShare(false);
}

// ---------- 端口：给项目登记不冲突的本地端口，登记在这台电脑上（node/tunnel.cjs 的 ports.json） ----------
function renderPorts() {
  const list = portsOf(current.id);
  $('port-count').textContent = list.length ? String(list.length) : '';
  $('port-list').replaceChildren(...list.map((p) => {
    const li = h('li');
    const name = h('div', 'name', p.name);
    name.append(h('small', '', `localhost:${p.port}`));
    li.append(name, todoButton(S.ports.release, () => releasePort(p), 'ghost danger'));
    return li;
  }));
  if (!list.length) $('port-list').replaceChildren(h('li', 'empty', S.ports.empty));
}

async function allocatePort(event) {
  event.preventDefault();
  const name = $('port-name').value.trim();
  const port = $('port-number').value.trim();
  if (!name || !current) return;
  const projectName = (dir) => projects.find((p) => p.id === dir)?.label || dir;
  try {
    const res = await call('allocatePort', { dir: current.id, name, port: port ? Number(port) : undefined });
    $('port-name').value = '';
    $('port-number').value = '';
    toast([fmt(res.existing ? S.ports.existing : S.ports.allocated, res), res.listening ? fmt(S.ports.listening, res) : ''].filter(Boolean).join(' '));
  } catch (err) {
    const message = S.ports.errors[err.code];
    toast(message ? fmt(message, { port, p: projectName(err.message) }) : fmt(S.failed, { m: err.message }));
  }
  await loadShare(false);
}

async function releasePort(p) {
  try {
    await call('releasePort', { dir: current.id, name: p.name });
    toast(fmt(S.ports.released, p));
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
  await loadShare(false);
}

// ---------- 全部项目总览 ----------
const ATTENTION = new Set(['awaiting', 'error']);

async function loadOverview() {
  $('board').hidden = true;
  $('today').hidden = true;
  $('path').hidden = true;
  await Promise.all([loadStats(true), loadShare(false).catch(() => {}), loadReportState()]);
  if (view !== 'all') return;
  notice('');
  redrawOverview();
}
const redrawOverview = () => withKept(() => renderOverview(projects.filter((p) => !isArchived(p)).map((p) => ({ project: p, ...stats.get(p.id) }))));

// 读各项目的任务；full 时再读待办数和 Git 摘要（每个项目都要跑 git，只在整体刷新时读），否则沿用上次的。
async function loadStats(full) {
  await Promise.all(projects.map(async (p) => {
    const prev = stats.get(p.id);
    const [tasks, summary, health] = await Promise.allSettled([
      call('tasks', { dir: p.id }),
      full || !prev?.summary ? call('summary', { dir: p.id }) : prev.summary,
      // 体检只在整体刷新时做（要跑几条 git 和探测端口），归档的项目不查
      full && !isArchived(p) ? call('health', { dir: p.id }) : prev?.health ?? null,
    ]);
    stats.set(p.id, {
      tasks: tasks.status === 'fulfilled' ? tasks.value : null,
      summary: summary.status === 'fulfilled' ? summary.value : null,
      health: health.status === 'fulfilled' ? health.value : null,
    });
  }));
  renderRail();
}

function taskCounts(tasks) {
  const active = (tasks || []).filter((t) => !t.archived);
  return {
    attention: active.filter((t) => ATTENTION.has(t.status)).length,
    running: active.filter((t) => t.status === 'running').length,
    done: active.filter((t) => t.status === 'done').length,
    last: Math.max(0, ...(tasks || []).map((t) => t.lastActivityAt)),
  };
}

function renderRail() {
  document.body.classList.toggle('has-rail', projects.length > 1);
  if (projects.length < 2) return;
  const item = (id, label, badges, project) => {
    const b = document.createElement('button');
    b.type = 'button';
    const active = id === ALL ? view === 'all' : id === TODAY ? view === 'today' : view === 'project' && current?.id === id;
    b.className = `rail-item${active ? ' active' : ''}`;
    if (active) b.setAttribute('aria-current', 'page');
    const name = document.createElement('span');
    name.className = 'rn';
    name.textContent = label;
    const line = document.createElement('span');
    line.className = 'rail-badges';
    line.append(...badges);
    b.title = label;
    b.append(name, line);
    b.addEventListener('click', () => switchTo(id));
    if (project) {
      // 右键或悬停时的「⋯」：移到分组、新建分组、归档
      const more = h('span', 'rail-more', '⋯');
      more.title = S.groups.more;
      more.addEventListener('click', (e) => { e.stopPropagation(); openProjectMenu(project, e.clientX, e.clientY); });
      b.append(more);
      b.addEventListener('contextmenu', (e) => { e.preventDefault(); openProjectMenu(project, e.clientX, e.clientY); });
    }
    return b;
  };
  const badge = (cls, text) => {
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = text;
    return span;
  };
  const projectItem = (p) => {
    const { tasks, summary } = stats.get(p.id) || {};
    const c = tasks ? taskCounts(tasks) : null;
    const badges = [];
    if (c?.attention) badges.push(badge('dot attention', `${c.attention} ${S.columns.attention}`));
    if (c?.running) badges.push(badge('dot running', `${c.running} ${S.columns.running}`));
    if (c?.done) badges.push(badge('dot done', `${c.done} ${S.columns.done}`));
    // 没有进行中的任务（或宿主不提供任务）时，用待办数说明这个项目还有事
    if (isInbox(p) && summary?.openTodos) badges.push(badge('dot attention', fmt(S.inbox.toSort, { n: summary.openTodos })));
    else if (!badges.length && summary?.openTodos) {
      badges.push(badge('', fmt(S.overview.todos, { n: summary.openTodos })));
    }
    if (isPublic(p.id)) badges.push(badge('dot public', S.share.badge));
    return item(p.id, p.label, badges, p);
  };
  // 「今天」的徽标：已过期和今天到期的待办数（归档的不算），和上次读到的可以勾掉的条数。
  const today = localDate();
  const dueN = projects.filter((p) => !isArchived(p)).reduce((n, p) => n + (stats.get(p.id)?.summary?.due || []).filter((t) => t.due <= today).length, 0);
  const todayBadges = [];
  if (dueN) todayBadges.push(badge('dot attention', fmt(S.today.badgeDue, { n: dueN })));
  if (todayNudge) todayBadges.push(badge('dot attention', fmt(S.wait.badgeNudge, { n: todayNudge })));
  if (todayTickable) todayBadges.push(badge('dot done', fmt(S.today.badgeTick, { n: todayTickable })));
  const nodes = [item(TODAY, S.today.title, todayBadges), item(ALL, S.allProjects, [])];
  const live = projects.filter((p) => !isArchived(p));
  // 有分组时按分组顺序排，最后是未分组；没有分组时照旧一列。
  const groups = layout.groups.filter((g) => live.some((p) => layout.of[p.id] === g));
  if (groups.length) {
    for (const g of [...groups, null]) {
      const list = live.filter((p) => (g === null ? !groups.includes(layout.of[p.id]) : layout.of[p.id] === g));
      if (!list.length) continue;
      const head = h('div', 'rail-group');
      head.append(h('span', '', g ?? S.groups.ungrouped), h('span', '', String(list.length)));
      nodes.push(head, ...list.map(projectItem));
    }
  } else {
    nodes.push(...live.map(projectItem));
  }
  const archived = projects.filter(isArchived);
  if (archived.length) {
    const details = document.createElement('details');
    details.className = 'rail-archived';
    details.open = railArchivedOpen || archived.some((p) => view === 'project' && current?.id === p.id);
    details.addEventListener('toggle', () => { railArchivedOpen = details.open; });
    details.append(h('summary', '', fmt(S.groups.archived, { n: archived.length })), ...archived.map(projectItem));
    nodes.push(details);
  }
  $('rail').replaceChildren(...nodes);
}
let railArchivedOpen = false;

// ---------- 分组和归档的菜单 ----------
function closeMenu() {
  $('menu').hidden = true;
}

function openProjectMenu(project, x, y) {
  const menu = $('menu');
  const entry = (label, run) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.textContent = label;
    b.addEventListener('click', () => { closeMenu(); run(); });
    return b;
  };
  const mine = layout.of[project.id];
  const items = [h('div', 'menu-title', project.label)];
  for (const g of layout.groups) if (g !== mine) items.push(entry(fmt(S.groups.move, { g }), () => saveLayout('setProjectGroup', { dir: project.id, group: g })));
  items.push(entry(S.groups.create, () => askGroupName(project)));
  if (mine) items.push(entry(S.groups.ungroup, () => saveLayout('setProjectGroup', { dir: project.id, group: null })));
  items.push(h('hr', ''));
  items.push(isArchived(project)
    ? entry(S.groups.unarchive, () => saveLayout('setArchived', { dir: project.id, archived: false }))
    : entry(S.groups.archive, () => saveLayout('setArchived', { dir: project.id, archived: true })));
  menu.replaceChildren(...items);
  menu.hidden = false;
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - height - 4))}px`;
  menu.querySelector('button')?.focus();
}

function askGroupName(project) {
  const dialog = $('group-dialog');
  $('group-title').textContent = fmt(S.groups.createFor, { p: project.label });
  const input = $('group-name');
  input.value = '';
  input.placeholder = S.groups.namePh;
  dialog.returnValue = '';
  dialog.addEventListener('close', () => {
    const name = input.value.trim();
    if (dialog.returnValue === 'ok' && name) saveLayout('setProjectGroup', { dir: project.id, group: name });
  }, { once: true });
  dialog.showModal();
}

async function saveLayout(op, args) {
  try {
    layout = await call(op, args);
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
    return;
  }
  renderRail();
  if (view === 'all') redrawOverview();
}

function renderOverview(rows) {
  const box = $('overview');
  box.hidden = false;
  const cards = rows.map((row) => ({ ...row, ...taskCounts(row.tasks) }));
  // 等你处理的排最前，其次是正在跑的，再按最近活动排。
  cards.sort((a, b) => b.attention - a.attention || b.running - a.running || b.last - a.last);
  box.replaceChildren(...[reportBanner(), dueStrip(rows)].filter(Boolean), ...cards.map(projectCard));
}

/** 总览顶部「到期」卡：所有项目里今天到期和已过期的待办，过期的在前，同一天按重要程度。没有就不显示。 */
function dueStrip(rows) {
  const today = localDate();
  const items = rows.flatMap((row) => (row.summary?.due || []).filter((t) => t.due <= today).map((t) => ({ ...t, project: row.project })));
  if (!items.length) return null;
  items.sort((a, b) => a.due.localeCompare(b.due) || (PRIORITY_RANK[a.priority] ?? 3) - (PRIORITY_RANK[b.priority] ?? 3));
  const card = h('section', 'card due-strip');
  const overdue = items.filter((t) => t.due < today).length;
  const head = h('h2', '', S.due.strip);
  head.append(' ', h('span', 'count', fmt(S.due.stripCount, { today: items.length - overdue, over: overdue })));
  card.append(head);
  for (const t of items) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'due-row';
    row.title = S.openProject;
    row.append(...[dueBadge(t.due, false), priorityBadge(t.priority)].filter(Boolean), h('span', 'dt', shortTitle(t)), h('small', 'dp', t.project.label));
    row.addEventListener('click', () => switchTo(t.project.id));
    card.append(row);
  }
  return card;
}

function projectCard(row) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'card project-card';
  card.title = S.openProject;
  const head = document.createElement('div');
  head.className = 'pc-head';
  const name = document.createElement('strong');
  name.textContent = row.project.label;
  const where = document.createElement('small');
  where.textContent = row.project.detail || row.project.id;
  head.append(name, where);

  const badges = document.createElement('div');
  badges.className = 'pc-badges';
  const badge = (text, cls) => {
    const b = document.createElement('span');
    b.className = `pc-badge ${cls}`;
    b.textContent = text;
    badges.append(b);
  };
  if (!row.tasks && !row.summary) badge(S.overview.failed, 'muted');
  if (row.attention) badge(fmt(S.overview.attention, { n: row.attention }), 'attention');
  if (row.running) badge(fmt(S.overview.running, { n: row.running }), 'running');
  if (row.done) badge(fmt(S.overview.done, { n: row.done }), 'done');
  if (row.tasks && !row.attention && !row.running && !row.done) badge(S.overview.quiet, 'muted');
  if (isPublic(row.project.id)) badge(S.share.badge, 'public');
  if (row.summary?.suggestions) badge(fmt(S.overview.suggestions, { n: row.summary.suggestions }), 'todos');
  if (row.summary?.candidates) badge(fmt(S.overview.candidates, { n: row.summary.candidates }), 'todos');
  if (row.summary?.rules?.drafts) badge(fmt(S.rules.badge, { n: row.summary.rules.drafts }), 'todos');
  if (row.summary && isInbox(row.project) && row.summary.openTodos) badge(fmt(S.inbox.toSort, { n: row.summary.openTodos }), 'attention');
  else if (row.summary) badge(row.summary.openTodos ? fmt(S.overview.todos, { n: row.summary.openTodos }) : S.overview.noTodos, row.summary.openTodos ? 'todos' : 'muted');

  const meta = document.createElement('small');
  meta.className = 'pc-meta';
  const git = row.summary?.git;
  meta.textContent = [
    git?.branch,
    git?.changedFiles ? fmt(S.overview.changes, { n: git.changedFiles }) : '',
    row.tasks ? (row.last ? fmt(S.overview.last, { t: ago(row.last) }) : S.overview.noTasks) : '',
  ].filter(Boolean).join(' · ');

  card.append(head, badges, meta);
  if (row.summary?.rules && !isInbox(row.project)) card.append(h('small', 'pc-meta', RULE_IDS.map((id) => `${S.rules[id]} ${S.rules.state[row.summary.rules[id]]}`).join(' · ')));
  const hints = healthHints(row);
  if (hints.length) {
    const box = h('div', 'pc-health');
    for (const item of hints) {
      const line = h('div', 'hrow');
      const msg = h('span', `hmsg ${item.level}`, item.text);
      if (item.title) msg.title = item.title;
      line.append(msg);
      const acts = renderHealthActions(item);
      if (acts) line.append(acts);
      box.append(line);
    }
    card.append(box);
  }
  card.addEventListener('click', () => switchTo(row.project.id));
  card.addEventListener('contextmenu', (e) => { e.preventDefault(); openProjectMenu(row.project, e.clientX, e.clientY); });
  return card;
}

// ---------- 日报 / 周报：只在本机汇总，复制或下载，不存盘 ----------
const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const shortDate = (d) => localDate(d).slice(5);

/** 时间段：[起, 止)，周一算一周的开始。custom 用两个 YYYY-MM-DD（含首尾两天）。 */
function reportRange(kind, from, to) {
  const today = dayStart(new Date());
  const monday = addDays(today, -((today.getDay() + 6) % 7));
  if (kind === 'yesterday') return [addDays(today, -1), today];
  if (kind === 'thisWeek') return [monday, addDays(today, 1)];
  if (kind === 'lastWeek') return [addDays(monday, -7), monday];
  if (kind === 'custom') {
    const a = from ? new Date(`${from}T00:00:00`) : monday;
    const b = to ? new Date(`${to}T00:00:00`) : today;
    return a <= b ? [a, addDays(b, 1)] : [b, addDays(a, 1)];
  }
  return [today, addDays(today, 1)];
}

function rangeText(since, until) {
  const last = addDays(until, -1);
  return localDate(since) === localDate(last) ? localDate(since) : `${localDate(since)} ~ ${since.getFullYear() === last.getFullYear() ? shortDate(last) : localDate(last)}`;
}

function reportMarkdown(kind, since, until, res) {
  const R = S.report;
  const d = rangeText(since, until);
  const title = kind === 'today' || kind === 'yesterday' ? fmt(R.daily, { d }) : kind === 'custom' ? fmt(R.ranged, { d }) : fmt(R.weekly, { d });
  const out = [`## ${title}`, ''];
  if (!res.sections.length) out.push(R.empty);
  for (const sec of res.sections) {
    out.push(`### ${sec.project.label}`);
    // 页面的 Markdown 不认嵌套列表，每类一行
    const line = (key, rows) => { if (rows.length) out.push(`- ${fmt(key, { n: rows.length, list: rows.join(R.sep) })}`); };
    line(R.doneTodos, sec.todos.map((t) => (t.parent ? `${t.parent} / ${t.title}` : t.title)));
    line(R.doneTasks, sec.tasks.map((t) => t.title));
    line(R.commitsN, sec.commits.map((c) => `\`${c.hash}\` ${c.subject}`));
    out.push('');
  }
  return out.join('\n').trim() + '\n';
}

function openReport() {
  const R = S.report;
  let kind = 'today';
  let content = '';
  let seq = 0;
  const seg = h('div', 'seg');
  const kinds = ['today', 'yesterday', 'thisWeek', 'lastWeek', 'custom'];
  const tabs = kinds.map((k) => {
    const b = h('button', '', R[k]);
    b.type = 'button';
    b.addEventListener('click', () => { kind = k; refresh(); });
    return b;
  });
  seg.append(...tabs);
  const from = h('input');
  const to = h('input');
  from.type = to.type = 'date';
  const [mon] = reportRange('thisWeek');
  from.value = localDate(mon);
  to.value = localDate(new Date());
  const custom = h('span', 'report-custom');
  custom.append(from, h('span', '', '~'), to);
  const span = h('span', 'meta');
  const head = h('div', 'report-head');
  head.append(seg, custom, span);
  const box = (label, checked) => {
    const input = h('input');
    input.type = 'checkbox';
    input.checked = checked;
    const wrap = h('label', 'export-opt');
    wrap.append(input, h('span', '', label));
    input.addEventListener('change', () => refresh());
    return [wrap, input];
  };
  const [gitBox, withCommits] = box(R.commits, true);
  const [taskBox, withTasks] = box(R.tasks, true);
  const [archBox, includeArchived] = box(R.archived, false);
  const opts = h('div', 'report-opts');
  opts.append(gitBox, taskBox, archBox);
  const preview = h('div', 'md scroll report-preview');
  const body = h('div');
  body.append(head, opts, preview, h('p', 'meta', R.note), scheduleBox());
  const copy = todoButton(R.copy, () => copyText(content, R.copied), 'primary');
  const save = todoButton(R.download, () => saveExport({ name: `${R.file}-${localDate(new Date())}.md`, content }));
  [from, to].forEach((input) => input.addEventListener('change', () => refresh()));
  async function refresh() {
    const mine = ++seq;
    tabs.forEach((b, i) => b.classList.toggle('on', kinds[i] === kind));
    custom.hidden = kind !== 'custom';
    const [since, until] = reportRange(kind, from.value, to.value);
    span.textContent = rangeText(since, until);
    copy.disabled = save.disabled = true;
    preview.replaceChildren(text(R.loading));
    try {
      const res = await call('report', { since: since.getTime(), until: until.getTime(), withCommits: withCommits.checked, withTasks: withTasks.checked, includeArchived: includeArchived.checked });
      if (mine !== seq) return;
      content = reportMarkdown(kind, since, until, res);
      preview.innerHTML = markdown(content);
      copy.disabled = save.disabled = false;
    } catch (err) {
      if (mine === seq) preview.replaceChildren(text(fmt(S.failed, { m: err.message })));
    }
  }
  showViewer(R.title, body, [closeButton(), save, copy]);
  refresh();
}

// ---------- 作品集：项目案例稿和汇总总稿，都是发任务让 AI 写，插件只备好提示词 ----------
function digestText(d) {
  const P = S.portfolio;
  const T = S.timeline;
  const sep = S.report.sep;
  if (!d.first) return '';
  const lines = [P.digest, `- ${fmt(P.span, { a: localDate(new Date(d.first)), b: localDate(new Date(d.last)), todos: d.counts.todos, tasks: d.counts.tasks, commits: d.counts.commits })}`];
  for (const m of d.months) {
    const parts = [[T.todo, m.todos], [T.task, m.tasks], [T.commit, m.commits]].filter(([, rows]) => rows.length).map(([label, rows]) => `${label}: ${rows.join(sep)}`);
    lines.push(`- ${m.month}  ${parts.join(' | ')}`);
  }
  return lines.join('\n');
}

async function openPortfolioAsk() {
  const project = current;
  if (!project) return;
  let digest = '';
  try {
    digest = digestText(await call('timelineDigest', { dir: project.id }));
  } catch {
    // 读不到时间线也能起草，只是少了摘要
  }
  if (current?.id !== project.id) return;
  const text = [fmt(S.portfolio.prompt, { dir: project.id }), digest].filter(Boolean).join('\n\n');
  openAsk({ heading: S.portfolio.title, title: S.portfolio.title, text, project });
}

async function openPortfolioAll() {
  const P = S.portfolio;
  let res;
  try {
    res = await call('portfolioSources');
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
    return;
  }
  if (!res.inbox) { toast(P.noInbox); return; }
  if (!res.cases.length) { toast(P.noCases); return; }
  const project = projects.find((p) => p.id === res.inbox.id) || res.inbox;
  const list = res.cases.map((c) => `- ${c.label}: ${c.id}/.cindy/project-knowledge/portfolio-case.md`).join('\n');
  openAsk({ heading: P.allTitle, title: P.allTitle, hint: fmt(P.allHint, { p: project.label }), text: fmt(P.allPrompt, { inbox: res.inbox.id, list }), project });
}

// ---------- 项目时间线：提交、任务、勾掉的待办按天倒序 ----------
const TIMELINE_DAYS = 90;
let tl = { dir: null, days: TIMELINE_DAYS, filter: 'all', data: null, error: null };

async function loadTimeline(more = false) {
  const dir = current?.id;
  if (!dir) return;
  if (tl.dir !== dir) tl = { dir, days: TIMELINE_DAYS, filter: 'all', data: null, error: null };
  if (more) tl.days += TIMELINE_DAYS;
  const until = addDays(dayStart(new Date()), 1);
  const since = addDays(until, -tl.days);
  try {
    const data = await call('timeline', { dir, since: since.getTime(), until: until.getTime() });
    if (tl.dir !== dir) return;
    tl.data = data;
    tl.error = null;
  } catch (err) {
    if (tl.dir !== dir) return;
    tl.error = err.message;
  }
  withKept(renderTimeline);
}

function renderTimeline() {
  const T = S.timeline;
  $('tl-title').textContent = T.title;
  $('tl-range').textContent = fmt(T.range, { n: tl.days });
  const filters = ['all', 'commit', 'task', 'todo'];
  $('tl-filter').replaceChildren(...filters.map((f) => {
    const b = h('button', f === tl.filter ? 'on' : '', T[f]);
    b.type = 'button';
    b.addEventListener('click', () => { tl.filter = f; renderTimeline(); });
    return b;
  }));
  const body = $('tl-body');
  if (tl.error) { body.replaceChildren(h('p', 'empty', fmt(S.failed, { m: tl.error }))); return; }
  if (!tl.data) { body.replaceChildren(); return; }
  const items = tl.data.items.filter((i) => tl.filter === 'all' || i.kind === tl.filter);
  const nodes = [];
  if (!tl.data.git) nodes.push(h('p', 'meta', T.noGit));
  const today = localDate(new Date());
  const yesterday = localDate(addDays(new Date(), -1));
  let day = null;
  let list = null;
  for (const item of items) {
    const d = localDate(new Date(item.at));
    if (d !== day) {
      day = d;
      const row = h('div', 'tl-day');
      const label = h('div', 'tl-date');
      const date = new Date(`${d}T12:00:00`);
      const week = date.toLocaleDateString(lang, { weekday: 'short' });
      label.append(h('b', '', d === today ? T.today : d === yesterday ? T.yesterday : d.slice(5)), h('span', 'meta', d === today || d === yesterday ? `${d.slice(5)} ${week}` : week));
      list = h('div', 'tl-items');
      row.append(label, list);
      nodes.push(row);
    }
    const line = h('div', 'tl-item');
    line.append(h('span', `tl-kind ${item.kind}`, T[item.kind]));
    if (item.hash) line.append(h('code', 'tl-hash', item.hash));
    const title = h('span', 'tl-text', item.title);
    line.append(title);
    if (item.kind === 'task') {
      line.append(h('span', 'meta', `· ${T.st[item.status] || item.status}`));
      title.classList.add('link');
      title.addEventListener('click', () => openTask(item.id));
    }
    list.append(line);
  }
  if (!items.length) nodes.push(h('p', 'empty', T.empty));
  const more = h('button', 'more tl-more', T.earlier);
  more.type = 'button';
  more.addEventListener('click', () => loadTimeline(true));
  nodes.push(more);
  body.replaceChildren(...nodes);
}

// ---------- 项目体检：只提示，不自动处理 ----------
const DAY = 86400000;
const STALE_CHANGES_DAYS = 7; // 有未提交改动且这么多天没提交
const IDLE_DAYS = 30; // 提交、任务、待办和资料都这么多天没动

/** 一张项目卡片下方的体检提示：带安全快捷动作，绝不静默删文件或分支。 */
function healthHints(row) {
  const hl = row.health;
  if (!hl) return [];
  const now = Date.now();
  const days = (ms) => Math.floor((now - ms) / DAY);
  const out = [];
  const g = hl.git;
  const changed = row.summary?.git?.changedFiles ?? g?.changedFiles ?? 0;
  if (g?.lastCommitAt && changed && now - g.lastCommitAt > STALE_CHANGES_DAYS * DAY) {
    const d = days(g.lastCommitAt);
    out.push({ level: 'warn', text: fmt(S.health.changes, { n: changed, d }), action: { kind: 'changes', project: row.project, changed, days: d } });
  }
  if (g?.staleWorktrees?.length) {
    const mainBranch = g.mainBranch || 'main';
    out.push({
      level: 'warn',
      text: fmt(S.health.worktrees, { n: g.staleWorktrees.length, b: mainBranch }),
      title: g.staleWorktrees.map((w) => `${w.branch || '—'} · ${w.path}`).join('\n'),
      action: { kind: 'worktrees', project: row.project, worktrees: g.staleWorktrees, mainBranch },
    });
  }
  const lastTask = Array.isArray(row.tasks) ? Math.max(0, ...row.tasks.map((t) => t.lastActivityAt || 0)) : 0;
  const last = Math.max(g?.lastAnyCommitAt || 0, hl.todosMtime || 0, hl.notesMtime || 0, lastTask);
  if (!isInbox(row.project) && last && now - last > IDLE_DAYS * DAY) {
    out.push({ level: 'info', text: fmt(S.health.idle, { d: days(last) }), action: { kind: 'archive', project: row.project } });
  }
  for (const p of hl.ports || []) {
    if (!p.listening) {
      out.push({ level: 'info', text: fmt(S.health.port, { name: p.name, port: p.port }), action: { kind: 'port', project: row.project, name: p.name, port: p.port } });
    }
  }
  return out;
}

function healthBtn(label, cls, onClick) {
  const b = h('button', `hbtn${cls ? ` ${cls}` : ''}`, label);
  b.type = 'button';
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(b); });
  return b;
}

function renderHealthActions(item) {
  const a = item.action;
  if (!a) return null;
  const H = S.healthAct;
  const wrap = h('span', 'hacts');
  if (a.kind === 'port') {
    let armed = false;
    let timer = null;
    wrap.append(healthBtn(H.release, 'danger', async (b) => {
      if (!armed) {
        armed = true;
        b.textContent = H.confirmRelease;
        b.classList.add('confirm');
        timer = setTimeout(() => { armed = false; b.textContent = H.release; b.classList.remove('confirm'); }, 5000);
        return;
      }
      clearTimeout(timer);
      b.disabled = true;
      try {
        await call('releasePort', { dir: a.project.id, name: a.name });
        toast(fmt(H.portReleased, { name: a.name, port: a.port }));
        await loadStats(true);
      } catch (err) {
        toast(fmt(S.failed, { m: err.message }));
        armed = false;
        b.disabled = false;
        b.textContent = H.release;
        b.classList.remove('confirm');
      }
    }));
  } else if (a.kind === 'archive') {
    wrap.append(healthBtn(H.archive, '', async (b) => {
      b.disabled = true;
      try {
        layout = await call('setArchived', { dir: a.project.id, archived: true });
        toast(fmt(H.archived, { p: a.project.label }));
        renderRail();
        if (view === 'all') renderOverview();
      } catch (err) {
        toast(fmt(S.failed, { m: err.message }));
        b.disabled = false;
      }
    }));
  } else if (a.kind === 'worktrees') {
    wrap.append(healthBtn(H.askWorktrees, 'ai', () => {
      const list = a.worktrees.map((w) => `- ${w.branch || '(detached)'} · ${w.path} (${w.reason})`).join('\n');
      openAsk({
        project: a.project,
        heading: `${a.project.label} · ${H.worktreesTitle}`,
        hint: S.askHint,
        title: H.worktreesTitle,
        text: fmt(H.worktreesPrompt, { dir: a.project.id, b: a.mainBranch, list }),
      });
    }));
  } else if (a.kind === 'changes') {
    wrap.append(
      healthBtn(H.askChanges, 'ai', () => {
        openAsk({
          project: a.project,
          heading: `${a.project.label} · ${H.changesTitle}`,
          hint: S.askHint,
          title: H.changesTitle,
          text: fmt(H.changesPrompt, { dir: a.project.id, n: a.changed, d: a.days }),
        });
      }),
      healthBtn(H.open, '', () => switchTo(a.project.id)),
    );
  }
  return wrap;
}

// ---------- 全文搜索：跨所有项目搜待办、收集的资料和知识文档 ----------
let searchSeq = 0; // 只显示最后一次搜索的结果

async function runSearch() {
  const query = $('search').value.trim();
  const seq = ++searchSeq;
  document.body.classList.toggle('searching', Boolean(query));
  const box = $('search-results');
  box.hidden = !query;
  if (!query) return;
  box.replaceChildren(h('p', 'empty', S.search.searching));
  let results;
  try {
    ({ results } = await call('search', { query }));
  } catch (err) {
    if (seq === searchSeq) box.replaceChildren(h('p', 'empty', fmt(S.failed, { m: err.message })));
    return;
  }
  if (seq !== searchSeq) return;
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const total = results.reduce((n, r) => n + r.hits.length, 0);
  box.replaceChildren(h('p', 'meta', total ? fmt(S.search.count, { n: total }) : fmt(S.search.empty, { q: query })));
  for (const { project, hits, more } of results) {
    const section = h('section', 'card');
    section.append(h('h2', '', `${project.label} `), ...hits.map((hit) => hitItem(project, hit, terms)));
    section.firstChild.append(h('span', 'count', String(hits.length)));
    if (more) section.append(h('p', 'meta', fmt(S.search.more, { n: hits.length })));
    box.append(section);
  }
}

function hitItem(project, hit, terms) {
  const b = h('button', 'hit');
  b.type = 'button';
  const kind = hit.kind === 'todo' && hit.done ? 'done' : hit.kind;
  const text = h('span', 'hit-text');
  if (hit.kind === 'todo') {
    text.append(highlight(shortTitle(hit), terms));
    if (hit.snippet) text.append(h('small', 'hit-snippet', ''));
    text.querySelector('.hit-snippet')?.append(highlight(hit.snippet, terms)); // 命中在折叠起来的那部分
  } else text.append(highlight(hit.snippet, terms));
  const where = hit.kind === 'todo' ? hit.group : hit.kind === 'note' ? hit.at : [hit.name, hit.title].filter(Boolean).join(' · ');
  if (where) text.append(' ', h('small', '', where));
  b.append(h('span', 'pc-badge', S.search.kinds[kind]), text);
  b.addEventListener('click', () => openHit(project.id, hit));
  return b;
}

/** 把命中的词包进 <mark>；按原文位置切，不经 innerHTML。 */
function highlight(value, terms) {
  const lower = value.toLowerCase();
  const marks = [];
  for (const term of terms) {
    for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) marks.push([at, at + term.length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  const frag = document.createDocumentFragment();
  let pos = 0;
  for (const [start, end] of marks) {
    if (end <= pos) continue;
    frag.append(value.slice(pos, Math.max(pos, start)), h('mark', '', value.slice(Math.max(pos, start), end)));
    pos = end;
  }
  frag.append(value.slice(pos));
  return frag;
}

/** 点结果：退出搜索，切到那个项目，再定位到那一条（展开所在的折叠区、滚过去闪一下）；文档直接打开查看。 */
async function openHit(dir, hit) {
  $('search').value = '';
  runSearch();
  if (hit.kind === 'todo') opened.add(hit.text); // 跳过去直接看全文
  await switchTo(dir);
  if (current?.id !== dir || !snap) return;
  if (hit.kind === 'doc') {
    const file = snap.knowledge.find((f) => f.name === hit.name);
    if (file) viewFile(file);
    return;
  }
  const el = [...document.querySelectorAll(hit.kind === 'todo' ? '[data-todo]' : '[data-note]')]
    .find((node) => (hit.kind === 'todo' ? node.dataset.todo === hit.text : node.dataset.note === hit.id));
  if (!el) return;
  for (let d = el.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
  el.scrollIntoView({ block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 2000);
}

// ---------- 切换项目 / 刷新 ----------
// ---------- 任务做完、待办还没勾：提示勾上，不自动勾 ----------
// 从待办派出去的任务停下了（刚完成或空闲），待办还没勾，就在这条待办旁亮「✓ 勾上」。
// 点「这次不勾」经 main.js 写进插件 /kv，任务再跑、再停下时才再提示。
const FINISHED_TASK = new Set(['done', 'idle']);
async function dismissTick(dir, text, at) {
  try {
    const res = await call('dismissTodoTick', { dir, text, at });
    if (res?.todoLinks) todoLinksMap = res.todoLinks;
  } catch { /* 存不了就不记 */ }
}

/** 这条待办该不该亮「勾上」：返回那个已停下的任务，否则 null。tasks 是这个项目的任务列表。 */
function finishedTask(dir, todo, tasks) {
  if (todo.done || !Array.isArray(tasks)) return null;
  const hit = linkEntryFor(dir, todo);
  const task = hit?.entry?.taskId ? tasks.find((x) => x.id === hit.entry.taskId) : null;
  if (!task || task.archived || !FINISHED_TASK.has(task.status)) return null;
  const seen = hit.entry.dismissedAt;
  return seen && seen >= task.lastActivityAt ? null : task;
}

function tickChip(dir, todo, task, onTick, onDismiss) {
  const chip = h('span', 'tick-chip');
  const ok = h('button', 'tick-ok', S.tick.ok);
  ok.type = 'button';
  ok.addEventListener('click', (e) => { e.stopPropagation(); ok.disabled = true; onTick(); });
  const no = h('button', 'tick-no', '×');
  no.type = 'button';
  no.title = S.tick.dismiss;
  no.setAttribute('aria-label', S.tick.dismiss);
  no.addEventListener('click', async (e) => { e.stopPropagation(); no.disabled = true; await dismissTick(dir, todo.text, task.lastActivityAt); onDismiss(); });
  chip.append(h('span', '', S.tick.finished), ok, no);
  return chip;
}

// ---------- 「今天」页：所有未归档项目里到期的待办、可以勾掉的待办、等你处理、正在跑、刚完成 ----------
let todayInfo = null; // { today, rows:[{ project, todos, tasks }] }
let todayTickable = null; // 上次读到的「可以勾掉」条数，项目栏用
let todayNudge = null; // 上次读到的「该催一下」条数，项目栏用
let reportState = null; // 定时日报的设置和最近一份，横幅和弹窗用
let focusTodo = null; // 从「今天」跳到项目后要定位的待办文字

async function loadReportState() {
  reportState = await call('reportSettings').catch(() => reportState);
}

/** 「今天」页刚读到的待办比项目栏沿用的摘要新：待办数和到期数跟着更新，不用再读一遍摘要。 */
function updateRailTodos(rows) {
  for (const { project, todos } of rows) {
    const s = stats.get(project.id);
    if (todos && s?.summary) s.summary = { ...s.summary, openTodos: todos.length, due: todos.filter((t) => t.due) };
  }
  renderRail();
}

async function loadToday() {
  if (staleOpen || trashOpen) return; // 正在清理旧待办或看最近删除的：定时刷新和任务事件不重画，也不重新查 git
  $('board').hidden = true;
  $('overview').hidden = true;
  $('path').hidden = true;
  const [data] = await Promise.allSettled([call('todayData'), loadReportState(), loadStats(false)]);
  if (data.status === 'fulfilled') updateRailTodos(data.value.rows);
  if (view !== 'today') return;
  if (data.status === 'rejected') {
    notice(fmt(S.failed, { m: data.reason.message }));
    return;
  }
  notice('');
  todayInfo = data.value;
  withKept(renderToday);
}

// ---------- 挑几条今天做：只在打开「今天」页和点「换一批」时算一次，只列出来，点了「今天做」才定日期 ----------
let pickState = null; // { items, total }；null = 还没算好
let pickSeen = []; // 这次打开后已经看过的，「换一批」时跳过
let pickSeq = 0;

async function loadPicks(more) {
  const seq = ++pickSeq;
  if (more) pickSeen.push(...pickState.items.map((t) => t.key));
  else { pickState = null; pickSeen = []; }
  try {
    const res = await call('pickTodos', { seen: pickSeen });
    if (seq !== pickSeq) return;
    if (res.restarted) pickSeen = [];
    pickState = res;
  } catch (err) {
    if (more) toast(fmt(S.failed, { m: err.message }));
  }
  if (view === 'today' && todayInfo && !staleOpen && !trashOpen) withKept(renderToday);
}

/** 用刚读到的待办核对这一批：已经定了日期、勾掉、改过的不再显示，行号跟着更新。不重新挑。 */
function livePicks() {
  return pickState.items.flatMap((t) => {
    const row = todayInfo.rows.find((r) => r.project.id === t.project.id);
    if (!row?.todos) return row ? [t] : [];
    const same = row.todos.filter((x) => x.text === t.text && !x.due && !x.waiting);
    const now = same.find((x) => x.line === t.line) || same[0];
    return now ? [{ ...t, line: now.line }] : [];
  });
}

function pickSection(card, section) {
  if (!pickState?.total) return;
  const P = S.pick;
  const items = livePicks();
  const left = pickState.total - (pickState.items.length - items.length);
  if (!left) return;
  const more = pickState.total > pickState.items.length ? todoButton(P.more, () => { more.disabled = true; loadPicks(true); }) : null;
  card.append(section(P.title, fmt(P.count, { n: left }), more));
  if (!items.length) card.append(h('p', 'empty', P.empty));
  for (const t of items) {
    const row = h('div', 'today-row');
    const title = h('button', 'today-title', '');
    title.type = 'button';
    title.append(h('span', 'clamp', shortTitle(t)));
    title.title = todoTitle(t);
    title.addEventListener('click', () => jumpToTodo(t.project.id, t.text));
    const go = todoButton(P.go, async () => {
      go.disabled = true;
      try {
        const res = await call('updateTodo', { dir: t.project.id, line: t.line, text: t.text, change: { due: localDate() } });
        toast(res.ok ? P.set : S.changed);
      } catch (err) {
        toast(fmt(S.failed, { m: err.message }));
      }
      loadToday();
    });
    row.append(...[repeatBadge(t.repeat), priorityBadge(t.priority), title, h('small', 'today-project', t.project.label), go].filter(Boolean));
    card.append(row);
  }
}

/** 今天生成的日报 / 周报：总览和「今天」页顶部的横幅。 */
function reportBanner() {
  const latest = reportState?.latest;
  if (!latest || localDate(new Date(latest.at)) !== localDate()) return null;
  const bar = h('div', 'report-banner');
  bar.append(h('span', '', `📄 ${fmt(S.sched.banner, { k: S.sched[latest.kind], p: latest.label, f: `.cindy/reports/${latest.name}` })}`));
  const open = h('button', 'ghost', S.sched.view);
  open.type = 'button';
  open.addEventListener('click', async () => {
    try {
      const doc = await call('readReport', { dir: latest.dir, name: latest.name });
      showViewer(latest.name, mdBody(doc), [closeButton(), todoButton(S.report.copy, () => copyText(doc.content, S.report.copied), 'primary')]);
    } catch (err) {
      toast(fmt(S.failed, { m: err.message }));
    }
  });
  bar.append(open);
  return bar;
}

function jumpToTodo(dir, text) {
  focusTodo = text;
  opened.add(text); // 跳过去直接看全文
  switchTo(dir);
}

// 跳过来的待办：滚到中间闪一下。
function showFocusedTodo() {
  if (!focusTodo) return;
  const row = [...document.querySelectorAll('#todo-body .todo')].find((el) => el.dataset.todo === focusTodo);
  focusTodo = null;
  if (!row) return;
  row.scrollIntoView({ block: 'center' });
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 2000);
}

async function tickTodo(dir, todo) {
  try {
    const res = await call('updateTodo', { dir, line: todo.line, text: todo.text, change: { done: true } });
    if (!res.ok) toast(S.changed);
    else if (res.nextRecurring) toast(fmt(S.repeat.spawned, { d: res.nextRecurring.due }));
    await syncTodoLinks();
  } catch (err) {
    toast(fmt(S.failed, { m: err.message }));
  }
}

const SOON_DAYS = 7; // 和 main.js 的 SOON_DAYS 一致

/** 明天之后、到第 7 天为止到期的待办，早到期的在前，同一天按重要程度。 */
function soonTodos(rows, today) {
  const base = new Date(`${today}T12:00:00`);
  const [from, to] = [localDate(addDays(base, 1)), localDate(addDays(base, SOON_DAYS))];
  return rows.flatMap((r) => (r.todos || []).filter((t) => t.due > from && t.due <= to).map((t) => ({ ...t, project: r.project })))
    .sort((a, b) => a.due.localeCompare(b.due) || (PRIORITY_RANK[a.priority] ?? 3) - (PRIORITY_RANK[b.priority] ?? 3));
}

/** 「今天」页里有日期的一条待办：勾选、日期、标记、标题、项目、推迟。 */
function dueRow(t, badge, later) {
  const row = h('div', `today-row due-item${later ? ' later' : ''}`);
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.title = S.tick.ok;
  check.addEventListener('change', async () => { check.disabled = true; await tickTodo(t.project.id, t); loadToday(); });
  const title = h('button', 'today-title', shortTitle(t));
  title.type = 'button';
  title.title = todoTitle(t);
  title.addEventListener('click', () => jumpToTodo(t.project.id, t.text));
  row.append(...[check, badge, waitBadge(t.waiting), repeatBadge(t.repeat), priorityBadge(t.priority), title, h('small', 'today-project', t.project.label),
    postponeButton(t, () => loadToday())].filter(Boolean));
  return row;
}

function renderToday() {
  const box = $('today');
  box.hidden = false;
  const T = S.today;
  const today = todayInfo.today;
  const tomorrow = localDate(addDays(new Date(`${today}T12:00:00`), 1));
  const rows = todayInfo.rows;
  const section = (title, count, extra) => {
    const head = h('div', 'today-head');
    head.append(h('span', '', title), h('span', 'count', count));
    if (extra) head.append(extra);
    return head;
  };
  const card = h('section', 'card today-card');

  // 到期待办：已过期、今天、明天，过期的在前，同一天按重要程度。
  const due = rows.flatMap((r) => (r.todos || []).filter((t) => t.due && t.due <= tomorrow).map((t) => ({ ...t, project: r.project })));
  due.sort((a, b) => a.due.localeCompare(b.due) || (PRIORITY_RANK[a.priority] ?? 3) - (PRIORITY_RANK[b.priority] ?? 3));
  if (due.length) {
    const over = due.filter((t) => t.due < today).length;
    const now = due.filter((t) => t.due === today).length;
    card.append(section(T.due, fmt(T.dueCount, { over, today: now, tomorrow: due.length - over - now })));
    for (const t of due) card.append(dueRow(t, t.due > today ? h('span', 'due', T.tomorrow) : dueBadge(t.due, false), t.due > today));
  }

  // 等别人等久了的：提醒去催，不改待办
  const nudge = todayInfo.nudge || [];
  todayNudge = nudge.length;
  if (nudge.length) {
    card.append(section(S.wait.nudge, `${nudge.length} · ${fmt(S.wait.nudgeHint, { d: NUDGE_DAYS })}`));
    for (const { project, todo: t } of nudge) {
      const row = h('div', 'today-row nudge-row');
      const title = h('button', 'today-title', shortTitle(t));
      title.type = 'button';
      title.title = todoTitle(t);
      title.addEventListener('click', () => jumpToTodo(project.id, t.text));
      const nudged = todoButton(S.wait.nudged, async () => {
        nudged.disabled = true;
        try {
          await call('nudgedTodo', { dir: project.id, title: todoTitle(t) });
          toast(fmt(S.wait.nudgedToast, { d: NUDGE_DAYS }));
        } catch (err) {
          toast(fmt(S.failed, { m: err.message }));
        }
        loadToday();
      });
      const acts = h('span', 'stale-acts');
      acts.append(nudged, waitButton(project.id, t, loadToday));
      row.append(waitBadge(t.waiting), title, h('small', 'today-project', project.label), acts);
      card.append(row);
    }
  }

  pickSection(card, section);

  // 可以勾掉：优先用后台从 /kv 持久化算出的列表，关着看板重启 Cindy 也都在。
  const tickable = Array.isArray(todayInfo.tickable)
    ? todayInfo.tickable
    : rows.flatMap((r) => (r.todos || []).map((t) => ({ todo: t, project: r.project, task: finishedTask(r.project.id, t, r.tasks) })).filter((x) => x.task));
  todayTickable = tickable.length;
  if (tickable.length) {
    let all = null;
    if (tickable.length > 1) {
      all = todoButton(fmt(T.tickAll, { n: tickable.length }), async () => {
        all.disabled = true;
        for (const x of tickable) await tickTodo(x.project.id, x.todo); // 同一个文件逐条改，别并发
        loadToday();
      });
    }
    card.append(section(T.tickable, T.tickableHint, all));
    for (const x of tickable) {
      const row = h('div', 'today-row');
      const text = h('button', 'today-title', '');
      text.type = 'button';
      text.title = S.openProject;
      text.append(h('span', '', shortTitle(x.todo)), h('small', 'today-sub', `${fmt(T.task, { t: x.task.title })} · ${S.link[x.task.status] || ''} · ${ago(x.task.lastActivityAt)}`));
      text.addEventListener('click', () => jumpToTodo(x.project.id, x.todo.text));
      row.append(h('span', 'dot done', ''), text, h('small', 'today-project', x.project.label),
        tickChip(x.project.id, x.todo, x.task, async () => { await tickTodo(x.project.id, x.todo); loadToday(); }, () => loadToday()));
      card.append(row);
    }
  }

  // 任务：等你处理、正在跑、刚完成，各按最近活动排。
  const tasks = rows.flatMap((r) => r.tasks.map((t) => ({ ...t, project: r.project }))).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  for (const [key, statuses, dot] of [['attention', ['awaiting', 'error'], 'attention'], ['running', ['running'], 'running'], ['done', ['done'], 'done']]) {
    const list = tasks.filter((t) => statuses.includes(t.status));
    if (!list.length) continue;
    card.append(section(T[key], String(list.length)));
    for (const t of list) {
      const row = h('button', 'today-row today-task', '');
      row.type = 'button';
      row.title = S.link.open;
      row.append(h('span', `dot ${dot}`, ''), h('span', 'today-title', t.title), h('small', 'today-project', t.project.label),
        h('small', 'today-when', `${t.status === 'error' ? `${S.errored} · ` : t.status === 'awaiting' ? `${S.link.awaiting} · ` : ''}${ago(t.lastActivityAt)}`));
      row.addEventListener('click', () => openTask(t.id));
      card.append(row);
    }
  }

  if (!card.children.length) card.append(h('p', 'empty', T.empty));

  // 接下来 7 天：单独一张卡，免得和今天要处理的混在一起。
  const soon = soonTodos(rows, today);
  const soonCard = soon.length ? h('section', 'card today-card') : null;
  soonCard?.append(section(fmt(S.later.soon, { d: SOON_DAYS }), String(soon.length)),
    ...soon.map((t) => dueRow(t, h('span', 'due', `${dayLabel(t.due)} ${weekday(t.due)}`))));

  const hidden = rows.filter((r) => r.hidden).map((r) => h('p', 'meta', fmt(S.hiddenToday, { p: r.project.label, n: r.hidden })));
  box.replaceChildren(...[reportBanner(), ...hidden, card, soonCard, staleEntry(), trashEntry(), h('p', 'meta', T.hint)].filter(Boolean));
  renderRail();
}

// ---------- 推迟：明天、下周一或指定日期，都从今天算 ----------
/** 快捷选项。周日时下周一就是明天，只留「明天」；和原日期相同的不给。 */
function postponeOptions(today, due) {
  const base = new Date(`${today}T12:00:00`);
  const tomorrow = localDate(addDays(base, 1));
  const monday = localDate(addDays(base, ((8 - base.getDay()) % 7) || 7));
  return [{ key: 'tomorrow', day: tomorrow }, ...(monday === tomorrow ? [] : [{ key: 'monday', day: monday }])].filter((x) => x.day !== due);
}
const weekday = (day) => new Intl.DateTimeFormat(lang, { weekday: 'short' }).format(new Date(`${day}T12:00:00`));
// 跨年时带上年份，免得 12 月底看到「01-04」分不清。
const dayLabel = (day) => (day.slice(0, 4) === localDate().slice(0, 4) ? day.slice(5) : day);

function postponeButton(t, after) {
  const b = todoButton(`${S.later.btn} ▾`, (e) => {
    e?.stopPropagation(); // 否则同一次点击冒泡到页面，菜单刚开就被关掉
    openPostpone(t, b, after);
  });
  return b;
}

function openPostpone(t, anchor, after) {
  openDateMenu(anchor, { due: t.due, repeat: t.repeat, save: async (due) => {
    try {
      const res = await call('updateTodo', { dir: t.project.id, line: t.line, text: t.text, change: { due } });
      toast(!res.ok ? S.changed : t.due ? fmt(S.later.moved, { a: dayLabel(t.due), b: dayLabel(due) }) : fmt(S.later.added, { b: dayLabel(due) }));
      after(res.ok);
    } catch (err) {
      toast(fmt(S.failed, { m: err.message }));
    }
  } });
}

/** 选日期的菜单：today 为真时多一项「今天」（批量定日期用）。 */
function openDateMenu(anchor, { due = null, repeat, today: withToday, save }) {
  const today = localDate();
  const pick = (day) => { closeMenu(); save(day); };
  const options = [...(withToday ? [{ key: 'today', day: today }] : []), ...postponeOptions(today, due)];
  const items = options.map(({ key, day }) => {
    const b = h('button', 'menu-day', key === 'today' ? S.batch.today : S.later[key]);
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.append(h('small', '', key === 'monday' ? dayLabel(day) : `${dayLabel(day)} ${weekday(day)}`));
    b.addEventListener('click', () => pick(day));
    return b;
  });
  const form = h('form', 'menu-date');
  const input = document.createElement('input');
  input.type = 'date';
  input.min = today;
  input.required = true;
  input.setAttribute('aria-label', S.later.pick);
  // 手动输入年份时每敲一位都会触发 change，所以要点「确定」才保存。
  form.append(h('span', '', S.later.pick), input, h('button', 'primary', S.later.ok));
  form.addEventListener('submit', (e) => { e.preventDefault(); if (input.value >= today) pick(input.value); });
  items.push(form);
  if (repeat) items.push(h('hr', ''), h('p', 'menu-note', S.later.repeatHint));
  openMenuAt(anchor, items);
}

function openMenuAt(anchor, items) {
  const menu = $('menu');
  menu.replaceChildren(...items);
  menu.hidden = false;
  const at = anchor.getBoundingClientRect();
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(at.right - width, innerWidth - width - 4))}px`;
  menu.style.top = `${at.bottom + 4 + height <= innerHeight ? at.bottom + 4 : Math.max(4, at.top - height - 4)}px`;
  menu.querySelector('button')?.focus();
}

// ---------- 清理旧待办：只在点开和点「重新检查」时查一次，逐条处理，绝不自动删 ----------
const STALE_DAYS = 30; // 和 main.js 的 STALE_DAYS 一致
let staleOpen = false;
let staleItems = []; // 上次检查的结果；处理掉一条就从这里去掉
let staleSeq = 0;
let staleSelected = null; // 多选时为选中条目的集合，不在多选时为 null

function staleEntry() {
  const card = h('section', 'card stale-entry');
  const text = h('div', 'stale-text', S.stale.title);
  text.append(h('small', '', fmt(S.stale.entry, { d: STALE_DAYS })));
  card.append(text, todoButton(S.stale.open, () => openStale()));
  return card;
}

async function openStale() {
  staleOpen = true;
  staleSelected = null;
  const seq = ++staleSeq;
  renderStale(h('p', 'empty', S.stale.loading));
  try {
    const { items } = await call('staleTodos');
    if (!staleOpen || seq !== staleSeq) return;
    staleItems = items;
    renderStale();
  } catch (err) {
    if (staleOpen && seq === staleSeq) renderStale(h('p', 'empty', fmt(S.failed, { m: err.message })));
  }
}

function closeStale() {
  staleOpen = false;
  staleSeq += 1;
  loadToday();
}

function renderStale(message) {
  const T = S.stale;
  const head = h('div', 'stale-head');
  const select = message || !staleItems.length ? null : todoButton(staleSelected ? S.batch.cancel : S.batch.select, () => { staleSelected = staleSelected ? null : new Set(); withKept(() => renderStale()); });
  head.append(...[todoButton(`‹ ${T.back}`, closeStale), h('b', '', T.title), h('span', 'count', message ? '' : String(staleItems.length)), select, todoButton(T.recheck, () => openStale())].filter(Boolean));
  const card = h('section', 'card today-card');
  if (message) card.append(message);
  else if (!staleItems.length) card.append(h('p', 'empty', fmt(T.empty, { d: STALE_DAYS })));
  let group = null;
  for (const t of message ? [] : staleItems) {
    if (group !== t.project.id) {
      group = t.project.id;
      const title = h('div', 'today-head', t.project.label);
      title.append(h('span', 'count', String(staleItems.filter((x) => x.project.id === group).length)));
      card.append(title);
    }
    card.append(staleRow(t));
  }
  if (staleSelected && !message) card.append(staleBatchBar());
  $('today').replaceChildren(head, h('p', 'meta stale-hint', fmt(T.hint, { d: STALE_DAYS })), card);
}

function staleBatchBar() {
  const bar = h('div', 'select-bar stale-bar');
  const acts = h('span', 'batch-acts');
  const picked = () => staleItems.filter((t) => staleSelected.has(t)).map((t) => ({ dir: t.project.id, line: t.line, text: t.text, title: todoTitle(t), repeat: t.repeat, children: t.children }));
  acts.append(...batchButtons(staleSelected.size, picked, (res) => {
    if (!staleOpen) return;
    // 改成的都算动过，从列表里去掉；有没改成的就重新检查一遍。整批没做成时选择不变。
    if (!res) return withKept(() => renderStale());
    if (res.failed.length) return openStale();
    staleItems = staleItems.filter((t) => !staleSelected.has(t));
    staleSelected = null;
    withKept(() => renderStale());
  }));
  bar.append(h('span', 'count', fmt(S.batch.picked, { n: staleSelected.size })), acts);
  return bar;
}

function staleRow(t) {
  const T = S.stale;
  const row = h('div', 'today-row stale-row');
  // 处理完就从列表里去掉；别处刚改过、对不上时重新检查一遍。
  const finish = (ok) => {
    if (!ok) return openStale();
    staleItems = staleItems.filter((x) => x !== t);
    if (staleOpen) renderStale();
  };
  const run = async (change, done) => {
    row.querySelectorAll('button, input').forEach((el) => { el.disabled = true; });
    try {
      const res = await call('updateTodo', { dir: t.project.id, line: t.line, text: t.text, change });
      const message = !res.ok ? S.changed : res.nextRecurring ? fmt(S.repeat.spawned, { d: res.nextRecurring.due }) : done;
      if (res.deletedId) toastDeleted(message, [{ dir: t.project.id, ids: [res.deletedId] }]);
      else if (message) toast(message);
      finish(res.ok);
    } catch (err) {
      toast(writeError(err));
      if (staleOpen) renderStale();
    }
  };
  const box = document.createElement('input');
  box.type = 'checkbox';
  if (staleSelected) {
    box.checked = staleSelected.has(t);
    box.title = S.batch.select;
    box.addEventListener('change', () => {
      if (box.checked) staleSelected.add(t);
      else staleSelected.delete(t);
      $('today').querySelector('.stale-bar').replaceWith(staleBatchBar());
    });
  } else {
    box.title = S.tick.ok;
    box.addEventListener('change', () => run({ done: true }, ''));
  }
  const title = h('button', 'today-title', '');
  title.type = 'button';
  title.title = todoTitle(t);
  title.append(h('span', '', shortTitle(t)), h('small', 'today-sub', [fmt(T[t.from], { n: t.days, d: dayLabel(t.since) }), t.children ? fmt(T.subs, { n: t.children }) : ''].filter(Boolean).join(' · ')));
  title.addEventListener('click', () => jumpToTodo(t.project.id, t.text));
  const keep = todoButton(T.keep, async () => {
    keep.disabled = true;
    try {
      await call('keepTodo', { dir: t.project.id, title: t.title });
      toast(fmt(T.kept, { d: STALE_DAYS }));
      finish(true);
    } catch (err) {
      keep.disabled = false;
      toast(fmt(S.failed, { m: err.message }));
    }
  });
  let armed = null;
  const remove = todoButton(S.remove, () => {
    if (armed) { clearTimeout(armed); return run({ remove: true }, T.removed); }
    remove.textContent = t.children ? fmt(T.sureSub, { n: t.children }) : T.sure;
    remove.classList.add('confirm');
    armed = setTimeout(() => { armed = null; remove.textContent = S.remove; remove.classList.remove('confirm'); }, 5000);
  }, 'danger');
  const acts = staleSelected ? null : h('div', 'stale-acts'); // 多选时不显示单条操作
  acts?.append(keep, postponeButton(t, finish), remove);
  row.append(...[box, dueBadge(t.due, false), repeatBadge(t.repeat), priorityBadge(t.priority), title, acts].filter(Boolean));
  return row;
}

// ---------- 日报 / 周报弹窗底部：定时生成（默认关） ----------
function scheduleBox() {
  const C = S.sched;
  const box = h('div', 'sched');
  const status = h('p', 'meta');
  const hint = h('p', 'meta');
  const make = (kind) => {
    const on = document.createElement('input');
    on.type = 'checkbox';
    const time = document.createElement('input');
    time.type = 'time';
    const line = h('label', 'sched-line');
    const name = h('span', 'sched-name', C[kind]);
    const parts = [on, name, h('span', '', kind === 'daily' ? C.every : C.everyWeek)];
    let day = null;
    if (kind === 'weekly') {
      day = document.createElement('select');
      // 周一排最前
      for (const i of [1, 2, 3, 4, 5, 6, 0]) day.append(new Option(C.days[i], String(i)));
      parts.push(day);
    }
    parts.push(time, h('span', 'sched-range', kind === 'daily' ? C.dailyRange : C.weeklyRange));
    line.append(...parts);
    return { line, on, time, day };
  };
  const daily = make('daily');
  const weekly = make('weekly');
  const inputs = [daily.on, daily.time, weekly.on, weekly.time, weekly.day];
  box.append(h('div', 'sched-title', C.title), daily.line, weekly.line, status, hint);

  const fill = (st) => {
    daily.on.checked = st.daily.on;
    daily.time.value = st.daily.time;
    weekly.on.checked = st.weekly.on;
    weekly.day.value = String(st.weekly.day);
    weekly.time.value = st.weekly.time;
    // 没有收集箱时打不开（已经开着的还能关）
    daily.on.disabled = !st.inbox && !st.daily.on;
    weekly.on.disabled = !st.inbox && !st.weekly.on;
    hint.textContent = st.inbox ? fmt(C.hint, { p: st.inbox.label }) : C.noInbox;
    const lines = [];
    if (st.latest) lines.push(fmt(C.last, { t: `${localDate(new Date(st.latest.at))} ${new Date(st.latest.at).toTimeString().slice(0, 5)}`, f: st.latest.name }));
    if (st.error) lines.push(st.error.code === 'NO_INBOX' ? C.errors.NO_INBOX : fmt(C.errors.FAILED, { c: st.error.code }));
    status.textContent = lines.join('\n');
    status.hidden = !lines.length;
  };
  const save = async () => {
    inputs.forEach((x) => { x.disabled = true; });
    try {
      reportState = await call('setReportSettings', {
        daily: { on: daily.on.checked, time: daily.time.value || '18:30' },
        weekly: { on: weekly.on.checked, day: Number(weekly.day.value), time: weekly.time.value || '18:30' },
      });
    } catch (err) {
      toast(err.code === 'NO_INBOX' ? C.noInbox : fmt(S.failed, { m: err.message }));
      await loadReportState();
    }
    inputs.forEach((x) => { x.disabled = false; });
    if (reportState) fill(reportState);
  };
  for (const x of inputs) x.addEventListener('change', save);
  inputs.forEach((x) => { x.disabled = true; });
  loadReportState().then(() => {
    if (!reportState) return;
    inputs.forEach((x) => { x.disabled = false; });
    fill(reportState);
  });
  return box;
}

function switchTo(id) {
  $('project').value = id;
  kept.clear();
  editingIntro = null;
  introOpen = false;
  selected = null;
  setTodoFilter('');
  setNoteFilter('');
  shareDraft = null;
  staleOpen = false;
  trashOpen = false;
  if (id === ALL) view = 'all';
  else if (id === TODAY) { view = 'today'; loadPicks(); }
  else {
    view = 'project';
    if (current?.id !== id) { snap = null; taskList = null; suggestions = new Map(); suggestedKeys = ''; picks.clear(); checked.clear(); }
    current = projects.find((p) => p.id === id);
  }
  remember(id);
  $('export').hidden = view !== 'project';
  $('report').hidden = view === 'project';
  $('portfolio-all').hidden = view !== 'all';
  $('title').textContent = view === 'all' ? S.allProjects : view === 'today' ? S.today.title : current.label;
  renderRail();
  return load();
}

// 正在改待办文字时不自动重绘，免得冲掉输入框（项目介绍编辑中由 renderIntro 自己跳过）。
const idle = () => !document.hidden && !document.activeElement?.matches('.todo input.edit');
let refreshTimer = null;
let refreshFull = false;
function scheduleRefresh(full) {
  refreshFull = refreshFull || full;
  clearTimeout(refreshTimer);
  // 页面在后台时不刷新，回到页面时会整体重读。
  if (document.hidden) return;
  refreshTimer = setTimeout(() => {
    if (!idle()) {
      refreshTimer = setTimeout(() => scheduleRefresh(false), 3000);
      return;
    }
    const all = refreshFull;
    refreshFull = false;
    (all ? load() : loadTasks()).catch(() => {});
  }, 800);
}

function remember(id) {
  try { localStorage.setItem('project-board:last', id); } catch { /* 存不了就不记 */ }
}
function recalled() {
  try { return localStorage.getItem('project-board:last'); } catch { return null; }
}

async function init() {
  const ctx = await (await fetch('/app-context')).json();
  lang = pickLang(ctx.context?.locale);
  S = STRINGS[lang];
  document.querySelectorAll('[data-t]').forEach((el) => { el.textContent = S[el.dataset.t]; });
  $('refresh').textContent = S.refresh;
  document.querySelector('[data-ai="todos"]').textContent = S.organize;
  document.querySelector('[data-ai="extract"]').textContent = S.extract;
  document.querySelectorAll('[data-ai]').forEach((el) => el.addEventListener('click', () => openAiAsk(el.dataset.ai)));
  $('task-new').addEventListener('click', () => openAsk({ heading: S.newTask, hint: S.newTaskHint, text: '', manual: true }));
  $('ask-text').addEventListener('input', () => { $('ask-send').disabled = !$('ask-text').value.trim(); });
  $('todo-new').placeholder = S.todoNew;
  $('todo-clean').textContent = S.tidy.button;
  $('todo-add').addEventListener('submit', addTodo);
  $('note-new').placeholder = S.noteNew;
  $('note-add').addEventListener('submit', addNote);
  $('port-name').placeholder = S.ports.namePh;
  $('port-number').placeholder = S.ports.portPh;
  $('port-allocate').textContent = S.ports.allocate;
  $('port-hint').textContent = S.ports.hint;
  $('port-add').addEventListener('submit', allocatePort);
  $('intro-more').addEventListener('click', () => { introOpen = !introOpen; fitIntro(); });
  // 关掉弹窗时清空内容，停止 iframe 里还在播放的音视频。
  $('viewer').addEventListener('close', () => $('viewer-body').replaceChildren());
  $('file-upload').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', () => {
    const files = [...$('file-input').files];
    $('file-input').value = '';
    if (files.length && current) uploadFiles(files);
  });
  $('intro-edit').addEventListener('click', startIntroEdit);
  $('export').textContent = S.export.button;
  $('export').addEventListener('click', () => { if (current && snap) openExport(); });
  $('todo-select').addEventListener('click', toggleSelecting);
  $('todo-filter').placeholder = S.filter.placeholder;
  $('todo-filter').setAttribute('aria-label', S.filter.placeholder);
  $('todo-filter').addEventListener('input', (e) => { if (!e.isComposing) applyTodoFilter($('todo-filter').value); }); // 拼音没选定时先不筛
  $('todo-filter').addEventListener('compositionend', () => applyTodoFilter($('todo-filter').value));
  $('todo-all').addEventListener('click', toggleSelectAll);
  $('note-filter').placeholder = S.noteFilter.placeholder;
  $('note-filter').setAttribute('aria-label', S.noteFilter.placeholder);
  $('note-filter').addEventListener('input', (e) => { if (!e.isComposing) applyNoteFilter($('note-filter').value); });
  $('note-filter').addEventListener('compositionend', () => applyNoteFilter($('note-filter').value));
  $('todo-clean').addEventListener('click', openCleanAsk);
  $('todo-select-task').addEventListener('click', askForSelected);
  $('refresh').addEventListener('click', () => (staleOpen ? openStale() : trashOpen ? openTrash() : load()));
  $('report').textContent = S.report.button;
  $('report').addEventListener('click', openReport);
  $('portfolio').textContent = S.portfolio.button;
  $('portfolio').addEventListener('click', openPortfolioAsk);
  $('portfolio-all').textContent = S.portfolio.all;
  $('portfolio-all').addEventListener('click', openPortfolioAll);
  $('search').placeholder = S.search.placeholder;
  let searchTimer = null;
  $('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 300);
  });
  $('search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      $('search').value = '';
      runSearch();
    }
  });
  $('share-confirm-check').addEventListener('change', () => { $('share-confirm-ok').disabled = !$('share-confirm-check').checked; });

  document.addEventListener('click', (e) => { if (!$('menu').hidden && !$('menu').contains(e.target)) closeMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
  window.addEventListener('blur', () => { if (document.activeElement?.type !== 'date' || !$('menu').contains(document.activeElement)) closeMenu(); }); // 打开系统的日期选择时页面会失去焦点，这时不关
  try {
    projects = await call('projects');
    layout = await call('layout').catch(() => layout);
    await migrateLegacyLinks();
  } catch (err) {
    notice(err.code === 'HOST_TOO_OLD' ? S.hostTooOld : fmt(S.failed, { m: err.message }));
    return;
  }
  if (!projects.length) {
    notice(S.noProjects);
    return;
  }
  const select = $('project');
  select.append(new Option(S.today.title, TODAY));
  if (projects.length > 1) select.append(new Option(S.allProjects, ALL));
  for (const p of projects) select.append(new Option(p.label, p.id));
  select.addEventListener('change', () => switchTo(select.value));
  const last = recalled();
  current = projects.find((p) => p.id === last) || projects[0];
  // 多个项目时默认先看总览。
  switchTo(last === TODAY ? TODAY : last === ALL || (!projects.some((p) => p.id === last) && projects.length > 1) ? ALL : current.id);
  // 任务事件到达时会立即刷新（见 channel.onmessage）；这里是兜底：
  // 自动化等不推送事件的任务每 30 秒重读一次，AI 在后台改的文件每 60 秒整体重读一次。
  document.addEventListener('visibilitychange', () => { if (idle()) load(); });
  // 用户可能刚去装了 cloudflared 等工具，回到页面时重新检测。
  document.addEventListener('visibilitychange', () => { if (!document.hidden) shareTools = null; });
  let tick = 0;
  setInterval(() => {
    tick += 1;
    if (!idle()) return;
    (tick % 2 === 0 ? load() : loadTasks()).catch(() => {});
    // 项目栏里其他项目的待办数和改动数也每 60 秒重读一次
    if (tick % 2 === 0 && view === 'project') loadStats(true).catch(() => {});
  }, 30000);
}

init();
