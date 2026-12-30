#[path = "connection.rs"]
mod connection;
#[path = "tor.rs"]
mod tor;

use connection::Choice;
use std::{
    fs, io,
    net::SocketAddrV4,
    path::PathBuf,
    sync::{
        atomic::{AtomicU8, Ordering},
        mpsc,
    },
};
use tauri::{
    async_runtime::{spawn_blocking, Mutex},
    plugin::{Builder as PluginBuilder, PluginHandle},
    webview::NewWindowResponse,
    Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
};

const ORIGIN: &str = "https://tauri.localhost";
const SETUP: &str = "/connection.html";
const TOR_QUERY: &str = "tor=1";
const TOR: u8 = Choice::Tor as u8;

struct Proxy(PluginHandle<Wry>);
struct Connection {
    directory: PathBuf,
    routes: connection::Routes,
    admitted: AtomicU8,
    // Set by logout: the process keeps its proxy, but no wallet page may open
    // until the connection choice is made again.
    closed: std::sync::atomic::AtomicBool,
    runtime: Mutex<Runtime>,
    onion: tor::OnionRelay,
}
struct Runtime {
    saved: Option<Choice>,
    process_route: Option<Choice>,
    tor: Option<AndroidTor>,
}
struct AndroidTor {
    proxy: tor::TorProxy,
    endpoint: SocketAddrV4,
    // Drop the child before letting its spawning thread exit.
    _owner: mpsc::Sender<()>,
}

async fn arti(plugin: &Proxy) -> Option<PathBuf> {
    let result = plugin
        .0
        .run_mobile_plugin_async::<serde_json::Value>("executable", ())
        .await
        .ok()?;
    let path = result["path"].as_str().filter(|path| !path.is_empty())?;
    Some(PathBuf::from(path))
}

#[tauri::command]
async fn connection_choice(
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<connection::ConnectionStatus, &'static str> {
    let tor_available = state.routes.tor && arti(&plugin).await.is_some();
    let runtime = state.runtime.lock().await;
    let closed = state.closed.load(Ordering::Acquire);
    let admitted = state.admitted.load(Ordering::Acquire);
    let status = if closed {
        "first"
    } else if admitted != 0 {
        "running"
    } else if runtime.process_route == Some(Choice::Tor) {
        "offline"
    } else {
        "first"
    };
    Ok(connection::ConnectionStatus {
        saved: runtime.saved,
        status,
        tor_available,
        direct_available: state.routes.direct,
        process_route: runtime.process_route,
    })
}

fn start_arti(binary: PathBuf, directory: PathBuf) -> io::Result<AndroidTor> {
    let (owner, closed) = mpsc::channel();
    let (ready, result) = mpsc::sync_channel(1);
    // Linux/Android parent-death signals follow the spawning thread. Keep
    // this one alive for the child rather than borrowing a runtime thread.
    std::thread::Builder::new()
        .name("arket-tor".into())
        .spawn(move || {
            let started = tor::TorProxy::start(&binary, &directory);
            if ready.send(started).is_ok() {
                let _ = closed.recv();
            }
        })?;
    let (proxy, endpoint) = result.recv().map_err(io::Error::other)??;
    Ok(AndroidTor {
        proxy,
        endpoint,
        _owner: owner,
    })
}

async fn start_proxy(
    plugin: &Proxy,
    binary: PathBuf,
    directory: PathBuf,
) -> Result<AndroidTor, &'static str> {
    let started = spawn_blocking(move || start_arti(binary, directory))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or("Could not start Arti. Arket has not switched to Direct.")?;
    plugin
        .0
        .run_mobile_plugin_async::<()>(
            "applyProxy",
            serde_json::json!({"port":started.endpoint.port()}),
        )
        .await
        .map_err(|_| "Could not apply Tor. Arket has not switched to Direct.")?;
    Ok(started)
}

#[tauri::command]
async fn onion_relay(
    request: serde_json::Value,
    window: WebviewWindow,
    state: State<'_, Connection>,
) -> Result<serde_json::Value, &'static str> {
    let session = {
        let mut runtime = state.runtime.lock().await;
        if state.admitted.load(Ordering::Acquire) != TOR
            || runtime.process_route != Some(Choice::Tor)
            || !active_wallet(&window, &state)
        {
            return Err(tor::UNAVAILABLE);
        }
        let tor = runtime.tor.as_mut().ok_or(tor::UNAVAILABLE)?;
        state.onion.session(&mut tor.proxy)?
    };
    session.invoke(request).await
}

// The startup screen's only source: Arti's report, or nothing without Tor.
#[tauri::command]
async fn tor_progress(
    window: WebviewWindow,
    state: State<'_, Connection>,
) -> Result<(u8, String, bool), &'static str> {
    let runtime = state.runtime.lock().await;
    if state.admitted.load(Ordering::Acquire) != TOR
        || state.closed.load(Ordering::Acquire)
        || !window.url().is_ok_and(|url| wallet_page(&url, TOR, false))
    {
        return Err("Open the Tor wallet first.");
    }
    Ok(match &runtime.tor {
        Some(tor) => tor.proxy.progress(),
        None => (0, String::new(), false),
    })
}

// React cleanup may never run once we navigate away or close the process.
async fn reset_notifications(plugin: &Proxy, logout: bool) -> Result<(), &'static str> {
    plugin
        .0
        .run_mobile_plugin_async::<()>(
            "tradeNotification",
            serde_json::json!({"kind": "reset", "logout": logout}),
        )
        .await
        .map_err(|_| "Could not clear local alerts.")
}

// Logout hands the installation back to its connection choice in this process.
#[tauri::command]
async fn leave_wallet(
    window: WebviewWindow,
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<(), &'static str> {
    let mut runtime = state.runtime.lock().await;
    let admitted = state.admitted.load(Ordering::Acquire);
    if admitted == 0
        || !window.url().is_ok_and(|url| {
            url.origin().ascii_serialization() == ORIGIN && wallet_page(&url, admitted, false)
        })
    {
        return Err("Open the wallet first.");
    }
    state.closed.store(true, Ordering::Release);
    state.onion.revoke();
    let cleanup = reset_notifications(&plugin, true).await;
    connection::clear_choice(&state.directory)?;
    runtime.saved = None;
    cleanup?;
    window
        .navigate(format!("{ORIGIN}{SETUP}").parse().unwrap())
        .map_err(|_| "Could not open the connection choice.")
}

// The wallet pages of the route this process carries, and the setup page
// before admission or after logout. Nothing else may load.
fn wallet_page(url: &tauri::Url, admitted: u8, closed: bool) -> bool {
    if url.path() == SETUP {
        return url.query().is_none() && (admitted == 0 || closed);
    }
    admitted != 0
        && !closed
        && matches!(url.path(), "/" | "/index.html")
        && url.query() == (admitted == TOR).then_some(TOR_QUERY)
}

#[tauri::command]
async fn set_connection(
    choice: String,
    retry: bool,
    window: WebviewWindow,
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<(), &'static str> {
    let choice = state.routes.select(&choice)?;
    let mut runtime = state.runtime.lock().await;
    let admitted = state.admitted.load(Ordering::Acquire);
    let closed = state.closed.load(Ordering::Acquire);
    let valid_page = window
        .url()
        .is_ok_and(|url| wallet_page(&url, admitted, closed));
    if !valid_page {
        return Err("Open Connection settings first.");
    }
    // Reading or dismissing settings never closes the wallet. A mode change
    // never retargets sockets in a live process.
    if !closed && choice as u8 == admitted && !retry {
        return Ok(());
    }
    let restart = runtime
        .process_route
        .is_some_and(|route| route != choice || retry && admitted != 0);
    let binary = if choice == Choice::Tor {
        Some(
            arti(&plugin)
                .await
                .ok_or("Tor is unavailable. Arket has not switched to Direct.")?,
        )
    } else {
        None
    };
    if runtime.saved != Some(choice) {
        connection::save_choice(&state.directory, choice)
            .map_err(|_| "Could not save the connection preference.")?;
        runtime.saved = Some(choice);
    }
    if restart {
        state.onion.revoke();
        let _ = reset_notifications(&plugin, false).await;
        runtime.tor.take();
        return plugin
            .0
            .run_mobile_plugin_async("closeProcess", ())
            .await
            .map_err(|_| "Close Arket and reopen it to change connection.");
    }
    runtime.process_route = Some(choice);
    if let Some(binary) = binary.filter(|_| admitted != TOR) {
        runtime.tor = Some(start_proxy(&plugin, binary, state.directory.join("tor")).await?);
    }
    if choice == Choice::Tor {
        state.onion.admit(runtime.tor.as_ref().ok_or(tor::UNAVAILABLE)?.endpoint)?;
    }
    state.closed.store(false, Ordering::Release);
    state.admitted.store(choice as u8, Ordering::Release);
    let route = if choice == Choice::Tor {
        format!("{ORIGIN}/?{TOR_QUERY}")
    } else {
        format!("{ORIGIN}/")
    };
    window
        .navigate(route.parse().unwrap())
        .inspect_err(|_| state.onion.revoke())
        .map_err(|_| "Could not open the wallet.")
}

#[tauri::command]
async fn share_payment_request(
    text: String,
    window: WebviewWindow,
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<(), &'static str> {
    if text.is_empty() || text.len() > 65536 || !active_wallet(&window, &state) {
        return Err("Invalid payment request.");
    }
    plugin
        .0
        .run_mobile_plugin_async("sharePaymentRequest", serde_json::json!({"text": text}))
        .await
        .map_err(|_| "Sharing unavailable.")
}

#[tauri::command]
async fn trade_haptic(
    kind: String,
    window: WebviewWindow,
    plugin: State<'_, Proxy>,
) -> Result<(), &'static str> {
    if !matches!(kind.as_str(), "tick" | "press" | "confirm" | "reject")
        || !window.url().is_ok_and(|url| {
            url.origin().ascii_serialization() == ORIGIN
                && matches!(url.path(), "/" | "/index.html")
        })
    {
        return Err("Invalid trade feedback request.");
    }
    plugin
        .0
        .run_mobile_plugin_async("tradeHaptic", serde_json::json!({"kind": kind}))
        .await
        .map_err(|_| "Trade feedback unavailable.")
}

fn active_wallet(window: &WebviewWindow, state: &Connection) -> bool {
    let admitted = state.admitted.load(Ordering::Acquire);
    admitted != 0
        && !state.closed.load(Ordering::Acquire)
        && window.label() == "connection"
        && window.url().is_ok_and(|url| {
            url.origin().ascii_serialization() == ORIGIN && wallet_page(&url, admitted, false)
        })
}

#[tauri::command]
async fn open_telegram(
    link: String,
    window: WebviewWindow,
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<(), &'static str> {
    let _runtime = state.runtime.lock().await;
    if !active_wallet(&window, &state) || !crate::telegram_link::valid(&link) {
        return Err("Invalid Telegram link.");
    }
    plugin
        .0
        .run_mobile_plugin_async("openTelegram", serde_json::json!({"link": link}))
        .await
        .map_err(|_| "Could not open Telegram.")
}

#[tauri::command]
async fn trade_notification(
    kind: String,
    portrait: Option<String>,
    tag: Option<String>,
    window: WebviewWindow,
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<serde_json::Value, &'static str> {
    // Serialize against logout and route changes to prevent a stale alert.
    let _runtime = state.runtime.lock().await;
    if !active_wallet(&window, &state) {
        return Err("Invalid trade notification request.");
    }
    let args = match kind.as_str() {
        "prepare" | "clear" | "locked" | "discreet" | "stop" | "activation" | "status"
        | "settings" | "test" => {
            serde_json::json!({"kind": kind})
        }
        _ => {
            let (title, body) =
                crate::trade_notice::content(&kind).ok_or("Unknown trade notification.")?;
            let portrait =
                portrait.filter(|value| value.len() <= 65536 && value.starts_with("iVBORw0KGgo"));
            let tag = tag.filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()));
            serde_json::json!({"kind": "show", "title": title, "body": body,
                "portrait": portrait.unwrap_or_default(), "tag": tag.unwrap_or_default()})
        }
    };
    plugin
        .0
        .run_mobile_plugin_async("tradeNotification", args)
        .await
        .map_err(|_| "Trade notifications unavailable.")
}

#[tauri::command]
async fn sync_reminders(
    events: Vec<crate::trade_notice::Reminder>,
    window: WebviewWindow,
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<(), &'static str> {
    let _guard = state.runtime.lock().await;
    if !active_wallet(&window, &state) {
        return Err("Open the wallet first.");
    }
    crate::trade_notice::validate(&events)?;
    let notices: Vec<_> = events.into_iter().map(|event| {
        let (title, body) = crate::trade_notice::content(&event.kind).unwrap();
        serde_json::json!({"tag":event.tag,"at":event.at,"until":event.until,"title":title,"body":body})
    }).collect();
    plugin
        .0
        .run_mobile_plugin_async(
            "tradeNotification",
            serde_json::json!({"kind":"schedule","events":notices}),
        )
        .await
        .map_err(|_| "Could not schedule reminders.")
}

#[tauri::command]
async fn take_payment_request(
    window: WebviewWindow,
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<serde_json::Value, &'static str> {
    if !active_wallet(&window, &state) {
        return Err("Open the wallet first.");
    }
    plugin
        .0
        .run_mobile_plugin_async("takePaymentRequest", ())
        .await
        .map_err(|_| "Payment input unavailable.")
}

#[tauri::command]
async fn copy_private(
    text: String,
    window: WebviewWindow,
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<(), &'static str> {
    if !active_wallet(&window, &state) || text.is_empty() || text.len() > 16384 {
        return Err("Could not copy.");
    }
    plugin
        .0
        .run_mobile_plugin_async("copyPrivate", serde_json::json!({"text":text}))
        .await
        .map_err(|_| "Could not copy.")
}

#[tauri::command]
async fn protect_screen(
    active: bool,
    window: WebviewWindow,
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<(), &'static str> {
    if !active_wallet(&window, &state) {
        return Err("Open the wallet first.");
    }
    plugin
        .0
        .run_mobile_plugin_async("protectScreen", serde_json::json!({"active":active}))
        .await
        .map_err(|_| "Screen protection unavailable.")
}

#[tauri::command]
async fn device_vault(
    action: String,
    binding: String,
    key: Option<String>,
    window: WebviewWindow,
    state: State<'_, Connection>,
    plugin: State<'_, Proxy>,
) -> Result<serde_json::Value, &'static str> {
    if !active_wallet(&window, &state)
        || binding.len() != 120
        || key.as_ref().is_some_and(|value| value.len() != 44)
    {
        return Err("Invalid device vault request.");
    }
    plugin
        .0
        .run_mobile_plugin_async(
            "deviceVault",
            serde_json::json!({"action":action,"binding":binding,"key":key}),
        )
        .await
        .map_err(|_| "Biometric access was not completed. Use your wallet password.")
}

async fn open_window(app: &tauri::AppHandle, saved: Option<Choice>) -> tauri::Result<()> {
    // Initializing the browser engine loads no wallet page. A saved Tor
    // route still starts blank until the WebView proxy has been applied.
    let plugin = app.state::<Proxy>();
    let _ = plugin
        .0
        .run_mobile_plugin_async::<()>("prepareWebView", serde_json::json!({}))
        .await;
    let handle = app.clone();
    let page = match saved {
        Some(Choice::Tor) => WebviewUrl::External("about:blank".parse().unwrap()),
        Some(Choice::Direct) => WebviewUrl::App("index.html".into()),
        None => WebviewUrl::App("connection.html".into()),
    };
    let window=WebviewWindowBuilder::new(app,"connection",page)
        .use_https_scheme(true)
        .initialization_script("Object.defineProperty(window,'arketAndroidShell',{value:true}); if (location.search === '?tor=1') Object.defineProperty(window,'arketTorRoute',{value:true});")
        .on_page_load(|window, page| {
            if matches!(page.event(), tauri::webview::PageLoadEvent::Started) {
                window.state::<Connection>().onion.reset();
            }
        })
        .on_navigation(move |url| {
            let state=handle.state::<Connection>();
            let admitted=state.admitted.load(Ordering::Acquire);
            if admitted==0 && saved==Some(Choice::Tor) && url.as_str()=="about:blank" { return true; }
            url.origin().ascii_serialization()==ORIGIN && wallet_page(url,admitted,state.closed.load(Ordering::Acquire))
        })
        .on_new_window(|_,_| NewWindowResponse::Deny).build()?;
    if saved == Some(Choice::Tor) {
        let state = app.state::<Connection>();
        let mut runtime = state.runtime.lock().await;
        let started = async {
            let binary = arti(&plugin).await?;
            start_proxy(&plugin, binary, state.directory.join("tor"))
                .await
                .ok()
        }
        .await;
        if let Some(tor) = started.filter(|tor| state.onion.admit(tor.endpoint).is_ok()) {
            runtime.tor = Some(tor);
            state.admitted.store(TOR, Ordering::Release);
            if window
                .navigate(format!("{ORIGIN}/?{TOR_QUERY}").parse().unwrap())
                .is_ok()
            {
                return Ok(());
            }
            state.admitted.store(0, Ordering::Release);
            state.onion.revoke();
            runtime.tor.take();
        }
        window.navigate(format!("{ORIGIN}{SETUP}").parse().unwrap())?;
    }
    Ok(())
}

#[tauri::mobile_entry_point]
pub fn run() {
    tauri::Builder::default()
        .plugin(
            PluginBuilder::<Wry, ()>::new("android-connection")
                .setup(|app, api| {
                    app.manage(Proxy(
                        api.register_android_plugin("org.arket.wallet", "ConnectionPlugin")?,
                    ));
                    Ok(())
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            connection_choice,
            set_connection,
            share_payment_request,
            open_telegram,
            trade_haptic,
            trade_notification,
            sync_reminders,
            take_payment_request,
            copy_private,
            protect_screen,
            device_vault,
            tor_progress,
            onion_relay,
            leave_wallet
        ])
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<Connection>().onion.revoke();
            }
        })
        .setup(|app| {
            let directory = app.path().app_config_dir()?;
            fs::create_dir_all(&directory)?;
            let routes = connection::Routes::from_descriptor(tor::DESCRIPTOR)?;
            let saved = routes.saved_choice(&directory)?;
            let initial = saved.filter(|choice| *choice == Choice::Direct);
            app.manage(Connection {
                directory,
                routes,
                admitted: AtomicU8::new(initial.map_or(0, |route| route as u8)),
                closed: std::sync::atomic::AtomicBool::new(false),
                onion: tor::OnionRelay::default(),
                runtime: Mutex::new(Runtime {
                    saved,
                    // A saved Tor route is attempted before the setup page can load.
                    process_route: saved,
                    tor: None,
                }),
            });
            let startup = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if open_window(&startup, saved).await.is_err() {
                    startup.exit(1);
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to start the Arket Android preview");
}
