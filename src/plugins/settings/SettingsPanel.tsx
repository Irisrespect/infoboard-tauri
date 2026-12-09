/**
 * 设置面板组件（旧入口，保留给工具区面板兜底）
 *
 * 0.13.0 起"设置"改成了**独立窗口**（工具区点齿轮 → `settings_window_open`），
 * 内容按页拆成三块：
 *
 * - `GeneralSettings`  主题 / 天气 API / 小牛翻译 API / 系统  → 窗口左列「通用」
 * - `PluginAdminSettings`  启用开关 / 重新加载 / 外部插件     → 窗口左列「插件」
 * - 插件自己的 `Settings` 导出（如 AI 用量）                  → 窗口左列该插件名
 *
 * 这个组件只是把两块拼回"一页长面板"，供没有 `settings_window_open` 的旧构建
 * 或将来想内嵌预览的地方使用；正常使用不会再走到这里。
 */

import { GeneralSettings } from './GeneralSettings'
import { PluginAdminSettings } from './PluginAdminSettings'

export function SettingsPanel() {
  return (
    <div className="flex flex-col gap-6 p-4">
      <GeneralSettings />
      <PluginAdminSettings />
    </div>
  )
}
