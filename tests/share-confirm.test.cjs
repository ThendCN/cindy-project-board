'use strict';
// 公开访问确认弹窗的文案：10 种语言都写明服务商、要公开的本地服务（host:port），自有域名隧道还写明 DNS 记录和具体域名。
// 运行：node --test tests/*.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'project-board-plugin', 'main-view-i18n.js'), 'utf8');
const { STRINGS, shareConfirmText } = vm.runInNewContext(`${SRC}\n;({ STRINGS, shareConfirmText })`);
const LOCAL = 'http://127.0.0.1:5173';
const HOST = 'demo.example.com';

test('10 种语言都有确认文案', () => {
  assert.deepEqual(Object.keys(STRINGS).sort(), ['de', 'en', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'zh-CN', 'zh-TW']);
});

for (const [lang, S] of Object.entries(STRINGS)) {
  test(`${lang}：确认文案写明服务商和 host:port，自有域名隧道写明 DNS 记录和域名，没有漏填的占位符`, () => {
    for (const mode of ['cloudflare-quick', 'cloudflare', 'tailscale']) {
      const { title, points } = shareConfirmText(S, { mode, local: LOCAL, hostname: HOST });
      const all = [title, ...points].join('\n');
      assert.ok(title.includes(LOCAL), `${mode} title`);
      assert.ok(points.some((p) => p.includes(S.share.modes[mode].name)), `${mode} provider`);
      assert.match(S.share.modes[mode].name, mode === 'tailscale' ? /Tailscale/ : /Cloudflare/);
      assert.ok(points.some((p) => p.includes(LOCAL)), `${mode} local`);
      assert.doesNotMatch(all, /\{\w+\}/, `${mode} placeholders`);
      const dns = points.some((p) => p.includes(HOST) && p.includes('DNS') && p.includes('Cloudflare'));
      assert.equal(dns, mode === 'cloudflare', `${mode} dns`);
    }
    for (const code of ['CONFIRM_REQUIRED', 'LOCAL_CHANGED', 'TS_PORT_IN_USE', 'TS_STATUS']) assert.ok(S.share.errors[code], code);
  });
}
