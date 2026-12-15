'use strict';
// 0.15.1 侧栏刷新：心跳不重算项目和任务，任务事件只重读受影响的项目，全量只作兜底；
// 没有事件的状态变化（自动化、看过「刚完成」等）靠一次批量状态查询发现。时间用模拟时钟推进。
const { test, mock, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../project-board-plugin/main.js'), 'utf8');
const START = new Date('2026-12-15T12:00:00').getTime();

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: START }));
afterEach(() => mock.timers.reset());

const settle = async () => { for (let i = 0; i < 300; i++) await Promise.resolve(); };
// 按 100 毫秒一格推进，每格都让异步调用跑完。
async function pass(ms) {
  for (let t = 0; t < ms; t += 100) {
    mock.timers.tick(100);
    await settle();
  }
}

const task = (id, status = 'idle', extra = {}) => ({ id, title: `T-${id}`, status, lastActivityAt: 1, archived: false, ...extra });
const talk = (id, extra = {}) => ({ id, title: `对话-${id}`, workspaceKind: 'dialogue', status: 'active', companion: null, hiddenAt: null, lastActivityAt: 1, workingDir: '/talks', ...extra });
const mate = (id, status) => ({ id, name: `伙伴-${id}`, status, activity: { lastActivityAt: 1 }, lastReplyAt: null });

// projects：{ 目录: 任务[] 或 Error }。calls 记录每类宿主调用，projectTasks 按项目记。
async function boot({ projects, companions = [], sessions = [], statusOverride = {}, watched = true, kv = {} }) {
  const calls = { projects: [], lists: 0, companions: 0, sessions: 0, status: [] };
  const state = { projects, companions, sessions, statusOverride, watched, kv };
  const titles = [];
  const results = new Map();
  let onHost;
  const statusOf = (id) => {
    if (state.statusOverride[id]) return state.statusOverride[id];
    for (const list of Object.values(state.projects)) if (Array.isArray(list)) { const t = list.find((x) => x.id === id); if (t) return t.status; }
    return state.sessions.find((s) => s.id === id)?.live || 'idle';
  };
  const cindy = {
    onHostMessage: (fn) => { onHost = fn; },
    request: async () => ({ context: { locale: 'zh-CN' } }),
    ping: async () => ({}),
    send: (msg) => { if (msg.type === 'tool-result') results.set(msg.callId, msg.result.structuredContent); },
    targets: { list: async () => { calls.lists += 1; return { targets: Object.keys(state.projects).map((id) => ({ id, label: `P${id}`, detail: id })) }; } },
    observe: {
      projectTasks: async ({ project }) => {
        calls.projects.push(project);
        const list = state.projects[project];
        if (list instanceof Error) throw list;
        return { tasks: structuredClone(list) };
      },
      sessionStatus: async ({ sessionIds }) => {
        assert.ok(sessionIds.length > 0 && sessionIds.length <= 200, `${sessionIds.length} ids`);
        calls.status.push(sessionIds);
        return { sessions: sessionIds.map((id) => ({ id, status: statusOf(id) })) };
      },
    },
    host: { call: async () => { calls.sessions += 1; return { content: [{ type: 'text', text: JSON.stringify({ sessions: state.sessions }) }] }; } },
    companions: { list: async () => { calls.companions += 1; return { companions: structuredClone(state.companions) }; }, watch: async () => ({ subscriptionId: 'w' }) },
    node: { request: async ({ params }) => ({ ok: true, result: { todos: state.todos?.[params.dir] || [] } }) },
    ui: {
      hasConsumers: () => state.watched,
      updateContribution: async (id, build) => { if (id === 'sidebar-tasks') titles.push(build().title); return { ok: true }; },
    },
  };
  const fetchFake = async () => ({ ok: true, json: async () => structuredClone(state.kv) });
  new Function('cindy', 'BroadcastChannel', 'fetch', source)(cindy, class { postMessage() {} }, fetchFake);
  await settle();
  let seq = 0;
  let n = 0;
  return {
    calls, state, titles,
    title: () => titles.at(-1),
    // 宿主每次推送都把 seq 加一，心跳也一样（pluginCompanionSlot.ts 的 flush）
    companionsChanged: () => onHost({ type: 'companions-changed', subscriptionId: 'w', seq: ++seq }),
    event: (name, data, dropped) => onHost({ type: 'event', name, data, ...(dropped ? { dropped } : {}) }),
    message: (msg) => onHost(msg),
    page: (tool, args = {}) => { const callId = `c${++n}`; onHost({ type: 'tool-call', callId, tool, args }); return () => results.get(callId); },
    reset: () => { calls.projects.length = 0; calls.lists = 0; calls.companions = 0; calls.sessions = 0; calls.status.length = 0; },
  };
}

const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`/p${i}`, [task(`t${i}`)]]));
// 全量 = 把每个项目都读一遍。
const fulls = (h) => Math.min(...Object.keys(h.state.projects).map((dir) => h.calls.projects.filter((x) => x === dir).length));

test('空闲 2 分钟、只有每 5 秒的心跳：不因心跳重读项目和对话，全量只按兜底间隔', async () => {
  const h = await boot({ projects: many(32) });
  await pass(2000);
  assert.equal(h.calls.projects.length, 32);
  h.reset();
  for (let t = 0; t < 120; t += 5) { h.companionsChanged(); await pass(5000); }
  assert.ok(fulls(h) >= 3 && fulls(h) <= 4, `全量 ${fulls(h)} 次`);
  assert.equal(h.calls.projects.length, fulls(h) * 32);
  assert.equal(h.calls.sessions, fulls(h));
});

test('忙时伙伴推送每秒一次、任务事件不断：全量仍只按兜底间隔，不首尾相接', async () => {
  const h = await boot({ projects: many(32) });
  await pass(2000);
  h.reset();
  for (let t = 0; t < 60; t++) {
    h.companionsChanged();
    h.event('did-approval-end', { sessionId: 't3', requestId: 'r' });
    await pass(1000);
  }
  assert.ok(fulls(h) <= 2, `全量 ${fulls(h)} 次`);
  assert.ok(h.calls.projects.filter((x) => x !== '/p3').length <= 2 * 31);
  assert.ok(h.calls.companions <= 32, `伙伴读了 ${h.calls.companions} 次`);
});

test('伙伴真有变化：2 秒内更新，只读伙伴，不读项目和对话', async () => {
  const h = await boot({ projects: many(5), companions: [mate('c1', 'running')] });
  await pass(4000);
  assert.equal(h.title(), '1 运行中');
  h.reset();
  h.state.companions = [mate('c1', 'awaiting')];
  h.companionsChanged();
  await pass(2000);
  assert.equal(h.title(), '1 待处理');
  assert.equal(h.calls.projects.length, 0);
  assert.equal(h.calls.sessions, 0);
  h.state.companions = [mate('c1', 'unread')];
  h.companionsChanged();
  await pass(2500);
  assert.equal(h.title(), '1 刚完成');
});

for (const [name, status, title] of [['did-approval-start', 'awaiting', '1 待处理'], ['did-turn-end', 'error', '1 出错'], ['did-turn-end', 'done', '1 刚完成'], ['did-turn-start', 'running', '1 运行中']]) {
  test(`任务事件 ${name} → ${status}：2 秒内显示，只重读那个项目`, async () => {
    const h = await boot({ projects: many(8) });
    await pass(2000);
    h.reset();
    h.state.projects['/p5'] = [task('t5', status)];
    for (let i = 0; i < 10; i++) h.event(name, { sessionId: 't5' });
    await pass(2000);
    assert.equal(h.title(), title);
    assert.deepEqual(h.calls.projects, ['/p5']);
    assert.equal(h.calls.sessions, 0);
  });
}

test('看过「刚完成」的任务（切换事件）：2 秒内从标题里消失', async () => {
  const h = await boot({ projects: { '/a': [task('a1', 'done')], '/b': [task('b1')] } });
  await pass(2000);
  assert.equal(h.title(), '1 刚完成');
  h.reset();
  h.state.projects['/a'] = [task('a1', 'idle')];
  h.event('did-session-switched', { sessionId: 'a1', workdir: '/a' });
  await pass(2000);
  assert.equal(h.title(), '任务');
  assert.deepEqual(h.calls.projects, ['/a']);
});

test('切换事件到得比状态落库早：巡检在 12 秒内补上，不等下一次全量', async () => {
  const h = await boot({ projects: { '/a': [task('a1', 'done')], '/b': [task('b1')] } });
  await pass(2000);
  h.event('did-session-switched', { sessionId: 'a1', workdir: '/a' });
  await pass(2000);
  assert.equal(h.title(), '1 刚完成');
  h.state.projects['/a'] = [task('a1', 'idle')];
  h.reset();
  await pass(12000);
  assert.equal(h.title(), '任务');
  assert.deepEqual(h.calls.projects, ['/a']);
});

test('不推送事件的任务（自动化、协同主任务）：状态变化 12 秒内显示，只重读那个项目', async () => {
  const h = await boot({ projects: many(8) });
  await pass(2000);
  h.reset();
  h.state.projects['/p2'] = [task('t2', 'awaiting')];
  await pass(12000);
  assert.equal(h.title(), '1 待处理');
  assert.deepEqual(h.calls.projects, ['/p2']);
});

test('巡检的状态口径和任务列表不同时，不来回跳，也不反复重读', async () => {
  const h = await boot({ projects: { '/a': [task('a1', 'idle')] }, statusOverride: { a1: 'done' } });
  await pass(2000);
  h.reset();
  await pass(25000);
  assert.equal(h.title(), '任务');
  assert.ok(h.calls.projects.length <= 1, `重读 ${h.calls.projects.length} 次`);
});

test('巡检一次最多查 200 条', async () => {
  const h = await boot({ projects: { '/a': Array.from({ length: 180 }, (_, i) => task(`a${i}`)), '/b': Array.from({ length: 180 }, (_, i) => task(`b${i}`)) }, sessions: [talk('d1')] });
  await pass(15000);
  assert.ok(h.calls.status.length >= 2);
});

test('新建任务：按事件里的目录只读那个项目', async () => {
  const h = await boot({ projects: many(6) });
  await pass(2000);
  h.reset();
  h.state.projects['/p1'].push(task('new1', 'running'));
  h.event('did-session-created', { sessionId: 'new1', workdir: '/p1' });
  await pass(2000);
  assert.equal(h.title(), '1 运行中');
  assert.deepEqual(h.calls.projects, ['/p1']);
});

test('在刚加进 Cindy 的项目里新建任务：2 秒内出现', async () => {
  const h = await boot({ projects: many(3) });
  await pass(2000);
  h.state.projects['/fresh'] = [task('f1', 'running')];
  h.event('did-session-created', { sessionId: 'f1', workdir: '/fresh' });
  await pass(2000);
  assert.equal(h.title(), '1 运行中');
});

test('独立对话的事件不读项目；新对话 2 秒内出现', async () => {
  const h = await boot({ projects: many(4), sessions: [talk('d1', { live: 'running' })] });
  await pass(2000);
  assert.equal(h.title(), '1 运行中');
  h.reset();
  h.state.sessions = [talk('d1', { live: 'done' }), talk('d2', { live: 'awaiting' })];
  h.event('did-turn-end', { sessionId: 'd1' });
  h.event('did-session-created', { sessionId: 'd2', workdir: '/talks' });
  await pass(2000);
  assert.equal(h.title(), '1 待处理 · 1 刚完成');
  assert.equal(h.calls.projects.length, 0);
});

test('定位不到的任务（工作目录是 worktree、已隐藏）反复来事件：对话列表只为它读一次', async () => {
  const h = await boot({ projects: many(4) });
  await pass(2000);
  h.reset();
  for (let i = 0; i < 15; i++) { h.event('did-turn-start', { sessionId: 'ghost' }); await pass(1000); }
  assert.equal(h.calls.sessions, 1);
  assert.equal(h.calls.projects.length, 0);
});

test('宿主说丢过事件：补一次全量，但和上一次至少隔 15 秒', async () => {
  const h = await boot({ projects: many(4) });
  await pass(2000);
  h.reset();
  h.event('did-turn-end', { sessionId: 't1' }, 3);
  await pass(9000);
  assert.equal(fulls(h), 0);
  await pass(13000);
  assert.equal(fulls(h), 1);
});

test('子任务用量事件不改变状态，不触发读取', async () => {
  const h = await boot({ projects: many(4) });
  await pass(2000);
  h.reset();
  h.event('did-subagent-usage', { sessionId: 't1' });
  await pass(3000);
  assert.equal(h.calls.projects.length, 0);
});

test('展开的分区长轮询到点不重算全部项目，但能带回新样式', async () => {
  const h = await boot({ projects: many(4), watched: false });
  const first = h.page('board_sidebar_snapshot');
  await pass(200);
  h.reset();
  const waiting = h.page('board_sidebar_wait', { version: first().version });
  h.state.kv = { style: 'c' };
  await pass(25500);
  assert.equal(waiting().style, 'c');
  assert.equal(fulls(h), 0);
});

test('没人看时来的事件不丢：侧栏重新显示后更新那个项目', async () => {
  const h = await boot({ projects: many(4) });
  await pass(2000);
  h.reset();
  h.state.watched = false;
  h.state.projects['/p1'] = [task('t1', 'error')];
  h.event('did-turn-end', { sessionId: 't1' });
  await pass(3000);
  assert.equal(h.calls.projects.length, 0);
  h.state.watched = true;
  h.message({ type: 'ui-consumers', consumers: [] });
  await pass(2000);
  assert.equal(h.title(), '1 出错');
  assert.deepEqual(h.calls.projects, ['/p1']);
});

test('项目目录被删、又恢复：增量读取也记进 skipped 和移出', async () => {
  const h = await boot({ projects: { '/a': [task('a1', 'running')], '/b': [] } });
  await pass(2000);
  h.state.projects['/a'] = new Error('TARGET_UNAVAILABLE');
  h.event('did-turn-end', { sessionId: 'a1' });
  await pass(2000);
  let snap = h.page('board_sidebar_wait', { version: -1 });
  await pass(100);
  assert.deepEqual(snap().skipped.map((x) => x.project.id), ['/a']);
  assert.equal(h.title(), '任务');
  h.state.projects['/a'] = [task('a1', 'done')];
  h.event('did-turn-end', { sessionId: 'a1' });
  await pass(2000);
  snap = h.page('board_sidebar_wait', { version: -1 });
  await pass(100);
  assert.deepEqual(snap().skipped, []);
  assert.equal(h.title(), '1 刚完成');
});

test('看板里改了待办：「可勾」跟着更新，不重读任务', async () => {
  const h = await boot({ projects: { '/a': [task('a1', 'done')], '/b': [task('b1')] }, kv: { todoLinks: { '/a': { 写文档: { taskId: 'a1', createdAt: 1 } } } } });
  h.state.todos = { '/a': [{ line: 1, text: '写文档', title: '写文档' }] };
  await pass(40000);
  assert.equal(h.title(), '1 可勾 · 1 刚完成');
  h.reset();
  h.state.todos = { '/a': [] };
  h.page('board_panel_toggle_todo', { project: '/a', line: 1, text: '写文档', done: true });
  await pass(3000);
  assert.equal(h.title(), '1 刚完成');
  assert.equal(fulls(h), 0);
});

test('很快跑完又马上看过的任务：没有事件也在 12 秒内从标题里消失，不等全量', async () => {
  const h = await boot({ projects: { '/a': [task('a1', 'idle')], '/b': [] } });
  await pass(33000); // 巡检查到过它是空闲；第二次全量刚做完
  h.state.projects['/a'] = [task('a1', 'done')];
  h.event('did-turn-end', { sessionId: 'a1' });
  await pass(2000);
  assert.equal(h.title(), '1 刚完成');
  h.state.projects['/a'] = [task('a1', 'idle')];
  h.reset();
  await pass(12000);
  assert.equal(h.title(), '任务');
  assert.deepEqual(h.calls.projects, ['/a']);
});

test('独立对话很多时，巡检不丢排在后面的状态', async () => {
  const h = await boot({ projects: { '/a': [] }, sessions: Array.from({ length: 150 }, (_, i) => talk(`d${i}`, { live: 'done' })) });
  await pass(2000);
  assert.equal(h.title(), '150 刚完成');
  await pass(12000);
  assert.equal(h.title(), '150 刚完成');
});

test('插件自己的 Node 进程启停不算任务事件，不触发读取', async () => {
  const h = await boot({ projects: many(4) });
  await pass(16500);
  h.reset();
  h.message({ type: 'event', name: 'node-status', entry: 'node/worker.cjs', state: 'stopped' });
  await pass(8000);
  assert.equal(h.calls.projects.length, 0);
});
