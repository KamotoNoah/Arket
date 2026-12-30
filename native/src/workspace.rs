use super::{payment_request, platform};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, Submenu},
    tray::TrayIconBuilder,
    AppHandle, DragDropEvent, Manager, WebviewWindow, Window, WindowEvent,
};

const TRAY: &str = "wallet-status";
const UNAVAILABLE: &str = "Desktop action unavailable.";

#[derive(Default)]
pub struct Workspace {
    enabled: AtomicBool,
    attention: AtomicBool,
    pub(super) unlocked: AtomicBool,
}

// This capability belongs only to the bundled main page.
pub fn wallet_only(window: &WebviewWindow) -> Result<(), &'static str> {
    if window.label() == "main" && window.url().is_ok_and(|url| super::wallet_page(&url)) {
        Ok(())
    } else {
        Err(UNAVAILABLE)
    }
}

pub fn signal(app: &AppHandle, action: &'static str) {
    if let Some(window) = app.get_webview_window("main") {
        // Screen lock can keep an already armed private listener. A manual
        // menu or tray lock always ends it.
        let event = if action == "system-lock" {
            "new CustomEvent('arket-lock',{detail:true})".to_string()
        } else {
            format!("new Event('arket-{action}')")
        };
        let _ = window.eval(format!("window.dispatchEvent({event})"));
    }
}

pub fn focus(app: &AppHandle) {
    if let Some(window) = app
        .get_webview_window("main")
        .or_else(|| app.get_webview_window("connection"))
    {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        signal(app, "show");
    }
}

pub fn menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let wallet = Submenu::new(app, "Arket", true)?;
    for (id, title, shortcut) in [
        ("commands", "Quick actions…", Some("CmdOrCtrl+K")),
        ("send", "Send…", Some("CmdOrCtrl+Shift+S")),
        ("receive", "Receive…", Some("CmdOrCtrl+R")),
        ("lock", "Lock wallet", Some("CmdOrCtrl+L")),
        ("settings", "Settings…", Some("CmdOrCtrl+Comma")),
        ("connection-settings", "Connection…", None),
        ("quit-wallet", "Quit Arket", Some("CmdOrCtrl+Q")),
    ] {
        wallet.append(&MenuItem::with_id(app, id, title, true, shortcut)?)?;
    }
    let help_center = MenuItem::with_id(app, "help-center", "Help Center", true, None::<&str>)?;
    let help = Submenu::with_items(app, "Help", true, &[&help_center])?;
    #[cfg(target_os = "macos")]
    {
        use tauri::menu::PredefinedMenuItem as Item;
        let edit = Submenu::with_items(
            app,
            "Edit",
            true,
            &[
                &Item::undo(app, None)?,
                &Item::redo(app, None)?,
                &Item::cut(app, None)?,
                &Item::copy(app, None)?,
                &Item::paste(app, None)?,
                &Item::select_all(app, None)?,
            ],
        )?;
        Menu::with_items(app, &[&wallet, &edit, &help])
    }
    #[cfg(not(target_os = "macos"))]
    Menu::with_items(app, &[&wallet, &help])
}

pub fn menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    match event.id().as_ref() {
        "tray-open" => focus(app),
        "tray-updates" => {
            focus(app);
            signal(app, "open-inbox");
        }
        "tray-lock" | "lock" => signal(app, "lock"),
        "commands" => signal(app, "commands"),
        "send" => signal(app, "send"),
        "receive" => signal(app, "receive"),
        "settings" => signal(app, "settings"),
        "connection-settings" => signal(app, "connection-settings"),
        "help-center" => signal(app, "help-center"),
        "tray-quit" | "quit-wallet" => app.exit(0),
        _ => {}
    }
}

fn icon(app: &AppHandle, attention: bool) -> Option<Image<'static>> {
    let base = app.default_window_icon()?;
    let (w, h) = (base.width(), base.height());
    let mut rgba = base.rgba().to_vec();
    if attention {
        // One dot only. The tray reveals no count, identity or amount.
        let radius = (w.min(h) / 6).max(1) as i64;
        let cx = w as i64 - radius - 1;
        let cy = radius + 1;
        for y in 0..h.min(2 * radius as u32 + 3) {
            for x in w.saturating_sub(2 * radius as u32 + 3)..w {
                let distance = (cx - x as i64).pow(2) + (cy - y as i64).pow(2);
                if distance <= radius.pow(2) {
                    let p = 4 * (y * w + x) as usize;
                    rgba[p..p + 4].copy_from_slice(&[255, 156, 62, 255]);
                }
            }
        }
    }
    Some(Image::new_owned(rgba, w, h))
}

pub fn disable(app: &AppHandle) {
    app.state::<Workspace>()
        .enabled
        .store(false, Ordering::Release);
    if let Some(tray) = app.remove_tray_by_id(TRAY) {
        let _ = tray.set_visible(false);
    }
}

fn status(app: &AppHandle, enabled: bool, attention: bool) -> bool {
    let state = app.state::<Workspace>();
    if !enabled || !platform::tray_available(app) {
        disable(app);
        return !enabled;
    }
    if let Some(tray) = app.tray_by_id(TRAY) {
        if state.attention.swap(attention, Ordering::Relaxed) != attention {
            let _ = tray.set_icon(icon(app, attention));
        }
        return true;
    }
    let Some(image) = icon(app, attention) else {
        return false;
    };
    let build = || -> tauri::Result<()> {
        let menu = Menu::new(app)?;
        for (id, title) in [
            ("tray-open", "Open Arket"),
            ("tray-updates", "Trade updates"),
            ("tray-lock", "Lock wallet"),
            ("tray-quit", "Quit Arket"),
        ] {
            menu.append(&MenuItem::with_id(app, id, title, true, None::<&str>)?)?;
        }
        TrayIconBuilder::with_id(TRAY)
            .icon(image)
            .tooltip("Arket")
            .menu(&menu)
            .build(app)?;
        Ok(())
    };
    if build().is_err() {
        return false;
    }
    state.attention.store(attention, Ordering::Relaxed);
    state.enabled.store(true, Ordering::Release);
    true
}

pub fn window_event(window: &Window, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }
    let app = window.app_handle();
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            // Never strand a hidden wallet when the tray has disappeared.
            if app.state::<Workspace>().enabled.load(Ordering::Acquire)
                && app.tray_by_id(TRAY).is_some()
                && platform::tray_available(app)
                && window.hide().is_ok()
            {
                api.prevent_close();
                signal(app, "hide");
            }
        }
        WindowEvent::Focused(true) => signal(app, "show"),
        WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
            payment_request::drop_image(app.clone(), paths.clone())
        }
        _ => {}
    }
}

#[tauri::command]
pub async fn desktop_status(
    window: WebviewWindow,
    enabled: bool,
    attention: bool,
    unlocked: bool,
) -> Result<bool, &'static str> {
    wallet_only(&window)?;
    window
        .state::<Workspace>()
        .unlocked
        .store(unlocked, Ordering::Relaxed);
    let app = window.app_handle().clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(status(&app, enabled, attention));
        })
        .map_err(|_| UNAVAILABLE)?;
    rx.await.map_err(|_| UNAVAILABLE)
}

#[tauri::command]
pub async fn copy_private(window: WebviewWindow, text: String) -> Result<(), &'static str> {
    wallet_only(&window)?;
    if text.is_empty() || text.len() > 16384 || text.contains('\0') {
        return Err("Could not copy.");
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(platform::copy_private(text));
        })
        .map_err(|_| UNAVAILABLE)?;
    if rx.await.unwrap_or(false) {
        Ok(())
    } else {
        Err("Could not copy.")
    }
}

#[tauri::command]
pub async fn protect_screen(window: WebviewWindow, active: bool) -> Result<(), &'static str> {
    wallet_only(&window)?;
    window
        .set_content_protected(active)
        .map_err(|_| UNAVAILABLE)
}
