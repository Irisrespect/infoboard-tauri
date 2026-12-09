/**
 * 设置窗口（独立窗口，`#/settings/<页面 id>`）
 *
 * 这是应用**总设置**：工具区那个齿轮图标点一下弹出来的就是它
 * （`settings_window_open`，见 `src-tauri/src/plugins/settingswin`）。
 *
 * 左边是页面名，右边是该页内容：
 * - 通用（主题 / 天气 API / 小牛翻译 API / 系统）        ← `GeneralSettings`
 * - 插件（启用开关 / 重新加载 / 外部插件导入卸载）        ← `PluginAdminSettings`
 * - 各插件自己的设置页（`InfoBoardPlugin.Settings`）      ← 例如「AI 用量」
 *
 * 插件**被禁用**时它的条目就不出现，也就没有那页选项（`pickSettingsPlugins`）。
 *
 * 这里是**白纸**：不透明、固定白色、灰阶分隔线。窗口自己不参与主窗的主题切换，
 * 所以连主题变量也在这层覆盖掉 —— 否则主窗开深色/粉紫时，设置窗口里的
 * 表单会跟着变深，跟"白纸"冲突。
 *
 * 结构分三层，便于测试：`pickSettingsPlugins`（谁能出现）→ `SettingsShell`（纯展示）
 * → `SettingsWindow`（插件、事件、存储）。
 */

import type { CSSProperties, ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { pluginRegistry } from '../core/PluginRegistry'
import { initPluginSystem } from '../core/PluginHost'
import { ErrorBoundary } from '../core/ErrorBoundary'
import type { InfoBoardPlugin } from '../core/types'
import { GeneralSettings } from '../plugins/settings/GeneralSettings'
import { PluginAdminSettings } from '../plugins/settings/PluginAdminSettings'

/** 与 PluginHost 共用同一个键：禁用列表在里面 */
const SETTINGS_KEY = 'infoboard-settings'
/** 与 Rust 侧 `settingswin::SELECT_EVENT` 一致 */
const SELECT_EVENT = 'settings:select'

/** 两个宿主内置页的 id（插件 id 由 manifest 提供，撞不上） */
export const PAGE_GENERAL = 'general'
export const PAGE_PLUGINS = 'plugins'

export const COLORS = {
  bg: '#ffffff',
  side: '#fafafa',
  border: '#e8e8e8',
  text: '#1f2328',
  muted: '#6b7280',
  active: '#f1f3f5',
}

/**
 * 白纸专用的主题变量覆盖。
 *
 * `GeneralSettings` / `PluginAdminSettings` / 插件的设置页都用 `var(--...)`，
 * 而主窗可能正开着深色或粉紫主题。设置窗口不跑主题切换，靠这层把它按回浅色，
 * 这样无论主窗什么主题，这一页都是白底黑字。
 */
const LIGHT_VARS: CSSProperties = {
  '--bg-main': '#ffffff',
  '--bg-surface': '#ffffff',
  '--bg-surface-hover': '#f5f5f5',
  '--bg-glass': '#ffffff',
  '--bg-window': '#ffffff',
  '--accent': '#da7756',
  '--accent-light': '#f0d5c8',
  '--accent-hover': '#c46a4b',
  '--text-primary': COLORS.text,
  '--text-secondary': '#4b5563',
  '--text-muted': COLORS.muted,
  '--border-subtle': COLORS.border,
  '--border-glass': '#ececec',
  '--border-strong': '#d4d4d4',
  '--danger': '#dc2626',
  '--danger-bg': '#fef2f2',
  '--shadow-glass': 'rgba(0, 0, 0, 0.05)',
  '--blur-glass': '0px',
} as CSSProperties

function readDisabled(): string[] {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as { disabledPlugins?: unknown }
    if (Array.isArray(parsed.disabledPlugins)) {
      return parsed.disabledPlugins.filter((id): id is string => typeof id === 'string')
    }
  } catch {
    /* 解析失败 = 没有禁用项 */
  }
  return []
}

/**
 * 谁能出现在左列：**有设置页** + **没被禁用**。
 *
 * `settings` 自己排除：它是这一屏的宿主，不是"插件功能"。
 * 这个判断放成纯函数，是因为"没启用就没有选项"这条规则值得单测钉住。
 */
export function pickSettingsPlugins(
  plugins: InfoBoardPlugin[],
  disabled: string[]
): InfoBoardPlugin[] {
  return plugins
    .filter((plugin) => typeof plugin.Settings === 'function')
    .filter((plugin) => plugin.manifest.id !== 'settings' && !disabled.includes(plugin.manifest.id))
}

/** 从 `#/settings/<id>` 取出初始选中页 */
export function initialPageId(hash: string): string {
  const parts = hash.split('/')
  const raw = parts.length >= 3 ? parts[2] : ''
  if (!raw) return ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export interface SettingsPageEntry {
  id: string
  name: string
}

interface SettingsShellProps {
  pages: SettingsPageEntry[]
  activeId?: string
  onSelect: (id: string) => void
  /** 右侧内容（由外层根据 activeId 决定渲染谁） */
  content: ReactNode
}

/** 纯展示：左列页面名 + 右侧内容。白底不透明。 */
export function SettingsShell({ pages, activeId, onSelect, content }: SettingsShellProps) {
  const active = pages.find((page) => page.id === activeId) ?? pages[0]

  return (
    <div
      style={{
        ...LIGHT_VARS,
        display: 'flex',
        height: '100vh',
        background: COLORS.bg,
        color: COLORS.text,
        fontFamily: 'Inter, "Microsoft YaHei UI", system-ui, sans-serif',
        fontSize: 13,
      }}
    >
      <aside
        style={{
          width: 168,
          flex: '0 0 168px',
          background: COLORS.side,
          borderRight: `1px solid ${COLORS.border}`,
          padding: '10px 8px',
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          overflowY: 'auto',
        }}
      >
        <div
          style={{
            padding: '4px 10px 8px',
            fontSize: 11,
            letterSpacing: '0.08em',
            textTransform: 'uppercase',
            color: COLORS.muted,
          }}
        >
          设置
        </div>

        {pages.map((page) => {
          const isActive = active?.id === page.id
          return (
            <button
              key={page.id}
              type="button"
              onClick={() => onSelect(page.id)}
              title={page.name}
              style={{
                textAlign: 'left',
                padding: '7px 10px',
                fontSize: 12.5,
                borderRadius: 6,
                border: 'none',
                cursor: 'pointer',
                background: isActive ? COLORS.active : 'transparent',
                color: COLORS.text,
                fontWeight: isActive ? 600 : 400,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {page.name}
            </button>
          )
        })}
      </aside>

      <main style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: '18px 22px 24px' }}>
        {content}
      </main>
    </div>
  )
}

export function SettingsWindow() {
  const [ready, setReady] = useState(false)
  const [version, setVersion] = useState(0)
  const [selected, setSelected] = useState<string>(() => initialPageId(window.location.hash))

  useEffect(() => {
    let alive = true
    initPluginSystem()
      .catch((error) => console.error('[SettingsWindow] 插件加载失败:', error))
      .finally(() => {
        if (alive) setReady(true)
      })
    return () => {
      alive = false
    }
  }, [])

  // 窗口已经开着时，再次调用 settings_window_open 只发事件 → 这里切页
  useEffect(() => {
    const subscription = listen<string>(SELECT_EVENT, (event) => {
      if (typeof event.payload === 'string' && event.payload) setSelected(event.payload)
    })
    return () => {
      void subscription.then((unlisten) => unlisten()).catch(() => undefined)
    }
  }, [])

  // 主窗里启用/禁用插件后，这边的条目跟着变
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === SETTINGS_KEY || event.key === null) setVersion((v) => v + 1)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  // **本窗口**里改了设置（比如在「插件」页禁用某个插件）不会触发 storage 事件 ——
  // 那个事件只在其他窗口触发。同窗口靠 useSettings 派发的 CustomEvent 补上。
  useEffect(() => {
    const onChanged = () => setVersion((v) => v + 1)
    window.addEventListener('settings:changed', onChanged)
    return () => window.removeEventListener('settings:changed', onChanged)
  }, [])

  // 页面底色也钉死白色：主题可能在 <html> 上被设成深色，别让边缘透出深色底
  useEffect(() => {
    const previousBody = document.body.style.background
    const previousRoot = document.documentElement.style.background
    document.body.style.background = COLORS.bg
    document.documentElement.style.background = COLORS.bg
    return () => {
      document.body.style.background = previousBody
      document.documentElement.style.background = previousRoot
    }
  }, [])

  /** 左列：两个内置页 + 每个"已启用且有设置页"的插件 */
  const entries = useMemo<Array<SettingsPageEntry & { plugin?: InfoBoardPlugin }>>(() => {
    const pages: Array<SettingsPageEntry & { plugin?: InfoBoardPlugin }> = [
      { id: PAGE_GENERAL, name: '通用' },
      { id: PAGE_PLUGINS, name: '插件' },
    ]
    if (ready) {
      for (const plugin of pickSettingsPlugins(pluginRegistry.getAllPlugins(), readDisabled())) {
        pages.push({ id: plugin.manifest.id, name: plugin.manifest.name, plugin })
      }
    }
    return pages
  }, [ready, version])

  const active = entries.find((entry) => entry.id === selected) ?? entries[0]

  const select = useCallback((id: string) => setSelected(id), [])

  let content: ReactNode = null
  if (active?.id === PAGE_GENERAL) {
    content = <GeneralSettings />
  } else if (active?.id === PAGE_PLUGINS) {
    content = <PluginAdminSettings />
  } else if (active?.plugin?.Settings) {
    const PluginSettings = active.plugin.Settings
    content = (
      <ErrorBoundary label={active.plugin.manifest.name}>
        <PluginSettings manifest={active.plugin.manifest} />
      </ErrorBoundary>
    )
  }

  return (
    <SettingsShell
      pages={entries.map((entry) => ({ id: entry.id, name: entry.name }))}
      activeId={active?.id}
      onSelect={select}
      content={content}
    />
  )
}

export default SettingsWindow
