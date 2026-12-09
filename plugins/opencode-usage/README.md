# AI 用量（InfoBoard 插件）

信息区一张卡：**每个 Key 一组圆环**，主角是 5 小时滚动窗口。点**哪一块就展开哪一块**
（每块各自持有展开状态，互不影响），块里落下周/月与重置时刻
（`grid-template-rows: 0fr → 1fr` 过渡，卡片平滑长高）。

卡片上**没有**设置按钮、更新时间和展开箭头 —— 信息卡只放信息。
配置统一在**工具区齿轮的总设置窗口**左列「AI 用量」里（白底、左列页面名、右侧设置页）。

```
┌───────────────────────────────────────────┐
│ ┌───────────────────────────────────────┐ │
│ │ ◜30◝  主号            本周 12% · 本月 31% │ │   ← 一个 Key 一块小窗
│ │       20:55 重置 · 1 小时 59 分后      │ │
│ └───────────────────────────────────────┘ │
│ ┌───────────────────────────────────────┐ │
│ │ ◜95◝  …BDUP  [已用尽]  本周 88% · 本月 91%│ │   ← 另一把 Key，互不影响
│ │       18:20 重置 · 12 分钟后           │ │
│ └───────────────────────────────────────┘ │
└───────────────────────────────────────────┘
        ↑ 点某一块展开那一块（300ms 高度过渡）
        ↓ 工具区 ⚙ 设置 → 左列「AI 用量」
┌ 设置 ───────────────────────────────────────┐
│ 通用        │  OpenCode Go        [＋ 添加 Key] │
│ 插件        │  ┌────────────────────────────┐ │
│ AI 用量     │  │ [主号        ] [x显示] [删除]│ │
│             │  │ [oc_sk_••••  ] [显示]       │ │
│             │  └────────────────────────────┘ │
│             │  自动刷新            [每 1 分钟] │
│             │  自动检测本机凭据         [x]   │
│             │  紧凑模式                [x]   │
└─────────────┴─────────────────────────────────┘
```

展开后，每块小窗里会多出三行明细：

```
5 小时滚动窗口  30%   20:55 重置（1 小时 59 分后）
每周限额 · 周一 00:00 UTC  12%   周一 08:00 重置（5 天后）
月度额度 · 随计费周期      31%   12-26 19:01 重置（18 天后）
```

数据来自 opencode 官方用量端点
[`GET https://opencode.ai/inference/go/v1/usage`](https://opencode.ai/docs/console/go/)：
`rolling`（5 小时）/ `weekly` / `monthly` 各给 `status`、`percent`、`resetsAt`。

## 设置窗口是宿主的设施

外部插件跑在 WebView 里，**建不了窗口**（`core:webview:allow-create-webview-window` 没开，
capability 也只认已登记的 window label）。所以"一个弹窗、左边插件名、右边设置页"由宿主提供：

| 位置 | 作用 |
| --- | --- |
| `src-tauri/src/plugins/settingswin/mod.rs` | `settings_window_open(plugin?)`：建/聚焦 `settings-win` 窗口，加载 `index.html#/settings/<id>` |
| `src-tauri/capabilities/settings.json` | 给这个 label 登记能力（含 `core:event:default`，用于"窗口已开着时切页"） |
| `src/components/SettingsWindow.tsx` | 左列「已启用 + 有 `Settings` 导出」的插件，右侧渲染它的设置页 |
| `src/core/types.ts` | `InfoBoardPlugin.Settings?: ComponentType<PluginSettingsProps>` |

对插件来说只是两件事：

1. `export default { manifest, Component, Settings }` —— 有 `Settings` 才有设置页
2. 想在信息卡上给个入口，就 `invoke('settings_window_open', { plugin: '<插件 id>' })`（本插件不给：卡片只放信息）
   （在 `manifest.json` 的 `tauriCommands` 里声明）

插件**没有被启用**（`localStorage.infoboard-settings.disabledPlugins`）时，设置窗口里就没有它的条目。
两个窗口同源，配置读写的是同一份 localStorage；主窗卡片靠浏览器原生 `storage` 事件跟上改动。

> 这个能力是 0.13.0 加的。更老的应用上没有 `settings_window_open`，点工具区的齿轮会报
> "插件未声明命令"或"未知命令"，装 0.13.0+ 即可。

## 为什么还带了个本地小程序

插件在 WebView 里，`tauri.conf.json` 的 CSP `connect-src` 没放行 `opencode.ai`，而外部插件
加不了 Rust 命令（加了就得 rebuild —— 那就不是"外置插件"了）。CSP 里唯一放行的本机端口是
`http://127.0.0.1:17831`（内置 MusicPlayer 桥用的同一个），于是：

```
插件 ──POST 127.0.0.1:17831/opencode/usage──▶ app/main.py ──https──▶ opencode.ai
        （CSP 放行，一次带全部 Key）          （宿主 companion_launch 用 pythonw 拉起）
```

`main.py` 由宿主 `companion_launch` 启动（`manifest.json` 的 `companion` 段声明，随插件包一起发），
负责读 Key、**并行查多个 Key**、按 Key 缓存 60 秒、空闲 30 分钟自己退出。
**装一个 `.ibplugin` 就有完整功能，不用重新构建应用。**

## 多 Key

- 同一个供应商可以加任意多把 Key（一次最多查 8 把）
- 每把 Key 在卡片上是一块独立小窗 + 独立圆环，**哪一把用尽只染红它自己**
- 改名、停用（关掉后不查询也不显示）、删除都在设置窗口
- 留空 Key 的账户 = 走"自动检测"，和「自动检测本机凭据」那个开关共用同一份凭据

Key 从哪来（优先级）：

1. **设置窗口里填的** — 存 `localStorage`（`opencode-usage:accounts`），只在本机，经本地服务转发，不写日志、不回显
2. 环境变量 `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY`
3. **opencode CLI 自己的凭据**（`opencode auth login` 写的那个）—— 多数人不用填任何东西：
   - `$XDG_DATA_HOME/opencode/auth.json`
   - `~/.local/share/opencode/auth.json`（Windows 也是这个位置）
   - `%LOCALAPPDATA%\opencode\auth.json`、`%APPDATA%\opencode\auth.json`、`~/.config/opencode/auth.json`
   - 形状 `{ "<provider id>": { "type": "api", "key": "…" } }`，provider 优先 `opencode-go`，其次 `opencode`

> 1.0 版的单把 Key（`opencode-usage:api-key`）升级时自动迁移成第一条账户，不用重填。
> 想确认自动检测读到的是哪份：`python opencode-usage-app/main.py --debug`（只显示掩码后的 Key 与文件是否存在）。

## 安装

**方式一（推荐）**：把 `dist-plugins/opencode-usage-1.2.0.ibplugin` 拖进 **设置 → 插件管理**，自动装好并加载。

**方式二**：把 `plugins/opencode-usage/` 整个目录（含 `app/`）拷到
`%APPDATA%\com.infoboard.tauri\plugins\opencode-usage\`，再点 **重新加载插件**。

依赖：

- **应用 0.13.0+**（设置窗口是这次加的宿主能力）
- 本机 **Python 3.9+**（`pythonw.exe` 在 PATH 或默认安装位置）

## 排错

| 现象 | 原因 / 解决 |
| --- | --- |
| 点工具区齿轮没反应 / 报未知命令 | 应用版本太老（设置窗口是 0.13.0 才有的），装新构建 |
| 设置窗口里没有 AI 用量这一项 | 插件被禁用了（设置 → 插件管理里勾回），或插件根本没装上 |
| 某一把 Key 下面一行红字（HTTP 401） | 那把 Key 填错或已吊销。点「显示」核对，或去 `opencode.ai/console` 重新复制 |
| HTTP 403 | 该 Key 所属工作区没有有效 OpenCode Go 订阅 |
| 自动检测那一块红字「没有可用的 Key」 | 没跑过 `opencode auth login`，也没设环境变量 → 加一把 Key，或关掉「自动检测本机凭据」 |
| 「本地服务没能起来：端口 17831 …占用」 | CSP 只放行这一个端口，被 MusicPlayer 之类占了就抢不到。关掉它再刷新卡片 |
| 「没找到 Python 解释器（需要 Python 3.9+）」 | 装完 Python 后重启 InfoBoard（刷新 PATH） |
| 「连不上 opencode.ai」 | 网络/代理。程序只认 `HTTP(S)_PROXY` 环境变量 |
| 5 小时显示 0% 但重置时间在未来 | 正常：窗口还没开始用时，官方把 `resetsAt` 给成「现在 + 5 小时」 |

## 开发 / 自测

```bash
npm run typecheck:plugins                                 # index.tsx 类型
node scripts/smoke-plugin.mjs plugins/opencode-usage       # 应用同款 sucrase 转译 + 求值
npx vitest run src/__tests__/opencodeUsagePlugin.test.ts   # 插件契约（端口/CSP、路由、命令、打包、跨站防护）
npx vitest run src/__tests__/settingsWindow.test.ts        # 设置窗口契约（Rust 命令、capability、路由、事件名）
node scripts/pack-plugin.mjs plugins/opencode-usage --companion opencode-usage-app
```

伴随程序自己也能单独跑：

```bash
python opencode-usage-app/main.py --debug    # Key 来源 + auth.json 探测结果（掩码）
python opencode-usage-app/main.py --once     # 查一次（自动检测那把）并打印 JSON
python opencode-usage-app/main.py            # 正常模式：监听 127.0.0.1:17831
```

端点：

| 方法 / 路径 | 用途 |
| --- | --- |
| `GET /opencode/health` | `{"ok":true,"app":"infoboard-opencode-usage","version":"1.1.0","maxAccounts":8}` |
| `POST /opencode/usage` | 批量查：`{"accounts":[{"id","name","key"}]}` → `{"accounts":[{id,ok,usage,…}]}`；`key` 为空 = 自动检测；空数组 = 只查自动检测 |
| `GET /opencode/usage?key=&refresh=1` | 单 Key 快查（命令行），结果在顶层 |
| `GET /opencode/debug` | 上游地址、Python 版本、auth.json 是否存在（**不返回 Key**） |

跨站防护：`Origin` 必须命中白名单（`http://tauri.localhost`、`http://localhost:*`、`tauri://localhost`）
否则 403；POST 必须 `Content-Type: application/json` 否则 415；响应只对白名单 Origin 回 ACAO。

日志：`%APPDATA%\com.infoboard.tauri\opencode-usage\helper.log`（超 256 KB 轮转 `.1`，不含 Key）。

## 文件布局

```
plugins/opencode-usage/      插件本体（单文件入口，只能 import react / react-dom / @tauri-apps/api/core）
  manifest.json              section: info；companion 声明；tauriCommands = companion_status / companion_launch
  index.tsx                  Component（圆环卡片）+ Settings（设置窗口里那一页）
  README.md
opencode-usage-app/          伴随程序源目录（打包时映到包内 app/）
  main.py
  VERSION                    版本唯一事实源：必须与 manifest.companion.version 一致

宿主侧（这次新增）
  src-tauri/src/plugins/settingswin/mod.rs      建/聚焦设置窗口
  src-tauri/capabilities/settings.json          settings-win 的能力登记
  src/components/SettingsWindow.tsx             左列插件名 + 右侧设置页（白底）
  src/core/types.ts                             InfoBoardPlugin.Settings
```

## 已知限制

- **端口写死 17831**：CSP 只放行这一个本地端口，改端口 = 请求被拦。所以和 MusicPlayer 互斥（它没装/没开时无影响）。
- **只支持 Python 版**（`kind: python`）。想免 Python 就把 `main.py` 换成 exe、`kind` 改 `exe`，插件侧一行不用动。
- 目前只有 OpenCode Go 一家。存储与查询按"账户"建模（带 `provider`），加别家照同样结构再来一组环即可。
- 用量百分比是官方端点直接给的整数，没有 token/金额明细（端点不提供）。
- 设置窗口是独立的一个，多个插件的设置共用它（左列切换），不会每个插件各弹一个窗。
