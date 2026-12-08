// 项目看板电子脑：主视图经 BroadcastChannel 发请求，这里转给 Cindy 宿主或随包 Node 进程。
// 项目目录只认 Cindy 已登记的项目（targets.list 返回值），别的路径一律拒绝，不交给 Node。
const channel = new BroadcastChannel('project-board');
const results = new Map(); // reqId → 已完成的回执；面板重发同一 reqId 时直接复用，不重复执行
const inFlight = new Set();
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
  await requireProject(params.dir);
  const response = await cindy.node.request({ method, params, timeoutMs: 30000 });
  // 工作进程拒绝读写项目外的位置、多链接文件、已停用的功能、不支持的平台或项目根和信任记录对不上时，
  // 消息以错误码加冒号开头，单独交出这个错误码。
  if (!response.ok) {
    const known = /^(OUTSIDE_PROJECT|HARD_LINKED|FEATURE_DISABLED|PLATFORM_UNSUPPORTED|ROOT_CHANGED):\s*([\s\S]*)$/.exec(response.message || '');
    throw known ? codeError(known[1], known[2]) : codeError('NODE_FAILED', response.message);
  }
  return response.result;
}

// 会请 AI 改项目文件的入口（派任务、发提示词、提取知识、把待办记为某任务在做）先过这里：
// 不能读写项目文件的平台（Windows）报 PLATFORM_UNSUPPORTED；项目根和信任记录对不上报 ROOT_CHANGED。
async function requireFiles(dir) {
  if (dir) await requireProject(dir);
  const response = await cindy.node.request({ method: 'files/status', params: dir ? { dir } : {}, timeoutMs: 30000 });
  if (!response.ok) throw codeError('NODE_FAILED', response.message);
  if (response.result.filesDisabled) throw codeError('PLATFORM_UNSUPPORTED');
  if (response.result.rootChanged) throw codeError('ROOT_CHANGED');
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
  const busy = state.tunnels.length > 0 || state.loggingIn;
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
  // 命名隧道要先建隧道、配 DNS，再等连上，比一般请求久。
  const result = await tunnel('tunnel/start', args, 100000);
  await tunnelList();
  return result;
}

async function tunnelLogin() {
  const result = await tunnel('tunnel/cloudflare-login', {}, 30000);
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
    // 位置已变化、等用户重新信任的项目不搜，也不让它拖垮整次搜索。
    const found = await node('project/search', { dir: id, query }).catch((err) => {
      if (err.code === 'ROOT_CHANGED') return null;
      throw err;
    });
    if (!found) continue;
    const { hits, more } = found;
    if (hits.length) results.push({ project: { id, label }, hits, more });
  }
  return { results };
}

async function askAi({ dir, title, text, requestKey }) {
  await requireFiles(dir);
  return cindy.targets.send({ target: { kind: 'project', id: dir }, requestKey, title, text });
}

const OPS = {
  projects: () => listProjects(),
  snapshot: async ({ dir }) => ({ ...(await node('project/snapshot', { dir })), todoTasks: await readTodoTasks(dir) }),
  linkTodos: async ({ dir, todos, taskId }) => { await requireProject(dir); await linkTodos(dir, todos, taskId); return { linked: true }; },
  summary: ({ dir }) => node('project/summary', { dir }),
  search,
  updateTodo: (args) => node('project/update-todo', args),
  addTodo: (args) => node('project/add-todo', args),
  addNote: (args) => node('project/add-note', args),
  removeNote: (args) => node('project/remove-note', args),
  readKnowledge: (args) => node('project/read-knowledge', args),
  fileUrl: (args) => node('project/file-url', args),
  exportProject: (args) => node('project/export', args),
  writeDoc: (args) => node('project/write-doc', args),
  addEntry: (args) => node('project/add-entry', args),
  acceptCandidate: (args) => node('project/accept-candidate', args),
  rejectCandidate: (args) => node('project/reject-candidate', args),
  tasks,
  openTask: ({ taskId }) => cindy.observe.openTask({ taskId }),
  askAi,
  // 「重新信任」：只有完整看板经这条页面内的通道调用，用户点了按钮才会发来；没有对应的 Agent 工具，AI 不能自己重新信任。
  retrust: async ({ dir }) => {
    const result = await node('project/retrust', { dir });
    boardChanged();
    return result;
  },
  tunnelTools: () => tunnel('tunnel/tools'),
  tunnelList,
  tunnelStart,
  // 停止不核对项目：项目刚从 Cindy 移除时也要能关掉它的隧道。
  tunnelStop: ({ dir }) => tunnel('tunnel/stop', { dir }, 20000).then(async (r) => { await tunnelList(); return r; }),
  tunnelInvite: ({ dir }) => tunnel('tunnel/invite', { dir }),
  tunnelLogin,
  openUrl: ({ url }) => tunnel('tunnel/open-url', { url }),
  // 端口登记在隧道进程里（和隧道设置同一个本机目录）；读登记随 tunnelList 一起交回。
  allocatePort: async (args) => {
    await requireProject(args.dir);
    return tunnel('ports/allocate', args);
  },
  releasePort: ({ dir, name }) => tunnel('ports/release', { dir, name }),
};

// 看板内容变了：通知完整看板刷新，工具栏按钮上的待办数也重算。
function boardChanged() {
  channel.postMessage({ type: 'event', name: 'board-changed', dropped: 0 });
  scheduleQuickTitles();
}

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
  'zh-CN': { awaiting: '待处理', error: '出错', running: '运行中', done: '刚完成', empty: '任务', sep: ' ' },
  'zh-TW': { awaiting: '待處理', error: '出錯', running: '執行中', done: '剛完成', empty: '任務', sep: ' ' },
  en: { awaiting: 'need you', error: 'error', running: 'running', done: 'done', empty: 'Tasks', sep: ' ' },
  ja: { awaiting: '要対応', error: 'エラー', running: '実行中', done: '完了', empty: 'タスク', sep: ' ' },
  ko: { awaiting: '확인 필요', error: '오류', running: '실행 중', done: '완료', empty: '작업', sep: ' ' },
  es: { awaiting: 'pendientes', error: 'con error', running: 'en curso', done: 'listas', empty: 'Tareas', sep: ' ' },
  fr: { awaiting: 'à valider', error: 'en erreur', running: 'en cours', done: 'terminées', empty: 'Tâches', sep: ' ' },
  de: { awaiting: 'offen', error: 'Fehler', running: 'läuft', done: 'fertig', empty: 'Aufgaben', sep: ' ' },
  'pt-BR': { awaiting: 'pendentes', error: 'com erro', running: 'em execução', done: 'concluídas', empty: 'Tarefas', sep: ' ' },
  'pt-PT': { awaiting: 'pendentes', error: 'com erro', running: 'em execução', done: 'concluídas', empty: 'Tarefas', sep: ' ' },
};
let titleLabels = TITLE_LABELS.en;
let snapshot = null;
let version = 0;
const waiters = new Map(); // callId → 到点交卷的定时器
let sectionTimer = null;
let sectionRunning = false;
let sectionDirty = false; // 统计期间又来了事件，结束后再算一次

// 按界面语言挑文案：繁体中文地区用 zh-TW，其余按语言前缀，找不到用英文。
function pickFrom(table, locale) {
  const value = String(locale || '');
  if (table[value]) return table[value];
  if (/^zh-(Hant|TW|HK|MO)/.test(value)) return table['zh-TW'];
  const base = value.split('-')[0];
  const key = Object.keys(table).find((k) => k.split('-')[0] === base);
  return table[key] || table.en;
}
const pickTitleLabels = (locale) => pickFrom(TITLE_LABELS, locale);

function sectionTitle(counts) {
  const parts = STATUS_ORDER.filter((s) => counts[s] > 0).map((s) => `${counts[s]}${titleLabels.sep}${titleLabels[s]}`);
  return parts.length ? parts.join(' · ') : titleLabels.empty;
}

const hasTitleConsumer = () => cindy.ui?.hasConsumers?.(SECTION_ID) === true;

function publishTitle() {
  if (!snapshot || snapshot.error) return;
  cindy.ui?.updateContribution?.(SECTION_ID, () => ({ title: sectionTitle(snapshot.counts) }))?.catch(() => {});
}

// 原生入口的标题不能写进 locales，按界面语言发布；没人看的入口宿主不会执行。
const ENTRY_TITLES = {
  'zh-CN': { 'panel-header': '本项目看板', 'panel-workdir': '本项目看板', 'extract-knowledge': '提取知识到项目看板（会在这条任务里让 AI 整理）', reference: '项目看板' },
  'zh-TW': { 'panel-header': '本專案看板', 'panel-workdir': '本專案看板', 'extract-knowledge': '提取知識到專案看板（會在這個任務裡讓 AI 整理）', reference: '專案看板' },
  en: { 'panel-header': 'This Project', 'panel-workdir': 'This Project (Project Board)', 'extract-knowledge': 'Extract knowledge to Project Board (asks the AI in this task)', reference: 'Project Board' },
  ja: { 'panel-header': 'このプロジェクト', 'panel-workdir': 'このプロジェクト（プロジェクトボード）', 'extract-knowledge': 'ナレッジをプロジェクトボードに抽出（このタスクの AI が整理します）', reference: 'プロジェクトボード' },
  ko: { 'panel-header': '이 프로젝트', 'panel-workdir': '이 프로젝트(프로젝트 보드)', 'extract-knowledge': '프로젝트 보드로 지식 추출(이 작업의 AI가 정리)', reference: '프로젝트 보드' },
  es: { 'panel-header': 'Este proyecto', 'panel-workdir': 'Este proyecto (Project Board)', 'extract-knowledge': 'Extraer conocimiento a Project Board (lo hace la IA de esta sesión)', reference: 'Project Board' },
  fr: { 'panel-header': 'Ce projet', 'panel-workdir': 'Ce projet (Project Board)', 'extract-knowledge': 'Extraire les connaissances vers Project Board (par l\'IA de cette session)', reference: 'Project Board' },
  de: { 'panel-header': 'Dieses Projekt', 'panel-workdir': 'Dieses Projekt (Project Board)', 'extract-knowledge': 'Wissen in Project Board übernehmen (die KI dieser Sitzung fasst es zusammen)', reference: 'Project Board' },
  'pt-BR': { 'panel-header': 'Este projeto', 'panel-workdir': 'Este projeto (Project Board)', 'extract-knowledge': 'Extrair conhecimento para o Project Board (feito pela IA desta sessão)', reference: 'Project Board' },
  'pt-PT': { 'panel-header': 'Este projeto', 'panel-workdir': 'Este projeto (Project Board)', 'extract-knowledge': 'Extrair conhecimento para o Project Board (feito pela IA desta sessão)', reference: 'Project Board' },
};

function publishEntryTitles() {
  const titles = pickFrom(ENTRY_TITLES, uiLocale);
  for (const [id, title] of Object.entries(titles)) cindy.ui?.updateContribution?.(id, () => ({ title }))?.catch(() => {});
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

async function collectSnapshot() {
  const style = await readStyle();
  const counts = { awaiting: 0, error: 0, running: 0, done: 0 };
  if (typeof cindy.observe?.projectTasks !== 'function') return { style, counts, tasks: [], skipped: [], error: 'OBSERVE_UNSUPPORTED' };
  const all = [];
  const skipped = [];
  try {
    for (const project of await listProjects()) {
      let list;
      try {
        list = await tasks({ dir: project.id });
      } catch (err) {
        // 目录被删的项目跳过，不影响其它项目。
        if (!/TARGET_UNAVAILABLE/.test(err.message)) throw err;
        skipped.push({ project: { id: project.id, label: project.label }, code: 'TARGET_UNAVAILABLE' });
        continue;
      }
      for (const t of list) {
        if (t.archived || !(t.status in counts)) continue;
        counts[t.status] += 1;
        all.push({ id: t.id, title: t.title, status: t.status, project: { id: project.id, label: project.label }, lastActivityAt: t.lastActivityAt });
      }
    }
  } catch (err) {
    const code = err.code || (/^[A-Z_]+$/.test(err.message) ? err.message : 'FAILED');
    return { style, counts, tasks: [], skipped, error: code };
  }
  for (const item of [...await companionItems(), ...await dialogueItems()]) {
    counts[item.status] += 1;
    all.push(item);
  }
  all.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return { style, counts, tasks: all.slice(0, MAX_TASKS), skipped };
}

const toMs = (value) => (typeof value === 'number' ? value : Date.parse(value) || 0);

// 伙伴：cindy.companions 的状态和侧边栏同源；有未读回复算「刚完成」。离线、空闲的不列。读不到就当没有。
async function companionItems() {
  if (typeof cindy.companions?.list !== 'function') return [];
  try {
    const { companions } = await cindy.companions.list();
    return (companions || []).flatMap((c) => {
      const status = c.status === 'unread' || (c.status === 'idle' && c.unread === true) ? 'done' : c.status;
      if (!STATUS_ORDER.includes(status)) return [];
      return [{ kind: 'companion', id: c.id, title: c.name, status, project: { id: '@companions', label: '' }, lastActivityAt: toMs(c.lastReplyAt) || Date.now() }];
    });
  } catch {
    return [];
  }
}

// 侧栏「对话」分组里的独立对话：先列出最近 7 天有活动的本机任务，挑出对话，再按 ID 查侧栏状态。读不到就当没有。
const DIALOGUE_DAYS = 7;
async function dialogueItems() {
  if (typeof cindy.host?.call !== 'function' || typeof cindy.observe?.sessionStatus !== 'function') return [];
  try {
    const from = new Date(Date.now() - DIALOGUE_DAYS * 86400000).toISOString();
    const res = await cindy.host.call('cindy_helper', 'list_sessions', { device: 'local', time_field: 'activity', from, limit: 200 });
    if (res?.isError) return [];
    const { sessions = [] } = JSON.parse(res?.content?.[0]?.text || '{}');
    const dialogues = sessions.filter((x) => x.workspaceKind === 'dialogue' && !x.companion && !x.hiddenAt && x.status !== 'archived' && x.status !== 'deleted');
    if (!dialogues.length) return [];
    const { sessions: states = [] } = await cindy.observe.sessionStatus({ sessionIds: dialogues.map((x) => x.id) });
    const status = new Map(states.map((x) => [x.id, x.status]));
    return dialogues.flatMap((x) => (STATUS_ORDER.includes(status.get(x.id))
      ? [{ kind: 'dialogue', id: x.id, title: x.title, status: status.get(x.id), project: { id: '@dialogues', label: '' }, lastActivityAt: toMs(x.lastActivityAt || x.updatedAt) }]
      : []));
  } catch {
    return [];
  }
}

async function refreshSnapshot() {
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

function scheduleSection() {
  if (sectionTimer) return;
  if (sectionRunning) {
    sectionDirty = true;
    return;
  }
  if (!hasTitleConsumer() && waiters.size === 0) return;
  // 统计串行，下一次至少隔 1 秒：一批任务同时结束只算一次。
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
    await refreshSnapshot();
    sendResult(callId, snapshot);
  },
  async board_sidebar_wait({ callId, args }) {
    if (!snapshot) await refreshSnapshot();
    if (args.version !== snapshot.version) return sendResult(callId, snapshot);
    // 到点重算一次再交卷，兼当兜底刷新（比如在 Cindy 设置里改了样式）。
    waiters.set(callId, setTimeout(async () => {
      waiters.set(callId, null);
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
  // 工具栏弹出层「记一条」：写进本项目或收集箱，复用 add_todo / add_note。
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
  async board_panel_snapshot({ callId, args }) {
    sendResult(callId, await panelSnapshot(args));
  },
  async board_panel_toggle_todo({ callId, args }) {
    sendResult(callId, await panelToggleTodo(args));
  },
  async board_panel_allocate_port({ callId, args }) {
    sendResult(callId, await TOOLS.allocate_port({ project: args.project, name: args.name }));
  },
  async board_panel_tab({ callId, args }) {
    sendResult(callId, await savePanelTab(args.tab));
  },
  async board_panel_dispatch_todo({ callId, args }) {
    sendResult(callId, await dispatchTodo(args));
  },
  // 待办发到输入框后：记为这条任务在做
  async board_panel_take_todo({ callId, args }) {
    await requireFiles(args.project);
    await linkTodos(args.project, [args.text], args.taskId);
    sendResult(callId, { linked: true });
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
  const pong = await cindy.ping?.(); // 取回已有的入口需求（侧栏已显示时不会再发 ui-consumers）
  publishEntryTitles();
  setQuickConsumers(pong?.nativeUiConsumers);
  scheduleSection();
}

// ---------- 按任务的工作目录认项目：@ 引用、提取知识、本项目看板共用 ----------
let uiLocale = 'en';
const INBOX_NAME = /^(收集箱|inbox)$/i;
const baseName = (dir) => dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
const isInbox = (p) => INBOX_NAME.test(String(p.label || '').trim()) || INBOX_NAME.test(baseName(p.id));
const trimDir = (dir) => (dir.length > 1 ? dir.replace(/[\\/]+$/, '') : dir);
const within = (dir, root) => dir === root || dir.startsWith(`${root}/`) || dir.startsWith(`${root}\\`);

// 工作目录在项目里（含项目下的 .cindy-worktrees/…）就认这个项目，嵌套时取最近的一层；
// 不在任何项目目录里时，再按 git 找主仓库（项目目录之外的 worktree）。
async function projectForDir(workdir) {
  const projects = await listProjects();
  const inbox = projects.find(isInbox) || null;
  const dir = typeof workdir === 'string' && workdir ? trimDir(workdir) : null;
  const nearest = (d) => projects.filter((p) => within(d, trimDir(p.id))).sort((a, b) => b.id.length - a.id.length)[0] || null;
  let project = dir ? nearest(dir) : null;
  if (!project && dir) {
    const reply = await cindy.node.request({ method: 'workdir/git-root', params: { dir }, timeoutMs: 5000 }).catch(() => null);
    if (reply?.ok && reply.result?.root) project = nearest(trimDir(reply.result.root));
  }
  const pick = (p) => p && { id: p.id, label: p.label };
  return { project: pick(project), inbox: pick(inbox), worktree: Boolean(project && dir !== trimDir(project.id)) };
}

// 工具调用里的工作目录：宿主注入的会话上下文优先（声明了 sessionContext），远程工作区不算本机目录。
function callDir(args) {
  const ctx = args.session_context;
  if (ctx && typeof ctx.workdir === 'string') return ctx.workdir_is_local === false ? null : ctx.workdir;
  return typeof args.workingDir === 'string' ? args.workingDir : null;
}

// 输入框 @ 引用插入的文字：资料写绝对路径（在 worktree 里也指向项目本身），待办写原文和出处，Agent 能直接读到。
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
  const { project } = await projectForDir(callDir(args));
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

// 任务右键「提取知识到项目看板」：把请求投进那条任务，让原对话里的 Agent 调 propose_knowledge。
const EXTRACT_PROMPTS = {
  'zh-CN': {
    known: '{dir}', unknown: 'list_projects 返回的、包含你当前工作目录的那个项目（找不到就不提交，直接告诉我）',
    text: '请回顾这条任务里的对话和你做过的改动，找出值得长期保留的项目知识，每条调用项目看板插件（ghost_id: project-board）的 propose_knowledge 工具提交为候选，project 传 {project}。只提交三类：跨需求稳定的业务术语（term）、跨需求有效的架构或系统知识（architecture）、已被代码或测试证实的旧知识修正（correction）。先对照项目 .cindy/project-knowledge/ 里已有的内容，每条都要核对当前的代码、配置或测试，并在 evidence 写明依据；不要写一次性的实现细节、推测、密钥或个人信息。最多 5 条，没有值得保留的就不提交，直接告诉我。不要直接改 .cindy/project-knowledge/，候选由我在项目看板里确认后才写入。',
  },
  'zh-TW': {
    known: '{dir}', unknown: 'list_projects 回傳的、包含你目前工作目錄的那個專案（找不到就不提交，直接告訴我）',
    text: '請回顧這個任務裡的對話和你做過的變更，找出值得長期保留的專案知識，每條呼叫專案看板外掛（ghost_id: project-board）的 propose_knowledge 工具提交為候選，project 傳 {project}。只提交三類：跨需求穩定的業務術語（term）、跨需求有效的架構或系統知識（architecture）、已被程式碼或測試證實的舊知識修正（correction）。先對照專案 .cindy/project-knowledge/ 裡已有的內容，每條都要核對目前的程式碼、設定或測試，並在 evidence 寫明依據；不要寫一次性的實作細節、推測、金鑰或個人資訊。最多 5 條，沒有值得保留的就不提交，直接告訴我。不要直接改 .cindy/project-knowledge/，候選由我在專案看板裡確認後才寫入。',
  },
  en: {
    known: '{dir}', unknown: 'the project from list_projects that contains your current working directory (if there is none, submit nothing and tell me)',
    text: 'Look back over the conversation in this task and the changes you made, and find project knowledge worth keeping. Submit each piece as a candidate with the propose_knowledge tool of the Project Board plugin (ghost_id: project-board), passing {project} as project. Submit only three kinds: stable business terms (term), lasting architecture or system knowledge (architecture), and fixes to existing knowledge that code or tests prove is out of date (correction). First compare with what is already in the project\'s .cindy/project-knowledge/, check each piece against the current code, config or tests, and state the proof in evidence; leave out one-off implementation details, guesses, secrets and personal data. Submit at most 5. If nothing is worth keeping, submit nothing and tell me. Do not edit .cindy/project-knowledge/ directly; candidates are written only after I accept them on the Project Board.',
  },
  ja: {
    known: '{dir}', unknown: 'list_projects が返すプロジェクトのうち、現在の作業ディレクトリを含むもの（見つからなければ提出せずにそう伝えてください）',
    text: 'このタスクでの会話と行った変更を振り返り、長く残す価値のあるプロジェクトのナレッジを見つけてください。1 件ごとにプロジェクトボードプラグイン（ghost_id: project-board）の propose_knowledge ツールで候補として提出し、project には {project} を渡してください。提出するのは次の 3 種類だけです：要件をまたいで安定した業務用語（term）、要件をまたいで有効なアーキテクチャやシステムの知識（architecture）、コードやテストで確認できた既存ナレッジの修正（correction）。まずプロジェクトの .cindy/project-knowledge/ の既存の内容と照らし合わせ、それぞれ現在のコード、設定、テストと照合して根拠を evidence に書いてください。一度きりの実装の詳細、推測、シークレット、個人情報は含めないでください。最大 5 件とし、残す価値のあるものがなければ提出せずにそう伝えてください。.cindy/project-knowledge/ を直接変更しないでください。候補はプロジェクトボードで私が確認してから保存されます。',
  },
  ko: {
    known: '{dir}', unknown: 'list_projects가 반환한 프로젝트 중 현재 작업 디렉터리를 포함하는 프로젝트(없으면 제출하지 말고 알려 주세요)',
    text: '이 작업의 대화와 직접 한 변경을 돌아보고 오래 남길 만한 프로젝트 지식을 찾아 주세요. 항목마다 프로젝트 보드 플러그인(ghost_id: project-board)의 propose_knowledge 도구로 후보를 제출하고, project에는 {project}을 전달하세요. 다음 세 종류만 제출하세요: 요구 사항을 넘어 안정적인 업무 용어(term), 요구 사항을 넘어 유효한 아키텍처나 시스템 지식(architecture), 코드나 테스트로 확인된 기존 지식의 수정(correction). 먼저 프로젝트의 .cindy/project-knowledge/에 있는 기존 내용과 비교하고, 각 항목을 현재 코드, 설정, 테스트와 대조해 근거를 evidence에 적으세요. 일회성 구현 세부 사항, 추측, 비밀 키, 개인 정보는 쓰지 마세요. 최대 5개까지이며, 남길 만한 것이 없으면 제출하지 말고 그렇게 알려 주세요. .cindy/project-knowledge/를 직접 수정하지 마세요. 후보는 제가 프로젝트 보드에서 확인한 뒤에 저장됩니다.',
  },
  es: {
    known: '{dir}', unknown: 'el proyecto de list_projects que contiene tu directorio de trabajo actual (si no hay ninguno, no envíes nada y dímelo)',
    text: 'Repasa la conversación de esta sesión y los cambios que hiciste, y busca el conocimiento del proyecto que valga la pena conservar. Envía cada elemento como candidato con la herramienta propose_knowledge del plugin Project Board (ghost_id: project-board), pasando {project} como project. Envía solo tres tipos: términos de negocio estables (term), conocimiento de arquitectura o del sistema duradero (architecture) y correcciones de conocimiento existente que el código o las pruebas demuestran desactualizado (correction). Primero compáralo con lo que ya hay en .cindy/project-knowledge/ del proyecto, comprueba cada uno con el código, la configuración o las pruebas actuales e indica la prueba en evidence; omite detalles de implementación puntuales, suposiciones, secretos y datos personales. Envía 5 como máximo. Si nada merece conservarse, no envíes nada y dímelo. No edites .cindy/project-knowledge/ directamente; los candidatos se escriben solo cuando los acepto en Project Board.',
  },
  fr: {
    known: '{dir}', unknown: 'le projet renvoyé par list_projects qui contient votre répertoire de travail actuel (s\'il n\'y en a aucun, ne soumettez rien et dites-le-moi)',
    text: 'Passez en revue la conversation de cette session et les modifications que vous avez faites, et repérez les connaissances du projet à conserver. Soumettez chacune comme candidat avec l\'outil propose_knowledge du plugin Project Board (ghost_id: project-board), en passant {project} comme project. Ne soumettez que trois types : termes métier stables (term), connaissances durables d\'architecture ou de système (architecture) et corrections de connaissances existantes dont le code ou les tests prouvent qu\'elles sont obsolètes (correction). Comparez d\'abord avec ce qui existe déjà dans .cindy/project-knowledge/ du projet, vérifiez chacune avec le code, la configuration ou les tests actuels et indiquez la preuve dans evidence ; laissez de côté les détails d\'implémentation ponctuels, les suppositions, les secrets et les données personnelles. Soumettez-en 5 au maximum. Si rien ne mérite d\'être conservé, ne soumettez rien et dites-le-moi. Ne modifiez pas directement .cindy/project-knowledge/ : les candidats ne sont écrits qu\'après ma validation dans Project Board.',
  },
  de: {
    known: '{dir}', unknown: 'das Projekt aus list_projects, das dein aktuelles Arbeitsverzeichnis enthält (wenn es keines gibt, reiche nichts ein und sag mir das)',
    text: 'Sieh dir das Gespräch in dieser Sitzung und deine Änderungen an und finde Projektwissen, das sich zu behalten lohnt. Reiche jeden Punkt als Vorschlag mit dem Tool propose_knowledge des Plugins Project Board (ghost_id: project-board) ein und übergib {project} als project. Reiche nur drei Arten ein: stabile Fachbegriffe (term), dauerhaftes Architektur- oder Systemwissen (architecture) und Korrekturen an bestehendem Wissen, das laut Code oder Tests veraltet ist (correction). Vergleiche zuerst mit dem Inhalt von .cindy/project-knowledge/ im Projekt, prüfe jeden Punkt am aktuellen Code, an der Konfiguration oder an Tests und nenne den Beleg in evidence; lass einmalige Implementierungsdetails, Vermutungen, Geheimnisse und persönliche Daten weg. Reiche höchstens 5 ein. Wenn sich nichts zu behalten lohnt, reiche nichts ein und sag mir das. Ändere .cindy/project-knowledge/ nicht direkt; Vorschläge werden erst geschrieben, wenn ich sie in Project Board übernehme.',
  },
  'pt-BR': {
    known: '{dir}', unknown: 'o projeto de list_projects que contém seu diretório de trabalho atual (se não houver, não envie nada e me avise)',
    text: 'Revise a conversa desta sessão e as alterações que você fez, e encontre o conhecimento do projeto que vale a pena manter. Envie cada item como candidato com a ferramenta propose_knowledge do plugin Project Board (ghost_id: project-board), passando {project} como project. Envie apenas três tipos: termos de negócio estáveis (term), conhecimento duradouro de arquitetura ou de sistema (architecture) e correções de conhecimento existente que o código ou os testes provam estar desatualizado (correction). Primeiro compare com o que já existe em .cindy/project-knowledge/ do projeto, confira cada um com o código, a configuração ou os testes atuais e indique a prova em evidence; deixe de fora detalhes pontuais de implementação, suposições, segredos e dados pessoais. Envie no máximo 5. Se nada valer a pena manter, não envie nada e me avise. Não edite .cindy/project-knowledge/ diretamente; os candidatos só são gravados depois que eu os aceitar no Project Board.',
  },
  'pt-PT': {
    known: '{dir}', unknown: 'o projeto de list_projects que contém o seu diretório de trabalho atual (se não houver, não submeta nada e diga-me)',
    text: 'Reveja a conversa desta sessão e as alterações que fez, e encontre o conhecimento do projeto que vale a pena manter. Submeta cada item como candidato com a ferramenta propose_knowledge do plugin Project Board (ghost_id: project-board), indicando {project} como project. Submeta apenas três tipos: termos de negócio estáveis (term), conhecimento duradouro de arquitetura ou de sistema (architecture) e correções de conhecimento existente que o código ou os testes provam estar desatualizado (correction). Primeiro compare com o que já existe em .cindy/project-knowledge/ do projeto, confirme cada um com o código, a configuração ou os testes atuais e indique a prova em evidence; deixe de fora detalhes pontuais de implementação, suposições, segredos e dados pessoais. Submeta no máximo 5. Se nada valer a pena manter, não submeta nada e diga-me. Não edite .cindy/project-knowledge/ diretamente; os candidatos só são escritos depois de eu os aceitar no Project Board.',
  },
};

async function extractKnowledge(args) {
  const sessionId = args.cindy_ui?.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) throw codeError('NO_TASK');
  if (typeof cindy.targets?.send !== 'function') throw codeError('HOST_TOO_OLD');
  const { project } = await projectForDir(callDir(args)).catch(() => ({ project: null }));
  await requireFiles(project?.id);
  const P = pickFrom(EXTRACT_PROMPTS, uiLocale);
  const text = P.text.replace('{project}', project ? P.known.replace('{dir}', project.id) : P.unknown);
  const receipt = await cindy.targets.send({ target: { kind: 'task', id: sessionId }, requestKey: `extract-${sessionId}-${Date.now()}`, text });
  return { sent: true, taskId: receipt.taskId, delivery: receipt.delivery, project };
}

// 聊天旁的「本项目看板」页：一次读齐本项目的待办、资料、端口、任务和当前分支。
const PANEL_TASKS = 10;
async function panelSnapshot(args) {
  const workdir = callDir(args);
  const where = await projectForDir(workdir);
  if (!where.project) return { ...where, branch: null };
  const dir = where.project.id;
  // 逐个请求：单插件的在途 Node 请求有上限。
  const board = await node('project/panel', { dir });
  // 项目位置已变化、等用户重新信任时不在里面跑 git。
  const gitInfo = workdir && !board.rootChanged ? await cindy.node.request({ method: 'workdir/git-root', params: { dir: workdir }, timeoutMs: 5000 }).catch(() => null) : null;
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
  // 已经有任务在做的待办不再列出
  const links = await readTodoTasks(dir);
  pruneTodoTasks(dir, new Set(board.todos.map((t) => t.text))).catch(() => {});
  const free = board.todos.filter((t) => !links[t.text]);
  return {
    ...where,
    branch: gitInfo?.ok ? gitInfo.result.branch : null,
    ...board,
    // 「发到输入框」写进去的文字，和 @ 引用一样：待办带出处，资料写绝对路径。
    todos: free.map((t) => ({ ...t, insertText: L.todo.replace('{file}', todoFile).replace('{text}', t.text) })),
    doingCount: board.todos.length - free.length,
    knowledge: board.knowledge.map((k) => ({ ...k, insertText: `\`${joinPath(dir, `.cindy/project-knowledge/${k.name}`)}\`` })),
    notesRef: `\`${joinPath(dir, '.cindy/project-knowledge/notes.md')}\``,
    tab: await readPanelTab(),
    ports: ports.map(({ name, port }) => ({ name, port })),
    tasks: taskList,
    tasksError,
  };
}

// 页签记在插件 /kv 的 panelTab 键（私有键，不进统一设置）。/kv 只能整体写，先读再合并。
const PANEL_TABS = ['todos', 'docs', 'ports'];
async function readPanelTab() {
  try {
    const { panelTab } = await (await fetch('/kv')).json();
    return PANEL_TABS.includes(panelTab) ? panelTab : 'todos';
  } catch {
    return 'todos';
  }
}
async function savePanelTab(tab) {
  if (!PANEL_TABS.includes(tab)) throw codeError('INVALID_TAB');
  await updateKv((kv) => (kv.panelTab === tab ? null : { ...kv, panelTab: tab }));
  return { tab };
}

// /kv 只能整体写：读改写排队进行，免得两处同时写互相覆盖。change 返回 null 表示不用写。
let kvQueue = Promise.resolve();
function updateKv(change) {
  const run = kvQueue.then(async () => {
    const kv = await (await fetch('/kv')).json();
    const next = change(kv || {});
    if (next) await fetch('/kv', { method: 'PUT', body: JSON.stringify(next) });
  });
  kvQueue = run.catch(() => {});
  return run;
}

// 待办和任务的对应：{ [项目目录]: { [待办文字]: 任务 ID } }，存在 /kv 的 todoTasks 键。
// 「发到输入框」记为当前任务在做，「派成任务」记为新任务在做；本项目页和工具栏弹出层不再列出这些待办，
// 完整看板在待办旁显示对应的任务。只存在本机（任务 ID 对别的电脑没有意义），不写进 todos.md。
async function readTodoTasks(dir) {
  try {
    const { todoTasks } = await (await fetch('/kv')).json();
    return todoTasks?.[dir] || {};
  } catch {
    return {};
  }
}

async function linkTodos(dir, texts, taskId) {
  if (typeof taskId !== 'string' || !taskId || !Array.isArray(texts)) throw codeError('INVALID_LINK');
  const list = texts.filter((t) => typeof t === 'string' && t);
  if (!list.length) throw codeError('INVALID_LINK');
  await updateKv((kv) => {
    const all = { ...(kv.todoTasks || {}) };
    all[dir] = { ...(all[dir] || {}) };
    for (const text of list) all[dir][text] = taskId;
    return { ...kv, todoTasks: all };
  });
  boardChanged();
}

// 待办已完成或不在文件里了，就丢掉它的对应。
function pruneTodoTasks(dir, openTexts) {
  return updateKv((kv) => {
    const links = kv.todoTasks?.[dir];
    if (!links || Object.keys(links).every((t) => openTexts.has(t))) return null;
    const kept = Object.fromEntries(Object.entries(links).filter(([t]) => openTexts.has(t)));
    const all = { ...kv.todoTasks };
    if (Object.keys(kept).length) all[dir] = kept;
    else delete all[dir];
    return { ...kv, todoTasks: all };
  });
}

async function panelToggleTodo({ project, line, text, done }) {
  await listProjects();
  await requireFiles(project);
  const result = await node('project/update-todo', { dir: project, line, text, change: { done: done === true } });
  if (result.ok === false) throw codeError('CHANGED');
  boardChanged();
  return { done: done === true };
}

// 从待办派任务的提示词，和完整看板（main-view-i18n.js 的 todoPrompt / worktreePrompt）同一套。
// 插件不自己建 worktree：git 项目里请新任务先用 Cindy 的 create_task_worktree（任务里的 AI 经 cindy_helper 调用）建独立 worktree。
const DISPATCH_PROMPTS = {
  'zh-CN': { todo: '请完成这个项目里的一条待办：{t}\n\n这条待办来自 .cindy/todos.md，完成后请把它改成「- [x]」。', worktree: '为避免和同时运行的其他任务冲突，请先给这个任务建独立的 git worktree：用 Cindy 的 create_task_worktree 工具（通过 cindy_helper 的 call_tool 调用，name 填 create_task_worktree，args 里的 repo_dir 填 {dir}）。建好后读写文件和运行命令都只在返回的 worktree_path 里进行，不要改主工作目录 {dir}。新检出没有依赖等未跟踪文件，需要时自行安装。完成后在它的分支上提交，不要合并。这个工具不可用或建不成时，自己用别的办法隔离（例如自己建 git worktree）；做不到就在主工作目录里谨慎修改。无论哪种情况，都在回复里说明你是怎么处理的。唯一的例外是勾选待办：改主工作目录里的 {dir}/.cindy/todos.md，只改对应的那一行，不要提交它。' },
  'zh-TW': { todo: '請完成這個專案裡的一條待辦：{t}\n\n這條待辦來自 .cindy/todos.md，完成後請把它改成「- [x]」。', worktree: '為避免和同時執行的其他任務衝突，請先給這個任務建立獨立的 git worktree：使用 Cindy 的 create_task_worktree 工具（透過 cindy_helper 的 call_tool 呼叫，name 填 create_task_worktree，args 裡的 repo_dir 填 {dir}）。建好後讀寫檔案和執行命令都只在回傳的 worktree_path 裡進行，不要改主工作目錄 {dir}。新檢出沒有依賴等未追蹤檔案，需要時自行安裝。完成後在它的分支上提交，不要合併。這個工具無法使用或建立失敗時，自己用別的辦法隔離（例如自己建立 git worktree）；做不到就在主工作目錄裡謹慎修改。無論哪種情況，都在回覆裡說明你是怎麼處理的。唯一的例外是勾選待辦：改主工作目錄裡的 {dir}/.cindy/todos.md，只改對應的那一行，不要提交它。' },
  en: { todo: 'Please complete this to-do in the project: {t}\n\nThis item comes from .cindy/todos.md. When it is done, change it to "- [x]".', worktree: 'To avoid conflicts with other sessions running at the same time, first create a separate git worktree for this session with Cindy\'s create_task_worktree tool (call it through cindy_helper\'s call_tool with name "create_task_worktree" and repo_dir {dir} in args). Then read, edit and run commands only in the returned worktree_path, and do not change the main checkout at {dir}. A fresh checkout has no dependencies or other untracked files, so install them if needed. When done, commit on its branch; do not merge it. If the tool is unavailable or fails, isolate your work another way (for example, create a git worktree yourself); if you cannot, make careful changes in the main checkout. Either way, say in your reply how you handled it. The one exception is checking off to-dos: edit {dir}/.cindy/todos.md in the main checkout, change only the matching line, and do not commit it.' },
  ja: { todo: 'このプロジェクトの ToDo を 1 件完了してください：{t}\n\nこの項目は .cindy/todos.md にあります。完了したら「- [x]」に変更してください。', worktree: '同時に実行中の他のセッションとの競合を避けるため、まずこのセッション専用の git worktree を作成してください。Cindy の create_task_worktree ツールを使います（cindy_helper の call_tool で、name に create_task_worktree、args の repo_dir に {dir} を指定）。作成後は、ファイルの読み書きとコマンドの実行を返された worktree_path の中だけで行い、メインの作業ディレクトリ {dir} は変更しないでください。新しいチェックアウトには依存関係などの未追跡ファイルがないため、必要なら自分でインストールしてください。完了したらそのブランチにコミットし、マージはしないでください。このツールが使えない、または作成に失敗した場合は、別の方法で作業を分離してください（例：自分で git worktree を作成する）。それもできない場合は、メインの作業ディレクトリで慎重に変更してください。どちらの場合も、どう対処したかを返信で説明してください。唯一の例外は ToDo のチェックです。メインの作業ディレクトリの {dir}/.cindy/todos.md の該当行だけを変更し、コミットはしないでください。' },
  ko: { todo: '이 프로젝트의 할 일 하나를 완료해 주세요: {t}\n\n이 항목은 .cindy/todos.md에 있습니다. 완료하면 「- [x]」로 바꿔 주세요.', worktree: '동시에 실행 중인 다른 세션과의 충돌을 피하도록 먼저 이 세션 전용 git worktree를 만드세요. Cindy의 create_task_worktree 도구를 사용합니다(cindy_helper의 call_tool로 호출하고, name에 create_task_worktree, args의 repo_dir에 {dir}을 지정). 만든 뒤에는 파일 읽기·쓰기와 명령 실행을 반환된 worktree_path 안에서만 하고, 기본 작업 디렉터리 {dir}은 변경하지 마세요. 새로 체크아웃한 사본에는 의존성 등 추적되지 않는 파일이 없으니 필요하면 직접 설치하세요. 완료하면 해당 브랜치에 커밋하고 병합하지 마세요. 이 도구를 쓸 수 없거나 만들지 못하면 다른 방법으로 작업을 분리하세요(예: 직접 git worktree 만들기). 그것도 안 되면 기본 작업 디렉터리에서 신중하게 변경하세요. 어느 경우든 어떻게 처리했는지 답변에 설명하세요. 유일한 예외는 할 일 체크입니다. 기본 작업 디렉터리의 {dir}/.cindy/todos.md에서 해당 줄만 변경하고 커밋하지 마세요.' },
  es: { todo: 'Completa este pendiente del proyecto: {t}\n\nViene de .cindy/todos.md. Cuando esté hecho, cámbialo a «- [x]».', worktree: 'Para evitar conflictos con otras sesiones en curso, primero crea un worktree de git propio para esta sesión con la herramienta create_task_worktree de Cindy (llámala con call_tool de cindy_helper, con name «create_task_worktree» y repo_dir {dir} en args). Después, lee, edita y ejecuta comandos solo en el worktree_path devuelto, y no cambies la copia principal en {dir}. Una copia recién extraída no tiene dependencias ni otros archivos sin seguimiento; instálalos si hace falta. Al terminar, haz commit en su rama; no la fusiones. Si la herramienta no está disponible o falla, aísla tu trabajo de otra forma (por ejemplo, creando tú un worktree de git); si no puedes, haz cambios con cuidado en la copia principal. En cualquier caso, explica en tu respuesta cómo lo resolviste. La única excepción es marcar pendientes: edita {dir}/.cindy/todos.md en la copia principal, cambia solo la línea correspondiente y no hagas commit de ese archivo.' },
  fr: { todo: 'Terminez cet élément à faire du projet : {t}\n\nIl vient de .cindy/todos.md. Une fois terminé, remplacez-le par « - [x] ».', worktree: 'Pour éviter les conflits avec les autres sessions en cours, créez d\'abord un worktree git propre à cette session avec l\'outil create_task_worktree de Cindy (appelez-le via call_tool de cindy_helper, avec name « create_task_worktree » et repo_dir {dir} dans args). Ensuite, lisez, modifiez et exécutez des commandes uniquement dans le worktree_path renvoyé, et ne changez pas la copie principale dans {dir}. Une extraction neuve n\'a ni dépendances ni autres fichiers non suivis : installez-les si besoin. Une fois terminé, faites un commit sur sa branche ; ne la fusionnez pas. Si l\'outil n\'est pas disponible ou échoue, isolez votre travail autrement (par exemple en créant vous-même un worktree git) ; sinon, modifiez la copie principale avec prudence. Dans tous les cas, expliquez dans votre réponse comment vous avez procédé. Seule exception, cocher les tâches : modifiez {dir}/.cindy/todos.md dans la copie principale, uniquement la ligne concernée, sans faire de commit de ce fichier.' },
  de: { todo: 'Bitte erledige dieses To-do im Projekt: {t}\n\nEs stammt aus .cindy/todos.md. Ändere es auf „- [x]“, sobald es erledigt ist.', worktree: 'Um Konflikte mit anderen laufenden Sitzungen zu vermeiden, lege zuerst mit Cindys Werkzeug create_task_worktree einen eigenen Git-Worktree für diese Sitzung an (über call_tool von cindy_helper aufrufen, mit name „create_task_worktree“ und repo_dir {dir} in args). Lies, bearbeite und führe Befehle danach nur im zurückgegebenen worktree_path aus und ändere nicht das Hauptverzeichnis {dir}. Ein frischer Checkout hat keine Abhängigkeiten und andere nicht verfolgte Dateien; installiere sie bei Bedarf. Committe am Ende auf seinem Branch, aber führe ihn nicht zusammen. Wenn das Werkzeug nicht verfügbar ist oder fehlschlägt, isoliere deine Arbeit auf andere Weise (zum Beispiel mit einem selbst angelegten Git-Worktree); geht das nicht, ändere das Hauptverzeichnis vorsichtig. Erkläre in jedem Fall in deiner Antwort, wie du vorgegangen bist. Die einzige Ausnahme ist das Abhaken von Aufgaben: Ändere in {dir}/.cindy/todos.md im Hauptverzeichnis nur die passende Zeile und committe diese Datei nicht.' },
  'pt-BR': { todo: 'Conclua esta pendência do projeto: {t}\n\nEla vem de .cindy/todos.md. Quando estiver concluída, troque por "- [x]".', worktree: 'Para evitar conflitos com outras sessões em andamento, primeiro crie um worktree git próprio para esta sessão com a ferramenta create_task_worktree do Cindy (chame-a pelo call_tool do cindy_helper, com name "create_task_worktree" e repo_dir {dir} em args). Depois, leia, edite e execute comandos apenas no worktree_path retornado, e não altere a cópia principal em {dir}. Um checkout novo não tem dependências nem outros arquivos não rastreados; instale-os se precisar. Ao terminar, faça commit no branch dele; não faça merge. Se a ferramenta não estiver disponível ou falhar, isole seu trabalho de outro jeito (por exemplo, criando você mesmo um worktree git); se não conseguir, faça alterações com cuidado na cópia principal. Em qualquer caso, explique na resposta como você lidou com isso. A única exceção é marcar pendências: edite {dir}/.cindy/todos.md na cópia principal, altere só a linha correspondente e não faça commit desse arquivo.' },
  'pt-PT': { todo: 'Conclua esta tarefa pendente do projeto: {t}\n\nVem de .cindy/todos.md. Quando estiver concluída, troque-a por "- [x]".', worktree: 'Para evitar conflitos com outras sessões em curso, crie primeiro um worktree git próprio para esta sessão com a ferramenta create_task_worktree do Cindy (chame-a através do call_tool do cindy_helper, com name "create_task_worktree" e repo_dir {dir} em args). Depois, leia, edite e execute comandos apenas no worktree_path devolvido, e não altere a cópia principal em {dir}. Um checkout novo não tem dependências nem outros ficheiros não seguidos; instale-os se precisar. No fim, faça commit no branch dele; não faça merge. Se a ferramenta não estiver disponível ou falhar, isole o trabalho de outra forma (por exemplo, criando o próprio worktree git); se não conseguir, faça alterações com cuidado na cópia principal. Em qualquer caso, explique na resposta como procedeu. A única exceção é marcar pendentes: edite {dir}/.cindy/todos.md na cópia principal, altere apenas a linha correspondente e não faça commit desse ficheiro.' },
};

// 「新任务」：和完整看板从待办新建任务一样——git 项目里在提示词里请任务先建独立 worktree；
// 发出后记下这条待办由新任务在做。

async function dispatchTodo({ project, text }) {
  if (typeof text !== 'string' || !text.trim()) throw codeError('INVALID_TODO');
  if (typeof cindy.targets?.send !== 'function') throw codeError('HOST_TOO_OLD');
  await requireFiles(project);
  const P = pickFrom(DISPATCH_PROMPTS, uiLocale);
  const { root } = await node('workdir/git-root', { dir: project });
  const prompt = P.todo.replace('{t}', text);
  const receipt = await cindy.targets.send({
    target: { kind: 'project', id: project },
    requestKey: `todo-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    title: text.length > 60 ? `${text.slice(0, 60)}…` : text,
    text: root ? `${prompt}\n\n${P.worktree.replaceAll('{dir}', project)}` : prompt,
  });
  if (receipt.taskId) await linkTodos(project, [text], receipt.taskId).catch(() => {});
  else boardChanged();
  return { taskId: receipt.taskId || null };
}

// 输入框工具栏按钮的标题：按任务发布，带上所在项目还没人在做的待办条数。
// 宿主只给任务 ID，所以按项目的任务列表反查任务属于哪个项目。
const QUICK_ID = 'composer-quick';
const QUICK_TITLES = {
  'zh-CN': { title: '待办', count: '待办 {n}' },
  'zh-TW': { title: '待辦', count: '待辦 {n}' },
  en: { title: 'To-dos', count: 'To-dos {n}' },
  ja: { title: 'ToDo', count: 'ToDo {n}' },
  ko: { title: '할 일', count: '할 일 {n}' },
  es: { title: 'Pendientes', count: 'Pendientes {n}' },
  fr: { title: 'Tâches', count: 'Tâches {n}' },
  de: { title: 'To-dos', count: 'To-dos {n}' },
  'pt-BR': { title: 'Pendências', count: 'Pendências {n}' },
  'pt-PT': { title: 'Tarefas', count: 'Tarefas {n}' },
};
let quickSessions = [];
let quickTimer = null;
let quickRunning = false;
let quickDirty = false;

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
    for (const project of await listProjects()) {
      if (counts.size === sessions.size) break;
      const mine = (await tasks({ dir: project.id }).catch(() => [])).filter((t) => sessions.has(t.id));
      if (!mine.length) continue;
      const refs = await node('project/references', { dir: project.id }).catch(() => ({ todos: [] }));
      const links = await readTodoTasks(project.id);
      const open = refs.todos.filter((t) => !links[t.text]).length;
      for (const t of mine) counts.set(t.id, open);
    }
  }
  const T = pickFrom(QUICK_TITLES, uiLocale);
  for (const sessionId of sessions) {
    const n = counts.get(sessionId) || 0;
    const title = n > 0 ? T.count.replace('{n}', n) : T.title;
    cindy.ui?.updateContribution?.(QUICK_ID, () => ({ title }), { sessionId })?.catch(() => {});
  }
}

// ---------- 给 Agent 调用的工具（伙伴经 ghost_call 记待办、存资料） ----------
const TOOL_ERRORS = {
  UNKNOWN_PROJECT: 'This project is not registered in Cindy. Call list_projects and use one of the returned ids.',
  ITEM_NOT_FOUND: 'The item was not found, or more than one item matches. Nothing was changed. Check the to-do list or notes before retrying.',
  INVALID_ITEM: 'Pass the item object returned by add_todo or add_note, or {kind:"todo", text}.',
  PORT_TAKEN: 'That port is already reserved by another project. Nothing was changed. Omit port to get a free one.',
  OUTSIDE_PROJECT: 'The file or one of its folders is a symbolic link that points outside the project, so nothing was read or changed. Tell the user which link to fix; do not work around it.',
  HARD_LINKED: 'The file has more than one hard link, so it may also exist outside the project. Nothing was read or changed. Tell the user; do not work around it.',
  PLATFORM_UNSUPPORTED: 'Project Board cannot read or change project files on Windows, because it cannot keep file access inside the project folder there. Nothing was read or changed. Tell the user.',
  ROOT_CHANGED: 'The project folder is no longer the one the user trusted (it was moved, replaced or redirected). Nothing was read or changed. Ask the user to open Project Board and click Re-trust on this project if the new location is right; you cannot re-trust it yourself.',
};

// 写入前重读项目列表：项目刚从 Cindy 移除时不能再写。Windows 上、项目根对不上时先在这里拒绝（工作进程也会拒绝）。
async function write(method, project, params) {
  await listProjects();
  await requireFiles(project);
  const result = await node(method, { dir: project, ...params });
  if (result.ok === false) throw codeError('ITEM_NOT_FOUND');
  boardChanged();
  return result;
}

const TOOLS = {
  async list_projects() {
    const list = [];
    // 逐个读：单插件的在途 Node 请求有上限，项目再多也不会超。
    for (const { id, label } of await listProjects()) {
      list.push({ id, name: label, intro: (await node('project/brief', { dir: id })).intro });
    }
    return { projects: list };
  },
  async add_todo({ project, text }) {
    const { item } = await write('project/add-todo', project, { text });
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
    if (!result.existing) boardChanged();
    return { project, name: result.name, port: result.port, existing: result.existing, listening: result.listening, ports: result.ports };
  },
  async propose_knowledge({ project, kind, file, text, replaces, evidence }) {
    const { id } = await write('project/propose-knowledge', project, { kind, file, text, replaces, evidence });
    return { project, id };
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
    return publishTitle();
  }
  if (msg?.type === 'ui-consumers') {
    publishTitle();
    publishEntryTitles();
    setQuickConsumers(msg.consumers);
    return scheduleSection();
  }
  // 伙伴有变化（心跳不带新的 seq）：重算侧栏分区
  if (msg?.type === 'companions-changed') {
    if (msg.seq === companionSeq) return;
    companionSeq = msg.seq;
    return scheduleSection();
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
  if (msg.name === 'did-turn-end') scheduleQuickTitles(); // AI 可能直接改了 todos.md
  scheduleSection(); // 切换任务不用刷新看板，但看过「刚完成」的任务后侧栏分区要变
  if (msg.name === 'did-session-switched') return;
  channel.postMessage({ type: 'event', name: msg.name, dropped: msg.dropped || 0 });
});

let companionSeq;
cindy.companions?.watch?.()?.catch?.(() => {});
startSection().catch(() => {});
