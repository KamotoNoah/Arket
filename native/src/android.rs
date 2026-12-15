#[path = "connection.rs"]
mod connection;
#[path = "tor.rs"]
mod tor;

use std::{
    fs, io,
    path::PathBuf,
    sync::{
        atomic::{AtomicU8, Ordering},
        mpsc, Arc,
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
const DIRECT: u8 = 1;
const TOR: u8 = 2;

struct Proxy(PluginHandle<Wry>);
struct Connection {
    directory: PathBuf,
    direct_available: bool,
    admitted: AtomicU8,
    // Set by logout: the process keeps its proxy, but no wallet page may open
    // until the connection choice is made again.
    closed: std::sync::atomic::AtomicBool,
    runtime: Mutex<Runtime>,
}
struct Runtime {
    saved: u8,
    tried: u8,
    child: Option<mpsc::Sender<()>>,
    progress: Option<Arc<tor::Progress>>,
}

fn choice_name(choice: u8) -> &'static str {
    match choice {
        DIRECT => "direct",
        TOR => "tor",
        _ => "",
    }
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
) -> Result<(&'static str, &'static str, bool, bool, &'static str), &'static str> {
    let tor_available = arti(&plugin).await.is_some();
    let runtime = state.runtime.lock().await;
    let closed = state.closed.load(Ordering::Acquire);
    let admitted = state.admitted.load(Ordering::Acquire);
    let status = if closed {
        "first"
    } else if admitted != 0 {
        "running"
    } else if runtime.tried == TOR {
        "offline"
    } else if runtime.saved == TOR {
        "starting"
    } else {
        "first"
    };
    Ok((
        choice_name(runtime.saved),
        status,
        tor_available,
        state.direct_available,
        // The current WebView proxy stays installed until process exit.
        // After logout warn before switching it, without preselecting it.
        if closed { choice_name(admitted) } else { "" },
    ))
}

fn start_arti(
    binary: PathBuf,
    directory: PathBuf,
) -> io::Result<(mpsc::Sender<()>, u16, Arc<tor::Progress>)> {
    let (owner, closed) = mpsc::channel();
    let (ready, result) = mpsc::sync_channel(1);
    let progress = Arc::new(tor::Progress::default());
    let reported = Arc::clone(&progress);
    // Linux/Android parent-death signals follow the spawning thread. Keep
    // this one alive for the child rather than borrowing a runtime thread.
    std::thread::Builder::new().name("arket-tor".into()).spawn(
        move || match tor::TorProxy::start(&binary, &directory, reported) {
            Ok((child, endpoint)) => {
                if ready.send(Ok(endpoint.port())).is_ok() {
                    let _ = closed.recv();
                }
                drop(child);
            }
            Err(error) => {
                let _ = ready.send(Err(error));
            }
        },
    )?;
    let port = result.recv().map_err(io::Error::other)??;
    Ok((owner, port, progress))
}

async fn start_proxy(
    plugin: &Proxy,
    binary: PathBuf,
    directory: PathBuf,
) -> Result<(mpsc::Sender<()>, Arc<tor::Progress>), &'static str> {
    let started = spawn_blocking(move || start_arti(binary, directory))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or("Could not start Arti. Arket has not switched to Direct.")?;
    plugin
        .0
        .run_mobile_plugin_async::<()>("applyProxy", serde_json::json!({"port":started.1}))
        .await
        .map_err(|_| "Could not apply Tor. Arket has not switched to Direct.")?;
    Ok((started.0, started.2))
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
    Ok(match &runtime.progress {
        Some(progress) => progress.get(),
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
    let cleanup = reset_notifications(&plugin, true).await;
    match fs::remove_file(state.directory.join("connection")) {
        Ok(()) => (),
        Err(err) if err.kind() == io::ErrorKind::NotFound => (),
        Err(_) => return Err("Could not clear the saved connection preference."),
    }
    runtime.saved = 0;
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
    let choice = match choice.as_str() {
        "direct" if state.direct_available => DIRECT,
        "tor" => TOR,
        _ => return Err("Invalid connection choice."),
    };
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
    if !closed && choice == admitted && !retry {
        return Ok(());
    }
    let restart = runtime.tried != 0 && (runtime.tried != choice || retry && admitted != 0);
    let binary = if choice == TOR {
        if admitted == 0 && runtime.saved == TOR {
            runtime.tried = TOR;
        }
        Some(
            arti(&plugin)
                .await
                .ok_or("Tor is unavailable. Arket has not switched to Direct.")?,
        )
    } else {
        None
    };
    if runtime.saved != choice {
        connection::save_choice(&state.directory, choice_name(choice))
            .map_err(|_| "Could not save the connection preference.")?;
        runtime.saved = choice;
    }
    if restart {
        let _ = reset_notifications(&plugin, false).await;
        runtime.child.take();
        return plugin
            .0
            .run_mobile_plugin_async("closeProcess", ())
            .await
            .map_err(|_| "Close Arket and reopen it to change connection.");
    }
    runtime.tried = choice;
    if let Some(binary) = binary.filter(|_| admitted != TOR) {
        let (child, progress) = start_proxy(&plugin, binary, state.directory.join("tor")).await?;
        runtime.child = Some(child);
        runtime.progress = Some(progress);
    }
    state.closed.store(false, Ordering::Release);
    state.admitted.store(choice, Ordering::Release);
    let route = if choice == TOR {
        format!("{ORIGIN}/?{TOR_QUERY}")
    } else {
        format!("{ORIGIN}/")
    };
    window
        .navigate(route.parse().unwrap())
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
        "prepare" | "clear" | "stop" | "activation" | "status" | "settings" | "test" => {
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

async fn open_window(app: &tauri::AppHandle, saved: u8, initial: u8) -> tauri::Result<()> {
    // Initializing the browser engine loads no wallet page. A saved Tor
    // route still starts blank until the WebView proxy has been applied.
    let plugin = app.state::<Proxy>();
    let _ = plugin
        .0
        .run_mobile_plugin_async::<()>("prepareWebView", serde_json::json!({}))
        .await;
    let handle = app.clone();
    let page = if saved == TOR {
        WebviewUrl::External("about:blank".parse().unwrap())
    } else {
        WebviewUrl::App(
            if initial == DIRECT {
                "index.html"
            } else {
                "connection.html"
            }
            .into(),
        )
    };
    let window=WebviewWindowBuilder::new(app,"connection",page)
        .use_https_scheme(true)
        .initialization_script("Object.defineProperty(window,'arketAndroidShell',{value:true}); if (location.search === '?tor=1') Object.defineProperty(window,'arketTorRoute',{value:true});")
        .on_navigation(move |url| {
            let state=handle.state::<Connection>();
            let admitted=state.admitted.load(Ordering::Acquire);
            if admitted==0 && saved==TOR && url.as_str()=="about:blank" { return true; }
            url.origin().ascii_serialization()==ORIGIN && wallet_page(url,admitted,state.closed.load(Ordering::Acquire))
        })
        .on_new_window(|_,_| NewWindowResponse::Deny).build()?;
    if saved == TOR {
        let state = app.state::<Connection>();
        let mut runtime = state.runtime.lock().await;
        runtime.tried = TOR;
        let started = async {
            let binary = arti(&plugin).await?;
            start_proxy(&plugin, binary, state.directory.join("tor"))
                .await
                .ok()
        }
        .await;
        if let Some((child, progress)) = started {
            runtime.child = Some(child);
            runtime.progress = Some(progress);
            state.admitted.store(TOR, Ordering::Release);
            if window
                .navigate(format!("{ORIGIN}/?{TOR_QUERY}").parse().unwrap())
                .is_ok()
            {
                return Ok(());
            }
            state.admitted.store(0, Ordering::Release);
            runtime.child.take();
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
            leave_wallet
        ])
        .setup(|app| {
            let directory = app.path().app_config_dir()?;
            fs::create_dir_all(&directory)?;
            let descriptor: serde_json::Value =
                serde_json::from_str(include_str!("../../.local/native-web/service.json"))?;
            let direct_available = descriptor["relays"]
                .as_array()
                .is_some_and(|routes| !routes.is_empty());
            let saved = match fs::read_to_string(directory.join("connection")) {
                Ok(value) => match value.trim() {
                    "direct" if direct_available => DIRECT,
                    "direct" => 0,
                    "tor" => TOR,
                    _ => return Err(io::Error::other("Invalid saved connection").into()),
                },
                Err(err) if err.kind() == io::ErrorKind::NotFound => 0,
                Err(err) => return Err(err.into()),
            };
            let initial = if saved == DIRECT { DIRECT } else { 0 };
            app.manage(Connection {
                directory,
                direct_available,
                admitted: AtomicU8::new(initial),
                closed: std::sync::atomic::AtomicBool::new(false),
                runtime: Mutex::new(Runtime {
                    saved,
                    tried: initial,
                    child: None,
                    progress: None,
                }),
            });
            let startup = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if open_window(&startup, saved, initial).await.is_err() {
                    startup.exit(1);
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to start the Arket Android preview");
}
