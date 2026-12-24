#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
#[path = "connection.rs"]
mod connection;
#[path = "desktop_notice.rs"]
mod desktop_notice;
#[path = "payment_request.rs"]
mod payment_request;
#[cfg_attr(target_os = "linux", path = "platform/linux.rs")]
#[cfg_attr(target_os = "macos", path = "platform/macos.rs")]
#[cfg_attr(windows, path = "platform/windows.rs")]
mod platform;
#[path = "tor.rs"]
mod tor;
#[path = "workspace.rs"]
mod workspace;

use connection::Choice;
#[cfg(windows)]
use platform::restart;
use std::{
    fs::{self, File},
    path::PathBuf,
    sync::Mutex,
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, RunEvent, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tor::TorProxy;

struct Connection {
    directory: PathBuf,
    routes: connection::Routes,
    runtime: Mutex<Runtime>,
    onion: tor::OnionRelay,
    instance: File,
}

struct Runtime {
    choice: Option<Choice>,
    tor: Option<TorProxy>,
}

fn local_origin(url: &tauri::Url) -> bool {
    if url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if cfg!(windows) {
        url.scheme() == "http" && url.host_str() == Some("tauri.localhost")
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    }
}

fn wallet_page(url: &tauri::Url) -> bool {
    // WebKitGTK reports the bundled index as tauri://localhost with no slash.
    local_origin(url) && matches!(url.path(), "" | "/" | "/index.html")
}

fn local_window<'a>(
    app: &'a AppHandle,
    label: &'a str,
    page: &'static str,
) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()))
        .on_navigation(move |url| {
            if page == "connection.html" {
                local_origin(url) && url.path() == "/connection.html"
            } else {
                wallet_page(url)
            }
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
}

// The wallet never navigates to Telegram. Give the system a single checked
// link only when the local, foreground wallet requests it.
#[tauri::command]
async fn open_telegram(
    link: String,
    window: WebviewWindow,
    state: State<'_, Connection>,
) -> Result<(), &'static str> {
    if workspace::wallet_only(&window).is_err()
        || !window.is_focused().unwrap_or(false)
        || state.runtime.lock().unwrap().choice.is_none()
        || !crate::telegram_link::valid(&link)
    {
        return Err("Invalid Telegram link.");
    }
    tauri::async_runtime::spawn_blocking(move || launch_telegram(&link))
        .await
        .unwrap_or(false)
        .then_some(())
        .ok_or("Could not open Telegram.")
}

#[cfg(target_os = "linux")]
fn launch_telegram(link: &str) -> bool {
    gio::AppInfo::launch_default_for_uri(link, None::<&gio::AppLaunchContext>).is_ok()
}

#[cfg(target_os = "macos")]
fn launch_telegram(link: &str) -> bool {
    std::process::Command::new("/usr/bin/open")
        .arg(link)
        .output()
        .is_ok_and(|result| result.status.success())
}

#[cfg(windows)]
fn launch_telegram(link: &str) -> bool {
    use windows::{
        core::{w, HSTRING, PCWSTR},
        Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    };
    let uri = HSTRING::from(link);
    // SAFETY: the UTF-16 URI lives for the call, both optional arguments
    // are null, and the return value is used solely as a status code.
    let result = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &uri,
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    result.0 as isize > 32
}

fn open_connection(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("connection") {
        return window.set_focus();
    }
    local_window(app, "connection", "connection.html")
        .title("Arket · Connection")
        .inner_size(540.0, 610.0)
        .min_inner_size(360.0, 470.0)
        .build()?;
    Ok(())
}

fn open_wallet(
    app: &AppHandle,
    choice: Choice,
    state: &Connection,
) -> Result<Option<TorProxy>, Box<dyn std::error::Error>> {
    let proxy = if choice == Choice::Tor {
        #[cfg(target_os = "linux")]
        let binary = std::env::current_exe()?.with_file_name("arti");
        #[cfg(not(target_os = "linux"))]
        let binary =
            app.path()
                .resource_dir()?
                .join(if cfg!(windows) { "arti.exe" } else { "arti" });
        Some(TorProxy::start(&binary, &state.directory.join("tor"))?)
    } else {
        None
    };
    let menu = workspace::menu(app)?;
    let mut builder = local_window(app, "main", "index.html")
        .title(if app.config().identifier == "org.arket.mainnet" {
            "Arket · Mainnet"
        } else {
            "Arket · Mutinynet"
        })
        .inner_size(1080.0, 760.0)
        .min_inner_size(360.0, 520.0);
    #[cfg(target_os = "macos")]
    {
        app.set_menu(menu)?;
        builder = builder
            .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.menu(menu);
    }
    if let Some((_, endpoint)) = &proxy {
        builder = builder
            .proxy_url(format!("socks5://{endpoint}").parse()?)
            .initialization_script(
                "Object.defineProperty(window, 'arketTorRoute', { value: true });",
            )
            .on_page_load(|window, page| {
                if matches!(page.event(), tauri::webview::PageLoadEvent::Started) {
                    window.state::<Connection>().onion.reset();
                }
            });
        state.onion.admit(*endpoint)?;
    }
    let _wallet = builder.build().inspect_err(|_| state.onion.revoke())?;
    #[cfg(windows)]
    platform::watch(&_wallet);
    Ok(proxy.map(|(process, _)| process))
}

#[tauri::command]
async fn onion_relay(
    request: serde_json::Value,
    window: WebviewWindow,
    state: State<'_, Connection>,
) -> Result<serde_json::Value, &'static str> {
    workspace::wallet_only(&window)?;
    let session = {
        let mut runtime = state.runtime.lock().unwrap();
        if runtime.choice != Some(Choice::Tor) {
            return Err(tor::UNAVAILABLE);
        }
        let proxy = runtime.tor.as_mut().ok_or(tor::UNAVAILABLE)?;
        state.onion.session(proxy)?
    };
    session.invoke(request).await
}

#[cfg_attr(windows, tauri::command(async))]
#[cfg_attr(not(windows), tauri::command)]
fn connection_choice(state: State<'_, Connection>, app: AppHandle) -> connection::ConnectionStatus {
    let saved = state.runtime.lock().unwrap().choice;
    let running = app.get_webview_window("main").is_some();
    connection::ConnectionStatus {
        saved,
        status: if running {
            "running"
        } else if saved.is_some() {
            "offline"
        } else {
            "first"
        },
        tor_available: state.routes.tor,
        direct_available: state.routes.direct,
        process_route: if running { saved } else { None },
    }
}

// The startup screen's only source: Arti's report, or nothing without Tor.
#[cfg_attr(windows, tauri::command(async))]
#[cfg_attr(not(windows), tauri::command)]
fn tor_progress(state: State<'_, Connection>) -> (u8, String, bool) {
    let runtime = state.runtime.lock().unwrap();
    match &runtime.tor {
        Some(proxy) => proxy.progress(),
        None => (0, String::new(), false),
    }
}

#[cfg(not(windows))]
fn restart(window: &WebviewWindow) -> Result<(), &'static str> {
    window.app_handle().request_restart();
    Ok(())
}

// Logout hands the installation back to its connection choice. No wallet
// page stays open, and the previous choice is not reused for the next wallet.
#[tauri::command]
async fn leave_wallet(
    window: WebviewWindow,
    state: State<'_, Connection>,
) -> Result<(), &'static str> {
    if window.label() != "main" {
        return Err("Open the wallet first.");
    }
    let app = window.app_handle();
    desktop_notice::reset(app).await;
    app.state::<payment_request::Inbox>().clear();
    workspace::disable(app);
    let mut runtime = state.runtime.lock().unwrap();
    #[cfg(not(windows))]
    open_connection(window.app_handle()).map_err(|_| "Could not open Connection settings.")?;
    state.onion.revoke();
    runtime.tor.take();
    #[cfg(not(windows))]
    if let Some(main) = window.app_handle().get_webview_window("main") {
        main.destroy().map_err(|_| "Could not close the wallet.")?;
    }
    connection::clear_choice(&state.directory)?;
    runtime.choice = None;
    #[cfg(windows)]
    restart(&window)?;
    Ok(())
}

#[cfg_attr(windows, tauri::command(async))]
#[cfg_attr(not(windows), tauri::command)]
fn set_connection(
    choice: String,
    window: WebviewWindow,
    state: State<'_, Connection>,
    retry: bool,
) -> Result<(), &'static str> {
    let choice = state.routes.select(&choice)?;
    let app = window.app_handle().clone();
    let mut runtime = state.runtime.lock().unwrap();
    if app.get_webview_window("main").is_some() {
        if window.label() != "main" {
            return Err("Open Connection settings in the wallet window.");
        }
        if runtime.choice != Some(choice) {
            connection::save_choice(&state.directory, choice)
                .map_err(|_| "Could not save the connection preference.")?;
        } else if !retry || choice != Choice::Tor {
            return Ok(());
        }
        state.onion.revoke();
        return restart(&window);
    }
    connection::save_choice(&state.directory, choice)
        .map_err(|_| "Could not save the connection preference.")?;
    runtime.choice = Some(choice);
    // WebView2 owns proxy arguments for the life of a browser environment.
    // Restart with the saved choice so the wallet keeps the same storage profile.
    if cfg!(windows) {
        return restart(&window);
    }
    runtime.tor = open_wallet(&app, choice, &state).map_err(|_| {
        if choice == Choice::Tor {
            "Could not start Arti. Arket has not switched to Direct."
        } else {
            "Could not open the wallet window."
        }
    })?;
    window
        .close()
        .map_err(|_| "Could not close Connection settings.")
}

fn launch(app: &AppHandle, mut args: impl Iterator<Item = String>) {
    let Some(raw) = args.next() else { return };
    if args.next().is_some() {
        return;
    }
    if let Some(tag) = desktop_notice::trade_link(&raw) {
        app.state::<desktop_notice::Activation>()
            .save(tag, std::time::Instant::now());
        workspace::signal(app, "notice-tap");
    } else {
        payment_request::launch(app, &raw);
    }
}

// Tauri replays managed arguments on request_restart(), including at Windows
// logout. Read the real arguments once in setup, never replay a trade tap.
fn restart_env(mut env: tauri::Env) -> tauri::Env {
    if let [_, link] = env.args_os.as_slice() {
        if link.to_str().and_then(desktop_notice::trade_link).is_some() {
            env.args_os.truncate(1);
        }
    }
    env
}

pub fn run() {
    use tauri_plugin_window_state::StateFlags;
    tauri::Builder::default()
        .manage(restart_env(tauri::Env::default()))
        .manage(workspace::Workspace::default())
        .manage(payment_request::Inbox::default())
        .manage(desktop_notice::Activation::default())
        .manage(desktop_notice::Schedule::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            launch(app, args.into_iter().skip(1));
            workspace::focus(app);
        }))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
                .with_filter(|label| label == "main")
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            connection_choice,
            set_connection,
            tor_progress,
            onion_relay,
            leave_wallet,
            open_telegram,
            desktop_notice::trade_notification,
            desktop_notice::sync_reminders,
            workspace::desktop_status,
            workspace::copy_private,
            workspace::protect_screen,
            payment_request::take_payment_request
        ])
        .on_menu_event(workspace::menu_event)
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<Connection>().onion.revoke();
            }
            workspace::window_event(window, event);
        })
        .setup(|app| {
            let directory = app.path().app_config_dir()?;
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            builder.mode(0o700);
            builder.recursive(true).create(&directory)?;
            let mut options = File::options();
            #[cfg(unix)]
            options.mode(0o600);
            let lock = options
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(directory.join("instance.lock"))?;
            match lock.try_lock() {
                Ok(()) => (),
                Err(fs::TryLockError::WouldBlock) => {
                    // The existing instance owns the profile and its wallet.
                    eprintln!("Arket is already running for this profile.");
                    std::process::exit(0);
                }
                Err(err) => return Err(err.into()),
            }
            platform::init(app.handle());
            launch(
                app.handle(),
                std::env::args_os()
                    .skip(1)
                    .map(|s| s.into_string().unwrap_or_default()),
            );
            let routes = connection::Routes::from_descriptor(tor::DESCRIPTOR)?;
            let choice = routes.saved_choice(&directory)?;
            app.manage(Connection {
                directory,
                routes,
                runtime: Mutex::new(Runtime { choice, tor: None }),
                onion: tor::OnionRelay::default(),
                instance: lock,
            });
            if let Some(choice) = choice {
                let state = app.state::<Connection>();
                let mut runtime = state.runtime.lock().unwrap();
                match open_wallet(app.handle(), choice, &state) {
                    Ok(process) => runtime.tor = process,
                    Err(_) if choice == Choice::Tor => open_connection(app.handle())?,
                    Err(err) => return Err(err),
                }
            } else {
                open_connection(app.handle())?;
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start Arket")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            match &event {
                RunEvent::Reopen { .. } => workspace::focus(app),
                RunEvent::Opened { urls, .. } => {
                    launch(app, urls.iter().map(ToString::to_string));
                    workspace::focus(app);
                }
                _ => {}
            }
            if matches!(event, RunEvent::Exit) {
                let state = app.state::<Connection>();
                state.onion.revoke();
                state.runtime.lock().unwrap().tor.take();
                // Tauri spawns the next process as soon as this exit handler returns.
                let _ = state.instance.unlock();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_does_not_replay_a_trade_link() {
        let mut env = tauri::Env::default();
        env.args_os = vec![
            "arket".into(),
            format!("arket-trade://open/{}", "c".repeat(64)).into(),
        ];
        let mut env = restart_env(env);
        assert_eq!(env.args_os.len(), 1);
        env.args_os.push("bitcoin:tb1x".into());
        assert_eq!(restart_env(env).args_os.len(), 2);
    }

    #[test]
    fn desktop_bridge_accepts_only_the_bundled_wallet_page() {
        let origin = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        let allowed = |address: &str| wallet_page(&tauri::Url::parse(address).unwrap());
        for suffix in ["", "/", "/index.html", "/#help"] {
            assert!(allowed(&format!("{origin}{suffix}")));
        }
        for suffix in [
            ":8181/",
            "/connection.html",
            "/assets/index.html",
            ".example/",
        ] {
            assert!(!allowed(&format!("{origin}{suffix}")));
        }
        assert!(!allowed(&origin.replace("://", "://user@")));
        assert!(!allowed("https://localhost/"));
    }
}
