'use strict';
// 项目看板 0.15.0 两项新功能自动化测试：
// 1. 首页动态推荐（recommendations）：顶层兜底校验、分层聚焦、清空传 [] 撤下、去重与失败重试、
//    切换语言即时更新、旧宿主降级、隐私保护（不泄露待办/笔记正文与路径）、英文防撞 email 分类。
// 2. 工作目录菜单入口（workdir.menu）：清单与零新增敏感权限校验、10 语标题发布、
//    复用 sessionContext 解析主目录与 worktree（含 Windows 路径）、panel.html 10 语键与占位符对齐。
// 运行：node --test tests/v015-features.test.cjs
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const vm = require('node:vm');

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'ghost.json'), 'utf8'));
const mainSource = fs.readFileSync(path.join(PLUGIN, 'main.js'), 'utf8');
const panelHtml = fs.readFileSync(path.join(PLUGIN, 'ui', 'panel.html'), 'utf8');

const GHOST_LOCALES = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de', 'pt-BR', 'pt-PT'];
const EMAIL_CATEGORY_RE = /email|e-mail|inbox|mail\b|邮件|郵件|メール|메일/i;
const localDay = (offset = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** 严格按宿主 packages/plugin-protocol/src/recommendations.ts 规则校验推荐列表。 */
function assertValidRecommendations(items) {
  assert.ok(Array.isArray(items), 'recommendations must be array');
  assert.ok(items.length <= 24, 'at most 24 items');
  assert.ok(Buffer.byteLength(JSON.stringify(items), 'utf8') <= 65536, 'within 64 KiB');
  const seen = new Set();
  for (const item of items) {
    assert.deepEqual(Object.keys(item).filter((k) => !['id', 'label', 'prompt', 'locales'].includes(k)), [], 'no extra keys');
    assert.match(item.id, /^[a-z0-9][a-z0-9-]{0,63}$/);
    assert.ok(!seen.has(item.id), `duplicate id ${item.id}`);
    seen.add(item.id);
    assert.ok(typeof item.label === 'string' && item.label.trim().length > 0 && item.label.length <= 120);
    assert.ok(typeof item.prompt === 'string' && item.prompt.trim().length > 0 && item.prompt.length <= 8000);
    if (item.locales !== undefined) {
      for (const [loc, entry] of Object.entries(item.locales)) {
        assert.ok(GHOST_LOCALES.includes(loc), `invalid locale ${loc}`);
        assert.deepEqual(Object.keys(entry).sort(), ['label', 'prompt']);
        assert.ok(typeof entry.label === 'string' && entry.label.trim().length > 0 && entry.label.length <= 120);
        assert.ok(typeof entry.prompt === 'string' && entry.prompt.trim().length > 0 && entry.prompt.length <= 8000);
      }
    }
  }
}

let worker;
let nextRpcId = 1;
const pendingRpc = new Map();

before(() => {
  worker = spawn(process.execPath, [path.join(PLUGIN, manifest.node.entry)], { stdio: ['pipe', 'pipe', 'inherit'] });
  readline.createInterface({ input: worker.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    pendingRpc.get(msg.id)?.(msg);
    pendingRpc.delete(msg.id);
  });
});

after(() => {
  worker?.kill();
});

function callWorker(method, params) {
  return new Promise((resolve) => {
    const id = nextRpcId++;
    pendingRpc.set(id, (msg) => resolve(msg.error ? { ok: false, message: msg.error.message } : { ok: true, result: msg.result }));
    worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function mkProject(label, files = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-v015-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content, 'utf8');
  }
  return { id: dir, label };
}

function bootMain({ projects = [], tasksByDir = {}, kv = {}, locale = 'zh-CN', withRecommendations = true, recResponse = () => ({ ok: true }) }) {
  const store = { kv: JSON.parse(JSON.stringify(kv)) };
  const recCalls = [];
  const uiTitles = [];
  const toolResults = new Map();
  let hostMessage;
  let callSeq = 1;

  const cindy = {
    onHostMessage: (fn) => { hostMessage = fn; },
    request: async () => ({ ok: true, context: { locale } }),
    ping: async () => ({ ok: true, id: 'x', nativeUiConsumers: [] }),
    send: (msg) => {
      if (msg.type === 'tool-result') {
        toolResults.get(msg.callId)?.(msg);
        toolResults.delete(msg.callId);
      }
      return Promise.resolve({ ok: true });
    },
    targets: { list: async () => ({ targets: projects.map((p) => ({ kind: 'project', id: p.id, label: p.label, detail: p.id })) }) },
    observe: { projectTasks: async ({ project }) => ({ tasks: tasksByDir[project] || [] }) },
    node: { request: ({ method, params }) => callWorker(method, params) },
    ui: {
      hasConsumers: () => false,
      updateContribution: async (id, build) => {
        uiTitles.push([id, build().title]);
        return { ok: true, observed: true };
      },
    },
    ...(withRecommendations ? {
      recommendations: async (items) => {
        recCalls.push(JSON.parse(JSON.stringify(items)));
        return recResponse(items, recCalls.length);
      },
    } : {}),
  };

  const fakeFetch = async (_url, init) => {
    if (init?.method === 'PUT') {
      store.kv = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => store.kv };
    }
    return { ok: true, status: 200, json: async () => store.kv };
  };

  const api = new Function('cindy', 'BroadcastChannel', 'fetch', `${mainSource}
return { refreshDue, buildRecommendations, syncRecommendations, locate, panelSnapshot, publishEntryTitles, setArchived };`)(
    cindy,
    class { postMessage() {} },
    fakeFetch,
  );

  const callTool = (tool, args) => new Promise((resolve) => {
    const callId = `c-${callSeq++}`;
    toolResults.set(callId, resolve);
    hostMessage({ type: 'tool-call', callId, tool, args });
  });

  return { api, store, recCalls, uiTitles, callTool, message: (m) => hostMessage(m) };
}

test('0.15.0 清单、图标、whenToUse、零新增敏感权限与顶层 recommendations 契约校验', () => {
  assert.equal(manifest.version, '0.15.0');
  assert.equal(manifest.minCindyVersion, '0.1.161');
  assert.ok(typeof manifest.releaseNotes === 'string' && manifest.releaseNotes.trim().length > 0);
  assert.ok(!/[\u4e00-\u9fff]/.test(manifest.releaseNotes), 'releaseNotes 保持单语言英文');
  assert.ok(manifest.whenToUse.length <= 300);
  assert.ok(fs.statSync(path.join(PLUGIN, manifest.icon)).size <= 180 * 1024);

  for (const file of Object.values(manifest.locales)) {
    const loc = JSON.parse(fs.readFileSync(path.join(PLUGIN, file), 'utf8'));
    if (loc.whenToUse) assert.ok(loc.whenToUse.length <= 300, `${file} whenToUse <= 300`);
  }

  // 绝不新增敏感权限或 context 能力
  assert.deepEqual(manifest.mcpApps.host.capabilities, ['draft']);
  assert.equal(manifest.notify, undefined);
  assert.equal(manifest.badge, undefined);
  assert.equal(manifest.confirm, undefined);
  assert.equal(manifest.network, undefined);
  assert.equal(manifest.fs, undefined);
  assert.equal(manifest.tools.length, 19);
  for (const t of manifest.tools) {
    if (t.name !== 'board_complete') assert.equal(t.approval, undefined, `${t.name} must not set auto approval`);
  }

  // 工作目录菜单入口声明正确
  const wd = manifest.mcpApps.host.contributions.find((c) => c.id === 'workdir-board');
  assert.deepEqual(wd, {
    id: 'workdir-board',
    title: 'This Project',
    position: 'workdir.menu',
    view: 'panel',
    presentation: 'popover',
    arguments: { mode: 'workdir' },
  });

  // 顶层冷启动兜底 recommendations 严格符合宿主协议
  assert.ok(Array.isArray(manifest.recommendations) && manifest.recommendations.length >= 1);
  assertValidRecommendations(manifest.recommendations);
  for (const loc of GHOST_LOCALES) {
    assert.ok(manifest.recommendations[0].locales[loc], `missing locale ${loc}`);
  }
});

test('首页动态推荐：分层聚焦（第一梯队优先 → 第二梯队接棒 → 清空传 [] 撤下）与隐私/防撞车边界', async () => {
  const yesterday = localDay(-1);
  const today = localDay(0);
  const secretTodo = 'SECRET_API_KEY_998811 私有核心算法方案';
  const secretNote = 'INTERNAL_CLIENT_NDA_774422 机密客户报价';
  const appProj = await mkProject('AlphaCore', {
    '.cindy/todos.md': [
      `- [ ] ${secretTodo} 📅 ${yesterday}`,
      `- [ ] 今天要交的版本 📅 ${today}`,
      '- [ ] 已完工关联任务待办',
    ].join('\n') + '\n',
    '.cindy/.knowledge-candidates/candidates.json': JSON.stringify([
      { id: 'c1', kind: 'term', file: 'terms.md', text: '业务术语', evidence: 'code', createdAt: Date.now() },
    ]),
  });
  const inboxProj = await mkProject('收集箱', {
    '.cindy/todos.md': '- [ ] 临时想法一\n',
    '.cindy/project-knowledge/notes.md': `## 2026-12-14 10:00 #a1b2c3\n\n${secretNote}\n`,
  });

  const now = Date.now();
  const h = bootMain({
    projects: [appProj, inboxProj],
    tasksByDir: {
      [appProj.id]: [{ id: 'task-1', title: '完成模块', status: 'done', archived: false, lastActivityAt: now }],
    },
    kv: {
      todoLinks: {
        [appProj.id]: {
          '已完工关联任务待办': { taskId: 'task-1', createdAt: now - 1000 },
        },
      },
    },
  });

  // 1. 四类都有时，分层聚焦只推第一梯队（due-todos + tickable-todos）
  await h.api.refreshDue();
  assert.equal(h.recCalls.length, 1);
  const tier1 = h.recCalls[0];
  assertValidRecommendations(tier1);
  assert.deepEqual(tier1.map((x) => x.id), ['due-todos', 'tickable-todos']);
  assert.match(tier1[0].label, /1 条过期.*1 条今天到期/);
  assert.match(tier1[1].label, /1 条已完工待办/);

  // 隐私保护：绝不出现具体待办正文、笔记原文、路径或项目名
  const rawTier1 = JSON.stringify(tier1);
  assert.ok(!rawTier1.includes('SECRET_API_KEY_998811'));
  assert.ok(!rawTier1.includes('INTERNAL_CLIENT_NDA_774422'));
  assert.ok(!rawTier1.includes(appProj.id));
  assert.ok(!rawTier1.includes('AlphaCore'));

  // 2. 状态无变化时不再重复调用 cindy.recommendations
  await h.api.refreshDue();
  assert.equal(h.recCalls.length, 1);

  // 3. 切语言（en）立即重推英文文案
  h.message({ type: 'host-context-changed', context: { locale: 'en' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.recCalls.length, 2);
  assertValidRecommendations(h.recCalls[1]);
  assert.match(h.recCalls[1][0].label, /1 overdue and 1 due-today/i);

  // 4. 清空第一梯队（勾完到期和可勾待办），自动切到第二梯队（收集箱待分拣 + 知识候选）
  await fsp.writeFile(path.join(appProj.id, '.cindy/todos.md'), '- [x] 全部搞定 ✅ ' + today + '\n');
  await h.api.refreshDue();
  assert.equal(h.recCalls.length, 3);
  const tier2 = h.recCalls[2];
  assertValidRecommendations(tier2);
  assert.deepEqual(tier2.map((x) => x.id), ['triage-capture', 'review-knowledge']);
  // 收集箱 1 条待办 + 1 条资料 = 2 条；英文文案刻意避开 inbox，不命中 email 分类
  const triage = tier2[0];
  assert.match(triage.locales['zh-CN'].label, /2 条/);
  assert.ok(!EMAIL_CATEGORY_RE.test(`${triage.locales.en.label} ${triage.locales.en.prompt}`), 'triage en copy must not match email regex');
  assert.match(tier2[1].locales['zh-CN'].label, /1 条待确认/);
  assert.ok(!JSON.stringify(tier2).includes('INTERNAL_CLIENT_NDA_774422'));

  // 5. 归档项目后，且清空收集箱 → 全部无事，明确传 [] 撤下全部推荐
  await fsp.writeFile(path.join(inboxProj.id, '.cindy/todos.md'), '');
  await fsp.writeFile(path.join(inboxProj.id, '.cindy/project-knowledge/notes.md'), '');
  await h.api.setArchived({ dir: appProj.id, archived: true });
  await h.api.refreshDue();
  assert.equal(h.recCalls.length, 4);
  assert.deepEqual(h.recCalls[3], []);
});

test('首页动态推荐：宿主返回失败时不锁死缓存、下次重试；旧宿主缺少接口时静默降级', async () => {
  const proj = await mkProject('P1', { '.cindy/todos.md': `- [ ] 期限项 📅 ${localDay(0)}\n` });
  let attempt = 0;
  const h = bootMain({
    projects: [proj],
    recResponse: () => (++attempt === 1 ? { ok: false, errorCode: 'INTERNAL' } : { ok: true }),
  });
  await h.api.refreshDue();
  assert.equal(h.recCalls.length, 1);
  // 第一次失败，第二次内容相同也必须重试
  await h.api.refreshDue();
  assert.equal(h.recCalls.length, 2);
  // 第二次成功后，第三次内容相同则跳过
  await h.api.refreshDue();
  assert.equal(h.recCalls.length, 2);

  // 旧宿主无 cindy.recommendations
  const old = bootMain({ projects: [proj], withRecommendations: false });
  await assert.doesNotReject(() => old.api.refreshDue());
});

test('工作目录菜单：10 语标题发布、复用 sessionContext 识别主目录/worktree/Windows 路径', async () => {
  const proj = await mkProject('MyApp', { '.cindy/todos.md': '- [ ] 写单测\n' });
  const h = bootMain({ projects: [proj], locale: 'zh-CN' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(h.uiTitles.some(([id, t]) => id === 'workdir-board' && t === '本项目看板'));

  h.message({ type: 'host-context-changed', context: { locale: 'ja' } });
  assert.ok(h.uiTitles.some(([id, t]) => id === 'workdir-board' && t === 'このプロジェクト'));

  // 复用 session_context.workdir 定位主目录和 worktree
  const mainLoc = await h.api.locate({ session_context: { workdir: proj.id, workdir_is_local: true } });
  assert.equal(mainLoc.project.id, proj.id);
  const wtDir = path.join(proj.id, '.cindy-worktrees', 'feat-a');
  const wtLoc = await h.api.locate({ session_context: { workdir: wtDir, workdir_is_local: true } });
  assert.equal(wtLoc.project.id, proj.id);
  assert.notEqual(wtLoc.workdir, proj.id);

  // 远程目录不识别为本机项目
  const remoteLoc = await h.api.locate({ session_context: { workdir: proj.id, workdir_is_local: false } });
  assert.equal(remoteLoc.project, null);

  // Windows 反斜杠路径兼容
  const winHost = bootMain({ projects: [{ id: 'C:\\Users\\dev\\MyProj', label: 'MyProj' }] });
  const winWt = await winHost.api.locate({ session_context: { workdir: 'C:\\Users\\dev\\MyProj\\.cindy-worktrees\\w1\\', workdir_is_local: true } });
  assert.equal(winWt.project?.id, 'C:\\Users\\dev\\MyProj');
});

test('ui/panel.html：10 种语言 STRINGS 键与占位符完全一致，支持 workdir 弹层模式', () => {
  const m = panelHtml.match(/const STRINGS = (\{[\s\S]*?\n\});/);
  assert.ok(m, 'STRINGS found in panel.html');
  const STRINGS = vm.runInNewContext(`(${m[1]})`);
  assert.deepEqual(Object.keys(STRINGS).sort(), [...GHOST_LOCALES].sort());
  const baseKeys = Object.keys(STRINGS.en).sort();
  const ph = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join(',');
  for (const [lang, dict] of Object.entries(STRINGS)) {
    assert.deepEqual(Object.keys(dict).sort(), baseKeys, `${lang} keys mismatch`);
    for (const k of baseKeys) {
      assert.ok(typeof dict[k] === 'string' && dict[k].trim().length > 0, `${lang}.${k} empty`);
      assert.equal(ph(dict[k]), ph(STRINGS.en[k]), `${lang}.${k} placeholder mismatch`);
    }
  }
  assert.match(panelHtml, /mode === 'workdir'/);
  assert.match(panelHtml, /workdirHeader/);
  assert.match(panelHtml, /workdirPortsBar/);
});
