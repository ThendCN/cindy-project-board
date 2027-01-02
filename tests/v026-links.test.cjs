'use strict';
// 0.26.0：资料、文档和待办里的 https 网址可以点开；不完整的网址不做成链接；长网址能换行。
// 桌面和手机各有一份精简 Markdown 渲染，同一组用例两边都跑。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN = path.join(__dirname, '..', 'project-board-plugin');
const read = (f) => fs.readFileSync(path.join(PLUGIN, f), 'utf8');
const desktop = read('main-view.js');
const mobile = read('mobile/main-view.html');

/** 从源码里取出一段（含起始标记，不含结束标记），单独运行。 */
function cut(source, from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `找不到 ${from}`);
  return source.slice(start, end);
}
const line = (source, from) => cut(source, from, '\n');

const desk = new Function(`${line(desktop, 'const esc =')}\n${cut(desktop, '// ---------- 极简 Markdown', '// ---------- 刷新时保留界面状态')}\nreturn { markdown, inline };`)();
const phone = new Function(`${line(mobile, 'const esc =')}\n${cut(mobile, '// ---------- 网址 ----------', '// ---------- 长待办')}\nreturn { markdown: renderMarkdown };`)();

const links = (html) => [...html.matchAll(/<a href="([^"]*)" title="([^"]*)">(.*?)<\/a>/g)].map((m) => ({ href: m[1], title: m[2], text: m[3] }));
const plain = (html) => html.replace(/<[^>]+>/g, '');

for (const [name, { markdown }] of [['桌面', desk], ['手机', phone]]) {
  const hrefs = (src) => links(markdown(src)).map((l) => l.href);

  test(`${name}：正文里的 https 网址变成链接，后面的中文和标点不算进去`, () => {
    for (const [src, want] of [
      ['https://example.com/a', 'https://example.com/a'],
      ['来源：https://example.com/a/1.html（原文已核对）', 'https://example.com/a/1.html'],
      ['见https://example.com/blog/细节另说', 'https://example.com/blog/'],
      ['看 https://example.com/a。', 'https://example.com/a'],
      ['See https://example.com/a, then', 'https://example.com/a'],
      ['(https://example.com/a)', 'https://example.com/a'],
      ['https://example.com/wiki/A_(b)', 'https://example.com/wiki/A_(b)'],
      ['- https://example.com/?a=1&b=2', 'https://example.com/?a=1&amp;b=2'],
      ['# 标题 https://example.com/h', 'https://example.com/h'],
      ['**https://example.com/b**', 'https://example.com/b'],
      ['<https://example.com/c>', 'https://example.com/c'],
    ]) {
      const html = markdown(src);
      assert.deepEqual(hrefs(src), [want], src);
      const shown = plain(html).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      assert.equal(shown, src.replace(/^(- |# )/, '').replace(/\*\*/g, ''), '文字一个不少');
    }
    assert.match(markdown('**https://example.com/b**'), /<strong><a /);
    assert.deepEqual(hrefs('https://a.example/1 和 https://b.example/2'), ['https://a.example/1', 'https://b.example/2']);
  });

  test(`${name}：[文字](网址) 显示文字，点开的是括号里的网址，悬停能看到`, () => {
    assert.deepEqual(links(markdown('见 [说明 **重点**](https://example.com/d?x=1)。')), [
      { href: 'https://example.com/d?x=1', title: 'https://example.com/d?x=1', text: '说明 <strong>重点</strong>' },
    ]);
    // 文字本身是网址时不嵌套，以括号里的为准
    assert.deepEqual(links(markdown('[https://a.example](https://b.example/x)')), [{ href: 'https://b.example/x', title: 'https://b.example/x', text: 'https://a.example' }]);
  });

  test(`${name}：只认 https；代码里的网址和其他写法不做成链接，内容照样转义`, () => {
    for (const src of ['http://example.com/a', 'javascript:alert(1)', '[点我](javascript:alert(1))', '[文件](docs/a.md)', '`https://example.com/a`', '```\nhttps://example.com/a\n```', 'https://', 'https://（未填）'])
      assert.deepEqual(links(markdown(src)), [], src);
    const html = markdown('https://example.com/"onmouseover="x <img src=x> [a"b](https://example.com/\'">)');
    assert.doesNotMatch(html, /<img/);
    for (const tag of html.match(/<a [^>]*>/g)) assert.match(tag, /^<a href="https:[^"<>]*" title="https:[^"<>]*">$/);
  });

  test(`${name}：网址里有 ** 也不会被加粗拆坏`, () => {
    const html = markdown('https://example.com/**a 与 https://example.com/**b');
    assert.deepEqual(links(html).map((l) => l.href), ['https://example.com/**a', 'https://example.com/**b']);
    assert.doesNotMatch(html, /<strong>/);
  });
}

test('桌面：表格里的网址也能点', () => {
  assert.equal(links(desk.markdown('| 名称 | 地址 |\n|---|---|\n| 甲 | https://example.com/t |')).length, 1);
});

test('桌面：截短了的待办标题不做成链接，点「全文」看到的才是完整网址', () => {
  const body = cut(desktop, 'function foldedTitle(t)', '// ---------- 等别人');
  const el = () => ({ append() {}, setAttribute() {} });
  const run = new Function('inline', 'h', 'todoButton', 'S', `const todoTitle = (t) => t.title || t.text; const shortTitle = (t) => t.short || todoTitle(t); const opened = new Set();\n${body}\nreturn foldedTitle;`)(desk.inline, el, el, {});
  const [whole] = run({ text: '看 https://example.com/a' });
  assert.equal(links(whole.innerHTML).length, 1);
  const [short, full] = run({ text: '看 https://example.com/abcdef', short: '看 https://example.com/abc…' });
  assert.equal(links(short.innerHTML).length, 0);
  assert.equal(short.innerHTML, '看 https://example.com/abc…');
  assert.equal(links(full.innerHTML)[0].href, 'https://example.com/abcdef');
});

test('长网址能换行，不把列表撑出横向滚动条；表格仍按整词排', () => {
  const css = read('main-view.css');
  assert.match(css, /^\.md \{[^}]*overflow-wrap: anywhere/m);
  assert.match(css, /^\.md table \{[^}]*overflow-wrap: normal/m);
});
