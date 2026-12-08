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
  const entryTitles = {}; // 其它原生入口按界面语言发布的标题
  const opened = [];
  const stats = { calls: 0, running: 0, maxRunning: 0 };
  const host = { consumers };
  const lists = { companions: 0, sessions: 0, calls: [] }; // 伙伴、对话接口被调用的次数和参数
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
      openSession: async ({ sessionId }) => { opened.push(`session:${sessionId}`); return { opened: true }; },
      sessionStatus: async ({ sessionIds }) => ({ sessions: sessionIds.filter((id) => statuses[id]).map((id) => ({ id, status: statuses[id] })) }),
    } : undefined,
    companions: companions ? {
      list: async () => { lists.companions += 1; if (companions instanceof Error) throw companions; return { companions, observedAt: 1 }; },
      open: async ({ companionId }) => { opened.push(`companion:${companionId}`); return { opened: true }; },
      watch: async () => ({ subscriptionId: 'w1' }),
    } : undefined,
    host: sessions ? {
      call: async (server, tool, args) => {
        lists.sessions += 1;
        lists.calls.push({ server, tool, args });
        if (sessions instanceof Error) throw sessions;
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, sessions }) }] };
      },
    } : undefined,
    ui: {
      hasConsumers: (id) => id === 'sidebar-tasks' && host.consumers,
      updateContribution: async (id, build) => {
        if (!host.consumers) return { ok: true, observed: false };
        if (id !== 'sidebar-tasks') { entryTitles[id] = build().title; return { ok: true, observed: true }; }
        titles.push(build().title);
        return { ok: true, observed: true };
      },
    },
    send: async (message) => {
      if (message.type === 'tool-result') results.set(message.callId, message);
      return { ok: true };
    },
  };
  const fakeFetch = async (url) => {
    assert.equal(url, '/kv');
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
  return { titles, entryTitles, opened, stats, host, lists, call, results, kv, event: (name) => hostMessage({ type: 'event', name }), message: (msg) => hostMessage(msg) };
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

test('其它原生入口的标题按界面语言发布，语言切换后跟着变', async () => {
  const h = run({ projects: {}, locale: 'zh-CN' });
  await wait(20);
  assert.equal(h.entryTitles['panel-header'], '本项目看板');
  assert.match(h.entryTitles['extract-knowledge'], /会在这条任务里让 AI 整理/);
  h.message({ type: 'host-context-changed', context: { locale: 'de-AT' } });
  assert.equal(h.entryTitles['panel-header'], 'Dieses Projekt');
});

test('伙伴和独立对话也进快照：伙伴有未读算刚完成，离线和空闲不列；对话只取侧栏「对话」分组里有状态的', async () => {
  const h = run({
    projects: { a: [task('a1', 'running', 5)] },
    companions: [
      { id: 'c1', name: '日常工作助理', status: 'awaiting', lastReplyAt: 8 },
      { id: 'c2', name: '写作', status: 'unread', lastReplyAt: 3 },
      { id: 'c3', name: '离线的', status: 'offline' },
      { id: 'c4', name: '闲着', status: 'idle' },
    ],
    sessions: [
      { id: 'd1', title: '随便聊聊', workspaceKind: 'dialogue', status: 'active', lastActivityAt: new Date(7).toISOString() },
      { id: 'd2', title: '空闲对话', workspaceKind: 'dialogue', status: 'active', lastActivityAt: new Date(6).toISOString() },
      { id: 'd3', title: '伙伴的对话', workspaceKind: 'dialogue', status: 'active', companion: { id: 'c1' } },
      { id: 'd4', title: '藏起来的', workspaceKind: 'dialogue', status: 'active', hiddenAt: '2026-12-01T00:00:00Z' },
      { id: 'd5', title: '归档的', workspaceKind: 'dialogue', status: 'archived' },
      { id: 'p1', title: '项目任务', workspaceKind: 'project', status: 'active' },
    ],
    statuses: { d1: 'error', d2: 'idle', d3: 'running', d4: 'running', d5: 'running', p1: 'running' },
  });
  const snap = await h.call('board_sidebar_snapshot');
  assert.deepEqual(snap.tasks.map((t) => [t.kind || 'task', t.id, t.status]), [['companion', 'c1', 'awaiting'], ['dialogue', 'd1', 'error'], ['task', 'a1', 'running'], ['companion', 'c2', 'done']]);
  assert.deepEqual(snap.counts, { awaiting: 1, error: 1, running: 1, done: 1 });
  assert.deepEqual(snap.tasks[0].project, { id: '@companions', label: '' });
  assert.equal(snap.tasks[1].title, '随便聊聊');
  const { server, tool, args } = h.lists.calls[0];
  assert.deepEqual([server, tool, args.device, args.time_field], ['cindy_helper', 'list_sessions', 'local', 'activity']);
  assert.ok(Date.now() - Date.parse(args.from) > 6 * 86400000, '只看最近 7 天');
});

test('点伙伴打开伙伴对话，点独立对话打开那个会话', async () => {
  const h = run({ projects: { a: [] }, companions: [], sessions: [] });
  await h.call('board_sidebar_open_task', { taskId: 'c1', kind: 'companion' });
  await h.call('board_sidebar_open_task', { taskId: 'd1', kind: 'dialogue' });
  await h.call('board_sidebar_open_task', { taskId: 't1', kind: 'task' });
  assert.deepEqual(h.opened, ['companion:c1', 'session:d1', 't1']);
});

test('伙伴或对话读不到时不影响项目任务', async () => {
  const h = run({ projects: { a: [task('a1', 'running')] }, companions: Object.assign(new Error('x'), { code: 'PERMISSION_DENIED' }), sessions: new Error('HOST_NOT_READY') });
  const snap = await h.call('board_sidebar_snapshot');
  assert.equal(snap.error, undefined);
  assert.deepEqual(snap.tasks.map((t) => t.id), ['a1']);
});

test('伙伴有变化时重算，心跳（seq 没变）不重算', async () => {
  const h = run({ projects: { a: [] }, companions: [] });
  await h.call('board_sidebar_snapshot');
  await wait(1200);
  const before = h.lists.companions;
  h.message({ type: 'companions-changed', subscriptionId: 'w1', seq: 1 });
  await wait(1200);
  assert.equal(h.lists.companions, before + 1);
  h.message({ type: 'companions-changed', subscriptionId: 'w1', seq: 1 });
  await wait(1200);
  assert.equal(h.lists.companions, before + 1);
});
