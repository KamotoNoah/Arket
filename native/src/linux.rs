#[path = "tor.rs"]
mod tor;

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{
    menu::{Menu, MenuItem, Submenu},
    webview::NewWindowResponse,
    AppHandle, Manager, RunEvent, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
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

fn save_choice(directory: &Path, choice: Choice) -> io::Result<()> {
    let pending = directory.join("connection.pending");
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&pending)?;
    writeln!(file, "{}", choice.name())?;
    file.sync_all()?;
    fs::rename(pending, directory.join("connection"))?;
    File::open(directory)?.sync_all()
}

fn local_window<'a>(
    app: &'a AppHandle,
    label: &'a str,
    page: &'static str,
) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()))
        .on_navigation(move |url| {
            url.scheme() == "tauri"
                && url.host_str() == Some("localhost")
                && (page != "connection.html" || url.path() == "/connection.html")
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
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
        Some(TorProxy::start(
            Path::new("/usr/bin/arti"),
            &directory.join("tor"),
        )?)
    } else {
        None
    };
    let item = MenuItem::with_id(
        app,
        "connection-settings",
        "Connection…",
        true,
        Some("Ctrl+,"),
    )?;
    let submenu = Submenu::with_items(app, "Settings", true, &[&item])?;
    let menu = Menu::with_items(app, &[&submenu])?;
    let mut builder = local_window(app, "main", "index.html")
        .title("Arket · Private Mutinynet preview")
        .inner_size(1080.0, 760.0)
        .min_inner_size(360.0, 520.0)
        .menu(menu);
    if let Some((_, endpoint)) = &proxy {
        builder = builder
            .proxy_url(format!("socks5://{endpoint}").parse()?)
            .initialization_script(
                "Object.defineProperty(window, 'arketTorRoute', { value: true });",
            );
    }
    builder.build()?;
    Ok(proxy.map(|(process, _)| process))
}

#[tauri::command]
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
#[tauri::command]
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
fn leave_wallet(window: WebviewWindow, state: State<'_, Connection>) -> Result<(), &'static str> {
    if window.label() != "main" {
        return Err("Open the wallet first.");
    }
    let mut runtime = state.runtime.lock().unwrap();
    runtime.tor.take();
    if let Some(main) = window.app_handle().get_webview_window("main") {
                main.close().map_err(|_| "Could not close the wallet.")?;
    }
    match fs::remove_file(state.directory.join("connection")) {
        Ok(()) => (),
        Err(err) if err.kind() == io::ErrorKind::NotFound => (),
        Err(_) => return Err("Could not clear the saved connection preference."),
    }
    runtime.choice = None;
    let _ = open_connection(window.app_handle());
    Ok(())
}

#[tauri::command]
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
            save_choice(&state.directory, choice)
                .map_err(|_| "Could not save the connection preference.")?;
            app.request_restart();
        } else if retry && choice == Choice::Tor {
            app.request_restart();
        }
        return Ok(());
    }
    save_choice(&state.directory, choice)
        .map_err(|_| "Could not save the connection preference.")?;
    runtime.choice = Some(choice);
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
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![connection_choice, set_connection, tor_progress, leave_wallet])
        .on_menu_event(|app, event| {
            if event.id() == "connection-settings" {
                if let Some(wallet) = app.get_webview_window("main") {
                    let _ = wallet.eval("window.dispatchEvent(new Event('arket-connection-settings'))");
                }
            }
        })
        .setup(|app| {
            let directory = app.path().app_config_dir()?;
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&directory)?;
            let lock = File::options()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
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
        .expect("failed to start the Arket desktop preview")
        .run(|app, event| {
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
}
