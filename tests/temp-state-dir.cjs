'use strict';
// 测试里启动的 node 工作进程把本机状态（留底的已删除待办等）写进临时目录，不碰真实的状态目录。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-state-'));
process.env.PROJECT_BOARD_STATE_DIR = dir;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
module.exports = dir;
