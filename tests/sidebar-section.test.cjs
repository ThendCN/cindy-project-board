// 侧栏分区：在假宿主里运行 main.js，检查快照、分区标题、页面长轮询和「没人看就不算」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN = path.join(__dirname, '../project-board-plugin');
const source = fs.readFileSync(path.join(PLUGIN, 'main.js'), 'utf8');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run({ projects, locale = 'zh-CN', consumers = true, kv = {}, statDelays = [], observe = true, companions, sessions, statuses = {} }) {
  let hostMessage;
  const results = new Map(); // callId → 页面工具的交卷
  const titles = [];
  const opened = [];
  const stats = { calls: 0, running: 0, maxRunning: 0 };
  const lists = { companions: 0, watched: 0, hostCalls: [], statusCalls: [] }; // 伙伴、history 和状态接口的调用
  const kvWrites = [];
  const host = { consumers };
  const cindy = {
    onHostMessage: (fn) => { hostMessage = fn; },
    request: async () => ({ ok: true, context: { locale } }),
    ping: async () => ({}),
    targets: { list: async () => ({ targets: Object.keys(projects).map((id) => ({ id, label: `P-${id}`, detail: id })) }) },
    observe: observe ? {
      projectTasks: async ({ project }) => {
        stats.calls += 1;
        stats.running += 1;
        stats.maxRunning = Math.max(stats.maxRunning, stats.running);
        await wait(statDelays.shift() ?? 0);
        stats.running -= 1;
        const result = projects[project];
        if (result instanceof Error) throw result;
        return { tasks: result };
      },
      openTask: async ({ taskId }) => { opened.push(taskId); return { ok: true }; },
      ...(sessions ? {
        openSession: async ({ sessionId }) => { opened.push(`session:${sessionId}`); return { opened: true }; },
        sessionStatus: async ({ sessionIds }) => {
          lists.statusCalls.push(sessionIds);
          return { sessions: sessionIds.filter((id) => statuses[id]).map((id) => ({ id, status: statuses[id] })) };
        },
      } : {}),
    } : undefined,
    // history 工具组：只应调用 list_sessions，别的（读消息内容的）一调就记下来并报错。
    host: sessions ? {
      call: async (server, tool, args) => {
        lists.hostCalls.push([server, tool, args]);
        if (tool !== 'list_sessions') throw new Error(`${tool} must not be called`);
        if (sessions instanceof Error) throw sessions;
        return { content: [{ type: 'text', text: JSON.stringify({ sessions }) }] };
      },
    } : undefined,
    companions: companions ? {
      list: async () => { lists.companions += 1; if (companions instanceof Error) throw companions; return { companions, observedAt: 1 }; },
      open: async ({ companionId }) => { opened.push(`companion:${companionId}`); return { opened: true }; },
      watch: async () => { lists.watched += 1; return { subscriptionId: 'w1' }; },
      reply: async () => { throw new Error('reply must not be read'); },
      history: async () => { throw new Error('history must not be read'); },
    } : undefined,
    ui: {
      hasConsumers: (id) => id === 'sidebar-tasks' && host.consumers,
      updateContribution: async (id, build) => {
        if (!host.consumers) return { ok: true, observed: false };
        if (id === 'sidebar-tasks') titles.push(build().title); // 只看分区标题；菜单项标题在 extract-knowledge.test.cjs 里测
        return { ok: true, observed: true };
      },
    },
    send: async (message) => {
      if (message.type === 'tool-result') results.set(message.callId, message);
      return { ok: true };
    },
  };
  const fakeFetch = async (url, init) => {
    assert.equal(url, '/kv');
    if (init?.method === 'PUT') kvWrites.push(init.body);
    return { json: async () => kv };
  };
  new Function('cindy', 'BroadcastChannel', 'fetch', source)(cindy, class { postMessage() {} }, fakeFetch);
  let seq = 0;
  // 页面工具：交卷后返回 structuredContent；等待中的调用返回 Promise，交卷时才 resolve。
  async function call(tool, args = {}) {
    const callId = `c${++seq}`;
    hostMessage({ type: 'tool-call', callId, tool, args });
    for (let i = 0; i < 400 && !results.has(callId); i++) await wait(10);
    const res = results.get(callId);
    if (!res) return { pending: true, callId, done: () => results.get(callId)?.result.structuredContent };
    return res.result.isError ? { error: res.result.content[0].text } : res.result.structuredContent;
  }
  return { titles, opened, stats, lists, kvWrites, host, call, results, kv, event: (name, data = { sessionId: 'a1' }) => hostMessage({ type: 'event', name, data }), message: (msg) => hostMessage(msg) };
}

const task = (id, status, lastActivityAt = 1, archived = false) => ({ id, title: `T-${id}`, status, lastActivityAt, archived });

test('快照跨项目汇总：最近活动排前，归档和空闲不算，目录被删的项目记进 skipped', async () => {
  const h = run({
    projects: {
      a: [task('a1', 'running', 1), task('a2', 'done', 2), task('a3', 'idle'), task('a4', 'done', 1, true)],
      b: [task('b1', 'running', 9), task('b2', 'awaiting', 3), task('b3', 'error', 4)],
      gone: new Error('TARGET_UNAVAILABLE'),
    },
  });
  const snap = await h.call('board_sidebar_snapshot');
  assert.deepEqual(snap.counts, { awaiting: 1, error: 1, running: 2, done: 1 });
  assert.deepEqual(snap.tasks.map((t) => t.id), ['b1', 'b3', 'b2', 'a2', 'a1']);
  assert.deepEqual(snap.tasks[0], { id: 'b1', title: 'T-b1', status: 'running', project: { id: 'b', label: 'P-b' }, lastActivityAt: 9 });
  assert.deepEqual(snap.skipped, [{ project: { id: 'gone', label: 'P-gone' }, code: 'TARGET_UNAVAILABLE' }]);
  assert.equal(snap.style, 'b');
  assert.equal(typeof snap.version, 'number');
  assert.equal(snap.error, undefined);
});

test('分区标题按 待处理 → 出错 → 运行中 → 刚完成 只列不为 0 的状态，全为 0 显示「任务」', async () => {
  const projects = { a: [task('a1', 'running'), task('a2', 'running'), task('a3', 'awaiting'), task('a4', 'done')] };
  const h = run({ projects });
  await wait(1100);
  assert.equal(h.titles.at(-1), '1 待处理 · 2 运行中 · 1 刚完成');
  projects.a = [];
  h.event('did-turn-end');
  await wait(1100);
  assert.equal(h.titles.at(-1), '任务');
});

test('标题跟随界面语言，切换语言后马上重发', async () => {
  const h = run({ projects: { a: [task('a1', 'awaiting'), task('a2', 'error')] }, locale: 'en-US' });
  await wait(1100);
  assert.equal(h.titles.at(-1), '1 need you · 1 error');
  h.message({ type: 'host-context-changed', context: { locale: 'zh-Hant-TW' } });
  assert.equal(h.titles.at(-1), '1 待處理 · 1 出錯');
  h.message({ type: 'host-context-changed', context: { locale: 'xx' } });
  assert.equal(h.titles.at(-1), '1 need you · 1 error');
});

test('侧栏没显示这个入口、也没有页面在等时，任务事件不触发重算；入口出现后再算', async () => {
  const h = run({ projects: { a: [task('a1', 'running')] }, consumers: false });
  await wait(1100);
  h.event('did-turn-end');
  await wait(1100);
  assert.equal(h.stats.calls, 0);
  h.host.consumers = true;
  h.message({ type: 'ui-consumers', consumers: [{ id: 'sidebar-tasks' }] });
  await wait(1100);
  assert.equal(h.stats.calls, 1);
  assert.equal(h.titles.at(-1), '1 运行中');
});

test('连续事件 1 秒内只算一次，统计很慢时不重叠，期间的事件不丢；思考事件不触发', async () => {
  const projects = { a: [task('a1', 'running')] };
  const h = run({ projects, statDelays: [0, 1200] });
  await wait(1100);
  assert.equal(h.stats.calls, 1);
  h.event('did-thinking-start');
  await wait(1100);
  assert.equal(h.stats.calls, 1);
  for (let i = 0; i < 10; i++) h.event('did-turn-end');
  await wait(1100); // 第二次统计进行中（要 1.2 秒）
  projects.a = [task('a1', 'done')];
  h.event('did-turn-end');
  await wait(2600);
  assert.equal(h.stats.calls, 3);
  assert.equal(h.stats.maxRunning, 1);
  assert.equal(h.titles.at(-1), '1 刚完成');
});

test('长轮询：版本不同立刻返回；版本相同就挂起，状态一变 2 秒内带新版本返回', async () => {
  const projects = { a: [task('a1', 'running')] };
  const h = run({ projects, consumers: false });
  const first = await h.call('board_sidebar_snapshot');
  assert.equal((await h.call('board_sidebar_wait', { version: first.version - 1 })).version, first.version);
  const pending = await h.call('board_sidebar_wait', { version: first.version });
  assert.equal(pending.pending, true);
  projects.a = [task('a1', 'done')];
  h.event('did-turn-end');
  await wait(1500);
  const next = pending.done();
  assert.ok(next, '等待者没有在事件后返回');
  assert.equal(next.version, first.version + 1);
  assert.deepEqual(next.counts, { awaiting: 0, error: 0, running: 0, done: 1 });
});

test('快照没变化时不加版本号，等待者继续挂着', async () => {
  const h = run({ projects: { a: [task('a1', 'running')] }, consumers: false });
  const first = await h.call('board_sidebar_snapshot');
  const pending = await h.call('board_sidebar_wait', { version: first.version });
  h.event('did-turn-end');
  await wait(1500);
  assert.equal(pending.done(), undefined);
  assert.equal((await h.call('board_sidebar_snapshot')).version, first.version);
});

test('样式从 /kv 的 style 读，非法值回到 b；改了设置后重取快照会换样式并加版本号', async () => {
  const h = run({ projects: { a: [] }, kv: { style: 'c' } });
  const first = await h.call('board_sidebar_snapshot');
  assert.equal(first.style, 'c');
  h.kv.style = 'a';
  const second = await h.call('board_sidebar_snapshot');
  assert.equal(second.style, 'a');
  assert.equal(second.version, first.version + 1);
  h.kv.style = 'zzz';
  assert.equal((await h.call('board_sidebar_snapshot')).style, 'b');
});

test('点任务行在主窗口打开任务', async () => {
  const h = run({ projects: { a: [] } });
  assert.deepEqual(await h.call('board_sidebar_open_task', { taskId: 't1' }), { opened: true });
  assert.deepEqual(h.opened, ['t1']);
});

test('旧版宿主没有任务接口时，快照带 OBSERVE_UNSUPPORTED，不发标题', async () => {
  const h = run({ projects: { a: [] }, observe: false });
  const snap = await h.call('board_sidebar_snapshot');
  assert.equal(snap.error, 'OBSERVE_UNSUPPORTED');
  assert.deepEqual(h.titles, []);
});

test('宿主拒绝查看任务时，快照带错误码，等用户重试', async () => {
  const h = run({ projects: { a: Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' }) } });
  const snap = await h.call('board_sidebar_snapshot');
  assert.equal(snap.error, 'PERMISSION_DENIED');
  assert.deepEqual(snap.tasks, []);
});

test('旧的侧栏状态条代码和声明已清除', () => {
  assert.doesNotMatch(source, /sidebar-widget|sidebarWidget/);
  assert.doesNotMatch(fs.readFileSync(path.join(PLUGIN, 'ghost.json'), 'utf8'), /sidebarWidget/);
});

const companion = (id, status, lastActivityAt = 1) => ({ id, name: `伙伴-${id}`, status, activity: { lastActivityAt }, lastReplyAt: null, interactions: [] });

test('伙伴也进快照：未读算刚完成，离线和空闲不列；只用名字和状态', async () => {
  const h = run({
    projects: { a: [task('a1', 'running', 5)] },
    companions: [companion('c1', 'awaiting', 9), companion('c2', 'unread', 2), companion('c3', 'idle', 8), companion('c4', 'offline', 7), companion('c5', 'error', 6)],
  });
  const snap = await h.call('board_sidebar_snapshot');
  assert.deepEqual(snap.tasks.map((t) => [t.kind || 'task', t.id, t.status]), [['companion', 'c1', 'awaiting'], ['companion', 'c5', 'error'], ['task', 'a1', 'running'], ['companion', 'c2', 'done']]);
  assert.deepEqual(snap.counts, { awaiting: 1, error: 1, running: 1, done: 1 });
  assert.deepEqual(snap.tasks[0], { kind: 'companion', id: 'c1', title: '伙伴-c1', status: 'awaiting', project: { id: '@companions', label: '' }, lastActivityAt: 9 });
  assert.equal(h.lists.watched, 1);
});

test('点伙伴打开伙伴对话，点任务照旧打开任务', async () => {
  const h = run({ projects: { a: [] }, companions: [] });
  await h.call('board_sidebar_open_task', { taskId: 'c1', kind: 'companion' });
  await h.call('board_sidebar_open_task', { taskId: 't1' });
  assert.deepEqual(h.opened, ['companion:c1', 't1']);
});

test('伙伴读不到或没有伙伴权限时不影响项目任务', async () => {
  const denied = run({ projects: { a: [task('a1', 'running')] }, companions: Object.assign(new Error('x'), { code: 'PERMISSION_DENIED' }) });
  assert.deepEqual((await denied.call('board_sidebar_snapshot')).tasks.map((t) => t.id), ['a1']);
  const none = run({ projects: { a: [task('a1', 'running')] } });
  assert.deepEqual((await none.call('board_sidebar_snapshot')).tasks.map((t) => t.id), ['a1']);
});

test('伙伴有变化时重算，心跳（seq 没变）不重算', async () => {
  const h = run({ projects: { a: [] }, companions: [] });
  await h.call('board_sidebar_snapshot');
  await wait(1100);
  const before = h.lists.companions;
  h.message({ type: 'companions-changed', subscriptionId: 'w1', seq: 1 });
  await wait(1100);
  assert.equal(h.lists.companions, before + 1);
  h.message({ type: 'companions-changed', subscriptionId: 'w1', seq: 1 });
  await wait(1100);
  assert.equal(h.lists.companions, before + 1);
});

// list_sessions 的一条：带上目录、模型等多余字段，检查它们不会进快照
const session = (id, extra = {}) => ({ id, title: `对话-${id}`, workspaceKind: 'dialogue', status: 'active', companion: null, hiddenAt: null, lastActivityAt: 3, workingDir: '/secret/dir', model: 'm', agentKind: 'claude-code', source: 'desktop', ...extra });

test('独立对话也进快照：只取「对话」分组里有侧栏状态的，伙伴的对话、隐藏、归档、项目任务都不算', async () => {
  const h = run({
    projects: { a: [task('a1', 'running', 2)] },
    sessions: [session('d1', { lastActivityAt: 9 }), session('d2'), session('d3', { companion: { id: 'c1' } }), session('d4', { hiddenAt: 1 }), session('d5', { status: 'archived' }), session('p1', { workspaceKind: 'project' })],
    statuses: { d1: 'error', d2: 'idle', d3: 'awaiting', p1: 'awaiting' },
  });
  const snap = await h.call('board_sidebar_snapshot');
  assert.deepEqual(snap.tasks.map((t) => [t.kind || 'task', t.id, t.status]), [['dialogue', 'd1', 'error'], ['task', 'a1', 'running']]);
  assert.deepEqual(snap.tasks[0], { kind: 'dialogue', id: 'd1', title: '对话-d1', status: 'error', project: { id: '@dialogues', label: '' }, lastActivityAt: 9 });
  assert.deepEqual(h.lists.statusCalls, [['d1', 'd2']]);
});

test('history 工具组只调 list_sessions（本机、最近 7 天、按活动时间），不读消息内容；多余字段不进快照、不写 /kv', async () => {
  const h = run({ projects: { a: [] }, sessions: [session('d1')], statuses: { d1: 'running' } });
  const snap = await h.call('board_sidebar_snapshot');
  assert.ok(h.lists.hostCalls.length >= 1);
  for (const [server, tool, args] of h.lists.hostCalls) {
    assert.equal(server, 'cindy_helper');
    assert.equal(tool, 'list_sessions');
    assert.equal(args.device, 'local');
    assert.equal(args.time_field, 'activity');
    assert.equal(args.limit, 200);
    const days = (Date.now() - Date.parse(args.from)) / 86400000;
    assert.ok(days > 6.99 && days < 7.01, String(days));
  }
  const text = JSON.stringify(snap);
  for (const leaked of ['/secret/dir', 'claude-code', 'desktop', '"model"']) assert.ok(!text.includes(leaked), leaked);
  assert.deepEqual(h.kvWrites, []);
});

test('只能经白名单调用 history 工具：main.js 里没有别的 history 工具名', () => {
  for (const tool of ['get_chat_history', 'search_chat_history', 'read_session_attachment', 'get_session_runtime', 'get_task_tags', 'list_teammates']) {
    assert.ok(!source.includes(tool), tool);
  }
  assert.match(source, /const HISTORY_TOOLS = new Set\(\['list_sessions'\]\)/);
  assert.equal((source.match(/cindy\.host\.call\(/g) || []).length, 1);
});

test('侧栏快照工具只对页面可见：对话标题和状态不进给 AI 的工具', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'ghost.json'), 'utf8'));
  for (const name of ['board_sidebar_snapshot', 'board_sidebar_wait', 'board_sidebar_open_task']) {
    assert.deepEqual(manifest.mcpApps.ui.tools[name], { visibility: ['app'] }, name);
  }
  assert.deepEqual(manifest.agent.hostTools, ['history']);
  assert.equal(manifest.minCindyVersion, '0.1.161');
});

test('点独立对话打开那个会话', async () => {
  const h = run({ projects: { a: [] }, sessions: [] });
  await h.call('board_sidebar_open_task', { taskId: 'd1', kind: 'dialogue' });
  assert.deepEqual(h.opened, ['session:d1']);
});

test('对话读不到（宿主报错、旧版没有 sessionStatus）时不影响项目任务和伙伴', async () => {
  const failing = run({ projects: { a: [task('a1', 'running')] }, sessions: new Error('HOST_NOT_READY'), companions: [companion('c1', 'running', 1)] });
  assert.deepEqual((await failing.call('board_sidebar_snapshot')).tasks.map((t) => t.id).sort(), ['a1', 'c1']);
  const old = run({ projects: { a: [task('a1', 'running')] } });
  assert.deepEqual((await old.call('board_sidebar_snapshot')).tasks.map((t) => t.id), ['a1']);
});
