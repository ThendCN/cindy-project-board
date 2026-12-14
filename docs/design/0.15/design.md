# 项目看板 0.15：首页动态推荐与工作目录菜单入口（设计稿，待闹总确认）

预览图（示意数据）：同目录 [home-recommendations.png](home-recommendations.png)、[workdir-menu.png](workdir-menu.png)，源文件 [preview.html](preview.html)。

## 总原则

- **不新增敏感宿主权限**：不加 `mcpApps.host.capabilities` 中的 `context`、`appearance`、`visibility`，不加 `notify`、`badge`、`confirm`、`network`、`fs` 或 `approval: "auto"`，不新增任何 AI 工具或页面工具，不改 `agent`、`hostTools`、`subscribe`、`preview`。
- **升级确认变化提前透明说明**：见下方「权限与升级确认变化」一节——**无敏感能力变更**，仅会因为新增 1 个 `workdir.menu` 界面挂载位，在 0.14→0.15 更新确认中多展示 1 条 `ui:host:contribution:workdir-board` 界面入口条目。
- **不放隐私进首页**：首页推荐的 `label` / `prompt` 只带聚合计数（如「3 条待办到期」），绝不把具体待办正文、文件路径、笔记正文或私密项目名写入推荐卡片，点进任务后再由 AI 调用 0.14.0 已有工具现查。
- **跨平台与版本兼容**：纯 JS/HTML/CSS，保持 Windows / macOS / Linux 一致兼容；`whenToUse` ≤ 300 字符；沿用现有图标（< 180 KiB）；`minCindyVersion` 保持 `"0.1.161"` 无需抬高；版本号 `0.15.0`。

## 核验过的 Cindy 宿主能力与边界

本机运行电脑 `cachyos-x8664` 经只读 `check_app_update` 核实为 **Cindy `0.1.179`**。安装目录 `resources/cindy-source.json` 记录的构建提交 `1f3fb54562e5213a3c2d04ec3f196a62049b46b9`（2026-12-13）未在公开仓检索到（HTTP 422），故以下源码核验全部锁定公开仓 `makecindy/cindy` 对应标签 `v0.1.179-beta`（commit `212cdd47a61e60659181f56d2159c93c73d7207a`），并与本机随包 `cindy-plugin-creator` 参考手册交叉核对一致：

| 核验项 | 源码证据（`makecindy/cindy` @ `212cdd47`） | 结论与设计约束 |
|---|---|---|
| 顶层 `recommendations` 校验 | [`packages/plugin-protocol/src/recommendations.ts#L15-L91`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/packages/plugin-protocol/src/recommendations.ts#L15-L91) | 最多 24 条、整份 JSON ≤ 64 KiB；每条**严格只允许** `id`（`/^[a-z0-9][a-z0-9-]{0,63}$/`）、`label`（1–120 字）、`prompt`（1–8000 字）和可选 `locales`（10 种 `GHOST_LOCALES` 语言的 `{label, prompt}`），多任何字段整份被拒。查找顺序：`locales[当前语言] ?? locales.en ?? 条目自身`。 |
| 运行时 `cindy.recommendations(items)` | [`apps/desktop/src/shared/ghostPageBridge.ts#L132-L133`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/shared/ghostPageBridge.ts#L132-L133)、[`cindy-brain/index.ts#L10679-L10683`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/main/cindy-brain/index.ts#L10679-L10683)、[`ghostRecommendationStore.ts#L73-L85`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/main/cindy-brain/ghostRecommendationStore.ts#L73-L85)、[`ghostRecommendationSnapshot.ts#L14-L18`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/main/cindy-brain/ghostRecommendationSnapshot.ts#L14-L18) | 按当前用户持久化到 `ghost-recommendations.json`，重启保留、停用保留、卸载清除。**传空数组 `[]` 会明确撤下全部推荐，不会回落到 `ghost.json` 静态默认值**；校验失败时保留原列表。2026-12-07 撤回的仅是「任务内插件推荐」，首页推荐完整可用。 |
| 首页筛选、分类与无 `command` 行为 | [`apps/desktop/src/renderer/features/cc-agent/pluginHomeSuggestions.ts#L36-L202`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/renderer/features/cc-agent/pluginHomeSuggestions.ts#L36-L202) | ① 同批（宽窗 4 条 / 窄窗 2 条）**每个插件最多 1 条、每个分类最多 1 条**，同一插件内多条是随机抽取（`shuffled()[0]`），**不是按数组顺序优先**。② **防撞车陷阱**：宿主正则第 40 行把含英文词 `inbox` 的条目归入 `email` 类（与 Gmail 竞争名额），因此收集箱英文文案应避开 `inbox`，改用 `capture / unsorted`。③ 本插件未声明 `command`，点击推荐时宿主会自动在 prompt 末尾附带「使用插件 Project Board (`project-board`)」指引，AI 可直接调用工具。 |
| `workdir.menu` 挂载与行为 | [`apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx#L7650-L7654`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx#L7650-L7654)、[`PluginUiContributions.tsx#L221-L234,L457-L511`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/renderer/cindy-brain/PluginUiContributions.tsx#L457-L511)、[`packages/plugin-protocol/src/hostUi.ts#L156-L171`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/packages/plugin-protocol/src/hostUi.ts#L156-L171) | 仅在本机非远程任务生效。点击输入框下方工作目录名弹出菜单（首项「打开目录」+ 分隔线 + 插件项 `{title} · {插件名}`）。支持 `presentation: "popover"`（直接在目录按钮上方弹最大 `26rem` 宽弹层）或默认打开任务右侧栏页签；支持 `cindy.ui.updateContribution` 动态更新 10 语标题和显隐。注：宿主 `cindy.ui.open`（[`hostUi.ts#L207-L213`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/main/mcp-apps/hostUi.ts#L207-L213)）只能打开 `mcpApps.host.views` 具名视图，**不提供编程打开全屏 `mainView` 的 API**。 |
| 无需加 `context` 能力即可拿工作目录 | [`apps/desktop/src/main/mcp-integrations/ghost.ts#L2853-L2859`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/main/mcp-integrations/ghost.ts#L2853-L2859)、[`openPluginUiView.ts#L26`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/renderer/features/right-sidebar/lib/openPluginUiView.ts#L26) | 若加 `capabilities: ["context"]`，会产生高敏权限项 `ui:host:capability:context`（允许读取消息投影和选区）。但本插件**已有 `sessionContext: true`**，页面调用现有 `board_panel_snapshot` 时宿主已自动注入 `args.session_context.workdir`（含 worktree 路径），`main.js` 的 `locate(args)` 已经能精准识别项目、worktree 标记和分支——**零需新增 `context` 能力！** |
| 权限项与更新确认 diff | [`apps/desktop/src/shared/ghost.ts#L1287-L1293,L1387,L2083-L2107`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/apps/desktop/src/shared/ghost.ts#L2083-L2107)、[`packages/plugin-protocol/src/hostUi.ts#L255-L288`](https://github.com/makecindy/cindy/blob/212cdd47a61e60659181f56d2159c93c73d7207a/packages/plugin-protocol/src/hostUi.ts#L255-L288) | ① `recommendations` **不产生任何权限项**。② 新增 `workdir.menu` contribution 会在更新确认中多出 1 条 `ui:host:contribution:workdir-board`（`kind: "panel"`，声明位置和视图绑定，无额外系统或数据权限）。 |
| 旧宿主兼容（`minCindyVersion`） | 已核验 `v0.1.161-beta` 源码已同时包含 `recommendations.ts` 与 `workdir.menu` | `ghost.json` 现有的 `minCindyVersion: "0.1.161"` **已完整覆盖两项能力**，无需抬高最低版本要求；更旧手动装入的客户端也会安全忽略未知字段和未知 `position`。 |

---

## 逐项功能设计

### 功能 1：首页动态推荐（`recommendations`）

#### 1.1 静态声明与动态替换机制
- **`ghost.json` 顶层 `recommendations`（冷启动兜底，仅 1–2 条通用项）**：
  - 仅在首次装入、后台首轮扫描尚未完成前兜底，例如 `today-overview`（查看今天到期与进行中任务，调 `get_today`）。
  - 电子脑 `main.js` 启动扫描完成后（约 3 秒内）立刻调用 `await cindy.recommendations(items)` 替换为真实动态列表；若所有触发条件均为空，显式调用 `await cindy.recommendations([])` 撤下全部推荐，**绝不残留无效推荐在首页**。
- **数据采集复用（零新增轮询开销）**：
  - 复用 `main.js` 现有的 `refreshDue` 扫描节拍（启动 3 秒、每 10 分钟、过了零点、看板待办/资料/候选变更、`did-turn-end`、以及 `todoLinks` / 任务状态变更），防抖 1.5 秒合并刷新。
  - 给 `worker.cjs` 的 `project/references`（纯读文件、不跑 git）顺手增加两个轻量化计数字段：`noteCount`（`notes.md` 条数）与 `candidateCount`（`.cindy/.knowledge-candidates/` 待确认条数），不增加额外的 Node 请求轮次。
  - 与上一次成功上报的 JSON 对比，**内容无变化绝不重复发 IPC**；若旧宿主无 `cindy.recommendations` 方法则静默跳过。

#### 1.2 动态推荐场景与触发条件

因为首页同批对单个插件只随机抽 1 条，我们严格只生成「当前真有事可干」的高价值条目，每条携带 10 种语言 `locales`（`en`、`zh-CN`、`zh-TW`、`ja`、`ko`、`es`、`fr`、`de`、`pt-BR`、`pt-PT`）且只放聚合数量、不放敏感明细：

| 推荐 `id` | 触发条件 | 首页标题示例（中 / 英） | 点进后 AI 执行的 Prompt 策略（复用 0.14 工具） | 撤下条件 |
|---|---|---|---|---|
| `due-todos` | 未归档项目中存在 `overdue > 0` 或 `today > 0` 的未完成待办 | 有过期：`处理 {o} 条过期、{t} 条今天到期的待办` / `Handle {o} overdue and {t} due today to-dos`<br>仅今天：`处理今天到期的 {t} 条待办` / `Handle {t} to-dos due today` | 调用 `get_today` 列出过期和今天到期的待办，按紧急度给推进顺序和建议；等用户确认后再开始执行或用 `complete_todo` 勾选，未确认前不改文件。 | 过期和今天到期待办全部清空 |
| `tickable-todos` | 持久化 `todoLinks` 命中 `tickable.length > 0`（关联任务已停下、待办未勾、未忽略） | `核对 {n} 条已完工待办并勾选` / `Review {n} finished task to-dos` | 调用 `get_today` 读取 `tickable` 列表，逐条说明对应任务已停下并请用户确认，确认后调用 `complete_todo` 勾掉（重复待办自动续期）。 | 可勾待办全部勾选或忽略 |
| `triage-capture` | 存在「收集箱」项目，且其未完成待办 + 收集资料总数 ≥ 阈值（默认 ≥ 1，见拍板点 2） | `整理收集箱里的 {n} 条待分拣内容` / `Sort {n} unsorted board items`（英文避开 `inbox` 防撞 `email` 类） | 调用 `list_projects` 找到收集箱与活跃项目，调用 `list_todos` + `search_board` 读出收集箱条目，给出归属项目建议清单；经用户确认后再用 `add_todo`/`add_note` + `remove_item` 移动。 | 收集箱条目全部清空 |
| `review-knowledge` *(可选，见拍板点 1)* | 未归档项目存在 `candidateCount > 0` 的待确认知识候选 | `回顾 {n} 条待确认的项目知识候选` / `Review {n} pending knowledge candidates` | 告知哪些项目有待审候选并引导在「项目看板 → 资料库」确认（注：目前无 AI 直接审核知识候选工具，见下方拍板点 1）。 | 待确认候选清零 |

---

### 功能 2：工作目录菜单入口（`workdir.menu`）

#### 2.1 入口声明与呈现方式
在 `ghost.json` 的 `mcpApps.host.contributions` 中增加 1 条（复用已有 `ui://project-board/panel` 视图，零新资源文件、零新工具、零新能力权限）：

- **推荐方案 A（弹层速查 + 一键进侧栏）**：
  ```json
  {
    "id": "workdir-board",
    "title": "This Project",
    "position": "workdir.menu",
    "view": "panel",
    "presentation": "popover",
    "arguments": { "mode": "workdir" }
  }
  ```
  - 点击任务输入框底部「工作目录名 → 本项目看板 · 项目看板」后，在工作目录芯片正上方弹出 `26rem` 宽的轻弹层（不挤占聊天主区），专为「从目录顺手点进来」优化布局：
    1. **目录与上下文头部**：项目名 + 当前分支与 `worktree` 徽标 + 快速端口胶囊（显示已分配的本地端口，如 `web:4100`，支持直接点 `+` 分配新端口）。
    2. **本项目的待办速查**：最多显示前 5 条未完成待办（过期/今天到期标红/黄），点一下发到输入框，悬停直接一键勾选完成。
    3. **底部一行双入口**：快速「记一条」折叠/直出输入（或一键切到记待办/资料） + 右侧「在侧栏打开完整本项目看板」按钮（调用 `cindy.ui.open({ viewId: "panel" })`，切到完整侧栏页签查看任务/全部待办/资料/端口）。
  - 若当前任务的工作目录不在任何已登记项目里：显示温和说明「当前目录未加入项目看板」，若存在「收集箱」仍可直接随手记到收集箱。

- **备选方案 B（直接开右侧栏完整「本项目看板」）**：
  ```json
  {
    "id": "workdir-board",
    "title": "This Project",
    "position": "workdir.menu",
    "view": "panel"
  }
  ```
  - 点击菜单项直接在右侧栏打开/聚焦已有的完整「本项目看板」页签（与标题栏入口同页签，重复点击直接聚焦），无需新模式代码；但会拉出右侧栏占据横向空间。

#### 2.2 多语言与数据链路
- **10 种语言动态标题**：复用 `main.js` 现有 `publishEntryTitles()`，在启动、`host-context-changed`、`ui-consumers` 时通过 `cindy.ui.updateContribution('workdir-board', () => ({ title }))` 更新本地化标题（中文为「本项目看板」，英文为 `This Project` 等 10 种语言）。
- **零新增权限拿到工作目录**：沿用已批准的 `sessionContext: true`，`panel.html` 调用既有 `board_panel_snapshot` 时宿主自动把 `session_context.workdir`（含 worktree 路径）注入给 `main.js`，完全不需要申请 `capabilities: ["context"]`。

---

## 权限与升级确认变化一览

| 项目 | 0.14.0 现有 | 0.15.0 变更 | 0.14→0.15 更新确认是否变化 |
|---|---|---|---|
| 敏感能力（`agent` / `fs` / `network` / `notify` / `confirm` / `hostTools` / `subscribe` / `mcpApps.host.capabilities`） | `capabilities: ["draft"]` 等 | **完全不变**（不加 `context`） | **无变化** |
| AI 工具与页面工具（`tools[]`） | 19 个工具，无 `approval: "auto"` | **完全不变**（0 新增） | **无变化** |
| 顶层 `recommendations` + `cindy.recommendations()` | 无 | 新增 | **无变化**（不进权限清单） |
| `mcpApps.host.contributions` | 5 个入口 | 新增 1 个 `workdir-board`（`position: "workdir.menu"`, `view: "panel"`） | **会多出 1 条界面入口项** `ui:host:contribution:workdir-board`（告知用户工作目录菜单增加指向已有 `panel` 的入口，无额外数据或系统权限） |

---

## 需要闹总拍板的取舍点

**问题 1（功能 1 · 知识候选是否进首页推荐）：待确认知识候选要不要作为第 4 类首页动态推荐？**
- **A（推荐）先不放知识候选，只放 3 类 100% 能由 AI 工具直接闭环的场景（过期/今日到期、已完工可勾、收集箱待分拣）**：因为目前没有 AI 审核知识候选的工具，点进首页推荐后 AI 只能提醒“请去看板资料库点确认”，体验不如前 3 类直接干活顺滑；而且少放 1 条还能提高「到期/可勾」被首页随机抽中的概率。
- **B 放进首页推荐**：有待审知识候选时也在首页提醒，点进后让 AI 汇总哪些项目有候选并指引去资料库确认。

**问题 2（功能 1 · 推荐优先级与抽中策略）：有紧急到期/可勾待办时，是否让首页推荐只保留最高优先级那类（避免被低优先级的收集箱稀释抽中概率）？**
- **A（推荐）分层聚焦**：因为 Cindy 首页对单个插件会在列表中**随机抽 1 条**（不按顺序）：
  - 当有「过期/今日到期」或「已完工可勾」时，只推送这两类紧急项（最多 2 条）；
  - 只有这两类都清空了，再推送「收集箱待分拣」（触发阈值 ≥ 3 条，或 ≥ 1 条均可）；
  - 全部清空后立刻传 `[]` 撤下。
- **B 并列全推**：只要满足条件（到期、可勾、收集箱 ≥ 1 条）就全部放进数组，让首页每次换批轮流随机抽到不同主题。

**问题 3（功能 2 · 工作目录菜单点击后的呈现方式）：点工作目录菜单里的「本项目看板」后，用弹层还是直接开右侧栏？**
- **A（推荐）弹层速查（`presentation: "popover"`，`mode: "workdir"`）**：在工作目录按钮正上方弹出轻面板（项目名 + 分支/worktree + 端口一览与分配 + 前 5 条待办一键发输入框/勾选 + 记一条 + 底部「在侧栏打开完整本项目看板」），不挤占聊天宽度，轻重兼顾。
- **B 直接打开右侧栏完整「本项目看板」页签**：不加新弹层模式，点完直接展开/聚焦右侧栏完整页签（任务、待办、资料、端口一屏看全）。

---

## 后续开发与验证计划（待闹总确认后执行）

1. 按拍板结果，在当前独立 worktree 从最新 `origin/main` 开特性分支一次完成两项功能，版本号升至 `0.15.0`。
2. 补齐 `node --test` 自动化测试：
   - 首页推荐：4 类/3 类状态触发、空状态传 `[]` 撤下、无变化去重不重复上报、旧宿主无 `cindy.recommendations` 静默降级、10 种语言 `locales` 与 64 KiB/120 字/8000 字/合法 `id` 协议校验、绝不包含敏感正文与英文 `inbox` 撞类检查；
   - 工作目录菜单：`workdir-board` 声明与 10 语标题更新、`panel.html` 的 `workdir` 模式渲染与非项目目录兜底、确认不申请 `context` 能力即可正确识别主目录与 worktree；
   - `whenToUse` ≤ 300 字、图标 ≤ 180 KiB、Windows 路径兼容检查。
3. 用无头浏览器自检 `panel.html`（`workdir` / `compact` / 完整模式，浅/深色、中英文）后立即关闭无头浏览器，不打扰闹总逐步点按配合测试。
4. 本机测试全绿后一次性 `ghost_forge_pack` / `ghost_contribution_prepare` → `ghost_contribution_submit` 送审（单语言简短 `releaseNotes`），审核通过后先更新市场版到 `0.15.0` 再卸本地开发副本；首页真实换批抽中与工作目录菜单真机显示在收尾回报里一句话提醒日常顺手确认。
