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

use std::{
    fs::{self, File},
    io,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, RunEvent, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tor::TorProxy;

#[derive(Clone, Copy, Eq, PartialEq)]
enum Choice {
    Direct,
    Tor,
}

impl Choice {
    fn parse(value: &str) -> Result<Self, &'static str> {
        match value {
            "direct" => Ok(Self::Direct),
            "tor" => Ok(Self::Tor),
            _ => Err("Invalid connection preference."),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Tor => "tor",
        }
    }
}

struct Connection {
    directory: PathBuf,
    runtime: Mutex<Runtime>,
    instance: File,
}

struct Runtime {
    choice: Option<Choice>,
    tor: Option<TorProxy>,
}

fn saved_choice(directory: &Path) -> io::Result<Option<Choice>> {
    match fs::read_to_string(directory.join("connection")) {
        Ok(value) => Choice::parse(value.trim())
            .map(Some)
            .map_err(io::Error::other),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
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
    directory: &Path,
) -> Result<Option<TorProxy>, Box<dyn std::error::Error>> {
    let proxy = if choice == Choice::Tor {
        #[cfg(target_os = "linux")]
        let binary = PathBuf::from("/usr/bin/arti");
        #[cfg(not(target_os = "linux"))]
        let binary =
            app.path()
                .resource_dir()?
                .join(if cfg!(windows) { "arti.exe" } else { "arti" });
        Some(TorProxy::start(
            &binary,
            &directory.join("tor"),
            Default::default(),
        )?)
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
            );
        #[cfg(target_os = "linux")]
        {
            builder = builder.initialization_script(
                "Object.defineProperty(window, 'arketTorOnions', { value: true });",
            );
        }
    }
    let _wallet = builder.build()?;
    #[cfg(windows)]
    platform::watch(&_wallet);
    Ok(proxy.map(|(process, _)| process))
}

#[cfg_attr(windows, tauri::command(async))]
#[cfg_attr(not(windows), tauri::command)]
fn connection_choice(state: State<'_, Connection>, app: AppHandle) -> (&'static str, &'static str) {
    let state = state.runtime.lock().unwrap();
    let saved = state.choice.map(Choice::name).unwrap_or("");
    let status = if app.get_webview_window("main").is_some() {
        "running"
    } else if state.choice.is_some() {
        "offline"
    } else {
        "first"
    };
    (saved, status)
}

// The startup screen's only source: Arti's report, or nothing without Tor.
#[cfg_attr(windows, tauri::command(async))]
#[cfg_attr(not(windows), tauri::command)]
fn tor_progress(state: State<'_, Connection>) -> (u8, String, bool) {
    let runtime = state.runtime.lock().unwrap();
    match &runtime.tor {
        Some(proxy) => proxy.progress().get(),
        None => (0, String::new(), false),
    }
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
    runtime.tor.take();
    #[cfg(not(windows))]
    if let Some(main) = window.app_handle().get_webview_window("main") {
        main.destroy().map_err(|_| "Could not close the wallet.")?;
    }
    match fs::remove_file(state.directory.join("connection")) {
        Ok(()) => (),
        Err(err) if err.kind() == io::ErrorKind::NotFound => (),
        Err(_) => return Err("Could not clear the saved connection preference."),
    }
    runtime.choice = None;
    #[cfg(windows)]
    window.app_handle().request_restart();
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
    let choice = Choice::parse(&choice)?;
    let app = window.app_handle().clone();
    let mut runtime = state.runtime.lock().unwrap();
    if app.get_webview_window("main").is_some() {
        if window.label() != "main" {
            return Err("Open Connection settings in the wallet window.");
        }
        if runtime.choice != Some(choice) {
            connection::save_choice(&state.directory, choice.name())
                .map_err(|_| "Could not save the connection preference.")?;
            app.request_restart();
        } else if retry && choice == Choice::Tor {
            app.request_restart();
        }
        return Ok(());
    }
    connection::save_choice(&state.directory, choice.name())
        .map_err(|_| "Could not save the connection preference.")?;
    runtime.choice = Some(choice);
    // WebView2 owns proxy arguments for the life of a browser environment.
    // Restart with the saved choice so the wallet keeps the same storage profile.
    if cfg!(windows) {
        app.request_restart();
        return Ok(());
    }
    runtime.tor = open_wallet(&app, choice, &state.directory).map_err(|_| {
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

pub fn run() {
    use tauri_plugin_window_state::StateFlags;
    tauri::Builder::default()
        .manage(workspace::Workspace::default())
        .manage(payment_request::Inbox::default())
        .manage(desktop_notice::Schedule::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            payment_request::launch(app, args.into_iter().skip(1));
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
        .on_window_event(workspace::window_event)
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
            payment_request::launch(
                app.handle(),
                std::env::args_os()
                    .skip(1)
                    .map(|s| s.into_string().unwrap_or_default()),
            );
            let choice = saved_choice(&directory)?;
            let mut runtime = Runtime { choice, tor: None };
            if let Some(choice) = choice {
                match open_wallet(app.handle(), choice, &directory) {
                    Ok(process) => runtime.tor = process,
                    Err(_) if choice == Choice::Tor => open_connection(app.handle())?,
                    Err(err) => return Err(err),
                }
            } else {
                open_connection(app.handle())?;
            }
            app.manage(Connection {
                directory,
                runtime: Mutex::new(runtime),
                instance: lock,
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start Arket")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            match &event {
                RunEvent::Reopen { .. } => workspace::focus(app),
                RunEvent::Opened { urls, .. } => {
                    payment_request::launch(app, urls.iter().map(ToString::to_string));
                    workspace::focus(app);
                }
                _ => {}
            }
            if matches!(event, RunEvent::Exit) {
                let state = app.state::<Connection>();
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
    fn connection_has_no_implicit_direct_default() {
        assert!(Choice::parse("").is_err());
        assert!(Choice::parse("fallback").is_err());
        assert!(Choice::parse("tor").unwrap() == Choice::Tor);
        assert!(Choice::parse("direct").unwrap() == Choice::Direct);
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
