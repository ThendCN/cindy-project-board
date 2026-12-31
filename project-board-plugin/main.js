// 项目看板电子脑：主视图经 BroadcastChannel 发请求，这里转给 Cindy 宿主或随包 Node 进程。
// 项目目录只认 Cindy 已登记的项目（targets.list 返回值），别的路径一律拒绝，不交给 Node。
// 手机端使用独立轻频道 project-board-mobile（先创建，避免覆盖单测里 FakeChannel.instance 对主频道的引用），
// 防止桌面端 >48 KiB 的完整快照撑爆宿主 mobilePageRelay 的 48 KiB 双向硬上限。
const mobileChannel = new BroadcastChannel('project-board-mobile');
const channel = new BroadcastChannel('project-board');
const results = new Map(); // reqId → 已完成的回执；面板重发同一 reqId 时直接复用，不重复执行
const inFlight = new Set();
const mobileResults = new Map();
const mobileInFlight = new Set();
let mobileActive = false;
let knownProjects = new Set();

async function listProjects() {
  if (typeof cindy.targets?.list !== 'function') throw codeError('HOST_TOO_OLD');
  const { targets } = await cindy.targets.list({ targetKind: 'project' });
  knownProjects = new Set(targets.map((t) => t.id));
  return targets.map((t) => ({ id: t.id, label: t.label, detail: t.detail }));
}

async function requireProject(dir) {
  if (!knownProjects.has(dir)) await listProjects();
  if (!knownProjects.has(dir)) throw codeError('UNKNOWN_PROJECT');
}

async function node(method, params) {
  if (method.startsWith('project/')) await requireProject(params.dir);
  const response = await cindy.node.request({ method, params, timeoutMs: 30000 });
  if (!response.ok) throw codeError('NODE_FAILED', response.message);
  return response.result;
}

// 公开访问：隧道在单独的 Node 进程里（node/tunnel.cjs）。它按需启动、空闲 120 秒被回收，
// 所以有隧道开着（或正在登录 Cloudflare）时每 50 秒来问一次状态，让它一直活着。
const TUNNEL_ENTRY = 'node/tunnel.cjs';
let tunnelKeepAlive = null;

async function tunnel(method, params = {}, timeoutMs = 30000) {
  const response = await cindy.node.request({ entry: TUNNEL_ENTRY, method, params, timeoutMs });
  // 工作进程把错误码放在 message 开头：「CODE」或「CODE: 详情」。
  if (!response.ok) {
    const [, code, detail] = /^([A-Z_]+)(?::\s*([\s\S]*))?$/.exec(response.message || '') || [];
    throw codeError(code || 'NODE_FAILED', detail || response.message);
  }
  return response.result;
}

function keepTunnels(state) {
  const busy = state.tunnels.length > 0;
  if (busy && !tunnelKeepAlive) tunnelKeepAlive = setInterval(() => tunnelList().catch(() => {}), 50000);
  if (!busy && tunnelKeepAlive) {
    clearInterval(tunnelKeepAlive);
    tunnelKeepAlive = null;
  }
  return state;
}
const tunnelList = async () => keepTunnels(await tunnel('tunnel/list'));

async function tunnelStart(args) {
  await requireProject(args.dir);
  // 要等隧道连上（最多 40 秒；Tailscale 还可能排在别的项目后面），比一般请求久。
  const result = await tunnel('tunnel/start', args, 100000);
  await tunnelList();
  return result;
}

// 任务列表走 Host 只读的 cindy.observe（需 agent.observe 权限）；旧版 Cindy 没有这个入口。
async function tasks({ dir }) {
  if (typeof cindy.observe?.projectTasks !== 'function') throw codeError('OBSERVE_UNSUPPORTED');
  await requireProject(dir);
  return (await cindy.observe.projectTasks({ project: dir })).tasks;
}

// 全文搜索：逐个项目让工作进程现读现比（单插件的在途 Node 请求有上限，不并发）。只交回有命中的项目。
async function search({ query }) {
  const results = [];
  for (const { id, label } of await listProjects()) {
    const { hits, more } = await node('project/search', { dir: id, query });
    if (hits.length) results.push({ project: { id, label }, hits, more });
  }
  return { results };
}

async function askAi({ dir, title, text, requestKey }) {
  await requireProject(dir);
  return cindy.targets.send({ target: { kind: 'project', id: dir }, requestKey, title, text });
}

// ---------- 收集箱分拣：本机比对条目文字和各项目的名称、介绍、资料标题，建议去哪个项目 ----------
// 中文按相邻两个字、英文和数字按单词比对；出现在多个项目里的词分量按项目数摊薄。不联网、不问 AI。
const STOP = new Set(['the', 'and', 'for', 'with', 'todo', 'to', 'of', 'in', 'on', 'a', 'an', 'is', 'it', '一个', '一下', '可以', '这个', '那个', '项目', '看看', '需要']);
function tokens(text) {
  const out = new Set();
  const lower = String(text || '').toLowerCase();
  for (const w of lower.match(/[a-z0-9][a-z0-9_.+-]*[a-z0-9]|[a-z0-9]/g) || []) if (w.length >= 2 && !STOP.has(w)) out.add(w);
  for (const run of lower.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) || []) {
    if (run.length === 1) continue;
    for (let i = 0; i + 1 < run.length; i++) if (!STOP.has(run.slice(i, i + 2))) out.add(run.slice(i, i + 2));
  }
  return out;
}

const SUGGEST_MIN = 1; // 低于这个分数就说「不确定」

/** profiles：[{ project:{id,label}, name, text }]；items：[{ key, text }]。返回每条的建议项目、分数和命中的词。 */
function suggestProjects(profiles, items) {
  const sets = profiles.map((p) => ({ ...p, nameSet: tokens(p.name), textSet: tokens(p.text) }));
  const df = new Map();
  for (const p of sets) for (const t of new Set([...p.nameSet, ...p.textSet])) df.set(t, (df.get(t) || 0) + 1);
  return items.map(({ key, text }) => {
    const mine = tokens(text);
    let best = null;
    for (const p of sets) {
      let score = 0;
      const why = [];
      for (const t of mine) {
        const w = (p.nameSet.has(t) ? 3 : p.textSet.has(t) ? 1 : 0) / (df.get(t) || 1);
        if (w) { score += w; why.push(t); }
      }
      if (score > (best?.score || 0)) best = { project: p.project, score, why };
    }
    return best && best.score >= SUGGEST_MIN
      ? { key, project: best.project, score: Math.round(best.score * 100) / 100, why: best.why.slice(0, 3) }
      : { key, project: null, score: best ? Math.round(best.score * 100) / 100 : 0, why: [] };
  });
}

async function inboxSuggest({ items }) {
  if (!Array.isArray(items) || items.length > 500) throw codeError('INVALID_ITEMS');
  const [all, layout] = await Promise.all([listProjects(), readLayout().catch(() => ({ archived: {} }))]);
  const profiles = [];
  // 归档的项目不推荐
  for (const p of all.filter((x) => !isInbox(x) && !layout.archived[x.id])) {
    // 单插件在途 Node 请求有上限，逐个读。读不到的项目只按名称比对。
    const [brief, refs] = await Promise.all([
      node('project/brief', { dir: p.id }).catch(() => ({ intro: null })),
      node('project/references', { dir: p.id }).catch(() => ({ knowledge: [] })),
    ]);
    profiles.push({ project: { id: p.id, label: p.label }, name: `${p.label} ${baseName(p.id)}`, text: [brief.intro, ...refs.knowledge.map((k) => `${k.title || ''} ${k.name}`)].join(' ') });
  }
  return { suggestions: suggestProjects(profiles, items.map((x) => ({ key: String(x.key), text: String(x.text || '').slice(0, 2000) }))) };
}

/** 把收集箱里的一条待办（连同子项）或资料移到另一个项目。两边都必须是 Cindy 登记的项目。 */
async function moveItem({ dir, to, item }) {
  await requireProject(to);
  if (item?.kind === 'todo') return node('project/move-todo', { dir, to, line: item.line, text: item.text });
  if (item?.kind === 'note') return node('project/move-note', { dir, to, id: item.id });
  throw codeError('INVALID_ITEMS');
}

// ---------- 项目分组和归档：只存在这台电脑上（插件 /kv 的 layout 键），不写进项目文件 ----------
// /kv 是整体覆盖写，所以先读出全部再改 layout，保留 style 等其他键；几次修改排队依次写。
let layoutQueue = Promise.resolve();
const GROUP_MAX = 40;

function normalLayout(raw) {
  const groups = Array.isArray(raw?.groups) ? raw.groups.filter((g) => typeof g === 'string' && g.trim()).map((g) => g.trim().slice(0, GROUP_MAX)) : [];
  const of = {};
  for (const [dir, g] of Object.entries(raw?.of || {})) if (typeof g === 'string' && groups.includes(g)) of[dir] = g;
  const archived = {};
  for (const [dir, v] of Object.entries(raw?.archived || {})) if (v === true) archived[dir] = true;
  return { groups: [...new Set(groups)], of, archived };
}

async function readKv() {
  const res = await fetch('/kv');
  return res.ok ? res.json() : {};
}

async function readLayout() {
  return normalLayout((await readKv()).layout);
}

function changeLayout(change) {
  const run = layoutQueue.then(async () => {
    const kv = await readKv();
    const layout = normalLayout(kv.layout);
    change(layout);
    // 没有项目的分组自动去掉
    layout.groups = layout.groups.filter((g) => Object.values(layout.of).includes(g));
    const res = await fetch('/kv', { method: 'PUT', body: JSON.stringify({ ...kv, layout }) });
    if (!res.ok) throw codeError('SAVE_FAILED', `HTTP ${res.status}`);
    return layout;
  });
  layoutQueue = run.catch(() => {});
  return run;
}

async function setProjectGroup({ dir, group }) {
  await requireProject(dir);
  const name = group === null || group === undefined ? null : String(group).trim();
  if (name !== null && (!name || name.length > GROUP_MAX)) throw codeError('INVALID_GROUP');
  return changeLayout((layout) => {
    if (name === null) delete layout.of[dir];
    else {
      if (!layout.groups.includes(name)) layout.groups.push(name);
      layout.of[dir] = name;
    }
  });
}

async function setArchived({ dir, archived }) {
  // 取消归档不核对项目：项目刚从 Cindy 移除时也能清掉记录。
  if (archived) await requireProject(dir);
  const layout = await changeLayout((l) => {
    if (archived) l.archived[dir] = true;
    else delete l.archived[dir];
  });
  scheduleDue();
  return layout;
}

// ---------- 待办 ↔ 任务关联持久化：存本机插件 /kv 的 todoLinks 键，不写进项目目录 ----------
// 结构：{ [dir]: { [todoText]: { taskId, createdAt, dismissedAt } } }。
// 最多保留 200 条最新关联（< 20 KiB），远低于宿主 64 KiB /kv 上限；已完成/已删/归档的条目自动清理。
const TODO_LINKS_MAX = 200;
const LINK_DUE_MARK = /\s*📅\s*\d{4}-\d{2}-\d{2}/u;
const LINK_DONE_MARK = /\s*✅\s*\d{4}-\d{2}-\d{2}/u;
const LINK_REPEAT_MARK = /\s*🔁\s*[^\n📅✅🔺⏫🔼🔽⏬🔁]+?(?=\s*(?:📅|✅|🔺|⏫|🔼|🔽|⏬|🔁|$))/u;
const LINK_PRIO_MARK = /\s*(?:🔺|⏫|🔼|🔽|⏬)\uFE0F?/u;
const LINK_WAIT_MARK = /\s*⏸\uFE0F?\s*[^\n⏸📅✅🔺⏫🔼🔽⏬🔁]{1,80}?\s*[（(]?\s*(?:since\s+)?\d{4}-\d{2}-\d{2}(?:\s*起)?(?:\s*[）)])?/u;
const stripTodoMarks = (text) => {
  const s = String(text || '');
  const clean = s.replace(LINK_WAIT_MARK, '').replace(LINK_DUE_MARK, '').replace(LINK_DONE_MARK, '').replace(LINK_REPEAT_MARK, '').replace(LINK_PRIO_MARK, '').replace(/\s+/g, ' ').trim();
  return clean || s.trim();
};

function normalTodoLinks(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const flat = [];
  for (const [dir, entries] of Object.entries(raw)) {
    if (typeof dir !== 'string' || !dir || !entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    for (const [text, val] of Object.entries(entries)) {
      if (typeof text !== 'string' || !text.trim() || text.length > 600) continue;
      let taskId;
      let createdAt = 0;
      let dismissedAt = null;
      if (typeof val === 'string' && val) {
        taskId = val;
      } else if (val && typeof val === 'object' && typeof val.taskId === 'string' && val.taskId) {
        taskId = val.taskId;
        createdAt = Number.isFinite(val.createdAt) ? val.createdAt : 0;
        dismissedAt = Number.isFinite(val.dismissedAt) ? val.dismissedAt : null;
      } else {
        continue;
      }
      flat.push({ dir, text, entry: { taskId, createdAt, ...(dismissedAt !== null ? { dismissedAt } : {}) } });
    }
  }
  flat.sort((a, b) => (b.entry.createdAt || 0) - (a.entry.createdAt || 0));
  for (const { dir, text, entry } of flat.slice(0, TODO_LINKS_MAX)) {
    if (!out[dir]) out[dir] = {};
    out[dir][text] = entry;
  }
  return out;
}

async function readTodoLinks() {
  return normalTodoLinks((await readKv()).todoLinks);
}

function changeTodoLinks(change) {
  const run = layoutQueue.then(async () => {
    const kv = await readKv();
    const links = normalTodoLinks(kv.todoLinks);
    const changed = change(links);
    if (changed === false) return links;
    const cleaned = normalTodoLinks(links);
    const res = await fetch('/kv', { method: 'PUT', body: JSON.stringify({ ...kv, todoLinks: cleaned }) });
    if (!res.ok) throw codeError('SAVE_FAILED', `HTTP ${res.status}`);
    return cleaned;
  });
  layoutQueue = run.catch(() => {});
  return run;
}

function findTodoLinkEntry(dirLinks, todo) {
  if (!dirLinks || !todo) return null;
  if (dirLinks[todo.text]) return { key: todo.text, entry: dirLinks[todo.text] };
  const want = todo.title || stripTodoMarks(todo.text);
  const hits = Object.entries(dirLinks).filter(([k]) => stripTodoMarks(k) === want);
  return hits.length === 1 ? { key: hits[0][0], entry: hits[0][1] } : null;
}

/** 找出所有「关联任务已停下（done/idle）但待办还没勾、且没被忽略」的条目。 */
function computeTickable(rows, linksMap) {
  const out = [];
  for (const row of rows) {
    const dirLinks = linksMap[row.project.id];
    if (!dirLinks || !Array.isArray(row.todos) || !Array.isArray(row.tasks)) continue;
    const byId = new Map(row.tasks.map((t) => [t.id, t]));
    for (const todo of row.todos) {
      if (todo.done) continue;
      const hit = findTodoLinkEntry(dirLinks, todo);
      if (!hit) continue;
      const task = byId.get(hit.entry.taskId);
      if (!task || task.archived || !FINISHED.has(task.status)) continue;
      if (hit.entry.dismissedAt && hit.entry.dismissedAt >= task.lastActivityAt) continue;
      out.push({
        project: row.project,
        todo,
        linkKey: hit.key,
        task: { id: task.id, title: task.title, status: task.status, lastActivityAt: task.lastActivityAt },
      });
    }
  }
  out.sort((a, b) => (b.task.lastActivityAt || 0) - (a.task.lastActivityAt || 0));
  return out;
}

async function linkTodoTask({ dir, todos, taskId }) {
  await requireProject(dir);
  if (typeof taskId !== 'string' || !taskId || !Array.isArray(todos)) throw codeError('INVALID_ITEMS');
  const now = Date.now();
  const next = await changeTodoLinks((links) => {
    if (!links[dir]) links[dir] = {};
    for (const raw of todos) {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!text || text.length > 600) continue;
      links[dir][text] = { taskId, createdAt: now };
    }
  });
  stale.dirs.add(dir);
  scheduleSection('todos');
  scheduleDue();
  return { todoLinks: next };
}

/** 待办的文字或标记改了：关联记录跟着改名，派出去的任务不会和它断开。 */
async function renameTodoLink(dir, from, to) {
  if (!from || !to || from === to) return;
  await changeTodoLinks((links) => {
    const bucket = links[dir];
    const hit = findTodoLinkEntry(bucket, { text: from, title: stripTodoMarks(from) });
    if (!hit || hit.key === to) return false;
    bucket[to] = hit.entry;
    delete bucket[hit.key];
  }).catch(() => {});
}

/** 改完一条待办后整理关联：勾掉、删除的清掉，改了文字或标记的改名。 */
async function syncTodoLink(dir, change, result, text) {
  if (result?.ok === false) return;
  const from = result.before?.text || text;
  if (change?.done === true || change?.remove === true) await clearTodoLink(dir, from);
  else if (result.item) await renameTodoLink(dir, from, result.item.text);
}

/** 批量改完一个项目的待办后整理关联，规则同 syncTodoLink，只写一次。 */
async function syncTodoLinks(dir, change, results) {
  const touched = results.filter((r) => r.ok && r.before !== r.after);
  if (!touched.length) return;
  await changeTodoLinks((links) => {
    const bucket = links[dir];
    let changed = false;
    for (const { before, after } of touched) {
      const hit = findTodoLinkEntry(bucket, { text: before, title: stripTodoMarks(before) });
      if (!hit) continue;
      delete bucket[hit.key];
      if (after && change.done !== true) bucket[after] = hit.entry;
      changed = true;
    }
    return changed;
  }).catch(() => {});
}

async function dismissTodoTick({ dir, text, at }) {
  await requireProject(dir);
  if (typeof text !== 'string' || !text || !Number.isFinite(at)) throw codeError('INVALID_ITEMS');
  const next = await changeTodoLinks((links) => {
    const bucket = links[dir];
    if (!bucket) return false;
    const hit = findTodoLinkEntry(bucket, { text, title: stripTodoMarks(text) });
    if (!hit) return false;
    bucket[hit.key] = { ...hit.entry, dismissedAt: at };
  });
  boardChanged();
  return { todoLinks: next };
}

/** 一次性从桌面旧 localStorage 迁移 todoLinks 和 dismissed 记录进 /kv，不覆盖 /kv 里已有的记录。 */
async function migrateTodoLinks({ links: legacyLinks, dismissed: legacyDismissed }) {
  const registered = new Set((await listProjects()).map((p) => p.id));
  const now = Date.now();
  const next = await changeTodoLinks((links) => {
    let touched = false;
    if (legacyLinks && typeof legacyLinks === 'object') {
      for (const [dir, map] of Object.entries(legacyLinks)) {
        if (!registered.has(dir) || !map || typeof map !== 'object') continue;
        for (const [text, taskId] of Object.entries(map)) {
          if (typeof taskId !== 'string' || !taskId || !text) continue;
          if (!links[dir]) links[dir] = {};
          if (!links[dir][text]) {
            const dAt = legacyDismissed?.[dir]?.[text];
            links[dir][text] = { taskId, createdAt: now, ...(Number.isFinite(dAt) ? { dismissedAt: dAt } : {}) };
            touched = true;
          }
        }
      }
    }
    return touched;
  });
  if (Object.keys(next).length) scheduleSection('todos');
  return { todoLinks: next };
}

async function clearTodoLink(dir, todoText) {
  if (!dir || !todoText) return;
  await changeTodoLinks((links) => {
    const bucket = links[dir];
    if (!bucket) return false;
    const hit = findTodoLinkEntry(bucket, { text: todoText, title: stripTodoMarks(todoText) });
    if (!hit) return false;
    delete bucket[hit.key];
    if (!Object.keys(bucket).length) delete links[dir];
  }).catch(() => {});
}

async function pruneTodoLinksFromRows(rows, validDirs) {
  await changeTodoLinks((links) => {
    let changed = false;
    if (validDirs) {
      for (const dir of Object.keys(links)) {
        if (!validDirs.has(dir)) { delete links[dir]; changed = true; }
      }
    }
    for (const row of rows) {
      const bucket = links[row.project.id];
      if (!bucket) continue;
      const openTexts = Array.isArray(row.todos) && !row.hidden ? new Set(row.todos.map((t) => t.text)) : null;
      const openTitles = Array.isArray(row.todos) ? new Set(row.todos.map((t) => t.title || stripTodoMarks(t.text))) : null;
      const activeTasks = Array.isArray(row.tasks) ? new Set(row.tasks.filter((t) => !t.archived).map((t) => t.id)) : null;
      for (const [key, entry] of Object.entries(bucket)) {
        const missingTodo = openTexts && !openTexts.has(key) && !openTitles.has(stripTodoMarks(key));
        const missingTask = activeTasks && !activeTasks.has(entry.taskId);
        if (missingTodo || missingTask) {
          delete bucket[key];
          changed = true;
        }
      }
      if (!Object.keys(bucket).length) delete links[row.project.id];
    }
    return changed;
  }).catch(() => {});
}

// 体检：登记的端口从隧道进程读，交给工作进程一起检查有没有在监听。
async function health({ dir }) {
  await requireProject(dir);
  const ports = await tunnelList().then((state) => state.ports?.[dir] || []).catch(() => []);
  return node('project/health', { dir, ports: ports.map(({ name, port }) => ({ name, port })) });
}

// ---------- 日报 / 周报 和 项目时间线：现读现算，不存盘 ----------
// Cindy 不给任务的完成时间：日报里的「做完的任务」= 这段时间有活动、现在状态是已完成或空闲的任务。
const FINISHED = new Set(['done', 'idle']);
const checkRange = (since, until) => {
  if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) throw codeError('INVALID_RANGE');
};
const taskList = (dir) => tasks({ dir }).catch(() => []);

async function report({ since, until, includeArchived = false, withCommits = true, withTasks = true }) {
  checkRange(since, until);
  const [all, layout] = await Promise.all([listProjects(), readLayout().catch(() => ({ archived: {} }))]);
  const sections = [];
  // 单插件在途 Node 请求有上限，逐个项目读。
  for (const p of all.filter((x) => includeArchived || !layout.archived[x.id])) {
    const [act, list] = await Promise.all([
      node('project/activity', { dir: p.id, since, until }).catch(() => ({ todos: [], commits: [] })),
      withTasks ? taskList(p.id) : [],
    ]);
    const done = list.filter((t) => FINISHED.has(t.status) && t.lastActivityAt >= since && t.lastActivityAt < until)
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt).map((t) => ({ title: t.title, at: t.lastActivityAt }));
    const commits = withCommits ? act.commits : [];
    if (act.todos.length || done.length || commits.length) sections.push({ project: { id: p.id, label: p.label }, todos: act.todos, tasks: done, commits });
  }
  return { since, until, sections };
}

/** 一个项目的时间线：提交、任务（按最近活动时间）、勾掉的待办，按时间从新到旧排。 */
async function timeline({ dir, since, until }) {
  await requireProject(dir);
  checkRange(since, until);
  const [act, list] = await Promise.all([node('project/activity', { dir, since, until }), taskList(dir)]);
  const items = [
    ...act.commits.map((c) => ({ kind: 'commit', at: c.at, title: c.subject, hash: c.hash })),
    ...list.filter((t) => t.lastActivityAt >= since && t.lastActivityAt < until).map((t) => ({ kind: 'task', at: t.lastActivityAt, title: t.title, status: t.status, id: t.id })),
    ...act.todos.map((t) => ({ kind: 'todo', at: t.at, title: t.title, from: t.from })),
  ].sort((a, b) => b.at - a.at);
  return { since, until, git: act.git, items };
}

// ---------- 作品集：项目案例稿附的时间线摘要，和汇总总稿用的来源 ----------
const PORTFOLIO_CASE = 'portfolio-case.md';
const DIGEST_MONTHS = 12;
const DIGEST_PER_KIND = 8;

/** 整个项目的时间线按月归纳：时间跨度、各类数量，最近 12 个月每月最多列 8 条待办、任务和提交。 */
async function timelineDigest({ dir }) {
  await requireProject(dir);
  const until = Date.now() + 86400000;
  const [act, list] = await Promise.all([node('project/activity', { dir, since: 0, until }), taskList(dir)]);
  const monthOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const all = [
    ...act.todos.map((t) => ({ kind: 'todos', at: t.at, title: t.parent ? `${t.parent} / ${t.title}` : t.title })),
    ...list.filter((t) => t.lastActivityAt).map((t) => ({ kind: 'tasks', at: t.lastActivityAt, title: t.title })),
    ...act.commits.map((c) => ({ kind: 'commits', at: c.at, title: c.subject })),
  ].sort((a, b) => b.at - a.at);
  const months = new Map();
  for (const item of all) {
    const key = monthOf(item.at);
    if (!months.has(key)) {
      if (months.size >= DIGEST_MONTHS) continue;
      months.set(key, { month: key, todos: [], tasks: [], commits: [] });
    }
    const bucket = months.get(key)[item.kind];
    if (bucket.length < DIGEST_PER_KIND && !bucket.includes(item.title)) bucket.push(item.title);
  }
  return {
    first: all.length ? all[all.length - 1].at : null,
    last: all.length ? all[0].at : null,
    counts: { todos: act.todos.length, tasks: list.length, commits: act.commits.length },
    months: [...months.values()],
  };
}

/** 汇总作品集：已有案例稿的项目（归档的不算），和放总稿的收集箱。 */
async function portfolioSources() {
  const [all, layout] = await Promise.all([listProjects(), readLayout().catch(() => ({ archived: {} }))]);
  const inbox = all.find(isInbox) ?? null;
  const cases = [];
  for (const p of all.filter((x) => !isInbox(x) && !layout.archived[x.id])) {
    const refs = await node('project/references', { dir: p.id }).catch(() => ({ knowledge: [] }));
    if (refs.knowledge.some((k) => k.name === PORTFOLIO_CASE)) cases.push({ id: p.id, label: p.label });
  }
  return { inbox: inbox && { id: inbox.id, label: inbox.label }, cases };
}

// ---------- 批量处理待办、恢复删除的待办：可以跨项目，逐个项目交给工作进程 ----------
const BATCH_BYTES = 96 * 1024; // 宿主单次 Node 请求上限 256 KiB

/**
 * 对选中的待办做同一个改动。一个项目出错不影响别的项目；没改成的逐条交回，从不当成全部成功。
 * 返回 { changed, spawned, failed:[{dir,line,title,code,message}], deleted:[{dir,ids}] }。
 */
async function batchTodos({ items, change }) {
  if (!Array.isArray(items) || !items.length || items.length > 1000
    || items.some((x) => typeof x?.dir !== 'string' || !Number.isInteger(x.line) || typeof x.text !== 'string')) throw codeError('INVALID_ITEMS');
  const keys = Object.keys(change || {});
  if (keys.length !== 1 || !(typeof change.due === 'string' || change.priority !== undefined || change.done === true || change.remove === true)) throw codeError('INVALID_ARGS');
  const byDir = new Map();
  for (const x of items) byDir.set(x.dir, [...(byDir.get(x.dir) || []), { line: x.line, text: x.text }]);
  const out = { changed: 0, spawned: 0, failed: [], deleted: [] };
  for (const [dir, list] of byDir) {
    // 分段时先改下面的，上面还没改的行号不变。
    list.sort((a, b) => b.line - a.line);
    for (let start = 0; start < list.length;) {
      let end = start;
      for (let bytes = 0; end < list.length; end++) {
        bytes += new TextEncoder().encode(JSON.stringify(list[end])).length;
        if (end > start && bytes > BATCH_BYTES) break;
      }
      const part = list.slice(start, end);
      start = end;
      const results = await node('project/batch-todos', { dir, items: part, change })
        .then((r) => r.results, (err) => part.map(() => ({ ok: false, code: err.code || 'FAILED', message: err.message })));
      part.forEach(({ line, text }, i) => {
        const r = results[i];
        if (r.ok) out.changed += 1;
        else out.failed.push({ dir, line, title: stripTodoMarks(text).slice(0, 180), code: r.code, ...(r.message ? { message: r.message.slice(0, 120) } : {}) });
        if (r.nextDue) out.spawned += 1;
      });
      const ids = results.filter((r) => r.deletedId).map((r) => r.deletedId);
      if (ids.length) out.deleted.push({ dir, ids });
      await syncTodoLinks(dir, change, results);
    }
  }
  return out;
}

/** 用户确认 AI 的整理建议：工作进程逐条核对后才改。返回形状同 batchTodos，没做成的逐条交回。 */
async function applySuggestions({ dir, ids }) {
  await requireProject(dir);
  const projects = (await listProjects()).map((p) => p.id); // 要移去的项目可能刚从 Cindy 移除
  const { results } = await node('project/apply-suggestions', { dir, ids, projects });
  const ok = results.filter((r) => r.ok);
  await syncTodoLinks(dir, { due: true }, ok.filter((r) => r.action === 'due'));
  await syncTodoLinks(dir, { remove: true }, ok.filter((r) => r.action !== 'due').map(({ before }) => ({ ok: true, before })));
  const deleted = ok.filter((r) => r.deletedId).map((r) => r.deletedId);
  return {
    changed: ok.length,
    spawned: ok.filter((r) => r.nextDue).length,
    failed: results.filter((r) => !r.ok).map(({ title, action, code, message }) => ({ title: title ?? '', action, code, ...(message ? { message: message.slice(0, 120) } : {}) })),
    deleted: deleted.length ? [{ dir, ids: deleted }] : [],
  };
}

// 等待标记里那个「等」字跟着界面语言写。
// 插件可能是被这次调用唤醒的，先等语言读到。
async function waitArg(waiting) {
  await localeReady;
  return waiting && { ...waiting, zh: /^zh/i.test(uiLocale) };
}

/** 最近删除的待办。label 为 null：项目已不在 Cindy 里，恢复不了。 */
async function deletedTodos() {
  const [{ items }, all] = await Promise.all([node('deleted/list', {}), listProjects()]);
  const labels = new Map(all.map((p) => [p.id, p.label]));
  return { items: items.map((x) => ({ ...x, label: labels.get(x.dir) ?? null, folder: baseName(x.dir) })) };
}

/** groups：[{dir, ids}]。返回 { restored, top, failed }，top 是原来的分组已不在、放到最上面的条数。 */
async function restoreTodos({ groups }) {
  if (!Array.isArray(groups) || !groups.length || groups.some((g) => typeof g?.dir !== 'string' || !Array.isArray(g.ids))) throw codeError('INVALID_ITEMS');
  const out = { restored: 0, top: 0, failed: 0 };
  let error = null;
  for (const { dir, ids } of groups) {
    const results = await node('project/restore-todos', { dir, ids }).then((r) => r.results, (err) => { error = err; return ids.map(() => ({ ok: false })); });
    for (const r of results) {
      if (!r.ok) out.failed += 1;
      else { out.restored += 1; if (r.placed === 'top') out.top += 1; }
    }
  }
  if (error && !out.restored) throw error;
  return out;
}

// ---------- 「今天」页挑待办：没定日期的里面一次挑 5 条给用户选，从不自动排期 ----------
// 只在打开「今天」页和点「换一批」时算，要读每个项目的待办并查一次 git，不进定时刷新。
const PICK_SIZE = 5;
const PICK_PER_PROJECT = 2;
const PICK_RANK = { high: 0, medium: 1, low: 3 }; // 没标的排在「低」前面

/**
 * groups：[{ project, at, todos }]，at 是项目最近一次动静。先按重要程度，再按项目动静，同项目按原来的先后；
 * 同一个项目先最多给 2 条，别的项目凑不满 5 条时才多给。seen 里的（已经看过的）跳过；全看过了就从头再来。
 */
function pickBatch(groups, seen = []) {
  const all = groups.flatMap(({ project, at, todos }) => todos.map((t) => ({ project, at, ...t, key: textHash(`${project.id}\n${t.text}`) })))
    .sort((a, b) => (PICK_RANK[a.priority] ?? 2) - (PICK_RANK[b.priority] ?? 2) || b.at - a.at || a.project.id.localeCompare(b.project.id) || a.line - b.line);
  const skip = new Set(seen);
  let pool = all.filter((t) => !skip.has(t.key));
  const restarted = !pool.length && all.length > 0;
  if (restarted) pool = all;
  const count = new Map();
  const first = pool.filter((t) => {
    const n = count.get(t.project.id) || 0;
    count.set(t.project.id, n + 1);
    return n < PICK_PER_PROJECT;
  }).slice(0, PICK_SIZE);
  const chosen = new Set([...first, ...pool.filter((t) => !first.includes(t)).slice(0, PICK_SIZE - first.length)]);
  return { items: pool.filter((t) => chosen.has(t)).map(({ at, ...t }) => t), total: all.length, restarted };
}

async function pickTodos({ seen = [] } = {}) {
  if (!Array.isArray(seen) || seen.length > 5000) throw codeError('INVALID_ITEMS');
  const [all, layout] = await Promise.all([listProjects(), readLayout()]); // 读不到归档设置时不列，免得把归档的项目带出来
  const groups = [];
  // 逐个项目读：单插件的在途 Node 请求有上限。读不到的项目跳过。
  for (const p of all.filter((x) => !layout.archived[x.id])) {
    const res = await node('project/pickable', { dir: p.id }).catch(() => null);
    if (!res?.todos.length) continue;
    const active = (await taskList(p.id)).map((t) => t.lastActivityAt || 0);
    groups.push({ project: { id: p.id, label: p.label }, at: Math.max(res.at, ...active), todos: res.todos });
  }
  return pickBatch(groups, seen);
}

// 在主视图里改了待办：到期提醒和工具栏按钮的数字跟着重算（主视图自己会重读）。
function todosTouched(result) {
  scheduleDue();
  scheduleQuickTitles();
  return result;
}

const OPS = {
  projects: () => listProjects(),
  timelineDigest,
  portfolioSources,
  report,
  timeline,
  layout: () => readLayout(),
  setProjectGroup,
  setArchived,
  todoLinks: () => readTodoLinks(),
  linkTodoTask,
  dismissTodoTick,
  migrateTodoLinks,
  health,
  inboxSuggest,
  moveItem: (args) => moveItem(args).then(todosTouched),
  staleTodos,
  keepTodo,
  nudgedTodo: (args) => nudgedTodo(args).then(todosTouched),
  snapshot: ({ dir }) => node('project/snapshot', { dir }),
  summary: ({ dir }) => node('project/summary', { dir }),
  search,
  updateTodo: async (args) => {
    const change = args.change?.waiting ? { ...args.change, waiting: await waitArg(args.change.waiting) } : args.change;
    const r = await node('project/update-todo', { ...args, change });
    await syncTodoLink(args.dir, change, r, args.text);
    return todosTouched(r);
  },
  batchTodos: (args) => batchTodos(args).then(todosTouched),
  deletedTodos,
  restoreTodos: (args) => restoreTodos(args).then(todosTouched),
  pickTodos,
  applySuggestions: (args) => applySuggestions(args).then(todosTouched),
  dismissSuggestions: (args) => node('project/dismiss-suggestions', args),
  addTodo: (args) => node('project/add-todo', args).then(todosTouched),
  addNote: (args) => node('project/add-note', args).then((r) => { scheduleDue(); return r; }),
  editNote: (args) => node('project/edit-note', args),
  removeNote: (args) => node('project/remove-note', args).then((r) => { scheduleDue(); return r; }),
  readKnowledge: (args) => node('project/read-knowledge', args),
  removeFile: (args) => node('project/remove-file', args),
  uploadBegin: (args) => node('project/upload-begin', args),
  uploadChunk: (args) => node('project/upload-chunk', args),
  uploadFinish: (args) => node('project/upload-finish', args),
  uploadAbort: (args) => node('project/upload-abort', args),
  fileUrl: (args) => node('project/file-url', args),
  openFile: (args) => node('project/open-file', args),
  exportProject: (args) => node('project/export', args),
  writeDoc: (args) => node('project/write-doc', args),
  addEntry: (args) => node('project/add-entry', args),
  acceptCandidate: (args) => node('project/accept-candidate', args).then((r) => { scheduleDue(); return r; }),
  rejectCandidate: (args) => node('project/reject-candidate', args).then((r) => { scheduleDue(); return r; }),
  // 项目守则：草稿的确认、预览和写入都只从看板页面来，AI 工具只能提交草稿。
  readRule: (args) => node('project/read-rule', args),
  acceptRule: (args) => node('project/accept-rule', args),
  rejectRules: (args) => node('project/reject-rules', args),
  previewRules: (args) => node('project/preview-rules', args),
  writeRules: (args) => node('project/write-rules', args),
  tasks,
  openTask: ({ taskId }) => cindy.observe.openTask({ taskId }),
  askAi,
  createWorktree: (args) => node('project/create-worktree', args),
  removeWorktree: (args) => node('project/remove-worktree', args),
  tunnelTools: () => tunnel('tunnel/tools'),
  tunnelList,
  // 确认弹窗打开前看清要公开的本地服务（回环地址和协议），弹窗里原样写出来，开始时再核对。
  tunnelProbe: async ({ dir, port }) => {
    await requireProject(dir);
    return tunnel('tunnel/probe', { port });
  },
  tunnelStart,
  // 停止不核对项目：项目刚从 Cindy 移除时也要能关掉它的隧道。
  tunnelStop: ({ dir }) => tunnel('tunnel/stop', { dir }, 20000).then(async (r) => { await tunnelList(); return r; }),
  tunnelInvite: ({ dir }) => tunnel('tunnel/invite', { dir }),
  openUrl: ({ url }) => tunnel('tunnel/open-url', { url }),
  // 端口登记在隧道进程里（和隧道设置同一个本机目录）；读登记随 tunnelList 一起交回。
  allocatePort: async (args) => {
    await requireProject(args.dir);
    return tunnel('ports/allocate', args);
  },
  releasePort: ({ dir, name }) => tunnel('ports/release', { dir, name }),
};

function codeError(code, message) {
  return Object.assign(new Error(message || code), { code });
}

channel.onmessage = async ({ data }) => {
  if (data?.type !== 'req' || !OPS[data.op]) return;
  const { reqId } = data;
  if (results.has(reqId)) return channel.postMessage(results.get(reqId));
  if (inFlight.has(reqId)) return;
  inFlight.add(reqId);
  let res;
  try {
    res = { type: 'res', reqId, ok: true, data: await OPS[data.op](data.args || {}) };
  } catch (err) {
    // 跨 contextBridge 抛出的错误会丢掉 code 属性，宿主把错误码同时放在 message 里。
    res = { type: 'res', reqId, ok: false, code: err.code || (/^[A-Z_]+$/.test(err.message) ? err.message : 'FAILED'), message: err.message };
  }
  inFlight.delete(reqId);
  results.set(reqId, res);
  if (results.size > 200) results.delete(results.keys().next().value);
  channel.postMessage(res);
};

// ---------- 侧栏分区：跨项目的待确认、出错、运行中、刚完成任务 ----------
// 两类人在看同一份快照：分区标题（侧栏显示这个入口时）和展开的分区页面（长轮询 board_sidebar_wait）。
// 都没有人看时不重算。
const SECTION_ID = 'sidebar-tasks';
const STATUS_ORDER = ['awaiting', 'error', 'running', 'done'];
const STYLES = ['a', 'b', 'c']; // a 计数胶囊、b 按状态分组、c 按项目分组；和 ghost.json 的 style 设置一致
const MAX_TASKS = 300;
const WAIT_MS = 25000;
// 分区标题：只列不为 0 的状态，全为 0 时显示 empty。宿主会在后面拼上插件名。
const TITLE_LABELS = {
  'zh-CN': { awaiting: '待处理', error: '出错', running: '运行中', done: '刚完成', empty: '任务', sep: ' ', due: '到期', tick: '可勾', nudge: '该催' },
  'zh-TW': { awaiting: '待處理', error: '出錯', running: '執行中', done: '剛完成', empty: '任務', sep: ' ', due: '到期', tick: '可勾', nudge: '該催' },
  en: { awaiting: 'need you', error: 'error', running: 'running', done: 'done', empty: 'Tasks', sep: ' ', due: 'due', tick: 'to tick', nudge: 'to chase' },
  ja: { awaiting: '要対応', error: 'エラー', running: '実行中', done: '完了', empty: 'タスク', sep: ' ', due: '期限', tick: '完了可', nudge: '催促' },
  ko: { awaiting: '확인 필요', error: '오류', running: '실행 중', done: '완료', empty: '작업', sep: ' ', due: '마감', tick: '체크 가능', nudge: '재촉' },
  es: { awaiting: 'pendientes', error: 'con error', running: 'en curso', done: 'listas', empty: 'Tareas', sep: ' ', due: 'vencen', tick: 'por marcar', nudge: 'por reclamar' },
  fr: { awaiting: 'à valider', error: 'en erreur', running: 'en cours', done: 'terminées', empty: 'Tâches', sep: ' ', due: 'à échéance', tick: 'à cocher', nudge: 'à relancer' },
  de: { awaiting: 'offen', error: 'Fehler', running: 'läuft', done: 'fertig', empty: 'Aufgaben', sep: ' ', due: 'fällig', tick: 'abhakbar', nudge: 'nachhaken' },
  'pt-BR': { awaiting: 'pendentes', error: 'com erro', running: 'em execução', done: 'concluídas', empty: 'Tarefas', sep: ' ', due: 'vencem', tick: 'a marcar', nudge: 'a cobrar' },
  'pt-PT': { awaiting: 'pendentes', error: 'com erro', running: 'em execução', done: 'concluídas', empty: 'Tarefas', sep: ' ', due: 'a vencer', tick: 'a marcar', nudge: 'a cobrar' },
};
let titleLabels = TITLE_LABELS.en;
let snapshot = null;
let version = 0;
const waiters = new Map(); // callId → 到点交卷的定时器
let sectionTimer = null;
let sectionRunning = false;
let sectionDirty = false; // 统计期间又来了事件，结束后再算一次

// 全量读取很贵：每个项目问宿主一次，再列一次最近的任务。所以上次读到的留在 board 里，平时只重读 stale 标出的部分：
// - 任务事件只重读那个项目（或独立对话）；伙伴推送只重读伙伴。宿主每 5 秒的心跳、任何任务有动静都会推送伙伴变化，
//   而且每次都带新的 seq，分不出有没有真变化。
// - 没有事件的状态变化（自动化、协同、看过「刚完成」）靠每 10 秒一次的批量状态查询发现。
// - 新任务、改名等靠 30 秒一次的全量兜底。
const FULL_MS = 30000;
const FULL_MIN_MS = 15000; // 丢过事件时补的全量，和上一次至少隔这么久
const SWEEP_MS = 10000;
const SWEEP_IDS = 100; // 宿主一次最多接受 200 个
const COMPANION_MS = 2000;
const freshStale = () => ({ full: false, force: false, dirs: new Set(), unknown: new Map(), dialogues: false, companions: false, sweep: false, todos: false, style: false });
let stale = freshStale();
let board = null; // { style, projects, lists, skipped, taskDir, dialogues, dialogueStatus, companions, tickable }；读取失败时为 null
let fullAt = 0;
let companionsAt = 0;
const swept = new Map(); // 任务 ID → 批量查到、和任务列表不同的状态；已为它重读过一次，列表里的状态变了才清掉
const strays = new Set(); // 查过、既不在已登记项目也不在对话列表里的任务（工作目录是 worktree、已隐藏等）

function pickTitleLabels(locale) {
  const value = String(locale || '');
  if (TITLE_LABELS[value]) return TITLE_LABELS[value];
  if (/^zh-(Hant|TW|HK|MO)/.test(value)) return TITLE_LABELS['zh-TW'];
  const base = value.split('-')[0];
  const key = Object.keys(TITLE_LABELS).find((k) => k.split('-')[0] === base);
  return TITLE_LABELS[key] || TITLE_LABELS.en;
}

// 有已过期或今天到期的待办时，最前面加「N 到期」；有任务做完待勾的待办时加「M 可勾」。
function sectionTitle(counts, dueCounts, tickableCount = 0, due = null) {
  const n = (dueCounts?.overdue || 0) + (dueCounts?.today || 0);
  const parts = STATUS_ORDER.filter((s) => counts[s] > 0).map((s) => `${counts[s]}${titleLabels.sep}${titleLabels[s]}`);
  if (due?.nudge) parts.unshift(`${due.nudge.count}${titleLabels.sep}${titleLabels.nudge}`);
  if (tickableCount > 0) parts.unshift(`${tickableCount}${titleLabels.sep}${titleLabels.tick}`);
  if (n) parts.unshift(`${n}${titleLabels.sep}${titleLabels.due}`);
  return parts.length ? parts.join(' · ') : titleLabels.empty;
}

const hasTitleConsumer = () => cindy.ui?.hasConsumers?.(SECTION_ID) === true;

function publishTitle() {
  if (!snapshot || snapshot.error) return;
  cindy.ui?.updateContribution?.(SECTION_ID, () => ({ title: sectionTitle(snapshot.counts, snapshot.due?.counts, snapshot.tickable?.length || 0, snapshot.due) }))?.catch(() => {});
}

// 样式存在插件 /kv 的 style 键（Cindy 统一设置登记的同名字段），缺省 b。
async function readStyle() {
  try {
    const { style } = await (await fetch('/kv')).json();
    return STYLES.includes(style) ? style : 'b';
  } catch {
    return 'b';
  }
}

async function collectTickableForSidebar(tasksByDir, projectLabels) {
  const linksMap = await readTodoLinks().catch(() => ({}));
  const dirs = Object.keys(linksMap).filter((dir) => Object.keys(linksMap[dir] || {}).length > 0 && tasksByDir.has(dir));
  if (!dirs.length) return [];
  const rows = [];
  for (const dir of dirs) {
    const refs = await node('project/references', { dir }).catch(() => null);
    if (!refs) continue;
    rows.push({ project: { id: dir, label: projectLabels.get(dir) || baseName(dir) }, todos: refs.todos, tasks: tasksByDir.get(dir) });
  }
  return computeTickable(rows, linksMap).slice(0, 20).map(({ project, todo, task }) => ({
    project,
    line: todo.line,
    text: todo.text,
    title: todo.title || todo.text,
    ...(todo.short ? { short: todo.short } : {}),
    task,
  }));
}

const errorCode = (err) => err.code || (/^[A-Z_]+$/.test(err.message) ? err.message : 'FAILED');
const dirKey = (dir) => {
  const key = trimDir(String(dir)).replace(/\\/g, '/');
  return /^[a-z]:/i.test(key) ? key.toLowerCase() : key;
};
const projectAt = (dir) => (dir ? board.projects.find((p) => dirKey(p.id) === dirKey(dir))?.id : undefined);

async function collectSnapshot() {
  const job = stale;
  stale = freshStale();
  const due = { counts: dueState.counts, items: dueState.items, ...(dueState.nudge ? { nudge: dueState.nudge } : {}) };
  const age = Date.now() - fullAt;
  try {
    if (typeof cindy.observe?.projectTasks !== 'function') throw codeError('OBSERVE_UNSUPPORTED');
    if (!board || job.force || age >= FULL_MS || (job.full && age >= FULL_MIN_MS)) await readAll(job);
    else {
      if (job.full) stale.full = true; // 还没到间隔：留给之后的巡检
      await readStale(job);
    }
  } catch (err) {
    board = null;
    return { style: await readStyle(), counts: { awaiting: 0, error: 0, running: 0, done: 0 }, tasks: [], skipped: [], error: errorCode(err), due, tickable: [] };
  }
  return { ...boardTasks(), due, tickable: board.tickable };
}

async function readAll(job) {
  const at = Date.now();
  const next = { style: await readStyle(), projects: await listProjects(), lists: new Map(), skipped: new Set(), taskDir: new Map(), dialogues: board?.dialogues || [], dialogueStatus: new Map(), companions: [], tickable: [] };
  for (const { id } of next.projects) await readProject(next, id);
  board = next;
  board.companions = await companionItems();
  await readDialogues();
  board.dialogueStatus = await sessionStatuses(board.dialogues.map((x) => x.id));
  for (const id of job.unknown.keys()) if (!isKnown(id)) strays.add(id);
  board.tickable = await collectTickableForSidebar(board.lists, new Map(board.projects.map((p) => [p.id, p.label])));
  fullAt = at;
}

async function readStale(job) {
  if (job.style) board.style = await readStyle();
  if (job.unknown.size) {
    // 先按工作目录认项目；认不出可能是刚加进 Cindy 的项目，再不行就从最近的任务里找。
    if ([...job.unknown.values()].some((dir) => dir && !projectAt(dir))) board.projects = await listProjects();
    const recent = await readDialogues();
    const dirOf = new Map(recent.map((x) => [x.id, x.workingDir]));
    for (const [id, workdir] of job.unknown) {
      const dir = projectAt(workdir) || projectAt(dirOf.get(id));
      if (dir) job.dirs.add(dir);
      else if (!isKnown(id)) strays.add(id);
    }
  } else if (job.dialogues) await readDialogues();
  if (job.sweep) await sweep(job.dirs);
  else if (job.dialogues || job.unknown.size) board.dialogueStatus = await sessionStatuses(board.dialogues.map((x) => x.id));
  for (const dir of job.dirs) await readProject(board, dir);
  if (job.companions) {
    if (Date.now() - companionsAt >= COMPANION_MS) board.companions = await companionItems();
    else stale.companions = sectionDirty = true;
  }
  if (job.dirs.size || job.todos) board.tickable = await collectTickableForSidebar(board.lists, new Map(board.projects.map((p) => [p.id, p.label])));
}

const isKnown = (id) => board.taskDir.has(id) || board.dialogues.some((x) => x.id === id);

async function readProject(target, dir) {
  try {
    const list = await tasks({ dir });
    const before = new Map((board?.lists.get(dir) || []).map((t) => [t.id, t.status]));
    target.lists.set(dir, list);
    target.skipped.delete(dir);
    for (const t of list) {
      target.taskDir.set(t.id, dir);
      if (t.status !== before.get(t.id)) swept.delete(t.id);
    }
  } catch (err) {
    // 目录被删的项目跳过，不影响其它项目。
    if (!/TARGET_UNAVAILABLE/.test(err.message)) throw err;
    target.lists.delete(dir);
    target.skipped.add(dir);
  }
}

// 批量查状态。任务只拿来发现变化，再重读它的项目：两个接口对自动化任务的「未读」口径不同，直接混用会来回跳。
async function sweep(dirs) {
  const candidates = [...board.lists].flatMap(([dir, list]) => list.filter((t) => !t.archived).map((t) => ({ dir, t })))
    .sort((a, b) => STATUS_ORDER.includes(b.t.status) - STATUS_ORDER.includes(a.t.status) || b.t.lastActivityAt - a.t.lastActivityAt);
  const talks = board.dialogues.map((x) => x.id).slice(0, 200 - SWEEP_IDS);
  const status = await sessionStatuses([...talks, ...candidates.slice(0, SWEEP_IDS).map(({ t }) => t.id)]);
  if (!status.size) return;
  board.dialogueStatus = new Map([...board.dialogueStatus, ...status]);
  for (const { dir, t } of candidates) {
    const now = status.get(t.id);
    if (!now || now === t.status || now === swept.get(t.id)) continue;
    dirs.add(dir);
    swept.set(t.id, now);
  }
}

// 底稿 → 页面和标题用的任务列表
function boardTasks() {
  const counts = { awaiting: 0, error: 0, running: 0, done: 0 };
  const all = [];
  const skipped = [];
  for (const { id, label } of board.projects) {
    if (board.skipped.has(id)) skipped.push({ project: { id, label }, code: 'TARGET_UNAVAILABLE' });
    for (const t of board.lists.get(id) || []) {
      if (!t.archived && t.status in counts) all.push({ id: t.id, title: t.title, status: t.status, project: { id, label }, lastActivityAt: t.lastActivityAt });
    }
  }
  all.push(...board.companions);
  for (const x of board.dialogues) {
    const status = board.dialogueStatus.get(x.id);
    if (STATUS_ORDER.includes(status)) all.push({ kind: 'dialogue', id: x.id, title: x.title, status, project: { id: '@dialogues', label: '' }, lastActivityAt: x.lastActivityAt });
  }
  for (const item of all) counts[item.status] += 1;
  all.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return { style: board.style, counts, tasks: all.slice(0, MAX_TASKS), skipped };
}

const toMs = (value) => (typeof value === 'number' ? value : Date.parse(value) || 0);

// 侧栏「对话」分组里的独立对话。history 工具组只调 list_sessions（任务元数据，不含消息内容），
// 再用 observe.sessionStatus 取侧栏状态。每条只留 ID、标题、状态和最近活动时间；不存盘、不外发，也不进给 AI 的工具结果
// （侧栏快照只给页面）。读不到就当没有。
const DIALOGUE_DAYS = 7;
const HISTORY_TOOLS = new Set(['list_sessions']); // 只允许这一个 history 工具
async function historyCall(tool, args) {
  if (!HISTORY_TOOLS.has(tool)) throw codeError('NOT_ALLOWED');
  const res = await cindy.host.call('cindy_helper', tool, args);
  if (res?.isError) throw codeError('HOST_TOOL_FAILED');
  return JSON.parse(res?.content?.[0]?.text || '{}');
}

// 更新底稿里的独立对话，返回读到的最近任务（只用来给不认识的任务找项目）。读不到时沿用上次的。
async function readDialogues() {
  if (typeof cindy.host?.call !== 'function' || typeof cindy.observe?.sessionStatus !== 'function') return [];
  try {
    const from = new Date(Date.now() - DIALOGUE_DAYS * 86400000).toISOString();
    const { sessions = [] } = await historyCall('list_sessions', { device: 'local', time_field: 'activity', from, limit: 200 });
    // 立刻只留需要的字段，其余（模型等）不往下传；目录只留给不认识的任务找项目，不进快照。
    board.dialogues = sessions
      .filter((x) => x && x.workspaceKind === 'dialogue' && !x.companion && !x.hiddenAt && x.status !== 'archived' && x.status !== 'deleted' && typeof x.id === 'string')
      .map((x) => ({ id: x.id, title: String(x.title || ''), lastActivityAt: toMs(x.lastActivityAt || x.updatedAt) }));
    return sessions.filter((x) => x && x.workspaceKind === 'project').map((x) => ({ id: x.id, workingDir: x.workingDir }));
  } catch {
    return [];
  }
}

async function sessionStatuses(ids) {
  if (!ids.length || typeof cindy.observe?.sessionStatus !== 'function') return new Map();
  try {
    const { sessions = [] } = await cindy.observe.sessionStatus({ sessionIds: ids });
    return new Map(sessions.map((x) => [x.id, x.status]));
  } catch {
    return new Map();
  }
}

// 伙伴：cindy.companions 的状态和侧边栏同源；有未读回复算「刚完成」。离线、空闲的不列。读不到就当没有。
// 只用名字和状态，不读伙伴的回复和对话。
async function companionItems() {
  companionsAt = Date.now();
  if (typeof cindy.companions?.list !== 'function') return [];
  try {
    const { companions } = await cindy.companions.list();
    return (companions || []).flatMap((c) => {
      const status = c.status === 'unread' ? 'done' : c.status;
      if (!STATUS_ORDER.includes(status)) return [];
      return [{ kind: 'companion', id: c.id, title: c.name, status, project: { id: '@companions', label: '' }, lastActivityAt: toMs(c.activity?.lastActivityAt) || toMs(c.lastReplyAt) }];
    });
  } catch {
    return [];
  }
}

// 排队依次算：页面、定时器和事件共用一份底稿。
let refreshQueue = Promise.resolve();
function refreshSnapshot() {
  const run = refreshQueue.then(updateSnapshot);
  refreshQueue = run.catch(() => {});
  return run;
}

async function updateSnapshot() {
  const next = await collectSnapshot();
  if (next.error === 'HOST_NOT_READY') setTimeout(scheduleSection, 5000); // 启动时数据库可能还没好
  const same = snapshot && JSON.stringify({ ...snapshot, version: 0, generatedAt: 0 }) === JSON.stringify({ ...next, version: 0, generatedAt: 0 });
  if (!same) {
    version += 1;
    snapshot = { ...next, version, generatedAt: Date.now() };
    publishTitle();
    for (const callId of [...waiters.keys()]) finishWait(callId);
  }
}

// 记下任务事件影响的部分。没人看时也记，侧栏重新显示后一起补上。
function markTask({ name, data, dropped }) {
  if (dropped) stale.full = true;
  // 插件自己的 Node 进程启停不是任务事件；子任务用量不改变状态
  if (!name?.startsWith('did-') || name === 'did-subagent-usage') return;
  const id = data?.sessionId;
  if (!id) { stale.full = true; return; }
  if (!board) return; // 还没读过，下次就是全量
  const dir = board.taskDir.get(id) || projectAt(data.workdir);
  if (dir) stale.dirs.add(dir);
  else if (board.dialogues.some((x) => x.id === id)) stale.dialogues = true;
  // 不认识的任务只是被点开看：侧栏没列它，不用找
  else if (!strays.has(id) && name !== 'did-session-switched') stale.unknown.set(id, data.workdir || stale.unknown.get(id));
}

// part：除了已经记下的，还要重读的部分（stale 的键）。
function scheduleSection(part) {
  if (part) stale[part] = true;
  if (sectionTimer) return;
  if (sectionRunning) {
    sectionDirty = true;
    return;
  }
  if (!hasTitleConsumer() && waiters.size === 0) return;
  // 下一次至少隔 1 秒：一批任务同时结束只算一次。
  sectionTimer = setTimeout(async () => {
    sectionTimer = null;
    sectionRunning = true;
    await refreshSnapshot().catch(() => {});
    sectionRunning = false;
    if (sectionDirty) {
      sectionDirty = false;
      scheduleSection();
    }
  }, 1000);
}

// ---------- 任务右键「提取知识到项目看板」：往那条任务里发一条消息，请它的 AI 用 propose_knowledge 提交候选 ----------
// 插件不读任务的对话内容，也不自己判断项目；由那条任务的 AI 按自己的工作目录在 list_projects 里找项目。
let uiLocale = 'en';
let localeKnown;
const localeReady = new Promise((resolve) => { localeKnown = resolve; }); // 启动时读到界面语言（或读失败）后完成
function pickFrom(table, locale) {
  const value = String(locale || '');
  if (table[value]) return table[value];
  if (/^zh-(Hant|TW|HK|MO)/.test(value)) return table['zh-TW'];
  const base = value.split('-')[0];
  const key = Object.keys(table).find((k) => k.split('-')[0] === base);
  return table[key] || table.en;
}

// 菜单项标题不能写进 locales，按界面语言发布；菜单没打开时宿主不会执行。
const EXTRACT_TITLES = {
  'zh-CN': '提取知识到项目看板（会在这条任务里让 AI 整理）',
  'zh-TW': '提取知識到專案看板（會在這個任務裡讓 AI 整理）',
  en: 'Extract knowledge to Project Board (asks the AI in this task)',
  ja: 'ナレッジをプロジェクトボードに抽出（このタスクの AI が整理します）',
  ko: '프로젝트 보드로 지식 추출(이 작업의 AI가 정리)',
  es: 'Extraer conocimiento a Project Board (lo hace la IA de esta sesión)',
  fr: 'Extraire les connaissances vers Project Board (par l\'IA de cette session)',
  de: 'Wissen in Project Board übernehmen (die KI dieser Sitzung fasst es zusammen)',
  'pt-BR': 'Extrair conhecimento para o Project Board (feito pela IA desta sessão)',
  'pt-PT': 'Extrair conhecimento para o Project Board (feito pela IA desta sessão)',
};

const EXTRACT_PROMPTS = {
  'zh-CN': '请回顾这条任务里的对话和你做过的改动，找出值得长期保留的项目知识，每条调用项目看板插件（ghost_id: project-board）的 propose_knowledge 工具提交为候选，project 传 list_projects 返回的、包含你当前工作目录的那个项目（找不到就不提交，直接告诉我）。只提交三类：跨需求稳定的业务术语（term）、跨需求有效的架构或系统知识（architecture）、已被代码或测试证实的旧知识修正（correction）。先对照项目 .cindy/project-knowledge/ 里已有的内容，每条都要核对当前的代码、配置或测试，并在 evidence 写明依据；不要写一次性的实现细节、推测、密钥或个人信息。最多 5 条，没有值得保留的就不提交，直接告诉我。不要直接改 .cindy/project-knowledge/，候选由我在项目看板里确认后才写入。',
  'zh-TW': '請回顧這個任務裡的對話和你做過的變更，找出值得長期保留的專案知識，每條呼叫專案看板外掛（ghost_id: project-board）的 propose_knowledge 工具提交為候選，project 傳 list_projects 回傳的、包含你目前工作目錄的那個專案（找不到就不提交，直接告訴我）。只提交三類：跨需求穩定的業務術語（term）、跨需求有效的架構或系統知識（architecture）、已被程式碼或測試證實的舊知識修正（correction）。先對照專案 .cindy/project-knowledge/ 裡已有的內容，每條都要核對目前的程式碼、設定或測試，並在 evidence 寫明依據；不要寫一次性的實作細節、推測、金鑰或個人資訊。最多 5 條，沒有值得保留的就不提交，直接告訴我。不要直接改 .cindy/project-knowledge/，候選由我在專案看板裡確認後才寫入。',
  en: 'Look back over the conversation in this task and the changes you made, and find project knowledge worth keeping. Submit each piece as a candidate with the propose_knowledge tool of the Project Board plugin (ghost_id: project-board), passing the project from list_projects that contains your current working directory (if there is none, submit nothing and tell me) as project. Submit only three kinds: stable business terms (term), lasting architecture or system knowledge (architecture), and fixes to existing knowledge that code or tests prove is out of date (correction). First compare with what is already in the project\'s .cindy/project-knowledge/, check each piece against the current code, config or tests, and state the proof in evidence; leave out one-off implementation details, guesses, secrets and personal data. Submit at most 5. If nothing is worth keeping, submit nothing and tell me. Do not edit .cindy/project-knowledge/ directly; candidates are written only after I accept them on the Project Board.',
  ja: 'このタスクでの会話と行った変更を振り返り、長く残す価値のあるプロジェクトのナレッジを見つけてください。1 件ごとにプロジェクトボードプラグイン（ghost_id: project-board）の propose_knowledge ツールで候補として提出し、project には list_projects が返すプロジェクトのうち、現在の作業ディレクトリを含むもの（見つからなければ提出せずにそう伝えてください） を渡してください。提出するのは次の 3 種類だけです：要件をまたいで安定した業務用語（term）、要件をまたいで有効なアーキテクチャやシステムの知識（architecture）、コードやテストで確認できた既存ナレッジの修正（correction）。まずプロジェクトの .cindy/project-knowledge/ の既存の内容と照らし合わせ、それぞれ現在のコード、設定、テストと照合して根拠を evidence に書いてください。一度きりの実装の詳細、推測、シークレット、個人情報は含めないでください。最大 5 件とし、残す価値のあるものがなければ提出せずにそう伝えてください。.cindy/project-knowledge/ を直接変更しないでください。候補はプロジェクトボードで私が確認してから保存されます。',
  ko: '이 작업의 대화와 직접 한 변경을 돌아보고 오래 남길 만한 프로젝트 지식을 찾아 주세요. 항목마다 프로젝트 보드 플러그인(ghost_id: project-board)의 propose_knowledge 도구로 후보를 제출하고, project에는 list_projects가 반환한 프로젝트 중 현재 작업 디렉터리를 포함하는 프로젝트(없으면 제출하지 말고 알려 주세요)을 전달하세요. 다음 세 종류만 제출하세요: 요구 사항을 넘어 안정적인 업무 용어(term), 요구 사항을 넘어 유효한 아키텍처나 시스템 지식(architecture), 코드나 테스트로 확인된 기존 지식의 수정(correction). 먼저 프로젝트의 .cindy/project-knowledge/에 있는 기존 내용과 비교하고, 각 항목을 현재 코드, 설정, 테스트와 대조해 근거를 evidence에 적으세요. 일회성 구현 세부 사항, 추측, 비밀 키, 개인 정보는 쓰지 마세요. 최대 5개까지이며, 남길 만한 것이 없으면 제출하지 말고 그렇게 알려 주세요. .cindy/project-knowledge/를 직접 수정하지 마세요. 후보는 제가 프로젝트 보드에서 확인한 뒤에 저장됩니다.',
  es: 'Repasa la conversación de esta sesión y los cambios que hiciste, y busca el conocimiento del proyecto que valga la pena conservar. Envía cada elemento como candidato con la herramienta propose_knowledge del plugin Project Board (ghost_id: project-board), pasando el proyecto de list_projects que contiene tu directorio de trabajo actual (si no hay ninguno, no envíes nada y dímelo) como project. Envía solo tres tipos: términos de negocio estables (term), conocimiento de arquitectura o del sistema duradero (architecture) y correcciones de conocimiento existente que el código o las pruebas demuestran desactualizado (correction). Primero compáralo con lo que ya hay en .cindy/project-knowledge/ del proyecto, comprueba cada uno con el código, la configuración o las pruebas actuales e indica la prueba en evidence; omite detalles de implementación puntuales, suposiciones, secretos y datos personales. Envía 5 como máximo. Si nada merece conservarse, no envíes nada y dímelo. No edites .cindy/project-knowledge/ directamente; los candidatos se escriben solo cuando los acepto en Project Board.',
  fr: 'Passez en revue la conversation de cette session et les modifications que vous avez faites, et repérez les connaissances du projet à conserver. Soumettez chacune comme candidat avec l\'outil propose_knowledge du plugin Project Board (ghost_id: project-board), en passant le projet renvoyé par list_projects qui contient votre répertoire de travail actuel (s\'il n\'y en a aucun, ne soumettez rien et dites-le-moi) comme project. Ne soumettez que trois types : termes métier stables (term), connaissances durables d\'architecture ou de système (architecture) et corrections de connaissances existantes dont le code ou les tests prouvent qu\'elles sont obsolètes (correction). Comparez d\'abord avec ce qui existe déjà dans .cindy/project-knowledge/ du projet, vérifiez chacune avec le code, la configuration ou les tests actuels et indiquez la preuve dans evidence ; laissez de côté les détails d\'implémentation ponctuels, les suppositions, les secrets et les données personnelles. Soumettez-en 5 au maximum. Si rien ne mérite d\'être conservé, ne soumettez rien et dites-le-moi. Ne modifiez pas directement .cindy/project-knowledge/ : les candidats ne sont écrits qu\'après ma validation dans Project Board.',
  de: 'Sieh dir das Gespräch in dieser Sitzung und deine Änderungen an und finde Projektwissen, das sich zu behalten lohnt. Reiche jeden Punkt als Vorschlag mit dem Tool propose_knowledge des Plugins Project Board (ghost_id: project-board) ein und übergib das Projekt aus list_projects, das dein aktuelles Arbeitsverzeichnis enthält (wenn es keines gibt, reiche nichts ein und sag mir das) als project. Reiche nur drei Arten ein: stabile Fachbegriffe (term), dauerhaftes Architektur- oder Systemwissen (architecture) und Korrekturen an bestehendem Wissen, das laut Code oder Tests veraltet ist (correction). Vergleiche zuerst mit dem Inhalt von .cindy/project-knowledge/ im Projekt, prüfe jeden Punkt am aktuellen Code, an der Konfiguration oder an Tests und nenne den Beleg in evidence; lass einmalige Implementierungsdetails, Vermutungen, Geheimnisse und persönliche Daten weg. Reiche höchstens 5 ein. Wenn sich nichts zu behalten lohnt, reiche nichts ein und sag mir das. Ändere .cindy/project-knowledge/ nicht direkt; Vorschläge werden erst geschrieben, wenn ich sie in Project Board übernehme.',
  'pt-BR': 'Revise a conversa desta sessão e as alterações que você fez, e encontre o conhecimento do projeto que vale a pena manter. Envie cada item como candidato com a ferramenta propose_knowledge do plugin Project Board (ghost_id: project-board), passando o projeto de list_projects que contém seu diretório de trabalho atual (se não houver, não envie nada e me avise) como project. Envie apenas três tipos: termos de negócio estáveis (term), conhecimento duradouro de arquitetura ou de sistema (architecture) e correções de conhecimento existente que o código ou os testes provam estar desatualizado (correction). Primeiro compare com o que já existe em .cindy/project-knowledge/ do projeto, confira cada um com o código, a configuração ou os testes atuais e indique a prova em evidence; deixe de fora detalhes pontuais de implementação, suposições, segredos e dados pessoais. Envie no máximo 5. Se nada valer a pena manter, não envie nada e me avise. Não edite .cindy/project-knowledge/ diretamente; os candidatos só são gravados depois que eu os aceitar no Project Board.',
  'pt-PT': 'Reveja a conversa desta sessão e as alterações que fez, e encontre o conhecimento do projeto que vale a pena manter. Submeta cada item como candidato com a ferramenta propose_knowledge do plugin Project Board (ghost_id: project-board), indicando o projeto de list_projects que contém o seu diretório de trabalho atual (se não houver, não submeta nada e diga-me) como project. Submeta apenas três tipos: termos de negócio estáveis (term), conhecimento duradouro de arquitetura ou de sistema (architecture) e correções de conhecimento existente que o código ou os testes provam estar desatualizado (correction). Primeiro compare com o que já existe em .cindy/project-knowledge/ do projeto, confirme cada um com o código, a configuração ou os testes atuais e indique a prova em evidence; deixe de fora detalhes pontuais de implementação, suposições, segredos e dados pessoais. Submeta no máximo 5. Se nada valer a pena manter, não submeta nada e diga-me. Não edite .cindy/project-knowledge/ diretamente; os candidatos só são escritos depois de eu os aceitar no Project Board.',
};

const WORKDIR_ID = 'workdir-board';

function publishEntryTitles() {
  const title = pickFrom(EXTRACT_TITLES, uiLocale);
  cindy.ui?.updateContribution?.('extract-knowledge', () => ({ title }))?.catch(() => {});
  const panelTitle = pickFrom(PANEL_TITLES, uiLocale);
  cindy.ui?.updateContribution?.('panel-header', () => ({ title: panelTitle }))?.catch(() => {});
  cindy.ui?.updateContribution?.(WORKDIR_ID, () => ({ title: panelTitle }))?.catch(() => {});
}

async function extractKnowledge(args) {
  const sessionId = args.cindy_ui?.sessionId; // 宿主填的、菜单所在的那条任务
  if (typeof sessionId !== 'string' || !sessionId) throw codeError('NO_TASK');
  if (typeof cindy.targets?.send !== 'function') throw codeError('HOST_TOO_OLD');
  const text = pickFrom(EXTRACT_PROMPTS, uiLocale);
  const receipt = await cindy.targets.send({ target: { kind: 'task', id: sessionId }, requestKey: `extract-${sessionId}-${Date.now()}`, text });
  return { sent: true, taskId: receipt.taskId, delivery: receipt.delivery };
}

// ---------- 输入框 @ 引用：列出当前任务所在项目的资料和未完成待办，选中后插入纯文本 ----------
// 当前任务的工作目录来自宿主注入的 session_context（声明了 sessionContext）；远程工作区不算本机目录。
const trimDir = (dir) => (dir.length > 1 ? dir.replace(/[\\/]+$/, '') : dir);
const within = (dir, root) => dir === root || dir.startsWith(`${root}/`) || dir.startsWith(`${root}\\`);

const INBOX_NAME = /^(收集箱|inbox)$/i;
const baseName = (dir) => dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
const isInbox = (p) => INBOX_NAME.test(String(p.label || '').trim()) || INBOX_NAME.test(baseName(p.id));

// 工作目录在项目里（含项目下的 .cindy-worktrees/…）就认这个项目，嵌套时取最近的一层；不在任何项目里时 project 为 null。
// 收集箱是名为「收集箱」或 Inbox 的已登记项目，本项目看板页「记一条」可以记到那里。
async function locate(args) {
  const ctx = args.session_context;
  const dir = ctx && ctx.workdir_is_local !== false && typeof ctx.workdir === 'string' && ctx.workdir ? trimDir(ctx.workdir) : null;
  const projects = await listProjects();
  const project = dir ? projects.filter((p) => within(dir, trimDir(p.id))).sort((a, b) => b.id.length - a.id.length)[0] : null;
  const inbox = projects.find(isInbox);
  const pick = (p) => (p ? { id: p.id, label: p.label } : null);
  return { project: pick(project), inbox: pick(inbox), workdir: dir };
}

// 插入的文字：资料写绝对路径（在 worktree 里也指向项目本身），待办写原文和出处，Agent 能直接读到。
const REF_LABELS = {
  'zh-CN': { todo: '待办（{file}）：{text}', doc: '项目资料', todos: '待办', notes: '收集的资料' },
  'zh-TW': { todo: '待辦（{file}）：{text}', doc: '專案資料', todos: '待辦', notes: '收集的資料' },
  en: { todo: 'To-do ({file}): {text}', doc: 'Project doc', todos: 'To-do', notes: 'Collected notes' },
  ja: { todo: 'ToDo（{file}）：{text}', doc: 'プロジェクト資料', todos: 'ToDo', notes: '集めたメモ' },
  ko: { todo: '할 일({file}): {text}', doc: '프로젝트 자료', todos: '할 일', notes: '모은 자료' },
  es: { todo: 'Pendiente ({file}): {text}', doc: 'Documento del proyecto', todos: 'Pendiente', notes: 'Notas recopiladas' },
  fr: { todo: 'Tâche ({file}) : {text}', doc: 'Document du projet', todos: 'Tâche', notes: 'Notes recueillies' },
  de: { todo: 'To-do ({file}): {text}', doc: 'Projektdokument', todos: 'To-do', notes: 'Gesammelte Notizen' },
  'pt-BR': { todo: 'Pendência ({file}): {text}', doc: 'Documento do projeto', todos: 'Pendência', notes: 'Notas coletadas' },
  'pt-PT': { todo: 'Tarefa pendente ({file}): {text}', doc: 'Documento do projeto', todos: 'Tarefa pendente', notes: 'Notas recolhidas' },
};
const MAX_REFS = 8; // 宿主每个提供者最多显示 8 项
const joinPath = (dir, rel) => (/^[A-Za-z]:\\/.test(dir) ? `${trimDir(dir)}\\${rel.replaceAll('/', '\\')}` : `${trimDir(dir)}/${rel}`);

async function completeReferences(args) {
  const query = String(args.query || '').trim().toLowerCase();
  const { project } = await locate(args);
  if (!project) return [];
  const L = pickFrom(REF_LABELS, uiLocale);
  const refs = await node('project/references', { dir: project.id });
  const has = (...texts) => !query || texts.some((t) => String(t || '').toLowerCase().includes(query));
  const quote = (p) => `\`${p}\``;
  const docs = refs.knowledge.filter((k) => has(k.name, k.title)).map((k, i) => ({
    id: `k${i}`,
    label: (k.title || k.name).slice(0, 200),
    description: `${L.doc} · ${k.name}`,
    insertText: quote(joinPath(project.id, `.cindy/project-knowledge/${k.name}`)),
  }));
  if (refs.notes && has(L.notes, 'notes.md')) {
    docs.push({ id: 'notes', label: L.notes, description: `${L.doc} · notes.md`, insertText: quote(joinPath(project.id, '.cindy/project-knowledge/notes.md')) });
  }
  const todoFile = joinPath(project.id, '.cindy/todos.md');
  const todos = refs.todos.filter((t) => has(t.text, t.group)).map((t) => ({
    id: `t${t.line}`,
    label: t.text.slice(0, 200),
    description: t.group ? `${L.todos} · ${t.group}` : L.todos,
    insertText: L.todo.replace('{file}', todoFile).replace('{text}', t.text),
  }));
  // 两类都留位置：各先放 4 项，哪类不够就让给另一类。
  const half = MAX_REFS / 2;
  const docCount = Math.min(docs.length, Math.max(half, MAX_REFS - todos.length));
  return [...docs.slice(0, docCount), ...todos.slice(0, MAX_REFS - docCount)];
}

// ---------- 聊天旁的「本项目看板」页：一次读齐本项目的待办、资料、端口、任务和当前分支 ----------
const PANEL_TASKS = 10;
const PANEL_TITLES = {
  'zh-CN': '本项目看板', 'zh-TW': '本專案看板', en: 'This Project', ja: 'このプロジェクト', ko: '이 프로젝트',
  es: 'Este proyecto', fr: 'Ce projet', de: 'Dieses Projekt', 'pt-BR': 'Este projeto', 'pt-PT': 'Este projeto',
};

async function panelSnapshot(args) {
  const { project, inbox, workdir } = await locate(args);
  if (!project) return { project: null, inbox, worktree: false, branch: null };
  const dir = project.id;
  // 逐个请求：单插件的在途 Node 请求有上限。
  const board = await node('project/panel', { dir });
  const { branch } = await node('project/branch', { dir, workdir });
  const ports = await tunnelList().then((state) => state.ports[dir] || []).catch(() => []);
  let taskList = [];
  let tasksError = null;
  try {
    taskList = (await tasks({ dir }))
      .filter((t) => !t.archived && t.status !== 'idle')
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, PANEL_TASKS)
      .map(({ id, title, status, lastActivityAt }) => ({ id, title, status, lastActivityAt }));
  } catch (err) {
    tasksError = err.code || (/^[A-Z_]+$/.test(err.message) ? err.message : 'FAILED');
  }
  const L = pickFrom(REF_LABELS, uiLocale);
  const todoFile = joinPath(dir, '.cindy/todos.md');
  return {
    project,
    inbox,
    worktree: workdir !== trimDir(dir),
    branch,
    ...board,
    // 「发到输入框」写进去的文字，和 @ 引用一样：待办带出处，资料写绝对路径。
    todos: board.todos.map((t) => ({ ...t, insertText: L.todo.replace('{file}', todoFile).replace('{text}', t.text) })),
    knowledge: board.knowledge.map((k) => ({ ...k, insertText: `\`${joinPath(dir, `.cindy/project-knowledge/${k.name}`)}\`` })),
    ports: ports.map(({ name, port }) => ({ name, port })),
    tasks: taskList,
    tasksError,
  };
}

// 勾选完成：行号和原文都对得上才改，对不上（刚被别处改过）报 CHANGED，页面重读。
async function panelToggleTodo({ project, line, text, done }) {
  await listProjects();
  const result = await node('project/update-todo', { dir: project, line, text, change: { done: done === true } });
  if (result.ok === false) throw codeError('CHANGED');
  if (done === true) await clearTodoLink(project, text);
  boardChanged();
  return { done: done === true, ...(result.nextRecurring ? { nextRecurring: result.nextRecurring } : {}) };
}

// ---------- 输入框工具栏「待办」按钮：点开是本项目看板页的紧凑模式（弹出层） ----------
// 标题按任务发布，带上任务所在项目的未完成待办条数。宿主只给任务 ID，所以按项目的任务列表反查任务属于哪个项目。
const QUICK_ID = 'composer-quick';
const QUICK_TITLES = {
  'zh-CN': { title: '待办', count: '待办 {n}', due: '{n} 到期' },
  'zh-TW': { title: '待辦', count: '待辦 {n}', due: '{n} 到期' },
  en: { title: 'To-dos', count: 'To-dos {n}', due: '{n} due' },
  ja: { title: 'ToDo', count: 'ToDo {n}', due: '期限 {n}' },
  ko: { title: '할 일', count: '할 일 {n}', due: '마감 {n}' },
  es: { title: 'Pendientes', count: 'Pendientes {n}', due: '{n} vencen' },
  fr: { title: 'Tâches', count: 'Tâches {n}', due: '{n} à échéance' },
  de: { title: 'To-dos', count: 'To-dos {n}', due: '{n} fällig' },
  'pt-BR': { title: 'Pendências', count: 'Pendências {n}', due: '{n} vencem' },
  'pt-PT': { title: 'Tarefas', count: 'Tarefas {n}', due: '{n} a vencer' },
};
let quickSessions = [];
let quickTimer = null;
let quickRunning = false;
let quickDirty = false;

// 宿主告诉插件哪些任务正显示着这个按钮（ping 回执和 ui-consumers 消息里的 {id, sessionId}）。
function setQuickConsumers(consumers) {
  if (!Array.isArray(consumers)) return;
  quickSessions = [...new Set(consumers.filter((c) => c?.id === QUICK_ID && typeof c.sessionId === 'string').map((c) => c.sessionId))];
  scheduleQuickTitles();
}

function scheduleQuickTitles() {
  if (quickRunning) { quickDirty = true; return; }
  if (quickTimer || !quickSessions.length) return;
  quickTimer = setTimeout(async () => {
    quickTimer = null;
    quickRunning = true;
    await publishQuickTitles().catch(() => {});
    quickRunning = false;
    if (quickDirty) { quickDirty = false; scheduleQuickTitles(); }
  }, 500);
}

async function publishQuickTitles() {
  const sessions = new Set(quickSessions);
  const counts = new Map();
  if (typeof cindy.observe?.projectTasks === 'function') {
    // 逐个项目读：单插件的在途 Node 请求有上限。
    for (const project of await listProjects()) {
      if (counts.size === sessions.size) break;
      const mine = (await tasks({ dir: project.id }).catch(() => [])).filter((t) => sessions.has(t.id));
      if (!mine.length) continue;
      const refs = await node('project/references', { dir: project.id }).catch(() => ({ todos: [] }));
      const today = localDay();
      const due = refs.todos.filter((t) => typeof t.due === 'string' && t.due <= today).length;
      for (const t of mine) counts.set(t.id, { n: refs.todos.length, due });
    }
  }
  const T = pickFrom(QUICK_TITLES, uiLocale);
  for (const sessionId of sessions) {
    const { n = 0, due = 0 } = counts.get(sessionId) || {};
    const title = n > 0 ? (due ? `${T.count.replace('{n}', n)} · ${T.due.replace('{n}', due)}` : T.count.replace('{n}', n)) : T.title;
    cindy.ui?.updateContribution?.(QUICK_ID, () => ({ title }), { sessionId })?.catch(() => {});
  }
}

// 看板内容变了：通知完整看板与活跃的手机页刷新，工具栏按钮、到期和侧栏快照也重算。
function boardChanged() {
  const evt = { type: 'event', name: 'board-changed', dropped: 0 };
  channel.postMessage(evt);
  if (mobileActive) mobileChannel.postMessage(evt);
  scheduleQuickTitles();
  scheduleDue();
  scheduleSection('todos');
}

// 页面工具按 MCP 结果交卷：数据放 structuredContent，失败用 isError。
function sendResult(callId, data) {
  cindy.send({ type: 'tool-result', callId, ok: true, result: { content: [{ type: 'text', text: 'ok' }], structuredContent: data } });
}

function finishWait(callId) {
  clearTimeout(waiters.get(callId));
  waiters.delete(callId);
  sendResult(callId, snapshot);
}

// 页面调用的工具：结果只回页面，不进模型。分区收起时宿主取消在途调用，卷子作废；等待者最多 25 秒后自行交卷移除。
const PAGE_TOOLS = {
  // 页面打开、重试、切换样式后调用：总是现算，顺带读到刚写进 /kv 的样式。
  async board_sidebar_snapshot({ callId }) {
    stale.force = true;
    await refreshSnapshot();
    sendResult(callId, snapshot);
  },
  async board_sidebar_wait({ callId, args }) {
    if (!snapshot) await refreshSnapshot();
    if (args.version !== snapshot.version) return sendResult(callId, snapshot);
    // 到点再交卷，顺带读一次样式（可能在 Cindy 设置里改了）；任务的兜底刷新由巡检负责。
    waiters.set(callId, setTimeout(async () => {
      waiters.set(callId, null);
      stale.style = true;
      await refreshSnapshot().catch(() => {});
      if (waiters.has(callId)) finishWait(callId);
    }, WAIT_MS));
  },
  async board_sidebar_open_task({ callId, args }) {
    if (args.kind === 'companion') await cindy.companions.open({ companionId: args.taskId });
    else if (args.kind === 'dialogue') await cindy.observe.openSession({ sessionId: args.taskId });
    else await cindy.observe.openTask({ taskId: args.taskId });
    sendResult(callId, { opened: true });
  },
  async board_panel_snapshot({ callId, args }) {
    sendResult(callId, await panelSnapshot(args));
  },
  async board_panel_toggle_todo({ callId, args }) {
    sendResult(callId, await panelToggleTodo(args));
  },
  async board_panel_allocate_port({ callId, args }) {
    sendResult(callId, await TOOLS.allocate_port({ project: args.project, name: args.name }));
  },
  // 本项目看板页「记一条」：写进本项目或收集箱，复用 add_todo / add_note。
  async board_capture({ callId, args }) {
    const tool = args.kind === 'todo' ? 'add_todo' : args.kind === 'note' ? 'add_note' : null;
    if (!tool) throw codeError('INVALID_KIND');
    sendResult(callId, await TOOLS[tool]({ project: args.project, text: args.text }));
  },
  // 输入框 @ 引用：宿主只给 2 秒。
  async board_complete({ callId, args }) {
    sendResult(callId, { items: await completeReferences(args) });
  },
  async board_extract_knowledge({ callId, args }) {
    sendResult(callId, await extractKnowledge(args));
  },
};

async function runPageTool({ callId, tool, args }) {
  try {
    await PAGE_TOOLS[tool]({ callId, args: args || {} });
  } catch (err) {
    waiters.delete(callId);
    cindy.send({ type: 'tool-result', callId, ok: true, result: { isError: true, content: [{ type: 'text', text: err.code || err.message }] } });
  }
}

async function startSection() {
  const app = await cindy.request({ kind: 'app-context' }).catch(() => null);
  titleLabels = pickTitleLabels(app?.context?.locale);
  uiLocale = app?.context?.locale || 'en';
  localeKnown();
  const pong = await cindy.ping?.(); // 取回已有的入口需求（侧栏已显示时不会再发 ui-consumers）
  publishEntryTitles();
  setQuickConsumers(pong?.nativeUiConsumers);
  scheduleSection();
}

// ---------- 给 Agent 调用的工具（伙伴与任务经 ghost_call 读写待办、查今日、搜资料） ----------
const TOOL_ERRORS = {
  UNKNOWN_PROJECT: 'This project is not registered in Cindy. Call list_projects and use one of the returned ids.',
  ITEM_NOT_FOUND: 'The item was not found, or more than one item matches. Nothing was changed. Check the to-do list or notes before retrying.',
  INVALID_ITEM: 'Pass the item object returned by add_todo or add_note, or {kind:"todo", text}.',
  INVALID_TODO: 'Pass todo as {text} (and optional line) from list_todos, get_today or search_board.',
  NO_CHANGE: 'Pass at least one of title, due, priority, repeat, waiting_for, waiting_since or clear. The same field cannot be both set and cleared. Nothing was changed.',
  MARKS_IN_TITLE: 'title is the wording only. Pass the date, priority, repeat rule and who it waits for as due, priority, repeat and waiting_for instead. Nothing was changed.',
  INVALID_ARGS: 'Check the parameter format and retry.',
  PORT_TAKEN: 'That port is already reserved by another project. Nothing was changed. Omit port to get a free one.',
};

const CLEARABLE = ['due', 'priority', 'repeat', 'waiting'];

// 写入前重读项目列表：项目刚从 Cindy 移除时不能再写。
async function write(method, project, params) {
  await listProjects();
  const result = await node(method, { dir: project, ...params });
  if (result.ok === false) throw codeError('ITEM_NOT_FOUND');
  boardChanged();
  return result;
}

const SEARCH_BYTES = 40 * 1024; // 给 AI 的一次结果别太大，会被它的客户端截掉

const TOOLS = {
  async list_projects() {
    const list = [];
    // 逐个读：单插件的在途 Node 请求有上限，项目再多也不会超。
    for (const { id, label } of await listProjects()) {
      list.push({ id, name: label, intro: (await node('project/brief', { dir: id })).intro });
    }
    return { projects: list };
  },
  async list_todos({ project, status = 'open', include_subtodos = true, limit = 50, offset = 0 }) {
    await listProjects();
    await requireProject(project);
    const res = await node('project/todos', { dir: project, status, includeSubtodos: include_subtodos !== false, limit, offset });
    const linksMap = await readTodoLinks().catch(() => ({}));
    const dirLinks = linksMap[project];
    let byId = null;
    if (dirLinks && Object.keys(dirLinks).length) {
      const list = await taskList(project);
      byId = new Map(list.filter((t) => !t.archived).map((t) => [t.id, t]));
    }
    const todos = res.todos.map((t) => {
      const hit = !t.done && byId ? findTodoLinkEntry(dirLinks, t) : null;
      const task = hit ? byId.get(hit.entry.taskId) : null;
      return task ? { ...t, linkedTask: { id: task.id, title: task.title, status: task.status } } : t;
    });
    return {
      project, total: res.total, truncated: res.truncated, nextOffset: res.nextOffset,
      ...(res.truncated ? { note: `Not everything is here: ${todos.length} of ${res.total} returned. Call again with offset ${res.nextOffset} for the rest before saying the list is complete.` } : {}),
      todos,
    };
  },
  async get_today({ include_tomorrow = true, days }) {
    if (days !== undefined && !(Number.isInteger(days) && days >= 2 && days <= 30)) throw codeError('INVALID_ARGS', 'days must be an integer from 2 to 30');
    const data = await todayData();
    const today = data.today;
    const tomorrow = nextDay(today);
    const maxDay = days ? dayAfter(today, days) : tomorrow;
    const dueAll = [];
    for (const r of data.rows) {
      for (const t of r.todos || []) {
        if (typeof t.due !== 'string' || t.due > maxDay) continue;
        const when = t.due < today ? 'overdue' : t.due === today ? 'today' : t.due === tomorrow ? 'tomorrow' : 'upcoming';
        if (when === 'tomorrow' && include_tomorrow === false) continue;
        dueAll.push({
          project: { id: r.project.id, name: r.project.label },
          line: t.line, text: t.text, title: t.title || t.text,
          due: t.due, priority: t.priority || null, repeat: t.repeat || null, when, ...(t.waiting ? { waiting: t.waiting } : {}),
        });
      }
    }
    dueAll.sort((a, b) => a.due.localeCompare(b.due) || (PRIORITY_RANK[a.priority] ?? 3) - (PRIORITY_RANK[b.priority] ?? 3));
    const tickAll = (data.tickable || []).map((x) => ({
      project: { id: x.project.id, name: x.project.label },
      line: x.todo.line, text: x.todo.text, title: x.todo.title || x.todo.text,
      task: x.task,
    }));
    const allTasks = data.rows.flatMap((r) => (r.tasks || []).map((t) => ({
      id: t.id, title: t.title, status: t.status, lastActivityAt: t.lastActivityAt,
      project: { id: r.project.id, name: r.project.label },
    }))).sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
    const attentionAll = allTasks.filter((t) => t.status === 'awaiting' || t.status === 'error');
    const runningAll = allTasks.filter((t) => t.status === 'running');
    const doneAll = allTasks.filter((t) => t.status === 'done');
    const nudgeAll = data.nudge.map(({ project, todo, days }) => ({ project: { id: project.id, name: project.label }, line: todo.line, text: todo.text, title: todo.title || todo.text, waiting: todo.waiting, days }));
    const unread = data.rows.filter((r) => !r.todos || r.hidden).map((r) => r.project.label);
    const cut = [[dueAll, 50], [nudgeAll, 30], [tickAll, 30], [attentionAll, 20], [runningAll, 20], [doneAll, 20]].some(([list, max]) => list.length > max);
    return {
      today,
      truncated: cut || unread.length > 0,
      ...(cut ? { note: 'Some lists are cut short; counts has the full numbers. Use list_todos on a project to read the rest.' } : {}),
      ...(unread.length ? { unread_projects: unread } : {}),
      counts: {
        overdue: dueAll.filter((t) => t.when === 'overdue').length,
        today: dueAll.filter((t) => t.when === 'today').length,
        tomorrow: dueAll.filter((t) => t.when === 'tomorrow').length,
        ...(days ? { upcoming: dueAll.filter((t) => t.when === 'upcoming').length } : {}),
        tickable: tickAll.length,
        waiting_long: nudgeAll.length,
        attention: attentionAll.length,
        running: runningAll.length,
        done: doneAll.length,
      },
      due: dueAll.slice(0, 50),
      tickable: tickAll.slice(0, 30),
      waiting_long: nudgeAll.slice(0, 30),
      tasks: {
        attention: attentionAll.slice(0, 20),
        running: runningAll.slice(0, 20),
        done: doneAll.slice(0, 20),
      },
    };
  },
  async search_board({ query, project, kinds, limit = 30, include_archived = false }) {
    if (typeof query !== 'string' || !query.trim() || query.length > 200) throw codeError('INVALID_ARGS', 'query must be 1-10 words, at most 200 characters');
    const allowedKinds = new Set(['todo', 'note', 'doc']);
    let kindSet = null;
    if (kinds !== undefined) {
      if (!Array.isArray(kinds) || !kinds.length || kinds.some((k) => !allowedKinds.has(k))) throw codeError('INVALID_ARGS', 'kinds must be a non-empty array of todo, note or doc');
      kindSet = new Set(kinds);
    }
    const max = Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 30;
    const all = await listProjects();
    let targets;
    if (project !== undefined && project !== null && project !== '') {
      await requireProject(project);
      targets = all.filter((p) => p.id === project);
    } else {
      const layout = await readLayout().catch(() => ({ archived: {} }));
      targets = all.filter((p) => include_archived === true || !layout.archived[p.id]);
    }
    const results = [];
    let total = 0;
    let bytes = 0;
    let truncated = false;
    for (const p of targets) {
      const { hits, more } = await node('project/search', { dir: p.id, query, ...(kindSet ? { kinds: [...kindSet] } : {}) });
      if (!hits.length) continue;
      if (more) truncated = true;
      const take = [];
      for (const { short, snippet, ...hit } of hits) {
        const item = hit.kind === 'todo' ? hit : { ...hit, snippet };
        bytes += new TextEncoder().encode(JSON.stringify(item)).length;
        if (total + take.length >= max || (total + take.length && bytes > SEARCH_BYTES)) { truncated = true; break; }
        take.push(item);
      }
      if (!take.length) break;
      total += take.length;
      results.push({ project: { id: p.id, name: p.label }, hits: take });
    }
    return { query: query.trim(), total, truncated, ...(truncated ? { note: 'There are more matches than returned. Add keywords, or limit project or kinds.' } : {}), results };
  },
  async complete_todo({ project, todo, done = true }) {
    if (!todo || typeof todo !== 'object' || typeof todo.text !== 'string' || !todo.text.trim()) throw codeError('INVALID_TODO');
    if (todo.line !== undefined && !Number.isInteger(todo.line)) throw codeError('INVALID_TODO');
    if (typeof done !== 'boolean') throw codeError('INVALID_ARGS', 'done must be a boolean');
    const res = await write('project/update-todo', project, { line: todo.line, text: todo.text, change: { done }, matchTitle: true });
    if (done) await clearTodoLink(project, res.item?.text || todo.text);
    const item = res.item ? { line: res.item.line, text: res.item.text, title: res.item.title, done: res.item.done, doneDate: res.item.doneDate, repeat: res.item.repeat } : null;
    return { project, item, ...(res.nextRecurring ? { nextRecurring: res.nextRecurring } : {}) };
  },
  async update_todo({ project, todo, title, due, priority, repeat, waiting_for, waiting_since, clear = [] }) {
    if (!todo || typeof todo !== 'object' || typeof todo.text !== 'string' || !todo.text.trim()) throw codeError('INVALID_TODO');
    if (todo.line !== undefined && !Number.isInteger(todo.line)) throw codeError('INVALID_TODO');
    if (!Array.isArray(clear) || clear.some((k) => !CLEARABLE.includes(k))) throw codeError('INVALID_ARGS', 'clear may only contain due, priority, repeat and waiting');
    const change = Object.fromEntries(Object.entries({ title, due, priority, repeat, waiting_for, waiting_since }).filter(([, v]) => v !== undefined));
    if (clear.some((k) => k in change) || (clear.includes('waiting') && ('waiting_for' in change || 'waiting_since' in change)) || !(Object.keys(change).length + clear.length)) throw codeError('NO_CHANGE');
    // 空值不当成「去掉」：要去掉必须写在 clear 里，免得 AI 顺手填空把日期抹了。
    if (Object.values(change).some((v) => typeof v !== 'string' || !v.trim())) throw codeError('INVALID_ARGS', 'title, due, priority, repeat, waiting_for and waiting_since must be non-empty strings; use clear to remove one');
    if (title !== undefined && stripTodoMarks(title) !== title.replace(/\s+/g, ' ').trim()) throw codeError('MARKS_IN_TITLE');
    if (waiting_since !== undefined && waiting_for === undefined) throw codeError('INVALID_ARGS', 'waiting_since needs waiting_for');
    if (waiting_for !== undefined) change.waiting = await waitArg({ who: waiting_for, since: waiting_since });
    delete change.waiting_for;
    delete change.waiting_since;
    for (const key of clear) change[key] = null;
    const res = await write('project/update-todo', project, { line: todo.line, text: todo.text, change, matchTitle: true, preferOpen: true });
    await syncTodoLink(project, change, res, todo.text);
    const brief = ({ title: t, due: d, priority: p, repeat: r, waiting: w }) => ({ title: t, due: d, priority: p, repeat: r, ...(res.item.waiting || res.before.waiting ? { waiting: w ?? null } : {}) });
    return { project, before: brief(res.before), after: brief(res.item), item: { kind: 'todo', line: res.item.line, text: res.item.text } };
  },
  async add_todo({ project, text, due, priority, repeat, waiting_for }) {
    const params = { text };
    if (due !== undefined) params.due = due;
    if (priority !== undefined) params.priority = priority;
    if (repeat !== undefined) params.repeat = repeat;
    if (waiting_for !== undefined) params.waiting = await waitArg({ who: waiting_for });
    const { item } = await write('project/add-todo', project, params);
    return { project, item: { kind: 'todo', ...item } };
  },
  async add_note({ project, text }) {
    const { id } = await write('project/add-note', project, { text });
    return { project, item: { kind: 'note', id } };
  },
  async remove_item({ project, item }) {
    if (item?.kind === 'todo') await write('project/update-todo', project, { line: item.line, text: item.text, change: { remove: true } });
    else if (item?.kind === 'note') await write('project/remove-note', project, { id: item.id });
    else throw codeError('INVALID_ITEM');
    return { project, removed: true };
  },
  // 宿主没有「创建项目」的事件，插件没法在建项目时分端口；由 AI 在需要固定端口时主动来申请。
  async allocate_port({ project, name, port }) {
    await listProjects();
    await requireProject(project);
    const result = await tunnel('ports/allocate', { dir: project, name, port });
    if (!result.existing) channel.postMessage({ type: 'event', name: 'board-changed', dropped: 0 });
    return { project, name: result.name, port: result.port, existing: result.existing, listening: result.listening, ports: result.ports };
  },
  async propose_knowledge({ project, kind, file, text, replaces, evidence }) {
    const { id } = await write('project/propose-knowledge', project, { kind, file, text, replaces, evidence });
    return { project, id };
  },
  // 只存成草稿；用户在看板里逐条定完、看过预览后才写进项目。
  async propose_rules({ project, target, items, questions }) {
    const { accepted, waiting, rejected } = await write('project/propose-rules', project, { target, items, questions });
    return { project, target, accepted, rejected, waiting_for_user: waiting, note: 'No project file has changed. The user confirms, edits or dismisses each entry on the project board. Do not create or edit the target file, AGENTS.md or CLAUDE.md yourself.' };
  },
  // 只写进建议区，待办不动；用户在看板里确认后才改。
  async suggest_todos({ project, suggestions }) {
    const all = await listProjects();
    await requireProject(project);
    if (!Array.isArray(suggestions)) throw codeError('INVALID_ARGS', 'suggestions must be an array');
    const target = (id) => all.find((p) => p.id === id);
    const list = suggestions.map((x) => (x?.action === 'move' ? { ...x, to: target(x.to) && { id: x.to, label: target(x.to).label } } : x));
    const { accepted, waiting, rejected } = await write('project/suggest-todos', project, { suggestions: list });
    return { project, accepted, rejected, waiting_for_user: waiting, note: 'Nothing in the to-do list has changed. The user reviews these on the project board and decides.' };
  },
};

async function runTool({ callId, tool, args }) {
  if (PAGE_TOOLS[tool]) return runPageTool({ callId, tool, args });
  try {
    cindy.send({ type: 'tool-result', callId, ok: true, result: await TOOLS[tool](args || {}) });
  } catch (err) {
    const known = TOOL_ERRORS[err.code];
    cindy.send({ type: 'tool-result', callId, ok: false, errorCode: known ? err.code : 'TOOL_FAILED', message: known || err.message });
  }
}

// 任务事件（只有元数据，不含内容）转给主视图，主视图据此及时刷新。
// 思考开始/结束太频繁、切换任务只是用户换了个任务看，都不改变状态，不转。
cindy.onHostMessage((msg) => {
  if (msg?.type === 'tool-call') return runTool(msg);
  if (msg?.type === 'host-context-changed' && msg.context?.locale) {
    titleLabels = pickTitleLabels(msg.context.locale);
    uiLocale = msg.context.locale;
    publishEntryTitles();
    scheduleQuickTitles();
    if (lastRecState) void syncRecommendations(lastRecState).catch(() => {});
    return publishTitle();
  }
  if (msg?.type === 'ui-consumers') {
    publishTitle();
    publishEntryTitles();
    setQuickConsumers(msg.consumers);
    return scheduleSection();
  }
  // 伙伴可能有变化（心跳也带新的 seq）：只重读伙伴，结果没变就不动标题和页面
  if (msg?.type === 'companions-changed') {
    if (msg.seq === companionSeq) return;
    companionSeq = msg.seq;
    return scheduleSection('companions');
  }
  if (msg?.type !== 'event' || msg.name?.startsWith('did-thinking-')) return;
  // 隧道连上、断开，或隧道进程停了（插件停用、崩溃）：只让主视图重读隧道状态，不当成任务事件。
  if (msg.name === 'node-notification' && msg.method === 'tunnel/changed') {
    return channel.postMessage({ type: 'event', name: 'tunnel-changed' });
  }
  if (msg.name === 'node-status' && msg.entry === TUNNEL_ENTRY) {
    if (msg.state === 'stopped' || msg.state === 'crashed') {
      keepTunnels({ tunnels: [] });
      channel.postMessage({ type: 'event', name: 'tunnel-changed' });
    }
    return;
  }
  if (msg.name === 'did-turn-end') { scheduleQuickTitles(); scheduleDue(); } // AI 可能直接改了 todos.md
  markTask(msg); // 切换任务不用刷新看板，但看过「刚完成」的任务后侧栏分区要变
  scheduleSection();
  if (msg.name === 'did-session-switched') return;
  const evt = { type: 'event', name: msg.name, dropped: msg.dropped || 0 };
  channel.postMessage(evt);
  if (mobileActive) mobileChannel.postMessage(evt);
});

// ---------- 截止日期提醒：所有未归档项目里已过期、今天、明天到期的待办 ----------
// 侧栏分区标题和展开的分区、输入框工具栏的「待办」按钮、主视图「今天」页都用这一份。
// 后台每 10 分钟、看板里改了待办、AI 一轮结束、过了零点时各重算一次。不弹窗、不出声。
const DUE_REFRESH_MS = 10 * 60 * 1000;
const DUE_LIST_MAX = 20;
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
let dueState = { today: '', counts: { overdue: 0, today: 0, tomorrow: 0 }, items: [], byProject: {} };
let dueTimer = null;
let dueRunning = false;
let dueDirty = false;

const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function nextDay(day) {
  const [y, m, d] = day.split('-').map(Number);
  return localDay(new Date(y, m - 1, d + 1));
}

/** rows：[{ project:{id,label}, todos:[{line,text,title,due,priority}] }]。「到期」= 已过期 + 今天；明天的只列出来，不进数字。 */
function dueSummary(rows, today) {
  const tomorrow = nextDay(today);
  const items = [];
  const byProject = {};
  for (const { project, todos } of rows) {
    for (const t of todos || []) {
      if (typeof t.due !== 'string' || t.due > tomorrow) continue;
      const when = t.due < today ? 'overdue' : t.due === today ? 'today' : 'tomorrow';
      if (when !== 'tomorrow') byProject[project.id] = (byProject[project.id] || 0) + 1;
      items.push({ project, line: t.line, text: t.text, title: t.title || t.text, due: t.due, priority: t.priority || null, repeat: t.repeat || null, when, ...(t.short ? { short: t.short } : {}) });
    }
  }
  items.sort((a, b) => a.due.localeCompare(b.due) || (PRIORITY_RANK[a.priority] ?? 3) - (PRIORITY_RANK[b.priority] ?? 3));
  const counts = { overdue: 0, today: 0, tomorrow: 0 };
  for (const t of items) counts[t.when] += 1;
  return { today, counts, items: items.slice(0, DUE_LIST_MAX), byProject };
}

// ---------- 在等别人：等满 7 天提醒去催；点了「催过了」，过 7 天还没结果再提醒 ----------
// 「催过了」只记在这台电脑上，和「保留」同一张表（todoAge.kept），键是 ⏸ 加标题的哈希。
const NUDGE_DAYS = 7;
const nudgeKey = (title) => textHash(`⏸${title}`);

/** 该去催的待办，等得最久的在前。rows 同 dueSummary，kept 是 todoAge.kept。 */
function nudgeList(rows, kept, today) {
  const now = dayNumber(today);
  return rows.flatMap(({ project, todos }) => (todos || []).filter((t) => t.waiting && !t.done).map((todo) => ({ project, todo, days: now - dayNumber(todo.waiting.since) })))
    .filter(({ project, todo, days }) => days >= NUDGE_DAYS && now - (kept[project.id]?.[nudgeKey(todo.title)] ?? -Infinity) >= NUDGE_DAYS)
    .sort((a, b) => b.days - a.days);
}

async function nudgedTodo({ dir, title }) {
  await requireProject(dir);
  if (typeof title !== 'string' || !title.trim()) throw codeError('INVALID_ITEMS');
  await changeAge((age) => { (age.kept[dir] ||= {})[nudgeKey(title)] = dayNumber(localDay()); });
  return { nudged: true };
}

// ---------- 首页动态推荐（recommendations）：按看板实时状态分层聚焦，清空即传 [] 撤下 ----------
// 第一梯队（紧急/可收尾）：过期或今天到期待办、关联任务已停下的可勾待办；
// 第二梯队（仅第一梯队清空时推送）：收集箱待分拣条目、待确认项目知识候选；
// 绝不放具体待办正文、文件路径或笔记内容，全部交由点进任务后的 AI 调现有工具现查。
// 收集箱英文文案刻意避开 "inbox"（宿主按正则将 inbox 归入 email 类，会与邮件插件争名额）。
const REC_LOCALES = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de', 'pt-BR', 'pt-PT'];
const REC_COPY = {
  en: {
    dueBoth: 'Handle {o} overdue and {t} due-today to-dos',
    dueOver: 'Handle {o} overdue project to-dos',
    dueToday: 'Handle {t} project to-dos due today',
    duePrompt: 'Call get_today from the Project Board plugin to list all overdue and due-today to-dos across unarchived projects, sort them by urgency and priority, and suggest a concrete action order. Wait for my confirmation before starting work or calling complete_todo; do not edit files before I confirm.',
    tickLabel: 'Review {n} finished task to-dos ready to tick',
    tickPrompt: 'Call get_today from the Project Board plugin to inspect tickable to-dos whose linked tasks have finished. Summarize each item and its finished task for me to review, then call complete_todo only for the ones I confirm.',
    triageLabel: 'Sort {n} unsorted board items into projects',
    triagePrompt: 'Call list_projects from the Project Board plugin to find the capture/unsorted board project and active projects, then call list_todos and search_board to read the unsorted to-dos and notes. Suggest which project each item belongs to and wait for my confirmation before moving items with add_todo/add_note and remove_item.',
    knowledgeLabel: 'Review {n} pending project knowledge candidates',
    knowledgePrompt: 'There are {n} pending knowledge candidates across {p} project(s) on the Project Board. Call list_projects to check the active projects, remind me to review, edit, accept or dismiss these candidates in Project Board -> Docs (knowledge candidates), and ask if I want to propose any additional lasting project knowledge with propose_knowledge. Do not edit .cindy/project-knowledge/ directly.',
  },
  'zh-CN': {
    dueBoth: '处理 {o} 条过期、{t} 条今天到期的待办',
    dueOver: '处理 {o} 条已过期的项目待办',
    dueToday: '处理今天到期的 {t} 条项目待办',
    duePrompt: '请先调用项目看板插件的 get_today 查看所有未归档项目中已过期和今天到期的待办，按截止时间与优先级整理成行动清单并给出处理建议。等我确认后再推进执行或调用 complete_todo 勾选，未确认前不要修改文件。',
    tickLabel: '核对 {n} 条已完工待办并勾选',
    tickPrompt: '请先调用项目看板插件的 get_today 查看关联任务已结束的可勾待办（tickable），逐条汇总待办与对应任务的完成情况请我核对，只在我确认后再调用 complete_todo 勾掉。',
    triageLabel: '整理收集箱里的 {n} 条待分拣内容',
    triagePrompt: '请先调用项目看板插件的 list_projects 找到收集箱和各活跃项目，再用 list_todos 和 search_board 读出收集箱里未分拣的待办与收集资料，结合各项目简介给出归属建议清单；等我确认后再用 add_todo / add_note 与 remove_item 移动，未确认前不要改动文件。',
    knowledgeLabel: '回顾 {n} 条待确认的项目知识候选',
    knowledgePrompt: '当前项目看板的 {p} 个项目共有 {n} 条待确认的知识候选。请先调用 list_projects 核对活跃项目，提醒我到「项目看板 → 资料库」逐条确认、修改或忽略这些候选，并询问是否需要针对近期改动补充新的 propose_knowledge 知识候选；不要直接修改 .cindy/project-knowledge/。',
  },
  'zh-TW': {
    dueBoth: '處理 {o} 條逾期、{t} 條今天到期的待辦',
    dueOver: '處理 {o} 條已逾期的專案待辦',
    dueToday: '處理今天到期的 {t} 條專案待辦',
    duePrompt: '請先呼叫專案看板外掛的 get_today 查看所有未歸檔專案中已逾期和今天到期的待辦，依截止時間與優先度整理成行動清單並提供建議。等我確認後再推進或呼叫 complete_todo 勾選，未確認前不要修改檔案。',
    tickLabel: '核對 {n} 條已完工待辦並勾選',
    tickPrompt: '請先呼叫專案看板外掛的 get_today 查看關聯任務已結束的可勾待辦（tickable），逐條摘要待辦與對應任務狀態請我核對，確認後再呼叫 complete_todo 勾選。',
    triageLabel: '整理收集箱裡的 {n} 條待分揀內容',
    triagePrompt: '請先呼叫專案看板外掛的 list_projects 找到收集箱與各活躍專案，再用 list_todos 與 search_board 讀出未分揀的待辦和資料，結合各專案簡介提出歸屬建議清單；等我確認後再以 add_todo / add_note 與 remove_item 移動。',
    knowledgeLabel: '回顧 {n} 條待確認的專案知識候選',
    knowledgePrompt: '目前專案看板共有 {p} 個專案、{n} 條待確認的知識候選。請先呼叫 list_projects 核對活躍專案，提醒我到「專案看板 → 資料庫」逐條確認、修改或忽略，並詢問是否需要用 propose_knowledge 補充新候選；不要直接修改 .cindy/project-knowledge/。',
  },
  ja: {
    dueBoth: '期限切れ {o} 件・今日期限 {t} 件の ToDo を整理',
    dueOver: '期限切れのプロジェクト ToDo {o} 件を整理',
    dueToday: '今日期限のプロジェクト ToDo {t} 件を整理',
    duePrompt: 'プロジェクトボードの get_today を呼び出し、アーカイブ以外のプロジェクトで期限切れ・今日期限の ToDo を一覧化し、優先順位と対応案を提案してください。確認前にファイルを変更したり complete_todo を呼ばないでください。',
    tickLabel: '完了済みタスクに紐づく ToDo {n} 件を確認',
    tickPrompt: 'プロジェクトボードの get_today で tickable 一覧を確認し、完了したタスクに紐づく未完了 ToDo を一覧で提示してください。私が確認した項目だけ complete_todo で完了にしてください。',
    triageLabel: '未分類ボードの {n} 件をプロジェクトへ振り分け',
    triagePrompt: 'プロジェクトボードの list_projects、list_todos、search_board を使って未分類の ToDo とメモを読み取り、各プロジェクト概要に合わせて振り分け案を作成してください。確認後に add_todo / add_note と remove_item で移動してください。',
    knowledgeLabel: '確認待ちのナレッジ候補 {n} 件を見直す',
    knowledgePrompt: 'プロジェクトボードの {p} 件のプロジェクトに、確認待ちのナレッジ候補が合計 {n} 件あります。list_projects でアクティブなプロジェクトを確認し、プロジェクトボードの資料欄で承認・修正・却下するよう案内してください。.cindy/project-knowledge/ を直接編集しないでください。',
  },
  ko: {
    dueBoth: '기한 지난 {o}개·오늘 마감 {t}개 할 일 정리',
    dueOver: '기한 지난 프로젝트 할 일 {o}개 정리',
    dueToday: '오늘 마감 프로젝트 할 일 {t}개 정리',
    duePrompt: '프로젝트 보드의 get_today를 호출해 보관되지 않은 프로젝트의 마감 지남·오늘 마감 할 일을 정리하고 우선순위와 실행 순서를 제안해 주세요. 확인 전에는 파일을 수정하거나 complete_todo를 호출하지 마세요.',
    tickLabel: '완료된 작업의 할 일 {n}개 확인 및 체크',
    tickPrompt: '프로젝트 보드의 get_today에서 tickable 항목을 조회해 연결된 작업이 끝난 할 일을 요약해 주세요. 제가 확인한 항목만 complete_todo로 완료 처리하세요.',
    triageLabel: '미분류 보드 항목 {n}개 프로젝트별 정리',
    triagePrompt: '프로젝트 보드의 list_projects, list_todos, search_board로 미분류 할 일과 메모를 읽고 각 프로젝트 소개에 맞춰 이동 제안을 만들어 주세요. 확인 후에만 add_todo / add_note와 remove_item으로 옮기세요.',
    knowledgeLabel: '승인 대기 프로젝트 지식 후보 {n}개 검토',
    knowledgePrompt: '프로젝트 보드의 {p}개 프로젝트에 승인 대기 중인 지식 후보가 {n}개 있습니다. list_projects로 활성 프로젝트를 확인하고, 프로젝트 보드 자료 영역에서 검토·승인하도록 안내해 주세요. .cindy/project-knowledge/를 직접 수정하지 마세요.',
  },
  es: {
    dueBoth: 'Atender {o} pendientes vencidos y {t} de hoy',
    dueOver: 'Atender {o} pendientes vencidos del proyecto',
    dueToday: 'Atender {t} pendientes que vencen hoy',
    duePrompt: 'Llama a get_today de Project Board para listar los pendientes vencidos y de hoy en proyectos activos, ordénalos por prioridad y sugiere el orden de trabajo. No modifiques archivos ni llames a complete_todo antes de mi confirmación.',
    tickLabel: 'Revisar {n} pendientes de tareas ya terminadas',
    tickPrompt: 'Llama a get_today de Project Board para revisar los pendientes marcables (tickable) cuyas tareas ya finalizaron. Resúmelos para mi confirmación y llama a complete_todo solo en los que apruebe.',
    triageLabel: 'Clasificar {n} elementos sin asignar del tablero',
    triagePrompt: 'Llama a list_projects, list_todos y search_board de Project Board para leer los pendientes y notas sin clasificar y sugerir a qué proyecto mover cada uno. Espera mi confirmación antes de usar add_todo/add_note y remove_item.',
    knowledgeLabel: 'Revisar {n} candidatos de conocimiento pendientes',
    knowledgePrompt: 'Hay {n} candidatos de conocimiento pendientes en {p} proyecto(s) de Project Board. Llama a list_projects para comprobar los proyectos activos y recuérdame revisarlos y aprobarlos en Project Board -> Documentos. No edites .cindy/project-knowledge/ directamente.',
  },
  fr: {
    dueBoth: 'Traiter {o} tâches en retard et {t} pour aujourd’hui',
    dueOver: 'Traiter {o} tâches de projet en retard',
    dueToday: 'Traiter {t} tâches de projet dues aujourd’hui',
    duePrompt: 'Appelez get_today de Project Board pour lister les tâches en retard et dues aujourd’hui sur les projets actifs, puis proposez un ordre de priorité. Ne modifiez aucun fichier et n’appelez pas complete_todo avant ma confirmation.',
    tickLabel: 'Vérifier {n} tâches prêtes à être cochées',
    tickPrompt: 'Appelez get_today de Project Board pour examiner les tâches cochables (tickable) dont la session liée est terminée. Présentez-les pour validation puis appelez complete_todo uniquement pour celles que je confirme.',
    triageLabel: 'Trier {n} éléments non classés du tableau',
    triagePrompt: 'Appelez list_projects, list_todos et search_board de Project Board pour lire les tâches et notes non classées et proposer le projet cible pour chacune. Attendez ma confirmation avant d’utiliser add_todo/add_note et remove_item.',
    knowledgeLabel: 'Examiner {n} propositions de connaissances en attente',
    knowledgePrompt: 'Il y a {n} propositions de connaissances en attente dans {p} projet(s) sur Project Board. Appelez list_projects pour vérifier les projets actifs et rappelez-moi de les valider dans Project Board -> Docs. Ne modifiez pas directement .cindy/project-knowledge/.',
  },
  de: {
    dueBoth: '{o} überfällige und {t} heute fällige To-dos prüfen',
    dueOver: '{o} überfällige Projekt-To-dos prüfen',
    dueToday: '{t} heute fällige Projekt-To-dos prüfen',
    duePrompt: 'Rufe get_today von Project Board auf, um überfällige und heute fällige To-dos aller aktiven Projekte nach Priorität zu ordnen und einen Plan vorzuschlagen. Ändere vor meiner Bestätigung keine Dateien und rufe complete_todo nicht auf.',
    tickLabel: '{n} erledigungsbereite To-dos prüfen und abhaken',
    tickPrompt: 'Rufe get_today von Project Board auf, um abhakbare To-dos (tickable) abgeschlossener Aufgaben anzuzeigen. Fasse sie zur Prüfung zusammen und rufe complete_todo nur nach meiner Bestätigung auf.',
    triageLabel: '{n} unsortierte Board-Einträge Projekten zuordnen',
    triagePrompt: 'Rufe list_projects, list_todos und search_board von Project Board auf, um unsortierte To-dos und Notizen zu lesen und passende Zielprojekte vorzuschlagen. Verschiebe sie erst nach meiner Bestätigung mit add_todo/add_note und remove_item.',
    knowledgeLabel: '{n} offene Projektwissen-Vorschläge prüfen',
    knowledgePrompt: 'In {p} Projekt(en) warten {n} Wissensvorschläge im Project Board auf Bestätigung. Rufe list_projects auf und erinnere mich daran, sie in Project Board -> Doku zu prüfen. Bearbeite .cindy/project-knowledge/ nicht direkt.',
  },
  'pt-BR': {
    dueBoth: 'Resolver {o} pendências atrasadas e {t} de hoje',
    dueOver: 'Resolver {o} pendências atrasadas do projeto',
    dueToday: 'Resolver {t} pendências que vencem hoje',
    duePrompt: 'Chame get_today do Project Board para listar pendências atrasadas e de hoje em projetos ativos, ordenando por urgência e prioridade. Aguarde minha confirmação antes de alterar arquivos ou chamar complete_todo.',
    tickLabel: 'Revisar {n} pendências de tarefas concluídas',
    tickPrompt: 'Chame get_today do Project Board para ver pendências marcáveis (tickable) cujas tarefas já terminaram. Resuma para minha conferência e chame complete_todo apenas para as que eu confirmar.',
    triageLabel: 'Organizar {n} itens sem projeto no quadro',
    triagePrompt: 'Chame list_projects, list_todos e search_board do Project Board para ler pendências e notas ainda sem destino e sugerir o projeto de cada item. Aguarde minha confirmação antes de mover com add_todo/add_note e remove_item.',
    knowledgeLabel: 'Revisar {n} candidatos de conhecimento pendentes',
    knowledgePrompt: 'Há {n} candidatos de conhecimento pendentes em {p} projeto(s) no Project Board. Chame list_projects para conferir os projetos ativos e lembre-me de revisar e aprovar em Project Board -> Docs. Não edite .cindy/project-knowledge/ diretamente.',
  },
  'pt-PT': {
    dueBoth: 'Tratar {o} tarefas em atraso e {t} de hoje',
    dueOver: 'Tratar {o} tarefas em atraso do projeto',
    dueToday: 'Tratar {t} tarefas que terminam hoje',
    duePrompt: 'Chame get_today do Project Board para listar tarefas em atraso e de hoje nos projetos ativos, ordenando por urgência e prioridade. Aguarde a minha confirmação antes de alterar ficheiros ou chamar complete_todo.',
    tickLabel: 'Rever {n} tarefas prontas a concluir',
    tickPrompt: 'Chame get_today do Project Board para ver tarefas marcáveis (tickable) cujas sessões já terminaram. Resuma para a minha confirmação e chame complete_todo apenas nas que eu aprovar.',
    triageLabel: 'Organizar {n} itens por classificar no quadro',
    triagePrompt: 'Chame list_projects, list_todos e search_board do Project Board para ler tarefas e notas por classificar e sugerir o projeto adequado para cada uma. Aguarde a minha confirmação antes de mover com add_todo/add_note e remove_item.',
    knowledgeLabel: 'Rever {n} candidatos de conhecimento pendentes',
    knowledgePrompt: 'Existem {n} candidatos de conhecimento pendentes em {p} projeto(s) no Project Board. Chame list_projects para verificar os projetos ativos e lembre-me de os rever em Project Board -> Docs. Não edite .cindy/project-knowledge/ diretamente.',
  },
};

const fillVars = (text, vars) => String(text).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
const clampText = (text, max) => String(text || '').trim().slice(0, max);

function makeRecItem(id, labelKey, promptKey, vars, locale) {
  const locales = {};
  for (const code of REC_LOCALES) {
    const dict = REC_COPY[code];
    locales[code] = {
      label: clampText(fillVars(dict[labelKey], vars), 120),
      prompt: clampText(fillVars(dict[promptKey], vars), 8000),
    };
  }
  const active = pickFrom(locales, locale);
  return { id, label: active.label, prompt: active.prompt, locales };
}

/** 按看板实时汇总生成首页动态推荐（分层聚焦：紧急/可勾优先，清空后再推整理/知识候选，全空返 [] 撤下）。 */
function buildRecommendations(state, locale = uiLocale) {
  const overdue = Math.max(0, Number(state?.overdue) || 0);
  const today = Math.max(0, Number(state?.today) || 0);
  const tickable = Math.max(0, Number(state?.tickable) || 0);
  const inbox = Math.max(0, Number(state?.inbox) || 0);
  const candidates = Math.max(0, Number(state?.candidates) || 0);
  const candidateProjects = Math.max(candidates > 0 ? 1 : 0, Number(state?.candidateProjects) || 0);

  const urgent = [];
  if (overdue > 0 || today > 0) {
    const labelKey = overdue > 0 && today > 0 ? 'dueBoth' : overdue > 0 ? 'dueOver' : 'dueToday';
    urgent.push(makeRecItem('due-todos', labelKey, 'duePrompt', { o: overdue, t: today }, locale));
  }
  if (tickable > 0) {
    urgent.push(makeRecItem('tickable-todos', 'tickLabel', 'tickPrompt', { n: tickable }, locale));
  }
  if (urgent.length) return urgent;

  const secondary = [];
  if (inbox > 0) {
    secondary.push(makeRecItem('triage-capture', 'triageLabel', 'triagePrompt', { n: inbox }, locale));
  }
  if (candidates > 0) {
    secondary.push(makeRecItem('review-knowledge', 'knowledgeLabel', 'knowledgePrompt', { n: candidates, p: candidateProjects }, locale));
  }
  return secondary;
}

let lastRecState = null;
let lastRecPayload = null;

async function syncRecommendations(state) {
  lastRecState = state;
  if (typeof cindy.recommendations !== 'function') return { ok: false, skipped: true };
  const items = buildRecommendations(state, uiLocale);
  const serialized = JSON.stringify(items);
  if (serialized === lastRecPayload) return { ok: true, unchanged: true };
  const res = await cindy.recommendations(items);
  if (res?.ok === true) lastRecPayload = serialized;
  return res;
}

async function countTickableForRecs(rows) {
  if (typeof cindy.observe?.projectTasks !== 'function') return 0;
  const linksMap = await readTodoLinks().catch(() => ({}));
  const linkedRows = [];
  for (const row of rows) {
    const bucket = linksMap[row.project.id];
    if (!bucket || !Object.keys(bucket).length) continue;
    const list = await taskList(row.project.id);
    linkedRows.push({ project: row.project, todos: row.todos, tasks: list });
  }
  return linkedRows.length ? computeTickable(linkedRows, linksMap).length : 0;
}

async function refreshDue() {
  const [all, layout] = await Promise.all([listProjects(), readLayout().catch(() => ({ archived: {} }))]);
  const rows = [];
  let inboxCount = 0;
  let candidateCount = 0;
  let candidateProjects = 0;
  // 逐个项目读：单插件的在途 Node 请求有上限。读不到的项目跳过。
  for (const p of all.filter((x) => !layout.archived[x.id])) {
    const refs = await node('project/references', { dir: p.id }).catch(() => null);
    if (!refs) continue;
    const todos = Array.isArray(refs.todos) ? refs.todos : [];
    const noteCount = Number.isInteger(refs.noteCount) ? refs.noteCount : (refs.notes ? 1 : 0);
    const candCount = Number.isInteger(refs.candidateCount) ? refs.candidateCount : 0;
    if (isInbox(p)) inboxCount += todos.length + noteCount;
    if (candCount > 0) {
      candidateCount += candCount;
      candidateProjects += 1;
    }
    rows.push({ project: { id: p.id, label: p.label }, todos });
  }
  const next = dueSummary(rows, localDay());
  await recordTodoAge(rows, new Set(all.map((p) => p.id)), next.today).catch(() => {});
  const nudge = nudgeList(rows, normalAge((await readKv().catch(() => ({}))).todoAge).kept, next.today);
  if (nudge.length) next.nudge = { count: nudge.length, items: nudge.slice(0, DUE_LIST_MAX).map(({ project, todo, days }) => ({ project, title: todo.short || todo.title, who: todo.waiting.who, days })) };
  const tickableCount = await countTickableForRecs(rows);
  await syncRecommendations({
    overdue: next.counts.overdue,
    today: next.counts.today,
    tickable: tickableCount,
    inbox: inboxCount,
    candidates: candidateCount,
    candidateProjects,
  }).catch(() => {});
  if (JSON.stringify(next) === JSON.stringify(dueState)) return;
  dueState = next;
  scheduleSection('todos');
  scheduleQuickTitles();
  channel.postMessage({ type: 'event', name: 'due-changed', dropped: 0 });
  if (mobileActive) mobileChannel.postMessage({ type: 'event', name: 'due-changed', dropped: 0 });
}

// 串行，一批改动只算一次。
function scheduleDue(delay = 1500) {
  if (dueRunning) { dueDirty = true; return; }
  if (dueTimer) return;
  dueTimer = setTimeout(async () => {
    dueTimer = null;
    dueRunning = true;
    await refreshDue().catch(() => {});
    dueRunning = false;
    if (dueDirty) { dueDirty = false; scheduleDue(); }
  }, delay);
}

// 过了零点「今天」「明天」都变了，重算一次（多等 5 秒，免得卡在零点前后）。
function scheduleMidnight() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
  background(setTimeout(() => { scheduleDue(0); purgeDeleted(); scheduleMidnight(); }, next - now));
}

// 删除的待办留底满 30 天清掉：启动后一次，每天过零点一次。
const purgeDeleted = () => node('deleted/purge', {}).catch(() => {});

// ---------- 清理旧待办：超过 30 天没动的，逐条由用户选保留、推迟或删除，从不自动处理 ----------
// 待办没有创建日期。依据有三种，取能确定的最早日期：git 里这一行上次改动、文件修改时间、看板自己的记录。
// 查 git 只在用户点开清理时做，不进任何定时刷新。
// 自己的记录存 /kv 的 todoAge 键，只有待办文字的短哈希和日期（从 1970-01-01 数的天数），不存正文：
// { day, seen: { [dir]: { [hash]: 天 } }, kept: { [dir]: { [hash]: 天 } } }。seen 是第一次见到这条文字，kept 是点了「保留」。
const STALE_DAYS = 30;
const AGE_MAX = 1000; // seen 最多记这么多条，约 18 KB
const KV_SAFE_BYTES = 60 * 1024; // 宿主 /kv 整体上限 64 KiB，留出余量，不挤掉关联等其他记录
let ageDay = ''; // 今天已经记过一遍了

const dayNumber = (day) => { const [y, m, d] = day.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / 86400000); };
const dayOfNumber = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const dayAfter = (day, n) => dayOfNumber(dayNumber(day) + n);
function textHash(text) {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, '0');
}

function normalAge(raw) {
  const table = (value) => {
    const out = {};
    for (const [dir, entries] of Object.entries(value && typeof value === 'object' ? value : {})) {
      const kept = Object.entries(entries && typeof entries === 'object' ? entries : {}).filter(([h, n]) => /^[0-9a-f]{8}$/.test(h) && Number.isInteger(n));
      if (kept.length) out[dir] = Object.fromEntries(kept);
    }
    return out;
  };
  return { day: typeof raw?.day === 'string' ? raw.day : '', seen: table(raw?.seen), kept: table(raw?.kept) };
}

/** 超出条数时留最早的：它们最快会用到。 */
function trimSeen(seen, max) {
  const flat = Object.entries(seen).flatMap(([dir, entries]) => Object.entries(entries).map(([h, n]) => [dir, h, n]));
  if (flat.length <= max) return seen;
  const out = {};
  for (const [dir, h, n] of flat.sort((a, b) => a[2] - b[2]).slice(0, max)) (out[dir] ||= {})[h] = n;
  return out;
}

function changeAge(change) {
  const run = layoutQueue.then(async () => {
    // 这里每天会自动写一次，读失败就放弃，不能拿空内容把其他设置盖掉。
    const current = await fetch('/kv');
    if (!current.ok) throw codeError('READ_FAILED', `HTTP ${current.status}`);
    const kv = await current.json();
    const age = normalAge(kv.todoAge);
    if (change(age) === false) return age;
    let body;
    for (const max of [AGE_MAX, 500, 250, 0]) {
      age.seen = trimSeen(age.seen, max);
      body = JSON.stringify({ ...kv, todoAge: age });
      if (new TextEncoder().encode(body).length <= KV_SAFE_BYTES) break;
    }
    const res = await fetch('/kv', { method: 'PUT', body });
    if (!res.ok) throw codeError('SAVE_FAILED', `HTTP ${res.status}`);
    return age;
  });
  layoutQueue = run.catch(() => {});
  return run;
}

/**
 * 记下每条未完成待办是哪天第一次见到的。每天只做一次，用到期扫描刚读到的 rows，不多读文件。
 * 没读到的项目（读取失败、已归档）保留原记录；已从 Cindy 移除的项目清掉。
 */
async function recordTodoAge(rows, dirs, today) {
  if (ageDay === today || !rows.length) return; // 一个项目都没读到时不动记录
  const now = dayNumber(today);
  await changeAge((age) => {
    if (age.day === today) return false;
    age.day = today;
    for (const dir of Object.keys(age.seen)) if (!dirs.has(dir)) delete age.seen[dir];
    for (const { project, todos } of rows) {
      const old = age.seen[project.id] || {};
      const next = {};
      for (const t of todos) { const h = textHash(t.text); next[h] = Math.min(old[h] ?? now, now); }
      if (todos.length) age.seen[project.id] = next;
      else delete age.seen[project.id];
    }
    for (const [dir, entries] of Object.entries(age.kept)) {
      for (const [h, n] of Object.entries(entries)) if (now - n > STALE_DAYS) delete entries[h];
      if (!dirs.has(dir) || !Object.keys(entries).length) delete age.kept[dir];
    }
  });
  ageDay = today;
}

/**
 * 一条待办多久没动。没有截止日期的看上次改动（子待办任何一条动过都算动过）；过期的从到期那天算；今天及以后到期的不算旧。
 * 返回 { days, since, from }；不该列出来时返回 null。刚点过「保留」或刚交给任务的，30 天内不列。
 */
function staleAge(todo, { seen = {}, kept = {}, linkedAt = 0, today }) {
  const now = dayNumber(today);
  let base = null;
  if (todo.due) {
    if (todo.due >= today) return null;
    base = { day: dayNumber(todo.due), from: 'due' };
  } else {
    for (const part of todo.parts) {
      let one = { day: dayNumber(localDay(new Date(part.at))), from: part.from };
      const mine = seen[textHash(part.text)];
      if (mine !== undefined && mine < one.day) one = { day: mine, from: 'seen' };
      if (part.done) {
        // 勾掉的子项有 ✅ 日期就按它算；只有文件时间时说明不了什么，不让它把整条算成刚动过。
        if (part.doneDate && dayNumber(part.doneDate) < one.day) one = { day: dayNumber(part.doneDate), from: 'done' };
        else if (one.from === 'file') continue;
      }
      if (!base || one.day > base.day) base = one;
    }
  }
  const hold = Math.max(kept[textHash(todo.title)] ?? 0, linkedAt ? dayNumber(localDay(new Date(linkedAt))) : 0);
  if (now - base.day <= STALE_DAYS || now - hold <= STALE_DAYS) return null;
  return { days: now - base.day, since: dayOfNumber(base.day), from: base.from };
}

async function staleTodos() {
  const [all, layout, kv] = await Promise.all([listProjects(), readLayout().catch(() => ({ archived: {} })), readKv().catch(() => ({}))]);
  const age = normalAge(kv.todoAge);
  const links = normalTodoLinks(kv.todoLinks);
  const today = localDay();
  const groups = [];
  // 逐个项目查：单插件的在途 Node 请求有上限。读不到的项目跳过。
  for (const p of all.filter((x) => !layout.archived[x.id])) {
    const res = await node('project/stale-todos', { dir: p.id }).catch(() => null);
    const items = [];
    for (const { parts, ...t } of res?.todos || []) {
      const linkedAt = findTodoLinkEntry(links[p.id], t)?.entry.createdAt || 0;
      const old = staleAge({ ...t, parts }, { seen: age.seen[p.id], kept: age.kept[p.id], linkedAt, today });
      if (old) items.push({ project: { id: p.id, label: p.label }, ...t, ...old });
    }
    if (items.length) groups.push(items.sort((a, b) => b.days - a.days));
  }
  return { today, items: groups.sort((a, b) => b[0].days - a[0].days).flat() };
}

/** 「保留」：待办文件不动，只在本机记下日期。按去掉标记的标题记，之后只改重要程度也还算保留过。 */
async function keepTodo({ dir, title }) {
  await requireProject(dir);
  if (typeof title !== 'string' || !title.trim()) throw codeError('INVALID_ITEMS');
  await changeAge((age) => { (age.kept[dir] ||= {})[textHash(title)] = dayNumber(localDay()); });
  return { kept: true };
}

// ---------- 「今天」页：所有未归档项目的未完成待办（判断到期和可以勾掉）和没归档的任务 ----------
async function todayData() {
  const [all, kv] = await Promise.all([listProjects(), readKv().catch(() => ({}))]);
  const layout = normalLayout(kv.layout);
  const linksMap = normalTodoLinks(kv.todoLinks);
  const rows = [];
  for (const p of all.filter((x) => !layout.archived[x.id])) {
    const [refs, list] = await Promise.all([node('project/references', { dir: p.id }).catch(() => null), taskList(p.id)]);
    rows.push({
      project: { id: p.id, label: p.label },
      todos: refs ? refs.todos : null,
      ...(refs?.hidden ? { hidden: refs.hidden } : {}),
      tasks: list.filter((t) => !t.archived).map(({ id, title, status, lastActivityAt }) => ({ id, title, status, lastActivityAt })),
    });
  }
  const tickable = computeTickable(rows, linksMap);
  if (Object.keys(linksMap).length) {
    pruneTodoLinksFromRows(rows, new Set(all.map((p) => p.id)));
  }
  const today = localDay();
  return { today, rows, tickable, nudge: nudgeList(rows, normalAge(kv.todoAge).kept, today) };
}

// ---------- 定时日报 / 周报：到点在后台现算，存进收集箱项目的 .cindy/reports/ ----------
// 设置存插件 /kv 的 reports 键（只在这台电脑上），默认都关。不开任务、不调 AI。
// 当天（这周）没有内容就不生成文件；同名文件已存在不覆盖；Cindy 没开错过了，下次启动只补最近错过的那一份。
const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const REPORT_KINDS = ['daily', 'weekly'];
const REPORT_CHECK_MS = 60 * 1000;
// 文件名的类型和标题、列表的说法；列表的说法和主视图「日报 / 周报」弹窗一致（main-view-i18n.js 的 report）。
const REPORT_LABELS = {
  'zh-CN': { dailyFile: '日报', weeklyFile: '周报', daily: '日报 {d}', weekly: '周报 {d}', doneTodos: '完成待办（{n}）：{list}', doneTasks: '完成任务（{n}）：{list}', commitsN: '提交（{n}）：{list}', sep: '；' },
  'zh-TW': { dailyFile: '日報', weeklyFile: '週報', daily: '日報 {d}', weekly: '週報 {d}', doneTodos: '完成待辦（{n}）：{list}', doneTasks: '完成任務（{n}）：{list}', commitsN: '提交（{n}）：{list}', sep: '；' },
  en: { dailyFile: 'daily-report', weeklyFile: 'weekly-report', daily: 'Daily report {d}', weekly: 'Weekly report {d}', doneTodos: 'Todos done ({n}): {list}', doneTasks: 'Tasks done ({n}): {list}', commitsN: 'Commits ({n}): {list}', sep: '; ' },
  ja: { dailyFile: '日報', weeklyFile: '週報', daily: '日報 {d}', weekly: '週報 {d}', doneTodos: '完了した ToDo（{n}）：{list}', doneTasks: '完了したタスク（{n}）：{list}', commitsN: 'コミット（{n}）：{list}', sep: '、' },
  ko: { dailyFile: '일간보고', weeklyFile: '주간보고', daily: '일간 보고 {d}', weekly: '주간 보고 {d}', doneTodos: '완료한 할 일({n}): {list}', doneTasks: '완료한 작업({n}): {list}', commitsN: '커밋({n}): {list}', sep: ', ' },
  es: { dailyFile: 'informe-diario', weeklyFile: 'informe-semanal', daily: 'Informe diario {d}', weekly: 'Informe semanal {d}', doneTodos: 'Pendientes hechos ({n}): {list}', doneTasks: 'Tareas hechas ({n}): {list}', commitsN: 'Commits ({n}): {list}', sep: '; ' },
  fr: { dailyFile: 'rapport-du-jour', weeklyFile: 'rapport-de-la-semaine', daily: 'Rapport du jour {d}', weekly: 'Rapport de la semaine {d}', doneTodos: 'À faire terminés ({n}): {list}', doneTasks: 'Tâches terminées ({n}): {list}', commitsN: 'Commits ({n}): {list}', sep: ' ; ' },
  de: { dailyFile: 'Tagesbericht', weeklyFile: 'Wochenbericht', daily: 'Tagesbericht {d}', weekly: 'Wochenbericht {d}', doneTodos: 'Erledigte To-dos ({n}): {list}', doneTasks: 'Erledigte Aufgaben ({n}): {list}', commitsN: 'Commits ({n}): {list}', sep: '; ' },
  'pt-BR': { dailyFile: 'relatorio-diario', weeklyFile: 'relatorio-semanal', daily: 'Relatório diário {d}', weekly: 'Relatório semanal {d}', doneTodos: 'Pendências concluídas ({n}): {list}', doneTasks: 'Tarefas concluídas ({n}): {list}', commitsN: 'Commits ({n}): {list}', sep: '; ' },
  'pt-PT': { dailyFile: 'relatorio-diario', weeklyFile: 'relatorio-semanal', daily: 'Relatório diário {d}', weekly: 'Relatório semanal {d}', doneTodos: 'Pendentes concluídos ({n}): {list}', doneTasks: 'Tarefas concluídas ({n}): {list}', commitsN: 'Commits ({n}): {list}', sep: '; ' },
};

function normalReports(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const time = (v) => (typeof v === 'string' && TIME_OF_DAY.test(v) ? v : '18:30');
  const key = (v) => (typeof v === 'string' && DAY_KEY.test(v) ? v : null);
  const latest = r.latest && REPORT_KINDS.includes(r.latest.kind) && typeof r.latest.name === 'string' && typeof r.latest.dir === 'string' && Number.isFinite(r.latest.at)
    ? { kind: r.latest.kind, name: r.latest.name, dir: r.latest.dir, label: String(r.latest.label || ''), at: r.latest.at } : null;
  const error = r.error && REPORT_KINDS.includes(r.error.kind) && typeof r.error.code === 'string' && Number.isFinite(r.error.at)
    ? { kind: r.error.kind, code: r.error.code, at: r.error.at } : null;
  return {
    daily: { on: r.daily?.on === true, time: time(r.daily?.time) },
    weekly: { on: r.weekly?.on === true, day: Number.isInteger(r.weekly?.day) && r.weekly.day >= 0 && r.weekly.day <= 6 ? r.weekly.day : 5, time: time(r.weekly?.time) },
    done: { daily: key(r.done?.daily), weekly: key(r.done?.weekly) },
    latest,
    error,
  };
}

function changeReports(change) {
  const run = layoutQueue.then(async () => {
    const kv = await readKv();
    const reports = normalReports(kv.reports);
    change(reports);
    const res = await fetch('/kv', { method: 'PUT', body: JSON.stringify({ ...kv, reports }) });
    if (!res.ok) throw codeError('SAVE_FAILED', `HTTP ${res.status}`);
    return reports;
  });
  layoutQueue = run.catch(() => {});
  return run;
}

/**
 * 最近一次到点（不晚于 now）的时段。key：日报是那天的日期，周报是那周周一的日期；
 * 统计范围 [since, until)：那天（那周）整段。生成时还没到的部分本来就没有提交和任务活动；
 * 用整段是因为勾掉的待办只记到日期（按当天中午算），上午生成的日报也要算上今天勾掉的。
 */
function reportSlot(kind, settings, now) {
  const [hh, mm] = settings[kind].time.split(':').map(Number);
  const d = new Date(now);
  let slot = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm);
  const shift = (days) => new Date(slot.getFullYear(), slot.getMonth(), slot.getDate() + days, hh, mm);
  let start;
  let end;
  if (kind === 'daily') {
    if (slot.getTime() > now) slot = shift(-1);
    start = new Date(slot.getFullYear(), slot.getMonth(), slot.getDate());
    end = new Date(slot.getFullYear(), slot.getMonth(), slot.getDate() + 1);
  } else {
    slot = shift(-((slot.getDay() - settings.weekly.day + 7) % 7));
    if (slot.getTime() > now) slot = shift(-7);
    start = new Date(slot.getFullYear(), slot.getMonth(), slot.getDate() - ((slot.getDay() + 6) % 7));
    end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7);
  }
  return { key: localDay(start), at: slot.getTime(), since: start.getTime(), until: end.getTime() };
}

/** 和主视图弹窗「复制」出来的一样：每个项目一节，每类一行。 */
function reportText(kind, slot, res, L) {
  const first = new Date(slot.since);
  const last = new Date(slot.until - 1);
  const d = kind === 'daily' || localDay(first) === localDay(last) ? localDay(first)
    : `${localDay(first)} ~ ${first.getFullYear() === last.getFullYear() ? localDay(last).slice(5) : localDay(last)}`;
  const fill = (s, vars) => s.replace(/\{(\w+)\}/g, (_, k) => vars[k]);
  const out = [`## ${fill(L[kind], { d })}`, ''];
  for (const sec of res.sections) {
    out.push(`### ${sec.project.label}`);
    const line = (key, rows) => { if (rows.length) out.push(`- ${fill(L[key], { n: rows.length, list: rows.join(L.sep) })}`); };
    line('doneTodos', sec.todos.map((t) => (t.parent ? `${t.parent} / ${t.title}` : t.title)));
    line('doneTasks', sec.tasks.map((t) => t.title));
    line('commitsN', sec.commits.map((c) => `\`${c.hash}\` ${c.subject}`));
    out.push('');
  }
  return out.join('\n').trim() + '\n';
}

async function generateReport(kind, slot) {
  const inbox = (await listProjects()).find(isInbox);
  if (!inbox) throw codeError('NO_INBOX');
  const res = await report({ since: slot.since, until: slot.until });
  if (!res.sections.length) return { empty: true };
  const L = pickFrom(REPORT_LABELS, uiLocale);
  const name = `${L[`${kind}File`]}-${slot.key}.md`;
  const written = await node('project/write-report', { dir: inbox.id, name, content: reportText(kind, slot, res, L) });
  return { name, dir: inbox.id, label: inbox.label, existed: written.existed };
}

let reportsRunning = false;
async function checkReports(now = Date.now()) {
  if (reportsRunning) return;
  reportsRunning = true;
  try {
    const settings = normalReports((await readKv()).reports);
    for (const kind of REPORT_KINDS) {
      if (!settings[kind].on) continue;
      const slot = reportSlot(kind, settings, now);
      if (settings.done[kind] && settings.done[kind] >= slot.key) continue;
      let result;
      try {
        result = await generateReport(kind, slot);
      } catch (err) {
        result = { error: err.code || (/^[A-Z_]+$/.test(err.message) ? err.message : 'FAILED') };
      }
      // 出错也记下这个时段已处理，不每分钟重试；错误显示在弹窗里。
      await changeReports((r) => {
        r.done[kind] = slot.key;
        if (result.error) r.error = { kind, code: result.error, at: now };
        else {
          if (r.error?.kind === kind) r.error = null;
          if (result.name) r.latest = { kind, name: result.name, dir: result.dir, label: result.label, at: now };
        }
      });
      if (result.name) channel.postMessage({ type: 'event', name: 'report-generated', dropped: 0 });
    }
  } finally {
    reportsRunning = false;
  }
}

async function reportSettings() {
  const [kv, all] = await Promise.all([readKv(), listProjects()]);
  const inbox = all.find(isInbox);
  const { daily, weekly, latest, error } = normalReports(kv.reports);
  return { daily, weekly, latest, error, inbox: inbox ? { id: inbox.id, label: inbox.label } : null };
}

/** 改开关和时间。刚打开时把当前时段记为已处理：从下一次到点开始生成，不在打开的这一刻补一份。 */
async function setReportSettings(args) {
  const want = {};
  for (const kind of REPORT_KINDS) {
    const v = args?.[kind];
    if (!v || typeof v.on !== 'boolean' || !TIME_OF_DAY.test(v.time)) throw codeError('INVALID_SETTINGS');
    if (kind === 'weekly' && !(Number.isInteger(v.day) && v.day >= 0 && v.day <= 6)) throw codeError('INVALID_SETTINGS');
    want[kind] = kind === 'weekly' ? { on: v.on, day: v.day, time: v.time } : { on: v.on, time: v.time };
  }
  if ((want.daily.on || want.weekly.on) && !(await listProjects()).some(isInbox)) throw codeError('NO_INBOX');
  const now = Date.now();
  await changeReports((r) => {
    for (const kind of REPORT_KINDS) {
      const was = r[kind].on;
      r[kind] = want[kind];
      if (want[kind].on && !was) r.done[kind] = reportSlot(kind, r, now).key;
    }
  });
  return reportSettings();
}

async function readReportFile({ dir, name }) {
  await requireProject(dir);
  const doc = await node('project/read-report', { dir, name });
  if (!doc) throw codeError('NOT_FOUND');
  return doc;
}

Object.assign(OPS, { todayData, dueState: () => dueState, reportSettings, setReportSettings, readReport: readReportFile });

// ---------- 手机端轻看板专用通道（project-board-mobile，严格控制在 40 KiB 内） ----------
// 宿主 mobilePageRelay.ts 对桥接频道的每条双向消息设 48 KiB（49152 字节）硬上限，超限会触发 RESYNC。
// 所有移动端回包在此按 UTF-8 字节守门，并按 reqId 去重。mobilePageId 仅作当次请求的局部来源，绝不存成全局状态。
const MOBILE_MAX_BYTES = 40 * 1024;
const MOBILE_DOC_SLICE = 24 * 1024;
const utf8Bytes = (value) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)).length;

function sliceUtf8(text, startByte, maxBytes) {
  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8', { fatal: false });
  const bytes = enc.encode(String(text || ''));
  const offset = Number.isInteger(startByte) && startByte > 0 ? Math.min(startByte, bytes.length) : 0;
  let end = Math.min(offset + maxBytes, bytes.length);
  // 避免从多字节 UTF-8 字符中间截断（回退到非续字节位置）
  while (end < bytes.length && end > offset && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return {
    content: dec.decode(bytes.subarray(offset, end)),
    totalBytes: bytes.length,
    nextOffset: end < bytes.length ? end : null,
    truncated: end < bytes.length,
  };
}

const MOBILE_TODO_MAX = 7 * 1024;

/** 手机上的一条待办。长得离谱、单独一条就快占满一条消息的，只给开头并标 tooLong：手机上不能处理，请到电脑上看。 */
function mobileTodo(t) {
  if (utf8Bytes(t) <= MOBILE_TODO_MAX) return t;
  return { ...t, text: '', title: `${String(t.title || t.text).slice(0, 300)}…`, tooLong: true };
}

/** 按顺序留下不超过 budget 字节、最多 max 条；more 是没放下的条数。 */
function mobileFit(list, budget, max = Infinity) {
  const items = [];
  let bytes = 0;
  for (const item of list) {
    bytes += utf8Bytes(item) + 1;
    if (items.length >= max || bytes > budget) break;
    items.push(item);
  }
  return { items, more: list.length - items.length, bytes: utf8Bytes(items) };
}

const SOON_DAYS = 7; // 「接下来 7 天」：明天之后、到第 7 天为止；和 main-view.js 的 SOON_DAYS 一致

async function mobileToday() {
  const [data, all] = await Promise.all([todayData(), listProjects()]);
  const today = data.today;
  const tomorrow = nextDay(today);
  const soonEnd = dayAfter(today, SOON_DAYS);
  const due = [];
  const upcoming = [];
  for (const r of data.rows) {
    for (const t of r.todos || []) {
      if (typeof t.due !== 'string' || t.due > soonEnd) continue;
      const when = t.due < today ? 'overdue' : t.due === today ? 'today' : t.due === tomorrow ? 'tomorrow' : 'upcoming';
      (when === 'upcoming' ? upcoming : due).push(mobileTodo({ project: r.project, ...t, title: t.title || t.text, when }));
    }
  }
  const byDue = (a, b) => a.due.localeCompare(b.due) || (PRIORITY_RANK[a.priority] ?? 3) - (PRIORITY_RANK[b.priority] ?? 3);
  due.sort(byDue);
  upcoming.sort(byDue);
  const nudge = data.nudge.map(({ project, todo, days }) => mobileTodo({ project, ...todo, title: todo.title || todo.text, days }));
  const tickable = (data.tickable || []).map((x) => mobileTodo({
    project: x.project, ...x.todo, title: x.todo.title || x.todo.text,
    task: { id: x.task.id, title: String(x.task.title || '').slice(0, 120), status: x.task.status, lastActivityAt: x.task.lastActivityAt },
  }));
  const allTasks = data.rows.flatMap((r) => (r.tasks || []).map((t) => ({
    id: t.id, title: String(t.title || '').slice(0, 120), status: t.status, lastActivityAt: t.lastActivityAt, project: r.project,
  }))).sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
  const inbox = all.find(isInbox);
  const out = {
    today,
    inbox: inbox ? { id: inbox.id, label: inbox.label } : null,
    projects: all.map((p) => ({ id: p.id, label: p.label })),
  };
  // 一条消息装不下全部：按重要的先后分空间，没放下的条数写在 more 里，页面照实说。
  let room = MOBILE_MAX_BYTES - 2048 - utf8Bytes(out);
  const more = {};
  const take = (key, list, share, max) => {
    const got = mobileFit(list, room * share, max);
    room -= got.bytes;
    if (got.more) more[key] = got.more;
    return got.items;
  };
  Object.assign(out, { due: take('due', due, 0.4, 40), nudge: take('nudge', nudge, 0.4, 20), tickable: take('tickable', tickable, 0.5, 25), upcoming: take('upcoming', upcoming, 0.3, 20) });
  const byStatus = (...want) => allTasks.filter((t) => want.includes(t.status));
  out.tasks = { attention: take('attention', byStatus('awaiting', 'error'), 0.4, 15), running: take('running', byStatus('running'), 0.5, 15), done: take('done', byStatus('done'), 0.9, 15) };
  const hidden = data.rows.reduce((n, r) => n + (r.hidden || 0), 0);
  return { ...out, more, ...(hidden ? { hidden } : {}) };
}

async function mobileProjects() {
  const [all, layout] = await Promise.all([listProjects(), readLayout().catch(() => ({ groups: [], of: {}, archived: {} }))]);
  const today = localDay();
  const items = [];
  for (const p of all) {
    const [sum, list] = await Promise.all([
      node('project/summary', { dir: p.id }).catch(() => null),
      taskList(p.id),
    ]);
    const active = list.filter((t) => !t.archived);
    const attention = active.filter((t) => t.status === 'awaiting' || t.status === 'error').length;
    const running = active.filter((t) => t.status === 'running').length;
    const done = active.filter((t) => t.status === 'done').length;
    const due = (sum?.due || []).filter((t) => t.due <= today).length;
    items.push({
      id: p.id, label: p.label,
      group: layout.of[p.id] || null,
      archived: layout.archived[p.id] === true,
      openTodos: sum?.openTodos ?? 0,
      due,
      counts: { attention, running, done },
      branch: sum?.git?.branch || null,
      changedFiles: sum?.git?.changedFiles || 0,
    });
  }
  return { groups: layout.groups, items };
}

async function mobileProject({ dir, offset = 0, find = '' }) {
  await requireProject(dir);
  const [all, snap, list, linksMap] = await Promise.all([
    listProjects(),
    node('project/mobile-snapshot', { dir, offset, limit: 60, find }),
    taskList(dir),
    readTodoLinks().catch(() => ({})),
  ]);
  const proj = all.find((p) => p.id === dir) || { id: dir, label: baseName(dir) };
  const activeTasks = list.filter((t) => !t.archived).sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0)).slice(0, 20)
    .map(({ id, title, status, lastActivityAt }) => ({ id, title: String(title || '').slice(0, 120), status, lastActivityAt }));
  const dirLinks = linksMap[dir] || {};
  const byId = new Map(activeTasks.map((t) => [t.id, t]));
  const todos = snap.todos.map((t) => {
    const hit = !t.done ? findTodoLinkEntry(dirLinks, t) : null;
    const task = hit ? byId.get(hit.entry.taskId) : null;
    const canTick = Boolean(task && FINISHED.has(task.status) && !(hit.entry.dismissedAt && hit.entry.dismissedAt >= task.lastActivityAt));
    return task ? { ...t, linkedTask: { id: task.id, title: task.title, status: task.status, lastActivityAt: task.lastActivityAt }, canTick } : t;
  });
  const start = Number.isInteger(offset) && offset > 0 ? offset : 0;
  const first = { project: { id: proj.id, label: proj.label }, ...snap, todos: [], tasks: activeTasks };
  if (start) Object.assign(first, { notes: [], knowledge: [], tasks: [] }); // 往后翻只要待办
  // 资料和文档标题太长时先让位给待办；页面按总数说明还有多少没列出来。
  while (utf8Bytes(first) > MOBILE_DOC_SLICE && (first.notes.length || first.knowledge.length)) (first.knowledge.length > first.notes.length ? first.knowledge : first.notes).pop();
  const page = mobileFit(todos.map((t) => mobileTodo(t.title === t.text ? { ...t, title: undefined } : t)), MOBILE_MAX_BYTES - 1024 - utf8Bytes(first));
  const next = start + page.items.length;
  const nextTodos = next < snap.totalTodos ? next : null;
  return { ...first, todos: page.items, nextTodos, hasMoreTodos: nextTodos !== null };
}

/** 资料列表往下翻一页；一条消息装不下的留到下一页。 */
async function mobileMoreNotes({ dir, from = 0, after = '', find = '' }) {
  await requireProject(dir);
  const { notes, more } = await node('project/mobile-notes', { dir, from, after, limit: 60, find });
  const page = mobileFit(notes, MOBILE_MAX_BYTES - 1024);
  return { notes: page.items, more: more + page.more };
}

async function mobileReadDoc({ dir, name, offset = 0 }) {
  await requireProject(dir);
  const doc = await node('project/read-knowledge', { dir, name });
  if (!doc) throw codeError('NOT_FOUND');
  const sliced = sliceUtf8(doc.content, offset, MOBILE_DOC_SLICE);
  return { name, ...sliced, fileTruncated: doc.truncated === true };
}

async function mobileReadNote({ dir, id }) {
  await requireProject(dir);
  const note = await node('project/read-note', { dir, id });
  if (!note) throw codeError('NOT_FOUND');
  return note;
}

// 旧待办按字节分页。offset 为 0 时重新检查；往后翻用同一次检查的结果，不再查 git，也不会因为中途处理过几条而错位。
let staleScan = null;
async function mobileStale({ offset = 0 }) {
  if (!offset || !staleScan) staleScan = (await staleTodos()).items;
  return mobilePage(staleScan, offset);
}

// 最近删除的待办，分页办法同上。
let deletedScan = null;
async function mobileDeleted({ offset = 0 }) {
  if (!offset || !deletedScan) deletedScan = (await deletedTodos()).items;
  return mobilePage(deletedScan, offset);
}

function mobilePage(list, offset) {
  const items = [];
  let bytes = 0;
  let at = Number.isInteger(offset) && offset > 0 ? offset : 0;
  for (; at < list.length; at++) {
    const item = mobileTodo(list[at]);
    bytes += utf8Bytes(item);
    if (items.length && bytes > MOBILE_DOC_SLICE) break;
    items.push(item);
  }
  return { items, total: list.length, next: at < list.length ? at : null };
}

const MOBILE_OPS = {
  mToday: mobileToday,
  mProjects: mobileProjects,
  mProject: mobileProject,
  mMoreNotes: mobileMoreNotes,
  mReadDoc: mobileReadDoc,
  mReadNote: mobileReadNote,
  mToggleTodo: async ({ dir, line, text, done }) => {
    await requireProject(dir);
    const r = await node('project/update-todo', { dir, line, text, change: { done: done === true } });
    if (r.ok === false) throw codeError('CHANGED');
    await syncTodoLink(dir, { done: done === true }, r, text);
    boardChanged();
    return { done: done === true, ...(r.nextRecurring ? { nextRecurring: r.nextRecurring } : {}) };
  },
  mSetDue: async ({ dir, line, text, due }) => {
    await requireProject(dir);
    if (typeof due !== 'string') throw codeError('INVALID_ARGS');
    const r = await node('project/update-todo', { dir, line, text, change: { due } });
    if (r.ok === false) throw codeError('CHANGED');
    await syncTodoLink(dir, { due }, r, text);
    boardChanged();
    return { from: r.before.due, due };
  },
  mRemoveTodo: async ({ dir, line, text }) => {
    await requireProject(dir);
    const r = await node('project/update-todo', { dir, line, text, change: { remove: true } });
    if (r.ok === false) throw codeError('CHANGED');
    await syncTodoLink(dir, { remove: true }, r, text);
    boardChanged();
    return { removed: true, deletedId: r.deletedId };
  },
  mBatchTodos: (args) => batchTodos(args).then((r) => { boardChanged(); return r; }),
  mDeleted: mobileDeleted,
  mRestoreTodos: (args) => restoreTodos(args).then((r) => { boardChanged(); return r; }),
  mPickTodos: (args) => pickTodos(args).then((r) => ({ ...r, items: r.items.map(mobileTodo) })),
  mStale: mobileStale,
  mKeepTodo: keepTodo,
  mNudged: nudgedTodo,
  // waiting：{ who, since } 标上在等谁；null 取消等待
  mSetWaiting: async ({ dir, line, text, waiting }) => {
    await requireProject(dir);
    if (waiting !== null && typeof waiting?.who !== 'string') throw codeError('INVALID_ARGS');
    const change = { waiting: await waitArg(waiting) };
    const r = await node('project/update-todo', { dir, line, text, change });
    if (r.ok === false) throw codeError('CHANGED');
    await syncTodoLink(dir, change, r, text);
    boardChanged();
    return { waiting: r.item?.waiting ?? null };
  },
  mAddTodo: async ({ dir, text, due, priority, repeat }) => {
    await requireProject(dir);
    const params = { dir, text };
    if (due !== undefined) params.due = due;
    if (priority !== undefined) params.priority = priority;
    if (repeat !== undefined) params.repeat = repeat;
    const r = await node('project/add-todo', params);
    boardChanged();
    return { item: r.item };
  },
  mAddNote: async ({ dir, text }) => {
    await requireProject(dir);
    const r = await node('project/add-note', { dir, text });
    boardChanged();
    return { id: r.id };
  },
  mDismissTick: dismissTodoTick,
};

function postMobileSafe(res) {
  if (utf8Bytes(res) <= MOBILE_MAX_BYTES) {
    mobileChannel.postMessage(res);
    return res;
  }
  const fallback = { type: 'res', reqId: res.reqId, ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Response exceeded mobile payload limit' };
  mobileChannel.postMessage(fallback);
  return fallback;
}

mobileChannel.onmessage = async ({ data }) => {
  mobileActive = true;
  if (data?.type !== 'req' || !MOBILE_OPS[data.op]) return;
  const { reqId } = data;
  // mobilePageId 由宿主覆盖注入，仅留作当次请求上下文，不写入任何全局状态。
  const origin = typeof data.mobilePageId === 'string' ? data.mobilePageId : undefined;
  if (mobileResults.has(reqId)) return mobileChannel.postMessage(mobileResults.get(reqId));
  if (mobileInFlight.has(reqId)) return;
  mobileInFlight.add(reqId);
  let res;
  try {
    res = { type: 'res', reqId, ok: true, data: await MOBILE_OPS[data.op](data.args || {}, origin) };
  } catch (err) {
    res = { type: 'res', reqId, ok: false, code: err.code || (/^[A-Z_]+$/.test(err.message) ? err.message : 'FAILED'), message: err.message };
  }
  mobileInFlight.delete(reqId);
  const sent = postMobileSafe(res);
  mobileResults.set(reqId, sent);
  if (mobileResults.size > 100) mobileResults.delete(mobileResults.keys().next().value);
};

// 后台定时器。unref 只在 Node（测试）里有：不让这些定时器拖住进程退出；插件运行时没有这个方法，照常计时。
const background = (timer) => { timer?.unref?.(); return timer; };

function startReminders() {
  scheduleDue(3000);
  background(setInterval(() => scheduleDue(0), DUE_REFRESH_MS));
  scheduleMidnight();
  background(setTimeout(() => checkReports().catch(() => {}), 15000));
  background(setTimeout(purgeDeleted, 20000));
  background(setInterval(() => checkReports().catch(() => {}), REPORT_CHECK_MS));
}

let companionSeq;
cindy.companions?.watch?.()?.catch?.(() => {});
startSection().catch(() => {});
background(setInterval(() => scheduleSection('sweep'), SWEEP_MS));
startReminders();
