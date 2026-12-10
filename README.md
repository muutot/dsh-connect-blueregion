# dsh-connect-blueregion

[BlueRegionUsage](../) 的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 桌面插件：把蓝区火山网关接成一个 OpenAI 兼容的 LLM provider，**带 API Key 账号池（日/周/月限额自动换号 + 失败冷却）**，并可在 DSH 内按 Key 查询 / 汇总个人用量。

网关地址内置为 `https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1`（面板需的 `/v1` 后缀可填可不填，插件自动归一化）。

## 能力

- **模型接入**：`blueregion` provider 出现在 DSH 模型选择器；`GET /v1/models` 动态拉目录，`POST /v1/chat/completions` 流式输出（文本 / reasoning / 工具调用 / usage）。
- **账号池 + 限额自动换号**：多把 Key 存于 `0600` 文件，三种轮换策略（round-robin / least-used / random）。请求前按 **UTC+8 日 / 周 / 月 Credit 限额**预检：某把 Key 达到自己的限额就标记到窗口重置时刻，并自动改用下一把；401/403、429、402、5xx 另有 10 分钟 / 30 秒 / 1 小时 / 5 秒冷却。全局限额来自配置，每把 Key 可在设置页覆盖（留空 = 跟随全局，0 = 不限）；全部 Key 都超限时明确报错而不是硬花超额 Credit。用量查询缓存 `usageCacheMinutes` 分钟，避免每次请求都打 `/v1/usage`。
- **模型可见性**：设置页「模型」卡片逐个勾选哪些模型出现在 DSH 模型列表；两种模式「显示全部 / 仅白名单」，选择存 `$DSH_HOME/blueregion/models.json`，改完立即生效（清目录缓存）。
- **模型 Credit**：模型名后显示计量系数（`· 0.06x` 这种简写，原义 Credit / 百万 tokens），来自网关 `/v1/models` 的 `credit` 字段，刷新后仍记住；设置页模型标签页同样显示 `0.06x`。
- **上下文窗口 + 批量调整**：网关目录实测只有 `id/name/credit/credit_history`，没有上下文字段；宿主切换模型时会因 `no context capacity` 直接拒绝。因此 `resolveModel` 统一返回 `context.contextWindow`：默认 `defaultContextWindow`（128k），设置页「模型」每行可填 tokens 覆盖（存 `models.json.contextWindows`）。批量条提供 128k / 256k / 512k / 1M 预设与自定义值，一个「应用到全部」按钮（每行只有一个复选框：是否出现在模型列表）。前端逐个调用单模型路由写入，避免运行中宿主未加载新批量路由时报 `not found`。注意这只是向宿主声明容量，真实上下文能力以网关为准。
- **对话输入栏读数**：模型选择器左侧（`conversation.input.right` 槽）常驻 `日 已用/限额 · 月 已用/限额`，按 `modelSelection` 只在选中本插件模型时显示；服务端缓存 TTL 内复用同一份汇总，前端挂载时读取一次并提供手动刷新。限额取自全局配置或各 Key 限额之和。
- **用量查询**：逐 Key 调 `/v1/usage/summary` 与 `/v1/usage/by-model`，给出分 Key 明细 + 池总量（tokens、请求数、Credit、Top 模型）；单把 Key 失败不影响其余 Key。
- **设置分页**：设置左侧「蓝区」页（与 Qoder/Trae/WorkBuddy 同款独立分页），页内五个标签页：**账号池**（添加/备注/启停/删除/每 Key 限额，Key 脱敏）、**模型**（可见性 + Credit + 批量上下文）、**用量**（今日/本周/本月，分 Key + 汇总）、**网关**（地址/轮换/限额/命令）。侧栏另有独立「蓝区看板」入口（`sidebar.panellist` 行 + `main` 页），**直接运行仓库 `panel/` 原版页面**（ECharts、周期切换、KPI、月限额 pacing、模型明细），由插件本地路由 `/blueregion/panel/index.html` 提供，不是外链 GitHub Pages。`config.js` 由服务端按当前选中账号注入 `proxy: true` + `accountId`，真实 Key 只留在服务端；所有 `/v1/*` 网关请求由 `/blueregion/gateway` 代理，前端不再持有 API Key；静态资源走 `/blueregion/panel/js|css/*`。走官方 `settings.section` 槽，不碰 shell 结构；导航图标按自身 label 精确认领。
- **入口**：6 个斜杠命令 + 宿主 Web 路由；同源 POST 放行，跨站 Origin 默认 403。

## 安装

插件已装进 desktop profile（本地 link junction）。若需重装：

1. 备份 `B:\Software\AI\DSH\home\profiles\desktop\package.json` 与 `cordis.patch.yml`。
2. 建目录联接（不复制源码）：
   ```
   cmd /c mklink /J "B:\Software\AI\DSH\home\profiles\desktop\node_modules\dsh-connect-blueregion" "B:\Program\Project\Tools\BlueRegionUsage\dsh-plugin"
   ```
3. 在 profile `package.json` 的 `dsh.profile.bundles` 末尾加 `"dsh-connect-blueregion"`，`dependencies` 加 `"dsh-connect-blueregion": "link:B:\\Program\\Project\\Tools\\BlueRegionUsage\\dsh-plugin"`（JSON 里反斜杠要双写）。
4. **完全退出 DSH 桌面应用后重开**（bundle 与客户端入口只在启动时读）。

卸载 = 删 bundles 行 + `rmdir` 联接 + 重启；安装时备份目录里有 `rollback.ps1` 可一键回退。

## 配置

插件自带 `cordis.patch.yml`，默认配置已含网关地址；可在 profile patch 里覆盖同 id 的 config：

| 字段 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | 蓝区网关 `/v1` | 根地址或 `/v1` 地址都行 |
| `provider` / `displayName` | `blueregion` / 蓝区火山网关 | 模型选择器里的 id 与显示名 |
| `settingsNs` | `blueregion` | 设置页命名空间 |
| `rotation` | `round-robin` | `round-robin` / `least-used` / `random` |
| `modelMode` | `all` | `all` = 显示全部（可用设置页隐藏个别）；`whitelist` = 仅显示勾选的模型 |
| `defaultContextWindow` | 131072 | 网关不返回上下文字段时的兜底 tokens；宿主切模型必需 |
| `visibleModels` / `hiddenModels` | `[]` | 首次初始化的白名单 / 黑名单种子；之后以 `models.json` 为准 |
| `apiKeys` | `[]` | 写在配置里的 Key（**不推荐**：会进 patch 文件）；与账号池文件合并 |
| `keysFile` | 空 | 空 = `$DSH_HOME/blueregion/accounts.json` |
| `catalogTtlMinutes` | 60 | 模型目录缓存 |
| `requestTimeoutMs` | 60000 | 单次请求超时 |
| `usageCacheMinutes` | 5 | 限额预检与对话栏汇总的用量缓存（分钟）；0 = 每次都查 |
| `panelDataCacheMinutes` | 2 | 兼容聚合接口 `/panel-data` 的缓存（分钟）；当前前端直连网关，未消费该接口 |
| `daily/weekly/monthlyCreditLimit` | 0 | 0 = 不限；**>0 时启用限额自动换号**（UTC+8 窗口），并用于用量进度条 |
| `mountUsageEndpoint` | true | 是否在宿主 Web 服务挂用量路由 |
| `usagePath` | `/blueregion` | 路由前缀 |
| `allowBrowserOrigins` | `[]` | 允许跨站调用的 Origin；非空会打印安全警告 |

全局限额是"没单独设限额的 Key"的默认值；设置页每把 Key 下方可填日/周/月三个数，保存在 `accounts.json` 的 `limits`，优先级高于全局。

## 账号池

Key 存在 `$DSH_HOME/blueregion/accounts.json`（POSIX 下 `0600`；Windows 下靠文件 ACL）：

```json
{ "version": 1, "accounts": [{ "id": "ak-…", "label": "Muu", "apiKey": "api-key-…", "enabled": true, "limits": { "daily": 100, "weekly": 0, "monthly": 0 } }] }
```

管理命令（Key 一律脱敏显示）：

- `/blueregion-add <key> [备注]` — 添加 / 去重
- `/blueregion-remove <id或key>` — 移除
- `/blueregion-pool` — 查看池状态、冷却/限额状态、来源（file/config）
- `/blueregion-usage [today|week|month]` — 分 Key 用量 + 汇总
- `/blueregion-models` — 当前模型目录
- `/blueregion-quota` — 逐 Key 检查日/周/月 Credit 与限额状态

HTTP 路由（宿主 Web 服务，默认仅本机）：`GET /blueregion/pool|usage|models|health|summary|summary/refresh|panel-data|model-settings|gateway|panel/accounts|panel/config.js|panel/index.html|panel/js/*|panel/css/*`、`POST /blueregion/pool`、`POST /blueregion/pool/enable`、`POST /blueregion/pool/limits`、`POST /blueregion/model-visibility`、`POST /blueregion/model-mode`、`POST /blueregion/model-context-window`、`POST /blueregion/model-context-window/batch`、`POST /blueregion/model-capabilities`、`DELETE /blueregion/pool?id=…`。同源 `Origin` 放行（含设置页 POST），跨站默认 403。

设置分页由 `lib/client.js` 提供（`package.json` 的 `./client` 导出 + `dsh.client.platform: web`）；客户端半零构建、React.createElement 直写，数据全部走上面的 HTTP 路由。

## 轮换与故障语义

- 每次请求从可用 Key 中选一把；模型目录与 chat 请求都会轮换。401/403/429/402/5xx（建连阶段）会冷却对应 Key 并在预算内重试下一把；流式响应中途失败不重放。
- **限额预检**：用该 Key 查 `/v1/usage/by-model?window=`，把日/周/月 Credit 与限额比对；超限则标记到 UTC+8 窗口重置时刻并换下一把。三个窗口并发查询，结果缓存 `usageCacheMinutes` 分钟；查询失败不阻塞该 Key（仍靠 402/429 被动换号）。
- **限额是硬闸门**：全部 Key 都超限时直接报错，不"硬着头皮"继续花超额 Credit；冷却中的 Key 在无可用 Key 时才会作为最后手段尝试。
- 用量查询命令**不轮换**：每把 Key 只查自己的用量（网关按 Key 注入消费者 ID），这是归属正确的前提。
- 流式响应中途失败**不重放**（避免重复输出），只发 `finish: error`；建连阶段失败与限额预检才轮换。Credit 依赖服务端 `by-model[].credit`。

## 开发验证

```bash
npm test   # node:test + mock HTTP 网关，66 个用例
```

覆盖：URL 归一化、账号池持久化/轮换/冷却/启停、401 自动换号、SSE 分包与 CRLF/多行 data、分 Key 用量并发聚合、适配器真流式文本/工具调用/usage/finish、首 token 早于 body close 的 DSH TPS 兼容、tool-result 顺序、交错 tool-call 合并、精确 id/稳定轮转、设置页注册与 Origin 门禁、UTC+8 窗口重置、限额自动换号、每 Key 限额覆盖、模型可见性与持久化优先、proxy 模式无 Key 校验、contextWindow 兜底与批量设置、浅色主题按钮对比。测试用 `BLUEREGION_TEST_STUB=1` 避免加载 DSH asar 运行时；真实 provider 注册与设置分页需在桌面应用重启后验证。

## 已知边界

- 网关 `/v1/models` 必须可用，模型目录依赖它；无 Key 时目录为空。
- 未在真实 DSH 桌面进程内做加载/模型选择器/设置分页联调（当前仅完成语法检查 + mock 网关测试）。
- Credit 依赖服务端 `by-model[].credit`；旧后端或价目缺失时显示 `--`，该窗口不触发限额换号。
