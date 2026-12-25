'use strict';
// 0.19.0：项目守则。验收步骤和安全底线的识别、起草、逐条确认、预览写入，以及 AGENTS.md / CLAUDE.md 里的指向。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
require('./temp-state-dir.cjs');

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const VERIFY = '.agents/skills/verify/SKILL.md';
const SECURITY = 'docs/SECURITY.md';
const DRAFTS = '.cindy/.knowledge-candidates/rules.json';
const today = '2026-12-25';
const lang = 'zh-CN';

let worker;
let nextId = 1;
const waiting = new Map();
before(() => {
  worker = spawn(process.execPath, [path.join(PLUGIN, 'node', 'worker.cjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
  readline.createInterface({ input: worker.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  });
});
after(() => worker.kill());

const request = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  waiting.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)));
  worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: `project/${method}`, params }) + '\n');
});

function makeProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-019-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const has = (dir, rel) => fs.existsSync(path.join(dir, rel));
const rules = async (dir) => (await request('snapshot', { dir })).rules;
/** 项目里全部文件的路径、类型和内容指纹（不含候选区），用来证明一个字都没动。 */
function fingerprint(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).filter((rel) => !rel.includes('.knowledge-candidates')).sort().map((rel) => {
    const stat = fs.lstatSync(path.join(dir, rel));
    return [rel, stat.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex') : stat.isSymbolicLink() ? fs.readlinkSync(path.join(dir, rel)) : 'dir', stat.isFile() ? stat.mtimeMs : 0];
  });
}
async function settle(dir, target) {
  for (const r of (await rules(dir)).drafts.filter((x) => x.target === target && !x.accepted)) await request('accept-rule', { dir, id: r.id, today, ...(r.question ? { text: '先问我' } : {}) });
}
async function write(dir, target = null) {
  const plan = await request('preview-rules', { dir, target, lang });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  return { plan, res: await request('write-rules', { dir, target, lang, token: plan.token }) };
}
const item = (section, text, evidence = 'README.md:1') => ({ section, text, evidence });

test('走通：没有文件 → 起草 → 改一条、忽略一条、确认其余 → 写入并加好指向 → 显示已有', async () => {
  const dir = makeProject({ 'AGENTS.md': '# 说明\n\n原来的内容\n' });
  assert.equal((await rules(dir)).security.state, 'none');
  const r = await request('propose-rules', { dir, target: 'security', items: [item('never', '不碰老环境'), item('ask', '删数据'), item('allowed', '跑测试'), item('never', '不要的一条')], questions: [{ section: 'ask', question: '周末能不能上线？' }] });
  assert.deepEqual([r.accepted, r.waiting, r.rejected], [5, 5, []]);
  assert.equal(has(dir, SECURITY), false);
  assert.equal(read(dir, '.cindy/.knowledge-candidates/.gitignore'), '*\n');

  const [a, b, c, d, q] = (await rules(dir)).drafts;
  await request('accept-rule', { dir, id: a.id, text: '不碰老环境，只读也先问', section: 'ask', today });
  await request('reject-rules', { dir, ids: [d.id] });
  await request('accept-rule', { dir, id: b.id, today });
  await request('accept-rule', { dir, id: c.id, today });
  assert.deepEqual(await request('preview-rules', { dir, target: 'security', lang }), { ok: false, code: 'PENDING' });
  await assert.rejects(request('accept-rule', { dir, id: q.id, today }), /text must be/); // 问题没回答不能算确认
  await request('accept-rule', { dir, id: q.id, text: '可以，先说一声', today });

  const { plan, res } = await write(dir, 'security');
  assert.deepEqual(res, { ok: true, files: [SECURITY, 'AGENTS.md', 'CLAUDE.md'] });
  assert.equal(read(dir, SECURITY), plan.file.content);
  assert.equal(read(dir, SECURITY), '# 安全底线\n\n## 先问再做\n\n- 不碰老环境，只读也先问（出处：README.md:1）\n- 删数据（出处：README.md:1）\n- 周末能不能上线？ 可以，先说一声（出处：用户 2026-12-25 确认）\n\n## 可以直接做\n\n- 跑测试（出处：README.md:1）\n');
  assert.equal(read(dir, 'AGENTS.md'), '# 说明\n\n原来的内容\n\n## 项目守则\n\n- 安全底线：`docs/SECURITY.md`（动手前先读）\n');
  assert.equal(read(dir, 'CLAUDE.md'), '@AGENTS.md\n');
  const after = await rules(dir);
  assert.deepEqual(after.security, { state: 'ready', path: SECURITY, pointed: true });
  assert.deepEqual(after.drafts, []);
  assert.deepEqual((await request('summary', { dir })).rules, { verify: 'none', security: 'ready', drafts: 0 });
});

test('验收步骤：写成技能文件，Claude Code 那边也读得到；第二份的指向并到同一节', async () => {
  const dir = makeProject();
  await request('propose-rules', { dir, target: 'security', items: [item('never', 'x')] });
  await settle(dir, 'security');
  await write(dir, 'security');
  await request('propose-rules', { dir, target: 'verify', items: [item('后端测试', '跑：\n\n```bash\nnpm test\n```'), item('# 页面', '- 打开首页'), item('后端测试', '再看日志')] });
  await settle(dir, 'verify');
  const { plan } = await write(dir, 'verify');
  assert.equal(plan.link.path, '.claude/skills/verify');
  assert.equal(read(dir, VERIFY), '---\nname: verify\ndescription: 改完这个项目、准备回报或上线前，照这里的步骤验收。\n---\n\n# 验收步骤\n\n## 后端测试\n\n跑：\n\n```bash\nnpm test\n```\n\n（出处：README.md:1）\n\n- 再看日志（出处：README.md:1）\n\n## 页面\n\n- 打开首页（出处：README.md:1）\n');
  assert.match(read(dir, '.claude/skills/verify/SKILL.md'), /^---\nname: verify\n/);
  assert.equal(read(dir, 'AGENTS.md'), '## 项目守则\n\n- 安全底线：`docs/SECURITY.md`（动手前先读）\n- 验收步骤：`.agents/skills/verify/SKILL.md`（改完照着验）\n');
  // 重复执行：没有要加的，说明文件不变
  const before = fingerprint(dir);
  assert.deepEqual((await write(dir)).plan.pointers, []);
  assert.deepEqual(fingerprint(dir), before);
});

test('已有文件的项目：认得出、能打开，起草和写入都拒绝，原文件一字未动', async () => {
  const dir = makeProject({ [VERIFY]: '我自己写的验收\n', [SECURITY]: '# 我的底线\r\n', 'AGENTS.md': '见 `.agents/skills/verify` 和 docs/SECURITY.md\n', 'CLAUDE.md': '@AGENTS.md\n' });
  const before = fingerprint(dir);
  const status = await rules(dir);
  assert.deepEqual([status.verify, status.security], [{ state: 'ready', path: VERIFY, pointed: true }, { state: 'ready', path: SECURITY, pointed: true }]);
  assert.equal((await request('read-rule', { dir, path: VERIFY })).content, '我自己写的验收\n');
  for (const target of ['verify', 'security']) {
    await assert.rejects(request('propose-rules', { dir, target, items: [item('never', 'x')] }), /already exists/);
    assert.equal((await request('preview-rules', { dir, target, lang })).code, 'EXISTS');
    assert.equal((await request('write-rules', { dir, target, lang, token: '' })).code, 'EXISTS');
  }
  await write(dir);
  assert.deepEqual(fingerprint(dir), before);
});

test('草稿期间别处建了同名文件：预览和写入都不覆盖', async () => {
  const dir = makeProject();
  await request('propose-rules', { dir, target: 'security', items: [item('never', 'x')] });
  await settle(dir, 'security');
  const plan = await request('preview-rules', { dir, target: 'security', lang });
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, SECURITY), '别人写的');
  assert.deepEqual(await request('write-rules', { dir, target: 'security', lang, token: plan.token }), { ok: false, code: 'EXISTS', path: SECURITY });
  assert.equal(read(dir, SECURITY), '别人写的');
  assert.equal(has(dir, 'AGENTS.md'), false);
});

test('预览之后草稿或 AGENTS.md 变了：什么都不写，要求重看', async () => {
  const dir = makeProject({ 'AGENTS.md': 'a\n' });
  await request('propose-rules', { dir, target: 'security', items: [item('never', 'x')] });
  await settle(dir, 'security');
  const plan = await request('preview-rules', { dir, target: 'security', lang });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'b\n');
  assert.deepEqual(await request('write-rules', { dir, target: 'security', lang, token: plan.token }), { ok: false, code: 'CHANGED' });
  assert.equal(has(dir, SECURITY), false);
  assert.equal(read(dir, 'AGENTS.md'), 'b\n');
});

test('认不准的如实显示：别处的同类文件和说明文件里的小节列出来，不判成没有；读不了的也不判成没有', async () => {
  const dir = makeProject({ 'SECURITY.md': '# Reporting a vulnerability\n', '.claude/skills/qa-verify/SKILL.md': 'x', 'docs/验收报告.md': 'x', 'CLAUDE.md': '# 规矩\n\n## 跑后端测试\n\n正文提到安全\n' });
  const status = await rules(dir);
  assert.equal(status.verify.state, 'similar');
  assert.deepEqual(status.verify.similar, [{ path: '.claude/skills/qa-verify/SKILL.md' }, { path: 'docs/验收报告.md' }, { path: 'CLAUDE.md', heading: '跑后端测试' }]);
  assert.deepEqual(status.security.similar, [{ path: 'SECURITY.md' }]);
  assert.match((await request('read-rule', { dir, path: 'SECURITY.md' })).content, /vulnerability/);
  await assert.rejects(request('read-rule', { dir, path: '.cindy/todos.md' }), /cannot be opened/);
  await assert.rejects(request('read-rule', { dir, path: '../x' }), /cannot be opened/);

  const odd = makeProject({ 'docs/SECURITY.md/x': 'x' });
  assert.equal((await rules(odd)).security.state, 'unreadable');
  await assert.rejects(request('propose-rules', { dir: odd, target: 'security', items: [item('never', 'x')] }), /already exists/);
  const claudeOnly = makeProject({ '.claude/skills/verify/SKILL.md': 'x' });
  assert.deepEqual((await rules(claudeOnly)).verify, { state: 'ready', path: '.claude/skills/verify/SKILL.md', pointed: false });
});

test('软链接指向项目外：不读、不写到外面', { skip: process.platform === 'win32' }, async () => {
  const outside = makeProject({ 'SECURITY.md': '外面的' });
  const dir = makeProject();
  fs.symlinkSync(outside, path.join(dir, 'docs'));
  assert.equal((await rules(dir)).security.state, 'unreadable');
  const empty = makeProject();
  const dir2 = makeProject();
  fs.symlinkSync(empty, path.join(dir2, 'docs'));
  await request('propose-rules', { dir: dir2, target: 'security', items: [item('never', 'x')] });
  await settle(dir2, 'security');
  await assert.rejects(write(dir2, 'security'), /OUTSIDE_PROJECT/);
  assert.deepEqual(fs.readdirSync(empty), []);
  // 悬空的同名链接也算已占用
  const dir3 = makeProject({ 'docs/a.md': 'x' });
  fs.symlinkSync('nowhere.md', path.join(dir3, SECURITY));
  assert.equal((await rules(dir3)).security.state, 'unreadable');
});

test('草稿里的口令和个人信息被挡下，原因里不带内容；正常的安全规则不误伤', async () => {
  const dir = makeProject();
  const fakes = ['数据库密码：Abc12345', '口令 hunter2x', 'token = abcdef123456', 'mysql://root:pa55@db/x', '-----BEGIN RSA PRIVATE KEY-----', `找张三 ${'138'}00001111`, `身份证 ${'110101'}19900101123X`, 'someone@example.com', `key sk-${'a1'.repeat(12)}`];
  const r = await request('propose-rules', { dir, target: 'security', items: [...fakes.map((t) => item('never', t)), item('never', '出处带口令', '密码：Abc12345'), item('nowhere', 'x'), item('never', 'x', '')] });
  assert.equal(r.accepted, 0);
  assert.equal(r.rejected.length, fakes.length + 3);
  assert.doesNotMatch(JSON.stringify(r), /Abc12345|hunter2x|1380000/);
  assert.equal(has(dir, DRAFTS), false);
  const fine = ['口令、密钥不写进仓库、日志和回报', '登录凭证（如 accessToken）只用来鉴权，不写进日志', '工作日 09:00–10:00 和 20:00 以后发布', '`API_KEY` 从环境变量读', '远程是 git@github.com:a/b.git', '口令：见 docs/deploy.md', '跑 `npm test -- --only-changed`，超时 120000 毫秒', '密码 2026-12-25 后轮换'];
  assert.deepEqual((await request('propose-rules', { dir, target: 'security', items: fine.map((t) => item('never', t)) })).rejected, []);
  const [first] = (await rules(dir)).drafts;
  assert.deepEqual(await request('accept-rule', { dir, id: first.id, text: '密码是 Abc12345', today }), { ok: false, code: 'SENSITIVE' });
  assert.doesNotMatch(read(dir, DRAFTS), /Abc12345/);
});

test('指向：CLAUDE.md 没导入 AGENTS.md 时只加那几行；互为软链接时只加一次；保留 CRLF；非 UTF-8 不动', async () => {
  const own = makeProject({ [SECURITY]: 'x', 'CLAUDE.md': '自己的规矩\r\n第二行' });
  assert.equal((await rules(own)).security.pointed, false);
  await write(own);
  const lines = ['## 项目守则', '', '- 安全底线：`docs/SECURITY.md`（动手前先读）', ''];
  assert.equal(read(own, 'CLAUDE.md'), ['自己的规矩', '第二行', '', ...lines].join('\r\n'));
  assert.equal(read(own, 'AGENTS.md'), lines.join('\n'));
  assert.equal(read(own, SECURITY), 'x');
  assert.equal((await rules(own)).security.pointed, true);

  if (process.platform !== 'win32') {
    const linked = makeProject({ [SECURITY]: 'x', 'AGENTS.md': 'a\n' });
    fs.symlinkSync('AGENTS.md', path.join(linked, 'CLAUDE.md'));
    await write(linked);
    assert.equal(read(linked, 'AGENTS.md').match(/docs\/SECURITY\.md/g).length, 1);
    assert.equal(fs.readlinkSync(path.join(linked, 'CLAUDE.md')), 'AGENTS.md');
  }
  const gbk = Buffer.from([0xcf, 0xee, 0xc4, 0xbf, 0x0a]);
  const odd = makeProject({ [SECURITY]: 'x', 'AGENTS.md': gbk });
  await assert.rejects(write(odd), /not UTF-8/);
  assert.deepEqual(fs.readFileSync(path.join(odd, 'AGENTS.md')), gbk);
});

test('.claude/skills 本来就链接到 .agents/skills：不重复建', { skip: process.platform === 'win32' }, async () => {
  const dir = makeProject({ '.agents/skills/other/SKILL.md': 'x', '.claude/keep': '' });
  fs.symlinkSync('../.agents/skills', path.join(dir, '.claude/skills'));
  await request('propose-rules', { dir, target: 'verify', items: [item('测试', 'x')] });
  await settle(dir, 'verify');
  assert.equal((await write(dir, 'verify')).plan.link, null);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.agents/skills')).sort(), ['other', 'verify']);
});

test('同样的内容不重复收；损坏的草稿文件不挡看板', async () => {
  const dir = makeProject();
  const args = { dir, target: 'verify', items: [item('测试', 'x')], questions: [{ section: '测试', question: '哪个环境？' }] };
  assert.equal((await request('propose-rules', args)).accepted, 2);
  assert.equal((await request('propose-rules', args)).accepted, 0);
  assert.equal((await rules(dir)).drafts.length, 2);
  fs.writeFileSync(path.join(dir, DRAFTS), '{');
  assert.deepEqual((await rules(dir)).drafts, []);
});

test('AI 只有起草工具，没有确认和写入的工具', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'ghost.json'), 'utf8'));
  assert.deepEqual(manifest.tools.map((t) => t.name).filter((n) => /rule/.test(n)), ['propose_rules']);
});
