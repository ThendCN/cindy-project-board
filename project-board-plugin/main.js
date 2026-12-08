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
    const { hits, more } = await node('project/search', { dir: id, query });
    if (hits.length) results.push({ project: { id, label }, hits, more });
  }
  return { results };
}

async function askAi({ dir, title, text, requestKey }) {
  await requireProject(dir);
  return cindy.targets.send({ target: { kind: 'project', id: dir }, requestKey, title, text });
}

const OPS = {
  projects: () => listProjects(),
  snapshot: ({ dir }) => node('project/snapshot', { dir }),
  summary: ({ dir }) => node('project/summary', { dir }),
  search,
  updateTodo: (args) => node('project/update-todo', args),
  addTodo: (args) => node('project/add-todo', args),
  addNote: (args) => node('project/add-note', args),
  removeNote: (args) => node('project/remove-note', args),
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
  acceptCandidate: (args) => node('project/accept-candidate', args),
  rejectCandidate: (args) => node('project/reject-candidate', args),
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
  tunnelLogin,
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

function pickTitleLabels(locale) {
  const value = String(locale || '');
  if (TITLE_LABELS[value]) return TITLE_LABELS[value];
  if (/^zh-(Hant|TW|HK|MO)/.test(value)) return TITLE_LABELS['zh-TW'];
  const base = value.split('-')[0];
  const key = Object.keys(TITLE_LABELS).find((k) => k.split('-')[0] === base);
  return TITLE_LABELS[key] || TITLE_LABELS.en;
}

function sectionTitle(counts) {
  const parts = STATUS_ORDER.filter((s) => counts[s] > 0).map((s) => `${counts[s]}${titleLabels.sep}${titleLabels[s]}`);
  return parts.length ? parts.join(' · ') : titleLabels.empty;
}

const hasTitleConsumer = () => cindy.ui?.hasConsumers?.(SECTION_ID) === true;

function publishTitle() {
  if (!snapshot || snapshot.error) return;
  cindy.ui?.updateContribution?.(SECTION_ID, () => ({ title: sectionTitle(snapshot.counts) }))?.catch(() => {});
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
  all.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return { style, counts, tasks: all.slice(0, MAX_TASKS), skipped };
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
    await cindy.observe.openTask({ taskId: args.taskId });
    sendResult(callId, { opened: true });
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
  await cindy.ping?.(); // 取回已有的入口需求（侧栏已显示时不会再发 ui-consumers）
  scheduleSection();
}

// ---------- 给 Agent 调用的工具（伙伴经 ghost_call 记待办、存资料） ----------
const TOOL_ERRORS = {
  UNKNOWN_PROJECT: 'This project is not registered in Cindy. Call list_projects and use one of the returned ids.',
  ITEM_NOT_FOUND: 'The item was not found, or more than one item matches. Nothing was changed. Check the to-do list or notes before retrying.',
  INVALID_ITEM: 'Pass the item object returned by add_todo or add_note, or {kind:"todo", text}.',
  PORT_TAKEN: 'That port is already reserved by another project. Nothing was changed. Omit port to get a free one.',
};

// 写入前重读项目列表：项目刚从 Cindy 移除时不能再写。
async function write(method, project, params) {
  await listProjects();
  const result = await node(method, { dir: project, ...params });
  if (result.ok === false) throw codeError('ITEM_NOT_FOUND');
  channel.postMessage({ type: 'event', name: 'board-changed', dropped: 0 });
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
    if (!result.existing) channel.postMessage({ type: 'event', name: 'board-changed', dropped: 0 });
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
    return publishTitle();
  }
  if (msg?.type === 'ui-consumers') {
    publishTitle();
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
  scheduleSection(); // 切换任务不用刷新看板，但看过「刚完成」的任务后侧栏分区要变
  if (msg.name === 'did-session-switched') return;
  channel.postMessage({ type: 'event', name: msg.name, dropped: msg.dropped || 0 });
});

startSection().catch(() => {});
