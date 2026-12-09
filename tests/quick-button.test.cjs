'use strict';
// 输入框工具栏「待办」按钮：在假宿主里运行 main.js，检查按任务发布的标题（带任务所在项目的未完成待办数）。
// 运行：node --test tests/*.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const source = fs.readFileSync(path.join(PLUGIN, 'main.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'ghost.json'), 'utf8'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// projects: { 目录: { tasks: [任务 ID], todos: 未完成待办条数 } }
function run({ projects, consumers, locale = 'en' }) {
  let hostMessage;
  const titles = []; // [sessionId, 标题]
  const cindy = {
    onHostMessage: (fn) => { hostMessage = fn; },
    request: async () => ({ ok: true, context: { locale } }),
    ping: async () => ({ ok: true, id: 'x', nativeUiConsumers: consumers }),
    send: async () => ({ ok: true }),
    targets: { list: async () => ({ targets: Object.keys(projects).map((id) => ({ id, label: id, detail: id })) }) },
    observe: { projectTasks: async ({ project }) => ({ tasks: projects[project].tasks.map((id) => ({ id, status: 'idle' })) }) },
    node: {
      request: async ({ method, params }) => {
        if (method !== 'project/references') return { ok: false, message: 'unexpected' };
        return { ok: true, result: { knowledge: [], notes: false, todos: Array.from({ length: projects[params.dir].todos }, (_, i) => ({ line: i + 1, text: `t${i}`, group: '' })) } };
      },
    },
    ui: {
      hasConsumers: () => true,
      updateContribution: async (id, build, target) => {
        if (id === 'composer-quick') titles.push([target?.sessionId, build().title]);
        return { ok: true, observed: true };
      },
    },
  };
  new Function('cindy', 'BroadcastChannel', 'fetch', source)(cindy, class { postMessage() {} }, async () => ({ json: async () => ({}) }));
  const latest = () => Object.fromEntries(titles);
  return { titles, latest, message: (msg) => hostMessage(msg) };
}
const quick = (sessionId) => ({ id: 'composer-quick', sessionId });

test('清单：工具栏按钮在 composer.toolbar，以弹出层打开本项目看板页的紧凑模式', () => {
  const entry = manifest.mcpApps.host.contributions.find((c) => c.id === 'composer-quick');
  assert.deepEqual(entry, { id: 'composer-quick', title: 'To-dos', position: 'composer.toolbar', view: 'panel', presentation: 'popover', arguments: { mode: 'compact' } });
});

test('按任务发布标题：带任务所在项目的未完成待办数；没有待办或认不出项目时只写「待办」', async () => {
  const h = run({
    projects: { '/a': { tasks: ['s1'], todos: 3 }, '/b': { tasks: ['s2'], todos: 0 } },
    consumers: [quick('s1'), quick('s2'), quick('s3'), { id: 'panel-header', sessionId: 's9' }],
  });
  await wait(700);
  assert.deepEqual(h.latest(), { s1: 'To-dos 3', s2: 'To-dos', s3: 'To-dos' });
});

test('显示按钮的任务变了、界面语言变了，都重新发布', async () => {
  const h = run({ projects: { '/a': { tasks: ['s1', 's2'], todos: 2 } }, consumers: [quick('s1')] });
  await wait(700);
  assert.deepEqual(h.latest(), { s1: 'To-dos 2' });
  h.message({ type: 'ui-consumers', consumers: [quick('s2')] });
  await wait(700);
  assert.equal(h.latest().s2, 'To-dos 2');
  h.message({ type: 'host-context-changed', context: { locale: 'zh-CN' } });
  await wait(700);
  assert.equal(h.titles.at(-1)[1], '待办 2');
});

test('没有任务在显示按钮时不读项目', async () => {
  const h = run({ projects: { '/a': { tasks: ['s1'], todos: 2 } }, consumers: [] });
  await wait(700);
  assert.deepEqual(h.titles, []);
});
