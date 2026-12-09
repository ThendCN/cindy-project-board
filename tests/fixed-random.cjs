'use strict';
// 测试用的预加载脚本：让 crypto.randomBytes 交回固定字节，测试才能在临时文件名上预先放软链接。
// 只在 worker.test.cjs 里单独启动的那个工作进程上用（node -r），插件代码不变。
const crypto = require('node:crypto');
crypto.randomBytes = (size) => Buffer.alloc(size, 0xab);
