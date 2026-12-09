//! 插件设置窗口（独立窗口，`index.html#/settings/<插件 id>`）
//!
//! 为什么这件事必须由宿主做：外部插件跑在 WebView 里，**建不了窗口** ——
//! `core:webview:allow-create-webview-window` 没有开，capability 也只认已登记的
//! window label。所以"每个插件一个设置页、集中在一个弹窗里"只能由宿主提供：
//! 窗口本身（这里）+ 路由分支（`src/main.tsx`）+ 左侧列表（`src/components/SettingsWindow.tsx`）。
//!
//! 建窗范式与 `plugins::todowin` 一致：`WebviewUrl::App` 指向同一个 `index.html`，
//! 靠 hash 路由区分要渲染哪个页面。窗口与主窗**同源**，所以 localStorage 里
//! 插件自己那份配置两边是同一份；跨窗口同步交给浏览器原生 `storage` 事件。
//!
//! 与 `todowin` 的差别只有两点：
//! 1. 窗口**不透明**（`.transparent(false)`）：设置页是一张白纸，不跟主窗的毛玻璃混。
//! 2. 可以带一个插件 id（`#/settings/<id>`），打开就停在那一页；窗口已经开着时
//!    不再建窗，改成发 `settings:select` 事件让前端切页。

use tauri::webview::WebviewWindowBuilder;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl};

/// 窗口 label：既是 Tauri 侧的窗口标识，也是"已经开着就聚焦"的查找键
pub const LABEL: &str = "settings-win";

/// 已开着的设置窗口收到它就会切到对应插件的设置页
pub const SELECT_EVENT: &str = "settings:select";

/// 插件 id 进 URL 前过滤一遍：只留 `[A-Za-z0-9._-]`（与 `validate_plugin_id` 同一套字符），
/// 顺带截断，免得有人拿超长字符串往里塞（纯函数，便于单测）
pub fn safe_plugin_id(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .take(64)
        .collect()
}

/// 打开插件设置窗口；已存在则聚焦并切到指定插件
///
/// 重复点击时**必须**走聚焦分支：再建一个同 label 的窗会直接失败，
/// 而用户看到的是"点了没反应"（旧窗口可能被别的窗口挡住或在后台）。
#[tauri::command]
pub async fn settings_window_open(app: AppHandle, plugin: Option<String>) -> Result<(), String> {
    let target = safe_plugin_id(plugin.as_deref().unwrap_or(""));

    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if !target.is_empty() {
            let _ = app.emit_to(LABEL, SELECT_EVENT, target);
        }
        return Ok(());
    }

    let url = if target.is_empty() {
        "index.html#/settings".to_string()
    } else {
        format!("index.html#/settings/{target}")
    };

    WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App(url.into()))
        .title("设置")
        .inner_size(760.0, 560.0)
        .min_inner_size(600.0, 420.0)
        .decorations(true)
        .resizable(true)
        // 白纸窗口：不透明，页面自己铺白底
        .transparent(false)
        .center()
        .build()
        .map_err(|e| format!("打开设置窗口失败: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 正常的插件id原样保留() {
        assert_eq!(safe_plugin_id("opencode-usage"), "opencode-usage");
        assert_eq!(safe_plugin_id("  bili-dl "), "bili-dl");
        assert_eq!(safe_plugin_id("a.b_c-1"), "a.b_c-1");
    }

    #[test]
    fn 非法字符与超长输入被过滤() {
        // 路径分隔符 / 引号 / 空格 / 中文一律丢掉：它只会进 hash，不该带出结构
        assert_eq!(safe_plugin_id("../etc/passwd"), "etcpasswd");
        assert_eq!(safe_plugin_id("a b#c?d=e"), "abcde");
        assert_eq!(safe_plugin_id("插件"), "");
        assert_eq!(safe_plugin_id(&"x".repeat(100)).len(), 64);
    }
}
