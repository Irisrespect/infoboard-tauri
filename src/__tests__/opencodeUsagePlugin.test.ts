/**
 * 「AI 用量」插件（plugins/opencode-usage）的回归测试
 *
 * 这个插件比一般的外部插件多两条**隐式契约**，任一条断了都会表现成"卡片一直转圈"
 * 或"装了但不显示"，而且都不会有报错，所以全部钉在 CI 里：
 *
 * 1. **端口**：插件在 WebView 里 fetch `http://127.0.0.1:17831/opencode/usage`。
 *    CSP `connect-src` 只放行了这一个本机端口（跟内置 MusicPlayer 桥共用），
 *    改端口、或者哪天把这条从 csp 里删掉，请求就会被浏览器拦掉。
 * 2. **路由**：TS 侧拼的路径必须和伴随程序 `main.py` 里 `do_GET` 认的路径一致。
 *
 * 另外照其余外部插件的规矩检查：转译能过、invoke 都在 `tauriCommands` 里声明过、
 * 图标是宿主注册过的具名 SVG、`companion` 声明的版本与程序目录的 `VERSION` 对齐。
 */

import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { transpilePluginSource, evaluatePluginSource, SHARED_MODULES } from '../core/pluginRuntime'
import { packPlugin } from '../../scripts/pack-plugin.mjs'

const APP_ROOT = process.cwd()
const PLUGIN_DIR = join(APP_ROOT, 'plugins', 'opencode-usage')
const APP_DIR = join(APP_ROOT, 'opencode-usage-app')

function readSource(): string {
  return readFileSync(join(PLUGIN_DIR, 'index.tsx'), 'utf8')
}

function readHelper(): string {
  return readFileSync(join(APP_DIR, 'main.py'), 'utf8')
}

interface ManifestShape {
  id: string
  name: string
  version: string
  section: string
  icon: string
  entry: string
  companion?: { dir: string; entry: string; version: string; kind?: string }
  tauriCommands?: string[]
}

function readManifest(): ManifestShape {
  return JSON.parse(readFileSync(join(PLUGIN_DIR, 'manifest.json'), 'utf8')) as ManifestShape
}

/** 源码里所有真正会执行的 invoke 命令名 */
function invokedCommands(source: string): string[] {
  const found = new Set<string>()
  const re = /\binvoke\s*(?:<[^<>]*>)?\s*\(\s*['"]([^'"]+)['"]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(source)) !== null) found.add(m[1])
  return [...found]
}

/** 从源码里取出本地桥的 base（`http://127.0.0.1:<port>/opencode`） */
function helperBase(source: string): { origin: string; prefix: string; port: number } {
  const m = /const HELPER = '([^']+)'/.exec(source)
  expect(m, 'index.tsx 里没有 HELPER 常量').toBeTruthy()
  const url = new URL(m![1])
  return { origin: url.origin, prefix: url.pathname.replace(/\/$/, ''), port: Number(url.port) }
}

describe('opencode-usage 插件（AI 用量）', () => {
  it('能用应用的真实运行时转译并加载', () => {
    const src = readSource()
    const code = transpilePluginSource(src, 'index.tsx')
    expect(code).toContain('companion_launch')

    const mod = evaluatePluginSource(src, 'index.tsx', SHARED_MODULES)
    const plugin = (mod.default ?? mod.plugin) as {
      manifest: { id: string; section: string; name: string }
      Component: unknown
      onDestroy?: () => void
    }
    expect(plugin).toBeTruthy()
    expect(plugin.manifest.id).toBe('opencode-usage')
    // 信息区：卡片直接挂在信息流里，不是工具区图标
    expect(plugin.manifest.section).toBe('info')
    expect(typeof plugin.Component).toBe('function')
    // 顶层不能有副作用，onDestroy 必须存在（重新加载插件时会调用）
    expect(typeof plugin.onDestroy).toBe('function')
  })

  it('源码 manifest 与 manifest.json 一致（id / 名称 / 版本 / 区域）', () => {
    const manifest = readManifest()
    const src = readSource()
    expect(src).toContain(`id: '${manifest.id}'`)
    expect(src).toContain(`name: '${manifest.name}'`)
    expect(src).toContain(`version: '${manifest.version}'`)
    expect(src).toContain(`section: '${manifest.section}'`)
    expect(manifest.icon.length).toBeGreaterThan(0)
  })

  /**
   * 端口必须落在 CSP 里。这是整个插件最脆的一环：
   * 外部插件加不了 Rust 命令（加了要 rebuild 应用），所以只能借 CSP 已经放行的
   * 本机端口走 loopback。csp（打包）和 devCsp（vite dev）两条都要有。
   */
  it('本地桥端口在 CSP connect-src 白名单里（否则请求被浏览器拦掉）', () => {
    const { port } = helperBase(readSource())
    expect(port).toBe(17831)

    const conf = JSON.parse(
      readFileSync(join(APP_ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8')
    ) as { app: { security: { csp: string; devCsp?: string } } }

    const wanted = [`http://127.0.0.1:${port}`, `http://localhost:${port}`]
    for (const url of wanted) {
      expect(conf.app.security.csp, `tauri.conf.json 的 csp 里没有 ${url}`).toContain(url)
      if (conf.app.security.devCsp) {
        expect(conf.app.security.devCsp, `devCsp 里没有 ${url}`).toContain(url)
      }
    }
  })

  /** TS 侧拼的路径 vs 伴随程序 `do_GET` 认的路径，两边必须对得上 */
  it('插件调用的路由在 main.py 里真的实现了', () => {
    const src = readSource()
    const { prefix } = helperBase(src)
    expect(prefix).toBe('/opencode')

    const helper = readHelper()
    // 源码里用模板串拼的 `${HELPER}/health`、`${HELPER}/usage`
    expect(src).toContain('${HELPER}/health')
    expect(src).toContain('${HELPER}/usage')
    // main.py 里路由表是这个字面量
    expect(helper).toContain(`"${prefix}/health"`)
    expect(helper).toContain(`"${prefix}/usage"`)
  })

  /** 三项限额都要展示：只画 5 小时窗口就丢掉了"周/月什么时候刷新" */
  it('三项限额（5 小时 / 周 / 月）都在源码里', () => {
    const src = readSource()
    for (const meter of ['rolling', 'weekly', 'monthly']) {
      expect(src, `源码里没有 ${meter}`).toContain(`'${meter}'`)
    }
    // 重置时间要用本地时区显示 —— 周限额是「周一 00:00 UTC」，国内应当显示 08:00
    expect(src).toContain('WEEKDAYS')
    expect(src).toContain('resetsAt')
  })

  /** 上游端点是 opencode 官方用量端点，伴随程序里写死（不给用户随便改的机会） */
  it('伴随程序打的是 opencode 官方用量端点，且用 Bearer 鉴权', () => {
    const helper = readHelper()
    expect(helper).toContain('https://opencode.ai/inference/go/v1/usage')
    expect(helper).toContain('"Authorization": "Bearer %s" % key')
    // Key 不能出现在日志里（helper.log 会被用户翻）
    expect(helper).not.toMatch(/log\([^)]*\bkey\b\s*[,)]/)
    expect(helper).toContain('def mask(')
  })

  /**
   * 一个供应商可以挂多把 Key：前端一次 POST 全部带过去，伴随程序并行查、各自出结果。
   * 两端字段名一旦不一致，表现是"卡片一直空着"而不是报错，所以钉住。
   */
  it('多 Key 走 POST 批量查询，两端字段一致', () => {
    const src = readSource()
    const helper = readHelper()

    // 前端：POST + application/json（helper 端会因此要求 JSON，跨站的 text/plain 被挡）
    expect(src).toContain("method: 'POST'")
    expect(src).toContain("'Content-Type': 'application/json'")
    // 请求体：{ accounts: [...], refresh: bool }
    expect(src).toMatch(/accounts:\s*wanted[\s\S]{0,60}refresh:\s*force/)

    // 伴随程序：解析 accounts、并行查、有上限
    expect(helper).toContain('def do_POST')
    expect(helper).toContain('"accounts"')
    expect(helper).toContain('query_accounts')
    expect(helper).toContain('ThreadPoolExecutor')
    expect(helper).toContain('MAX_ACCOUNTS')
    // 空列表 = 只查自动检测那一条，保持"装完即用"
    expect(helper).toContain('accounts = [{"id": "auto", "name": "自动检测", "key": ""}]')
  })

  /** 跨站页面别想白拿用量：带 Origin 必须过白名单，POST 必须 application/json */
  it('跨站请求拿不到数据（Origin 白名单 + 强制 JSON）', () => {
    const helper = readHelper()
    expect(helper).toContain('ORIGIN_ALLOW')
    expect(helper).toContain('unsupported_media_type')
    expect(helper).toContain('Origin 不被允许')
  })

  /**
   * 卡片上只有环：**没有**设置按钮 / 更新时间 / 展开箭头那一行。
   * 配置入口统一在工具区齿轮的总设置窗口（左列「AI 用量」），靠插件的 `Settings`
   * 导出接入。
   *
   * 展开是**按 Key 分块**的：点哪一块展开哪一块（各自持有 `open`，互不影响），
   * 所以每块都要 `stopPropagation` —— 信息卡外层整块绑了"点击折叠"。
   */
  it('卡片只画环，点哪一块展开哪一块，配置在总设置窗口', () => {
    const src = readSource()

    // 不再从卡片打开设置窗口（入口在工具区齿轮），因此也不该声明那条命令
    expect(src).not.toContain('settings_window_open')
    expect(src).not.toContain('openSettings')
    // 底部那行的三件套都删了：按钮 / 时间 / 展开箭头
    expect(src).not.toContain('toLocaleTimeString')
    expect(src).not.toContain('rotate(90deg)')

    // 按块展开：每块自己的 state + 拦住外层卡片的点击
    expect(src).toContain('const [open, setOpen] = useState(false)')
    expect(src).toContain('event.stopPropagation()')
    // 卡片不再把 expanded 透传给所有块（那会变成"全部一起展开"）
    expect(src).not.toContain('expanded={expanded')
    expect(src).not.toContain('expanded: boolean')
    // 展开动画：0fr → 1fr（条件渲染会让高度硬跳）
    expect(src).toContain("gridTemplateRows: open ? '1fr' : '0fr'")
    expect(src).toContain("overflow: 'hidden', minHeight: 0")

    // 设置页仍然以 Settings 导出交给设置窗口（否则左列就没有这一项）
    const mod = evaluatePluginSource(src, 'index.tsx', SHARED_MODULES)
    const plugin = (mod.default ?? mod.plugin) as { Settings?: unknown }
    expect(typeof plugin.Settings).toBe('function')

    // 卡片那一半不该出现输入框（表单在设置页里）
    const cardHalf = src.split('function OpenCodeUsageSettings')[0]
    expect(cardHalf).not.toContain('<input')
    expect(cardHalf).not.toContain('INTERVAL_OPTIONS.map')
  })

  it('每个 invoke 的命令都在 tauriCommands 里声明（否则运行时被拒）', () => {
    const declared = new Set(readManifest().tauriCommands ?? [])
    const used = invokedCommands(readSource())

    expect(used.length).toBeGreaterThan(0)
    const missing = used.filter((c) => !declared.has(c))
    expect(missing, `未声明的命令会让 invoke 直接失败: ${missing.join(', ')}`).toEqual([])

    const unused = [...declared].filter((c) => !used.includes(c))
    expect(unused, `manifest 里声明了但代码没用到: ${unused.join(', ')}`).toEqual([])
  })

  it('宿主注册过这两个命令，并且允许外部插件自带伴随程序', () => {
    const lib = readFileSync(join(APP_ROOT, 'src-tauri', 'src', 'lib.rs'), 'utf8')
    for (const cmd of readManifest().tauriCommands ?? []) {
      expect(lib, `lib.rs 的 generate_handler 里没有 ${cmd}`).toContain(cmd)
    }
    // 插件自带程序的路径只由宿主拼：<plugins>/<id>/<dir>/<entry>
    const companion = readFileSync(
      join(APP_ROOT, 'src-tauri', 'src', 'core', 'companion.rs'),
      'utf8'
    )
    expect(companion).toContain('pub fn plugin_companions')
    expect(companion).toContain('pub fn companion_path')
  })

  it('图标是宿主注册过的具名 SVG（写错了会静默降级成灰字）', () => {
    const icon = readManifest().icon
    const tool = readFileSync(join(APP_ROOT, 'src', 'components', 'ToolSection.tsx'), 'utf8')
    const registered = tool.includes(`'${icon}': (`) || new RegExp(`\\n\\s+${icon}: \\(`).test(tool)
    expect(registered, `SVG_ICONS 里没有注册 "${icon}"`).toBe(true)
    expect(/^[a-z][a-z0-9-]*$/.test(icon)).toBe(true)
  })

  it('companion 声明指向真实存在的入口，且版本与 VERSION 一致', () => {
    const decl = readManifest().companion
    expect(decl, 'manifest.json 没有 companion 段，宿主就没有东西可以拉起来').toBeTruthy()
    expect(decl!.dir).toBe('app')
    expect(decl!.entry).toBe('main.py')
    expect(decl!.kind ?? 'python').toBe('python')

    expect(existsSync(join(APP_DIR, 'main.py'))).toBe(true)
    const version = readFileSync(join(APP_DIR, 'VERSION'), 'utf8').trim()
    expect(decl!.version).toBe(version)
  })

  it('能打包成 .ibplugin：插件本体 + 自带伴随程序', () => {
    const pkg = packPlugin(PLUGIN_DIR, { companionSource: APP_DIR })
    expect(pkg.id).toBe('opencode-usage')
    expect(pkg.files).toContain('manifest.json')
    expect(pkg.files).toContain('index.tsx')
    expect(pkg.files).toContain('app/main.py')
    expect(pkg.files).toContain('app/VERSION')
    // 别把字节码打进去
    expect(pkg.files.some((f) => f.includes('__pycache__') || f.endsWith('.pyc'))).toBe(false)
    expect(pkg.buffer.length).toBeLessThan(512 * 1024)
  })

  it('声明了 companion 却不给源目录 → 拒绝出包（不能出个空壳）', () => {
    expect(() => packPlugin(PLUGIN_DIR)).toThrow(/companion/)
  })
})
