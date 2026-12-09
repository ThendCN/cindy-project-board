'use strict';
// 任务右键「提取知识到项目看板」：在假宿主里运行 main.js，检查菜单标题、发给哪条任务、发什么，以及出错时的处理。
// 运行：node --test tests/*.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const source = fs.readFileSync(path.join(PLUGIN, 'main.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'ghost.json'), 'utf8'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run({ locale = 'zh-CN', send = true } = {}) {
  let hostMessage;
  const results = new Map();
  const titles = []; // [入口 id, 标题]
  const sent = [];
  const cindy = {
    onHostMessage: (fn) => { hostMessage = fn; },
    request: async () => ({ ok: true, context: { locale } }),
    ping: async () => ({}),
    targets: {
      list: async () => ({ targets: [] }),
      ...(send ? { send: async (req) => { sent.push(req); return { taskId: req.target.id, delivery: 'queued' }; } } : {}),
    },
    ui: {
      hasConsumers: () => true,
      updateContribution: async (id, build) => { titles.push([id, build().title]); return { ok: true, observed: true }; },
    },
    send: async (message) => {
      if (message.type === 'tool-result') results.set(message.callId, message);
      return { ok: true };
    },
  };
  new Function('cindy', 'BroadcastChannel', 'fetch', source)(cindy, class { postMessage() {} }, async () => ({ json: async () => ({}) }));
  let seq = 0;
  async function call(tool, args = {}) {
    const callId = `c${++seq}`;
    hostMessage({ type: 'tool-call', callId, tool, args });
    for (let i = 0; i < 200 && !results.has(callId); i++) await wait(5);
    const res = results.get(callId);
    return res.result.isError ? { error: res.result.content[0].text } : res.result.structuredContent;
  }
  return { titles, sent, call, message: (msg) => hostMessage(msg) };
}
const menuTitles = (h) => h.titles.filter(([id]) => id === 'extract-knowledge').map(([, title]) => title);

test('清单：菜单项在 session.menu，调用的工具只对页面可见、AI 看不到', () => {
  const entry = manifest.mcpApps.host.contributions.find((c) => c.id === 'extract-knowledge');
  assert.deepEqual(entry, { id: 'extract-knowledge', title: 'Extract knowledge to Project Board (asks the AI in this task)', position: 'session.menu', tool: 'board_extract_knowledge' });
  assert.deepEqual(manifest.mcpApps.ui.tools.board_extract_knowledge, { visibility: ['app'] });
  assert.ok(manifest.tools.some((t) => t.name === 'board_extract_knowledge'));
});

test('点菜单：往菜单所在的那条任务发一条消息，请它的 AI 用 propose_knowledge 提交候选；语言跟随界面', async () => {
  const h = run({ locale: 'zh-CN' });
  await wait(20);
  const res = await h.call('board_extract_knowledge', { cindy_ui: { sessionId: 'task-1' } });
  assert.deepEqual(res, { sent: true, taskId: 'task-1', delivery: 'queued' });
  assert.equal(h.sent.length, 1);
  const [req] = h.sent;
  assert.deepEqual(req.target, { kind: 'task', id: 'task-1' });
  assert.match(req.requestKey, /^extract-task-1-\d+$/);
  assert.match(req.text, /propose_knowledge/);
  assert.match(req.text, /ghost_id: project-board/);
  assert.match(req.text, /list_projects/);
  assert.match(req.text, /不要直接改 \.cindy\/project-knowledge\//);

  h.message({ type: 'host-context-changed', context: { locale: 'en-US' } });
  await h.call('board_extract_knowledge', { cindy_ui: { sessionId: 'task-2' } });
  assert.match(h.sent[1].text, /^Look back over the conversation in this task/);
  assert.equal(h.sent[1].target.id, 'task-2');
});

test('菜单标题按界面语言发布，切换语言后马上重发；10 种语言都有标题和提示词', async () => {
  const h = run({ locale: 'ja' });
  await wait(20);
  assert.equal(menuTitles(h).at(-1), 'ナレッジをプロジェクトボードに抽出（このタスクの AI が整理します）');
  h.message({ type: 'host-context-changed', context: { locale: 'zh-Hant-TW' } });
  assert.equal(menuTitles(h).at(-1), '提取知識到專案看板（會在這個任務裡讓 AI 整理）');
  h.message({ type: 'host-context-changed', context: { locale: 'xx' } });
  assert.equal(menuTitles(h).at(-1), 'Extract knowledge to Project Board (asks the AI in this task)');
  for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'pt-BR', 'pt-PT']) {
    const one = run({ locale });
    await wait(10);
    await one.call('board_extract_knowledge', { cindy_ui: { sessionId: 's' } });
    assert.match(one.sent[0].text, /propose_knowledge/, locale);
    assert.match(one.sent[0].text, /list_projects/, locale);
  }
});

test('没有任务身份或宿主太旧时报错，不发任何消息', async () => {
  const h = run();
  await wait(20);
  assert.deepEqual(await h.call('board_extract_knowledge', {}), { error: 'NO_TASK' });
  assert.deepEqual(await h.call('board_extract_knowledge', { cindy_ui: { sessionId: '' } }), { error: 'NO_TASK' });
  assert.equal(h.sent.length, 0);
  const old = run({ send: false });
  await wait(20);
  assert.deepEqual(await old.call('board_extract_knowledge', { cindy_ui: { sessionId: 'task-1' } }), { error: 'HOST_TOO_OLD' });
});

test('任务标题栏「本项目看板」入口的标题也按界面语言发布', async () => {
  const h = run({ locale: 'zh-CN' });
  await wait(20);
  const panelTitles = () => h.titles.filter(([id]) => id === 'panel-header').map(([, title]) => title);
  assert.equal(panelTitles().at(-1), '本项目看板');
  h.message({ type: 'host-context-changed', context: { locale: 'de-DE' } });
  assert.equal(panelTitles().at(-1), 'Dieses Projekt');
});
