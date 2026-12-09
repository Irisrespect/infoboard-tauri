use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, WebviewWindow};

#[derive(Debug, PartialEq, Eq)]
pub enum ToggleAction {
    Hide,
    Show,
}

/// 让窗口彻底不进任务栏（也进不了 Alt+Tab）。
///
/// 为什么不能只靠 `set_skip_taskbar(true)`：Tauri 在 Windows 上把它翻译成
/// shell 的 `ITaskbarList::DeleteTab(hwnd)` —— 只是"删掉此刻已经存在的按钮"，
/// 窗口样式一位都不改。用户把窗口 `hide()` 到托盘后再 `show()` 时，
/// USER32 会给这个没有 owner 的顶层窗口自动补上 `WS_EX_APPWINDOW` 并重建
/// 任务栏按钮，于是"截图/托盘应用不显示任务栏"在一次显隐之后就失效了。
/// 本仓库实测到的现场：主窗口 `exstyle = 0x40110`（带 `WS_EX_APPWINDOW`），
/// 任务栏里能查到 `InfoBoard - 1 个运行窗口`。
///
/// 所以这里直接落到窗口样式上：置 `WS_EX_TOOLWINDOW` + 清 `WS_EX_APPWINDOW`，
/// 再用 `SetWindowPos(SWP_FRAMECHANGED)` 让 shell 立刻重新评估。
/// 之后无论 show / 最小化 / 还原，任务栏都不会再收它。
/// 副作用：窗口不再出现在 Alt+Tab 列表 —— 对托盘常驻窗正是想要的行为。
pub fn enforce_no_taskbar(window: &WebviewWindow) {
    // Tauri 侧：先删掉"此刻可能已经存在"的按钮（TOOLWINDOW 只约束之后的重建）
    let _ = window.set_skip_taskbar(true);
    #[cfg(target_os = "windows")]
    win_taskbar::apply(window);
}

/// Windows 专用：改窗口扩展样式，让任务栏/Alt+Tab 永久忽略它。
///
/// 走裸 FFI 而不是新加 `windows` crate 依赖：只需要 3 个 user32 函数，
/// 而项目 `rust-version = 1.80`，新版 windows crate 的 MSRV 会顶上来。
#[cfg(target_os = "windows")]
mod win_taskbar {
    use tauri::WebviewWindow;

    /// `HWND` 就是内核句柄值；`window.hwnd()` 给的是 `windows::HWND`，
    /// 拿它的 `.0`（`*mut c_void`）再转过来即可，不需要该 crate 的类型。
    type Hwnd = isize;

    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_TOOLWINDOW: isize = 0x0000_0080;
    const WS_EX_APPWINDOW: isize = 0x0004_0000;

    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;

    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongPtrW(hwnd: Hwnd, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: Hwnd, index: i32, value: isize) -> isize;
        fn SetWindowPos(
            hwnd: Hwnd,
            insert_after: Hwnd,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
    }

    /// 把窗口钉成"工具窗"。幂等：已经是 TOOLWINDOW 时只补一次 FRAMECHANGED。
    pub fn apply(window: &WebviewWindow) {
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        let hwnd = hwnd.0 as Hwnd;
        unsafe {
            let current = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            if current == 0 {
                // 取不到样式多半是句柄已销毁（窗口正在关闭），不做任何事
                return;
            }
            let wanted = (current | WS_EX_TOOLWINDOW) & !WS_EX_APPWINDOW;
            if wanted != current {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, wanted);
            }
            // 关键：样式位改了 shell 不会自己重算，必须 FRAMECHANGED，
            // 否则已存在的任务栏按钮会原地留着
            SetWindowPos(
                hwnd,
                0,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

/// 主窗口对用户是否"活跃"（可见且未最小化）。
///
/// 为什么需要它：窗口 `hide()` 到托盘后，WebView 里的
/// `document.visibilityState` 仍然是 `visible`、也没有 `visibilitychange` 事件
/// （已在真实 WebView2 里实测），前端无法自行判断窗口是否在后台，
/// 于是隐藏后仍在每 2 秒起一个 `powershell.exe` 查 SMTC。这里由 Rust 记录状态，
/// 并通过 `window:visibility` 事件主动通知前端。
static MAIN_ACTIVE: AtomicBool = AtomicBool::new(true);

/// 供 `window_is_active` 命令读取的当前值
pub fn is_main_active() -> bool {
    MAIN_ACTIVE.load(Ordering::SeqCst)
}

/// 记录状态并通知前端（值未变化时不重复发事件）
fn set_active(window: &WebviewWindow, active: bool) {
    let previous = MAIN_ACTIVE.swap(active, Ordering::SeqCst);
    if previous != active {
        let _ = window.emit("window:visibility", active);
    }
}

/// 显隐主窗口的**唯一**入口：执行 hide/show、更新全局状态、通知前端。
/// 托盘菜单/托盘单击/全局快捷键/标题栏关闭按钮/单实例唤起都必须走这里，
/// 否则前端拿到的活跃状态会和真实窗口状态不一致。
pub fn set_main_visible(window: &WebviewWindow, visible: bool) {
    if visible {
        // 顺序很重要：show() / unminimize() 都会让 shell 给"无 owner 的顶层窗口"
        // 补回任务栏按钮，所以必须先钉死工具窗样式，再做任何显示动作。
        enforce_no_taskbar(window);
        // show() 不会还原最小化态，必须先解除最小化
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        let _ = window.set_focus();
        // 兜底：万一显示过程中样式又被系统改回带 APPWINDOW，再钉一次
        enforce_no_taskbar(window);
    } else {
        enforce_no_taskbar(window);
        let _ = window.hide();
    }
    set_active(window, visible);
}

/// 最小化：对前端而言同样属于"不可见"，停止轮询
pub fn set_main_minimized(window: &WebviewWindow, minimized: bool) {
    set_active(window, !minimized);
}

/// 按窗口当前的真实状态同步活跃标志（不动窗口本身）。
/// 用于"最小化后被系统/用户还原"这类不是由本模块发起的显隐变化。
pub fn sync_main_active(window: &WebviewWindow) {
    let active = window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false);
    set_active(window, active);
}

/// 决定切换动作。Windows 上最小化的窗口 `is_visible()` 仍为 true，
/// 若只看 visible 会把"最小化"当成"已显示"而再次隐藏，永远还原不了。
pub fn decide_toggle(visible: bool, minimized: bool) -> ToggleAction {
    if visible && !minimized {
        ToggleAction::Hide
    } else {
        ToggleAction::Show
    }
}

/// 显示窗口：先解除最小化（show() 不会还原最小化态），再显示并聚焦。
/// 保留该函数名作为语义化封装，实际动作统一走 `set_main_visible`。
pub fn show_and_focus(window: &WebviewWindow) {
    set_main_visible(window, true);
}

/// 切换主窗口显隐（托盘菜单 / 托盘单击 / 全局快捷键共用）
pub fn toggle_main_window(window: &WebviewWindow, origin: &str) {
    let visible = window.is_visible().unwrap_or(false);
    let minimized = window.is_minimized().unwrap_or(false);
    match decide_toggle(visible, minimized) {
        ToggleAction::Hide => {
            println!("[{origin}] 隐藏窗口");
            set_main_visible(window, false);
        }
        ToggleAction::Show => {
            println!("[{origin}] 显示窗口 (minimized={minimized})");
            set_main_visible(window, true);
        }
    }
}

#[tauri::command]
pub fn window_minimize(window: WebviewWindow) -> Result<(), String> {
    println!("[窗口] 最小化");
    // 最小化前再钉一次：从最小化还原时 shell 也会重新评估任务栏归属
    enforce_no_taskbar(&window);
    window.minimize().map_err(|e| e.to_string())?;
    // 最小化后前端不该继续轮询（隐藏到托盘同一路径）
    set_main_minimized(&window, true);
    Ok(())
}

#[tauri::command]
pub fn window_maximize(window: WebviewWindow) -> Result<(), String> {
    if window.is_maximized().unwrap_or(false) {
        println!("[窗口] 恢复");
        window.unmaximize().map_err(|e| e.to_string())
    } else {
        println!("[窗口] 最大化");
        window.maximize().map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn window_close(window: WebviewWindow) -> Result<(), String> {
    println!("[窗口] 隐藏到托盘");
    set_main_visible(&window, false);
    Ok(())
}

/// 前端启动时取活跃状态初值；之后由 `window:visibility` 事件更新
#[tauri::command]
pub fn window_is_active() -> bool {
    is_main_active()
}

#[tauri::command]
pub fn window_is_maximized(window: WebviewWindow) -> Result<bool, String> {
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    println!("[窗口] 查询最大化状态: {}", maximized);
    Ok(maximized)
}

#[tauri::command]
pub fn window_is_visible(window: WebviewWindow) -> Result<bool, String> {
    let visible = window.is_visible().map_err(|e| e.to_string())?;
    println!("[窗口] 查询可见状态: {}", visible);
    Ok(visible)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visible_normal_window_is_hidden() {
        assert_eq!(decide_toggle(true, false), ToggleAction::Hide);
    }

    #[test]
    fn hidden_window_is_shown() {
        assert_eq!(decide_toggle(false, false), ToggleAction::Show);
    }

    /// 回归：最小化窗口 is_visible()==true，必须还原而不是再次隐藏
    #[test]
    fn minimized_window_is_restored_not_hidden() {
        assert_eq!(decide_toggle(true, true), ToggleAction::Show);
    }

    #[test]
    fn hidden_and_minimized_is_shown() {
        assert_eq!(decide_toggle(false, true), ToggleAction::Show);
    }
}
