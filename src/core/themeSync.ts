/**
 * 主题同步（跨窗口）
 *
 * 设置从"工具区内嵌面板"搬到独立窗口（0.13.0）之后，主题切换发生在**另一个文档**里：
 * `window` 的 `CustomEvent('settings:changed')` 只在同一个文档里冒泡，主窗收不到。
 * 唯一可靠的跨窗口信号是浏览器原生 `storage` 事件（同源不同窗，写 localStorage 时
 * 其他窗口会收到）。所以这里统一做两件事：
 *
 * 1. 启动时把已保存的主题应用到当前窗口（原先只有打开设置面板时才生效，
 *    等于"改完主题重启就回到浅色"）
 * 2. 监听 `storage`，别的窗口改了主题就跟着重算
 *
 * `useSettings` 里那次立即生效的调用也走这里的 `applyTheme`，避免两份实现漂移。
 */

import { SETTINGS_STORAGE_KEY, loadSettings } from '../plugins/settings/settingsStorage'
import type { ThemeMode } from '../plugins/settings/types'

/** 把主题写到 `<html data-theme>`（未设置时走 :root 的浅色默认值） */
export function applyTheme(theme: ThemeMode): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (theme === 'system') {
    const prefersDark =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
    root.setAttribute('data-theme', prefersDark ? 'dark' : 'light')
  } else {
    root.setAttribute('data-theme', theme)
  }
}

/**
 * 在当前窗口启动主题同步：先应用一次，之后跟着别的窗口的改动走。
 *
 * @returns 取消订阅（组件卸载/热更新时用；应用根节点调用一次可以不管）
 */
export function initThemeSync(): () => void {
  applyTheme(loadSettings().theme)

  if (typeof window === 'undefined') return () => {}

  const onStorage = (event: StorageEvent) => {
    // key 为 null 表示整个 localStorage 被清空
    if (event.key === null || event.key === SETTINGS_STORAGE_KEY) {
      applyTheme(loadSettings().theme)
    }
  }
  window.addEventListener('storage', onStorage)

  // 只有 system 模式才需要跟系统主题
  const media =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null
  const onMedia = () => {
    if (loadSettings().theme === 'system') applyTheme('system')
  }
  media?.addEventListener('change', onMedia)

  return () => {
    window.removeEventListener('storage', onStorage)
    media?.removeEventListener('change', onMedia)
  }
}
