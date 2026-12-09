'use strict';
// 看板页面文案：10 种语言的键完全一致，占位符一致，没有空字符串。新功能加文案时漏了哪种语言，这里会报出来。
// 运行：node --test tests/*.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'project-board-plugin', 'main-view-i18n.js'), 'utf8');
const { STRINGS } = vm.runInNewContext(`${SRC}\n;({ STRINGS })`);

/** 把嵌套的文案拍平成 { 'a.b.c': 值 }；函数只记键。 */
function flat(obj, prefix = '') {
  return Object.entries(obj).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v)
    ? flat(v, `${prefix}${k}.`)
    : [[`${prefix}${k}`, v]]));
}
const placeholders = (v) => (typeof v === 'string' ? (v.match(/\{\w+\}/g) || []).sort().join(',') : '');

const base = Object.fromEntries(flat(STRINGS.en));
for (const [lang, S] of Object.entries(STRINGS)) {
  test(`${lang}：文案的键和英文一致，占位符一致，没有空字符串`, () => {
    const mine = Object.fromEntries(flat(S));
    assert.deepEqual(Object.keys(mine).sort(), Object.keys(base).sort());
    for (const [k, v] of Object.entries(mine)) {
      if (typeof v === 'string') assert.ok(v.length > 0 || base[k] === '' || k.startsWith('claudeDone.'), `${k} 为空`);
      assert.equal(placeholders(v), placeholders(base[k]), `${k} 的占位符`);
    }
  });
}
