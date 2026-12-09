/**
 * 插件管理设置（设置窗口左侧第二项）
 *
 * 原来长在「设置」面板最下面一段：启用开关 / 重新加载 / 外部插件导入与卸载。
 * 拆成独立页之后，左侧点「插件」就能单独看这一屏，不必滚过主题和 API 配置。
 */

import { useCallback, useState } from 'react'
import { pluginRegistry } from '../../core/PluginRegistry'
import { reloadPluginSystem, signalPluginReload } from '../../core/PluginHost'
import { PluginManager } from './PluginManager'
import { useSettings } from './useSettings'
import { SectionTitle, ToggleSwitch } from './GeneralSettings'

export function PluginAdminSettings() {
  const { settings, togglePlugin } = useSettings()
  const [reloadingPlugins, setReloadingPlugins] = useState(false)
  const [pluginCount, setPluginCount] = useState(() => pluginRegistry.getAllPlugins().length)

  /**
   * 列表变了就让主窗也重载一次插件：装完 `.ibplugin` 光在设置窗口里刷新，
   * 主窗那边不会出现新卡片（两个文档各有自己的 PluginRegistry）。
   */
  const refreshCount = useCallback(() => {
    setPluginCount(pluginRegistry.getAllPlugins().length)
    signalPluginReload()
  }, [])

  const allPlugins = pluginRegistry.getAllPlugins()

  return (
    <div className="flex flex-col gap-5">
      <section>
        <SectionTitle>已安装</SectionTitle>
        <div className="mt-2 flex flex-col gap-2">
          {allPlugins.map((plugin) => {
            const isDisabled = settings.disabledPlugins.includes(plugin.manifest.id)
            // 设置插件自己不允许禁用：禁用了就没有入口再打开它
            const isLocked = plugin.manifest.id === 'settings'

            return (
              <div key={plugin.manifest.id} className="flex items-center justify-between">
                <span
                  className="text-sm"
                  style={{ color: isLocked ? 'var(--text-muted)' : 'var(--text-primary)' }}
                >
                  {plugin.manifest.name}
                  {isLocked && (
                    <span className="text-[10px] ml-1.5" style={{ color: 'var(--text-muted)' }}>
                      （锁定）
                    </span>
                  )}
                </span>
                <ToggleSwitch
                  checked={!isDisabled}
                  disabled={isLocked}
                  onChange={() => togglePlugin(plugin.manifest.id)}
                />
              </div>
            )
          })}

          {/* 热重载入口：改完插件源码不用重启应用 */}
          <button
            className="w-full py-1.5 mt-1 text-xs font-medium rounded-md transition-all"
            style={{
              backgroundColor: reloadingPlugins ? 'var(--border-subtle)' : 'var(--bg-surface)',
              color: reloadingPlugins ? 'var(--text-muted)' : 'var(--text-primary)',
              border: '1px solid var(--border-subtle)',
              cursor: reloadingPlugins ? 'wait' : 'pointer',
            }}
            disabled={reloadingPlugins}
            onClick={async () => {
              setReloadingPlugins(true)
              try {
                await reloadPluginSystem()
                refreshCount()
                window.toastAPI?.show?.({ message: '插件已重新加载' })
              } catch (err) {
                console.error('[设置] 重新加载插件失败:', err)
                window.toastAPI?.show?.({ message: '重新加载插件失败，详见日志台', color: '#ef4444' })
              } finally {
                setReloadingPlugins(false)
              }
            }}
          >
            {reloadingPlugins ? '正在重新加载…' : `重新加载插件（当前 ${pluginCount} 个）`}
          </button>
        </div>
      </section>

      {/* 外部插件的导入 / 卸载：不用去 %APPDATA% 找目录 */}
      <section className="pt-4" style={{ borderTop: '1px solid var(--border-subtle)' }}>
        <SectionTitle>外部插件</SectionTitle>
        <div className="mt-2">
          <PluginManager onChanged={refreshCount} />
        </div>
      </section>
    </div>
  )
}
