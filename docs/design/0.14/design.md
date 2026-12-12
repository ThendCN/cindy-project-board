# 项目看板 0.14：四个新功能（设计稿，待闹总确认）

预览图（示意数据）：同目录 `ai-tools.png`、`persist-sidebar.png`、`mobile.png`、`repeat-health.png`，源文件 `preview.html`。

## 总原则

- **不申请新宿主能力权限**。不加 `notify`、`badge`、`confirm`、`network`、`fs` 或 `approval: "auto"`，不改 `agent`、`hostTools`、`subscribe`、`preview` 与 `mcpApps` 宿主入口声明。
- **仍保持不联网、不私自跑用户命令、不静默删文件或分支**。所有文件读写沿用 `worker.cjs` 已过审的 `projectPath` + `createExclusive` 防护；体检里的 git 清理类动作只预填提示词并打开确认弹窗，由用户点发送后再交 AI 处理。
- **跨平台兼容**：全部改动基于标准 Node 内置模块、纯 HTML/CSS/JS 与跨平台路径处理，保持 Windows / macOS / Linux 一致兼容。
- **清单与图标约束**：`whenToUse`（4 种语言）均控制在 300 字符以内；沿用现有 512×512 图标（< 180 KiB）；版本号 `0.14.0`。

## 核验过的 Cindy 宿主能力与边界

本机运行版本通过只读 `check_app_update` 核实为 **Cindy `0.1.170`**，对应官方开源仓 `makecindy/cindy` 标签 `v0.1.170`（commit `4f8bf69fbf507c7add64d8d9431c4073e3e8c908`）。以下结论均已对照该 commit 源码核验：

| 核验项 | 源码证据（commit `4f8bf69f`） | 结论与设计约束 |
|---|---|---|
| `mobile` 顶层声明 | `packages/plugin-protocol/src/manifest.ts#L506,L3468`、`packages/device-link/src/pluginPages.ts#L185-L220` | 合法格式 `mobile: { channels: [...], mainView: "mobile/main-view.html" }`。旧版 Cindy 忽略该字段、不阻断桌面安装，故 `minCindyVersion` 可保持 `0.1.161`（旧端照常享受第 1、2、4 项，0.1.170+ 自动开启手机页）。 |
| `mobile` 与新工具对权限的影响 | `apps/desktop/src/shared/ghost.ts#L1347-L2075`（`ghostPermissionItems`、`diffInstalledGhostPermissionItems`） | ① `mobile` **不产生任何权限项**；② 持久化到 `/kv`、重复待办、体检动作均**零权限变化**；③ **需提前说明**：`ghostPermissionItems` 会逐条列出 `tools[]`（`kind: "tool"`，不含 `auto` 免批），因此新增 4 个 AI 工具及扩充 `add_todo` 参数在 0.13→0.14 升级时会展示新增工具清单供确认，但**不涉及任何新宿主高风险能力**。工具上限 `GHOST_TOOLS_MAX = 48`（`toolsLimit.ts`），本版共 19 个，远低于上限。 |
| 手机端桥接频道 48 KiB 双向硬上限 | `apps/desktop/src/main/cindy-brain/runtime/mobilePageRelay.ts#L42-L46`、`pluginPages.ts#L323` | **关键坑点**：不仅手机→电脑消息限 48 KiB，**电脑→手机的 BroadcastChannel 回包同样限 49,152 字节**，单条超限会永久置 `overflow = true` 触发 `PLUGIN_PAGE_RESYNC_REQUIRED`。桌面 `'project-board'` 的 `snapshot` 常含大文档超 48 KiB，**手机端绝不能共用桌面频道**，必须用独立轻频道 `'project-board-mobile'`，所有回包按 UTF-8 字节守门（单条 ≤ 40 KiB，文档按需单篇读取并限 32 KiB）。 |
| 手机端跳转任务与原生交互 | `apps/mobile/src/plugins/pluginPageBootstrap.ts#L56-L100`、`apps/mobile/src/plugins/PluginPage.tsx#L531-L546` | 手机页调 `window.cindyMobile.openTask(taskId)`（等价 `cindy://sessions/<id>`）会弹原生确认并在手机端打开任务，**不能**调桌面的 `cindy.observe.openTask`（那是切电脑窗口）。同时可用 `setNavigation` / `onBack` 接原生返回、`onLifecycle` 切回前台刷新、`readDraft` / `writeDraft` 存本地草稿。 |
| 手机端主题与 CSP 限制 | `pluginPageBootstrap.ts#L244-L255,L324-L347` | 宿主自动注入 `data-theme`、`.dark` 与 `--surface` / `--text-primary` / `--border` / `--status-error` / `--status-done` 等主题变量；CSP 为 `connect-src 'none'; frame-src 'none'`，不支持 `iframe` 嵌入电脑 `127.0.0.1` 回环预览，也不共享桌面 `localStorage`。因此手机端文档仅渲染纯 Markdown，图片/PDF/Office 提示在电脑端打开。 |
| 插件 `/kv` 容量与持久性 | `apps/desktop/src/main/cindy-brain/ghostKvStore.ts#L6,L61-L63` | 整个插件共享 `/kv` 上限 **64 KiB**，随实例持久化、跨重启和升级保留。`todoLinks` 存进 `/kv`（复用 `main.js` 现有串行队列），不碰项目目录，也不让 `worker.cjs` 读写项目外路径（零审核路径风险）；配合自动清理已完/已删/已归档项 + 200 条上限，占用稳控在 20 KiB 内。 |

## 逐项功能设计

| # | 功能 | 入口与变更范围 | 怎么做 | 权限影响 |
|---|---|---|---|---|
| 1 | 补齐 AI 查询和勾选工具（读写闭环） | `ghost.json` 新增 4 工具 + 扩充 `add_todo`；更新 `whenToUse` 与 `manual/capture/MANUAL.md`；更新派发待办任务的默认提示词 | 新增只读工具 `list_todos`、`get_today`、`search_board`，轻写工具 `complete_todo`；给 `add_todo` 增加可选 `due`、`priority`、`repeat`。均不设 `approval: "auto"`，跟随任务自身审批模式。 | 无新宿主能力（新增 4 工具会在更新工具清单里展示） |
| 2 | 「待办 ↔ 任务」关联持久化 | `main.js` 新增 `/kv` 键 `todoLinks`；桌面 `main-view.js` 首次打开自动迁移旧 `localStorage`；侧栏、`get_today`、手机端共用 | 派发待办任务时由 `main.js` 持久化 `{ taskId, createdAt, dismissedAt }` 到 `/kv`，重启 Cindy 或关着看板页也能持续算 `tickable`。在「今天」页（桌面/手机）、侧栏分区与 `get_today` 都能直接看到并一键勾上。 | 无 |
| 3 | 手机端轻看板 | `ghost.json` 声明 `mobile: { channels: ["project-board-mobile"], mainView: "mobile/main-view.html" }`；新增自包含页面 `mobile/main-view.html` | 竖屏触控 3 入口：**今天**（到期 + 可勾 + 在跑/待处理/刚完成任务）、**项目**（分组列表 → 单项目待办/资料/任务）、**＋ 随手记**（待办或资料进当前项目/收集箱，草稿本地暂存）。走独立轻频道，40 KiB 回包守门，点任务用 `cindyMobile.openTask`，适配浅/深色和 10 种语言。 | 无 |
| 4 | 重复待办 + 项目体检一键处理 | `worker.cjs` 解析/续期 `🔁`；桌面/手机编辑弹层支持选重复；总览卡片体检行加安全快捷按钮 | **重复待办**：兼容 Obsidian Tasks `🔁 every day / weekday / week / N weeks / month / year` 及 `when done`，勾掉写 `✅ 今天` 并在紧上方生成下一期未完成待办（子待办一并重置为未完成）。<br>**体检动作**：未运行端口 → 一键释放（`releasePort`）；长期未动 → 一键归档（`setArchived`）；可清理 worktree / 长期未提交改动 → 打开确认弹窗预填提示词派 AI 检查处理（或打开项目查看），绝不静默删文件/分支。 | 无 |

### 第 1 项细则：AI 工具契约

1. **`list_todos({ project, status?, include_subtodos?, limit? })`**（只读）
   - `status`: `"open"`（默认） / `"done"` / `"all"`；`limit`: 1–200（默认 50）。
   - 返回 `{ project, total, truncated, todos: [{ line, text, title, done, group, indent, parent, due, priority, doneDate, repeat, linkedTask? }] }`。
2. **`get_today({ include_tomorrow? })`**（只读）
   - 汇总所有未归档项目：`due`（已过期、今天，及可选明天）、`tickable`（来自持久化 `todoLinks` 的已停下任务对应待办）、`tasks`（`attention` / `running` / `done`，只含 ID、标题、状态、最近活动时间、项目名，**不含任务对话内容**）。
3. **`search_board({ query, project?, kinds?, limit? })`**（只读）
   - 复用 `project/search` 分词匹配（1–10 词，≤ 200 字）；`project` 省略时搜全部未归档项目；`kinds` 可筛选 `["todo", "note", "doc"]`；`limit` 默认 30（上限 100），每条 snippet ≤ 160 字。
4. **`complete_todo({ project, todo, done? })`**（写）
   - `todo`: `{ line?, text }`；`done`: 默认 `true`。
   - 匹配容错（防 AI 漏写行尾标记）：① `line` + 精确 `text` → ② 全文唯一精确 `text` → ③ 全文唯一去掉标记后的 `title`（`done: true` 时优先匹配未完成项）；命中多条或找不到一律报 `ITEM_NOT_FOUND` 不改文件。
   - `done: true` 时规范写 `✅ YYYY-MM-DD`，若是重复待办则自动生成下一期；返回 `{ project, item, nextRecurring? }`。
5. **`add_todo({ project, text, due?, priority?, repeat? })`**（兼容扩充）
   - 保留原 `project`、`text` 必填参数，新增可选 `due`（`YYYY-MM-DD`）、`priority`（`"high" | "medium" | "low"`）、`repeat`（合法 `🔁` 规则，如 `"every week"`），由 `worker.cjs` 规范拼装标记。
6. **手册与派发提示词同步**：
   - `manual/capture/MANUAL.md`：将 `complete_todo` 纳入「仅主人本人消息可写」约束；补充查询/搜索/勾选对话规程（多条同名先问再勾，只报结果不报工具名）。
   - 桌面派发待办任务的 `todoPrompt` / `worktreePrompt`：优先引导任务 AI 做完后调 `complete_todo` 勾待办（规范写 `✅ 日期` 并触发重复待办续期），保留手改 `todos.md` 作降级兜底。

### 第 2 项细则：关联持久化与侧栏联动

- `/kv` 新增键 `todoLinks`：`{ [dir]: { [todoText]: { taskId, createdAt, dismissedAt? } } }`。
- **迁移**：桌面主视图首次加载时，若检测到旧 `localStorage` 有 `LINKS_KEY` / `DISMISS_KEY`，自动一次性合并进 `/kv` 并清掉旧键，0.13 已有记录不丢。
- **健壮性**：改待办文字/截止日期/优先级时同步迁移键名；匹配时精确 `text` 优先、`title` 兜底；待办已勾/被删或任务已归档/消失时自动清理；总上限 200 条按时间淘汰。
- **侧栏「任务」分区同步**：`board_sidebar_snapshot` 附带 `tickable` 列表，侧栏分区在「到期」下方新增「可以勾掉」分组，**复用**已有 app-only 工具 `board_panel_toggle_todo`（仅放宽注释说明为插件页面共用，零新工具、零新权限），让用户在侧栏即可一键勾掉。

### 第 3 项细则：手机端轻看板范围边界

- **做**：① 「今天」页（到期勾选、可勾待办一键勾/忽略、任务点击跳转手机任务页）；② 「项目」页（分组浏览、单项目待办查看/勾选/新增、收集资料列表与纯 Markdown 文档阅读、项目内任务列表跳转）；③ 「＋ 随手记」弹层（记待办含截止/重要/重复，或记资料到当前项目/收集箱，草稿经 `cindyMobile.writeDraft` 本地暂存）；④ 原生返回栈、前台自动刷新、浅/深色主题与 10 种语言。
- **不做（留在桌面）**：公开访问隧道管理、文件上传、PDF/图片/Office 预览（受 `frame-src 'none'` 限制）、长文档编辑（AGENTS.md/project.md）、批量分拣收集箱、日报/作品集配置。

### 第 4 项细则：重复待办与体检动作

- **重复待办支持语法**：`🔁 every day`、`every N days`、`every weekday`、`every week`、`every N weeks`、`every week on Monday`（含 Mon–Sun）、`every month`（月末自动夹紧到 28/29/30 日）、`every N months`、`every year`、`every N years`，以及末尾可选 `when done`。
- **子待办联动**：父项带 `🔁` 时，勾掉父项生成下一期时会复制其直接/嵌套子待办并将所有子项重置为 `[ ]`（移除旧 `✅ 日期`）。
- **项目体检一键动作**（总览卡片每条体检行尾部配小按钮）：
  - 未运行端口 → 「释放」：轻确认后调 `releasePort` 释放本机端口登记；
  - 长期未动 → 「归档」：直接调 `setArchived`（可随时从底部「已归档」恢复）；
  - 可清理 worktree → 「派 AI 清理」：打开 `openAsk` 确认弹窗，预填待清理 worktree 列表与核对指令（要求 AI 再次检查状态与合并情况后再清理）；
  - 长期未提交改动 → 「派 AI 整理」：打开 `openAsk` 确认弹窗，预填指令让 AI 先 `git status`/`git diff` 汇报改动并给提交建议，经用户确认后再动手。

## 需要闹总拍板的点

**问题 1（第 4 项 · 重复待办）：过期很久的重复待办勾掉时，下一期日期怎么算？**
- **A（推荐）顺延到未来最近一期**：若原到期日已过期且规则没写 `when done`，从原日期按周期递进直到 `>= 今天`（例如每周一的巡检晚了 3 周才勾，下一期直接落到下周一，不会生成 2 周前的过期项，避免连续补勾）；带 `when done` 则始终从今天往后算一个周期；无 `📅` 的重复待办也从今天往后算。
- **B 严格按 Obsidian Tasks 逐期递增**：只要有 `📅` 且没写 `when done`，严格在原 `📅` 上加 1 个周期（即使结果仍是过去日期）。

**问题 2（第 2 项 · 侧栏分区）：侧栏「到期」和「可以勾掉」要不要支持直接一键勾？**
- **A（推荐）支持在侧栏直接一键勾上**：复用现有的页面内部工具 `board_panel_toggle_todo`（零新权限、零新工具），在侧栏看到到期待办或任务完工的可勾待办时，不用切进主视图就能直接勾掉（带撤销或按规范写 `✅ 日期`）。
- **B 保持只读提示**：侧栏只展示列表，点完仍引导去「项目看板 → 今天」页勾选（和 0.13 侧栏「到期」组一致）。

**问题 3（第 1 项 · 工具审批与范围）：新增的 4 个 AI 工具是否全走默认审批，以及 `complete_todo` 是否允许按纯标题模糊定位？**
- **A（推荐）全部不加 `approval: "auto"` + 允许唯一标题匹配**：不触碰高风险自动审批权限；`complete_todo` 优先按行号+全文精确匹配，若 AI 没带行尾 `📅/⏫/🔁` 标记、且未完成待办中恰好只有一条标题完全一致则正常勾选，多条同名则报错让 AI 先问你。
- **B 仅精确匹配全文**：`complete_todo` 必须带完全一致的 `text`（含所有 emoji 标记），否则一律报错。

**问题 4（第 4 项 · 体检端口释放）：总览卡片上点未运行端口的「释放」按钮，要不要弹确认？**
- **A（推荐）点一下弹一句轻确认再释放**（或在行内变成「确认释放？」，防止总览里手滑误点）。
- **B 点一下直接释放**（和项目内「端口」卡现有「释放」按钮一致，释放后可重新分配）。

## 后续开发与验证计划（待确认后执行）

1. 确认拍板项后，在当前独立 worktree 从最新 `origin/main` 开特性分支一次做完 4 项，版本升至 `0.14.0`。
2. 补齐 `node --test` 自动化测试：新增 4 个工具 + `add_todo` 扩展 + 权限/未知项目拦截；`/kv` 持久化与旧 `localStorage` 迁移及 200 条瘦身；重复待办全周期（含月末/闰年/工作日/`when done`/子待办重置）；移动端频道 40 KiB 回包守门与协议测试；体检动作与安全边界测试。
3. 用无头浏览器自检桌面与手机页（浅/深色、多语言、模拟 `cindyMobile` 桥接），验完立即关闭浏览器；不打扰你逐步点按配合测试。
4. 全部通过后一次性 `ghost_forge_pack` / `ghost_contribution_prepare` → `ghost_contribution_submit` 送审（单语言简短 `releaseNotes`），审核通过后先更新市场版到 `0.14.0` 再卸本地开发副本；手机端真机渲染与原生返回手势在回报里一句话提醒日常打开顺手确认。
