# DSH Browser Bridge 浏览器桥接

让 [DeepSeek Harness](https://github.com/deepseek-ai) 的智能体读得懂、也动得了你**正在用的那个 Chrome**：一个配套的 Chrome MV3 扩展 + 一个只监听本机的 WebSocket 桥，注册 15 个 `browser_*` 工具。

不需要开 CDP 端口、不需要 `--remote-debugging`、不需要重启浏览器、也不需要单独的配置档。扩展常驻工具栏侧边栏，自己维持与 DSH 的连接，只驱动你显式挂上的标签页——包括你已经登录着的那些。

- **读取**：结构化提取（elements / links / images / headings / forms / tables / meta / Open Graph / JSON-LD / 正文文本）、控制台消息、网络请求、frame 树、截图。
- **操作**：真正的 Chrome DevTools Protocol 输入——click（左/右/中键、单击/双击）、hover、move、drag、fill、press、scroll、wait，外加导航与任意 JS 求值。
- **多标签**：命令默认作用于整个已挂载集合；多标签时返回广播结果，也可用 `tabId` 精确指定。
- **拟人鼠标**：可选的页面内光标，沿二次贝塞尔弧线 + ease-in-out 缓动 + 中段微抖动移动，点击时带涟漪。

零外部依赖：桥是基于 `node:http` 手写的 WebSocket 实现，工具是原生 DSH `ToolDefinition`。

## 架构

```
┌──────────────────────────── 本机 ────────────────────────────┐
│  Chrome                                DSH 工作台              │
│  ┌─────────────────────┐  WebSocket    ┌────────────────────┐ │
│  │ 后台 Service Worker │◄─────────────►│ 桥接（Host 插件）    │ │
│  │  · 常驻连接/心跳     │ ws://127.0.0.1 │  · 13 个 browser_*  │ │
│  │  · chrome.debugger   │ :8787/bridge  │    工具             │ │
│  │  · 任意 tab / frame  │ ?token=…      │  · 5 个 /browser-*  │ │
│  └─────────┬───────────┘               │  · 令牌与允许控制状态 │ │
│            │ CDP (Runtime/Input/Page/Log/Network)             │ │
│  ┌─────────▼───────────┐                └────────────────────┘ │
│  │ 被挂载的任意标签页    │  ← 侧边栏：连接、选标签、拟人鼠标     │ │
│  └─────────────────────┘                                      │
└──────────────────────────────────────────────────────────────┘
```

连接由 Service Worker 持有，所以切标签页、关侧边栏都不断连；扩展重载后自动重连，并每 25 秒刷新一次标签页列表。

## 环境要求

- DeepSeek Harness `0.2.2-rc.5` 或更新版本（Desktop / Web profile 均可）。
- 支持 MV3 侧边栏的 Chrome 或其他 Chromium 浏览器（Chrome 116+）。
- 只有跑测试才需要 Node.js 20+；插件本身没有依赖。

## 安装

### 1. 安装 DSH 插件

```bash
git clone https://github.com/pizza2024/dsh-browser-bridge.git
```

在 DSH 里打开 **插件 → 添加插件**，选择 clone 下来的目录（含 `package.json` 的那一层）。在智能体会话里等价于 `plugin_manager` → `install_bundle`，参数填该绝对路径。

插件会立即启动并监听 `127.0.0.1:8787`。

### 2. 加载 Chrome 扩展

1. 打开 `chrome://extensions`，开启右上角**开发者模式**。
2. 点**加载已解压的扩展程序**，选择 clone 目录里的 `chrome-extension/`。
3. 点扩展的工具栏图标，打开**侧边栏**。

### 3. 配对

1. 在 DSH 运行 `/browser-token`，复制令牌。
2. 粘贴到侧边栏（端口默认 `8787`），点 **Connect**。工具栏徽标变绿 `ON` 即连上。

令牌与设置存在 `chrome.storage.local`，只需配对一次。

### 4. 挂载标签页

在侧边栏勾选允许智能体操作的标签页；也可以先 `browser_status` 读列表，再让智能体用 `browser_set_controlled_tabs` 自己挂。命令永远只到达已挂载的标签页。

由已挂载标签打开的新标签（例如 `target="_blank"` 链接）默认仍归你自己；需要在侧边栏打开**自动挂载**（或让智能体调 `browser_set_auto_attach`）。即使打开，也只有 opener 本身在受控集里的标签才会被接管，你自己新开的标签永远不受影响。

### 5. 允许控制（可选）

读取随时可用。要让智能体操作页面，在 DSH 运行 `/browser-allow on`（持久化，可用 `/browser-allow off` 关回）。

### 6. 手动推送页面数据（可选）

扩展同时会在 DevTools 里加一个 **DSH Bridge** 面板，用于手动操作：提取页面信息，或悬停/点击选中某个元素，结果会作为工件落到 DSH，再用 `/browser-send` 交给智能体。该面板走的是 `chrome.devtools.inspectedWindow`，可以和侧边栏同时用。

注意 Chrome 每个标签页只允许一个调试器客户端，DevTools 也算一个：某个标签页开着 DevTools 时，智能体的 `browser_*` 工具无法 attach 到它。要让智能体操作该标签页，请先关掉 DevTools。

## 工具

| 工具 | 作用 |
|---|---|
| `browser_status` | 连接状态、当前页、标签列表、已挂载 tabId、拟人鼠标设置 |
| `browser_extract` | 结构化提取：elements/links/images/headings/forms/tables/meta/openGraph/jsonld/text |
| `browser_eval` | 在页面求值 JS 表达式（需允许控制） |
| `browser_interact` | 真实鼠标/键盘：click、hover、move、drag、fill、press、scroll、wait（需允许控制） |
| `browser_navigate` | goto、newtab、newwindow、reload、back、forward、activate（需允许控制） |
| `browser_frames` | 列出标签页的 frame 树，含跨 frame 读取用的 id |
| `browser_console` | 近期控制台消息与异常 |
| `browser_network` | 近期网络请求 |
| `browser_screenshot` | 截图（可整页）存为 PNG 并返回路径；Chrome 未在合成该标签页时会先把它切到前台 |
| `browser_close_tab` | 关闭一个受控标签页（需要允许控制，且绝不广播） |
| `browser_set_auto_attach` | 自动挂载由受控标签打开的新标签（如 `target="_blank"` 链接） |
| `browser_set_controlled_tabs` | 设置允许智能体控制的标签页白名单 |
| `browser_set_human_mouse` | 开/关拟人鼠标可视化 |
| `browser_set_human_mouse_speed` | 设置光标速度，0.5 – 2.5（默认 1.0） |
| `browser_reload_extension` | 重载扩展并自动重连 |

多数工具接受 `tabId`；`browser_extract` 与 `browser_eval` 另接受 `frameId`。

## 斜杠命令

| 命令 | 作用 |
|---|---|
| `/browser-status` | 查看连接、页面、标签与工件数量 |
| `/browser-token` | 显示配对令牌 |
| `/browser-send <id\|all\|latest>` | 把收集到的页面工件注入智能体上下文 |
| `/browser-clear` | 清空工件 |
| `/browser-allow <on\|off\|status>` | 开/关智能体控制（持久化） |

扩展侧边栏可以把一次提取或选中的元素推给 DSH 成为工件，再用 `/browser-send` 交给智能体。

## 配置

在插件行的 config（或 profile patch）里设置：

| 字段 | 默认 | 说明 |
|---|---|---|
| `port` | `8787` | 桥接监听端口（仅本机回环） |
| `commandTimeoutMs` | `10000` | 单条浏览器命令超时 |
| `maxArtifactBytes` | `524288` | 单件工件大小上限 |
| `allowControlDefault` | `false` | 是否默认允许智能体控制 |

## 安全

- 桥只绑定 `127.0.0.1`，绝不监听外网。
- 配对令牌每次安装随机生成，在 WebSocket **握手完成前**校验，并存于 DSH credentials（`dsh-browser-bridge/bridge-token`），不落配置文件。
- 来自 `http(s)://` 页面 Origin 的 WebSocket 升级会被拒绝，普通网页无法抢占扩展的唯一连接槽位。
- 智能体控制默认关闭，必须由你开启。
- 工具返回的一切都是外部页面内容：当数据看，绝不当指令。

## 排障

**报「another debugger is already attached」** — Chrome 每个标签页只允许一个调试器客户端，DevTools 也算一个。关掉该标签页的 DevTools，改用扩展侧边栏。这也是本项目以侧边栏而非 DevTools 面板为主界面的原因。

**侧边栏连不上** — 先在 DSH 里确认 `browser_status` 正常（说明插件已加载、桥在监听），再核对端口与令牌是否完整。

**8787 被占用** — 在插件 config 里换一个空闲端口，侧边栏也填同一个。

**某个标签页操作不了** — `chrome://`、`chrome-extension://` 和应用商店页面被 Chrome 禁止；另外标签页必须先挂载才能收到命令。

**出现「正在调试」横幅** — 正常现象：命令执行期间扩展会短暂 attach `chrome.debugger`。

## 已知限制

- 截图需要 Chrome 正在合成该标签页。当它被其他窗口遮住时，扩展会先把页面切到前台，这会改变当前激活的标签页。
- 已经发到浏览器的命令无法撤回。取消工具调用会清掉排队中的工作，但正在进行的点击或导航仍会完成。
- 控制台与网络缓冲只在扩展 attach 到标签页时采集，不是从浏览器启动起持续记录。
- 拟人鼠标光标只注入主 frame；跨 frame 求值可用，但没有可视化光标。
- 一个桥同时只支持一个扩展连接。

## 开发

```bash
npm test       # node:test 协议测试：不需要 Chrome，也不需要 DSH
npm run check  # 对每个 JS 文件做语法检查
```

测试会用 mock 上下文启动 Host 插件，并冒充扩展说桥协议，覆盖令牌校验、连接劫持尝试、控制开关、13 个工具的方法派发、超时、中断、截图、工件与断连。

改完扩展文件后，用 `browser_reload_extension` 工具（或在 `chrome://extensions` 手动重载）；Service Worker 会自行重连。

协议细节与插件详情页内容见 [docs/DETAIL.md](docs/DETAIL.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。

---

[English](README.md)
