/**
 * 设置窗口（宿主侧）的契约测试
 *
 * 这条链路有五段，任何一段断了都会表现成"点了齿轮没反应"或"窗口里一片空白"，
 * 而且都不会报错，所以全部钉在 CI 里：
 *
 * 1. Rust 侧建窗命令 `settings_window_open`（外部插件建不了窗，只能由宿主出面）
 * 2. capability 里登记了 `settings-win` 这个 window label（没登记 → 窗口起来但所有 IPC 被拒）
 * 3. `src/main.tsx` 按 `#/settings` 分流到 `SettingsWindow`
 * 4. 工具区齿轮 → 直接开窗（不再展开内嵌面板）
 * 5. 左列只列"已启用 + 有设置页"的插件；两个内置页（通用 / 插件）永远在
 *
 * 另外钉住"已开着的窗口收到 `settings:select` 切页"这个事件名：Rust 常量与前端
 * 字面量必须一致，否则第二次点设置会停在旧页面。
 */

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// SettingsWindow 顶层 import 了 @tauri-apps/api/event（listen）；这层桩只为了让
// 纯展示的部分（SettingsShell）能在 node 里渲染出来。
vi.mock('@tauri-apps/api/event', () => ({
  listen: () => Promise.resolve(() => {}),
  emit: () => Promise.resolve(),
}))

import {
  pickSettingsPlugins,
  initialPageId,
  SettingsShell,
  PAGE_GENERAL,
  PAGE_PLUGINS,
} from '../components/SettingsWindow'
import type { InfoBoardPlugin } from '../core/types'

const APP_ROOT = process.cwd()

function read(rel: string): string {
  return readFileSync(join(APP_ROOT, rel), 'utf8')
}

/** 造一个最小插件对象：只需要 manifest + 可选 Settings */
function fakePlugin(id: string, name: string, withSettings: boolean): InfoBoardPlugin {
  return {
    manifest: { id, name, version: '1.0.0', section: 'info', icon: 'x' },
    Component: () => null,
    ...(withSettings ? { Settings: () => null } : {}),
  }
}

describe('设置窗口（总设置）', () => {
  describe('左列条目', () => {
    it('两个内置页的 id 固定（通用 / 插件）', () => {
      expect(PAGE_GENERAL).toBe('general')
      expect(PAGE_PLUGINS).toBe('plugins')
      // 内置页不能和插件 id 撞车，这里给个显式约束
      expect(PAGE_GENERAL).not.toBe(PAGE_PLUGINS)
    })

    it('插件页：有 Settings 且没被禁用才出现', () => {
      const all = [
        fakePlugin('a', '有设置页', true),
        fakePlugin('b', '没设置页', false),
        fakePlugin('c', '被禁用了', true),
        fakePlugin('settings', '设置', true),
      ]
      expect(pickSettingsPlugins(all, ['c']).map((p) => p.manifest.id)).toEqual(['a'])
    })

    it('插件全部被禁用时，只剩两个内置页（也就没有那些选项）', () => {
      const all = [fakePlugin('a', 'A', true)]
      expect(pickSettingsPlugins(all, ['a'])).toEqual([])
    })

    it('内置的 settings 插件不会作为"插件页"出现', () => {
      expect(pickSettingsPlugins([fakePlugin('settings', '设置', true)], [])).toEqual([])
    })
  })

  describe('白纸布局', () => {
    it('左列渲染页面名，右侧渲染内容，底色不透明', () => {
      const html = renderToStaticMarkup(
        React.createElement(SettingsShell, {
          pages: [
            { id: 'general', name: '通用' },
            { id: 'opencode-usage', name: 'AI 用量' },
          ],
          activeId: 'opencode-usage',
          onSelect: () => {},
          content: React.createElement('div', null, 'SETTINGS-BODY'),
        })
      )
      expect(html).toContain('通用')
      expect(html).toContain('AI 用量')
      expect(html).toContain('SETTINGS-BODY')
      // 纯白背景、左右分栏
      expect(html).toContain('#ffffff')
      expect(html).toContain('<aside')
      expect(html).toContain('<main')
    })

    it('把主题变量压成浅色（主窗开深色也不影响这张白纸）', () => {
      const html = renderToStaticMarkup(
        React.createElement(SettingsShell, {
          pages: [{ id: 'general', name: '通用' }],
          onSelect: () => {},
          content: null,
        })
      )
      expect(html).toContain('--text-primary')
      expect(html).toContain('--bg-surface')
    })
  })

  describe('路由参数', () => {
    it('从 #/settings/<页 id> 取出初始页', () => {
      expect(initialPageId('#/settings/opencode-usage')).toBe('opencode-usage')
      expect(initialPageId('#/settings')).toBe('')
      expect(initialPageId('#/todo')).toBe('')
      expect(initialPageId('#/settings/a%2Db')).toBe('a-b')
    })
  })

  describe('宿主侧接线', () => {
    it('宿主注册了 settings_window_open 命令', () => {
      const lib = read('src-tauri/src/lib.rs')
      expect(lib).toContain('pub mod settingswin;')
      expect(lib).toContain('plugins::settingswin::settings_window_open')

      const win = read('src-tauri/src/plugins/settingswin/mod.rs')
      expect(win).toContain('#[tauri::command]')
      expect(win).toContain('pub async fn settings_window_open')
      expect(win).toContain('get_webview_window(LABEL)')
      expect(win).toContain('set_focus')
    })

    it('窗口是白色不透明的，并走 index.html#/settings 路由', () => {
      const win = read('src-tauri/src/plugins/settingswin/mod.rs')
      expect(win).toContain('index.html#/settings')
      expect(win).toContain('.transparent(false)')
      expect(win).toContain('WebviewUrl::App')
    })

    it('capability 登记了 settings-win', () => {
      const capsPath = 'src-tauri/capabilities/settings.json'
      expect(existsSync(join(APP_ROOT, capsPath))).toBe(true)
      const caps = JSON.parse(read(capsPath)) as { windows: string[]; permissions: string[] }
      expect(caps.windows).toContain('settings-win')
      expect(caps.permissions).toContain('core:default')
      expect(caps.permissions).toContain('core:event:default')
      expect(read('src-tauri/src/plugins/settingswin/mod.rs')).toContain(
        'pub const LABEL: &str = "settings-win"'
      )
    })

    it('main.tsx 按 #/settings 分流到 SettingsWindow', () => {
      const main = read('src/main.tsx')
      expect(main).toContain("from './components/SettingsWindow'")
      expect(main).toContain("window.location.hash.startsWith('#/settings')")
      expect(main).toContain('<SettingsWindow />')
    })

    it('工具区齿轮直接开窗，不再展开内嵌面板', () => {
      const tool = read('src/components/ToolSection.tsx')
      expect(tool).toContain("if (pluginId === 'settings')")
      expect(tool).toContain("invoke('settings_window_open')")
      // 失败要让用户看见（最老的构建上没有这个命令）
      expect(tool).toContain('没能打开设置窗口')
    })

    it('事件名两端一致（窗口已开着时切页）', () => {
      expect(read('src-tauri/src/plugins/settingswin/mod.rs')).toContain(
        'pub const SELECT_EVENT: &str = "settings:select"'
      )
      expect(read('src/components/SettingsWindow.tsx')).toContain(
        "const SELECT_EVENT = 'settings:select'"
      )
    })

    it('插件类型暴露 Settings 位，外部插件能把它带出来', () => {
      const types = read('src/core/types.ts')
      expect(types).toContain('PluginSettingsProps')
      expect(types).toContain('Settings?: React.ComponentType<PluginSettingsProps>')

      const loader = read('src/core/PluginLoader.ts')
      expect(loader).toContain('...pluginExport')
      expect(loader).not.toContain('Settings:')
    })

    it('插件设置页只靠 Settings 导出接入，不需要额外命令', () => {
      // 命令是宿主给"想在卡片上给入口"的插件用的；AI 用量现在统一从工具区齿轮进，
      // 所以它连 settings_window_open 都不声明了（声明了却没用到会被运行时白名单挡住）
      const manifest = JSON.parse(read('plugins/opencode-usage/manifest.json')) as {
        tauriCommands: string[]
      }
      expect(manifest.tauriCommands).not.toContain('settings_window_open')
      // 设置页仍然在（左列「AI 用量」靠它）
      expect(read('plugins/opencode-usage/index.tsx')).toContain('Settings: OpenCodeUsageSettings')
    })
  })

  /**
   * 设置从"内嵌面板"变成"独立窗口"后，所有副作用都跨了文档：
   * `CustomEvent('settings:changed')` 只在当前文档冒泡，主窗收不到。
   * 跨窗口只能靠 localStorage 写入 + 浏览器原生 `storage` 事件。
   */
  describe('跨窗口同步', () => {
    it('主题启动就应用，并跟随别的窗口改动（否则改完主题重启就丢）', () => {
      const sync = read('src/core/themeSync.ts')
      expect(sync).toContain('export function applyTheme')
      expect(sync).toContain('export function initThemeSync')
      expect(sync).toContain("addEventListener('storage'")
      expect(sync).toContain('SETTINGS_STORAGE_KEY')

      // 每个窗口（主窗 / 设置窗 / 待办窗）都在入口处应用一次
      expect(read('src/main.tsx')).toContain('initThemeSync()')
      // 旧的本地副本已删除，只留一份实现
      expect(read('src/plugins/settings/useSettings.ts')).toContain(
        "import { applyTheme } from '../../core/themeSync'"
      )
    })

    it('设置窗口里改插件开关/重载后，主窗会跟着重载', () => {
      const host = read('src/core/PluginHost.tsx')
      expect(host).toContain('PLUGINS_RELOAD_SIGNAL_KEY')
      expect(host).toContain('signalPluginReload')
      expect(host).toContain("addEventListener('storage', handleStorage)")
      // 监听禁用列表那条键
      expect(host).toContain('event.key === SETTINGS_KEY')

      const admin = read('src/plugins/settings/PluginAdminSettings.tsx')
      expect(admin).toContain('signalPluginReload')
    })

    it('设置内容拆成两页，旧的组合入口仍在（万一有旧构建内嵌用）', () => {
      expect(read('src/plugins/settings/GeneralSettings.tsx')).toContain(
        'export function GeneralSettings'
      )
      expect(read('src/plugins/settings/PluginAdminSettings.tsx')).toContain(
        'export function PluginAdminSettings'
      )
      const panel = read('src/plugins/settings/SettingsPanel.tsx')
      expect(panel).toContain('GeneralSettings')
      expect(panel).toContain('PluginAdminSettings')
    })
  })
})
