use super::workspace;
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager, WebviewWindow};
use windows::{
    core::HSTRING,
    ApplicationModel::DataTransfer::{Clipboard, ClipboardContentOptions, DataPackage},
    Networking::Connectivity::{NetworkInformation, NetworkStatusChangedEventHandler},
    Win32::{
        Foundation::{HANDLE, HWND, LPARAM, LRESULT, WAIT_OBJECT_0, WPARAM},
        System::{
            DataExchange::GetClipboardSequenceNumber,
            RemoteDesktop::{
                WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
                NOTIFY_FOR_THIS_SESSION,
            },
            Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
        },
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                PBT_APMRESUMEAUTOMATIC, PBT_APMSUSPEND, WM_NCDESTROY, WM_POWERBROADCAST,
                WM_WTSSESSION_CHANGE, WTS_CONSOLE_DISCONNECT, WTS_REMOTE_DISCONNECT,
                WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
            },
        },
    },
};

// One process per installation. Never put an application pointer in
// messages, which other processes can send to the window too.
static OWNER: OnceLock<AppHandle> = OnceLock::new();

pub fn tray_available(_: &AppHandle) -> bool {
    true
}

pub fn init(app: &AppHandle) {
    let _ = OWNER.set(app.clone());
    let owner = app.clone();
    let _ = NetworkInformation::NetworkStatusChanged(&NetworkStatusChangedEventHandler::new(
        move |_| {
            workspace::signal(&owner, "network");
            Ok(())
        },
    ));
}

// WebView2 binds proxy options to the browser process sharing this profile.
// Keep the installation lock until that process releases the profile.
pub fn restart(window: &WebviewWindow) -> Result<(), &'static str> {
    let app = window.app_handle().clone();
    window
        .with_webview(move |view| {
            // Several commands may already be queued when the controller closes.
            static CLOSING: AtomicBool = AtomicBool::new(false);
            if CLOSING.swap(true, Ordering::Relaxed) {
                return;
            }
            let browser = match close_browser(view) {
                Ok(browser) => browser,
                Err(error) => {
                    eprintln!("Could not close WebView2 before restart: {error}");
                    app.exit(1);
                    return;
                }
            };
            // The UI thread must keep pumping messages while WebView2 shuts down.
            tauri::async_runtime::spawn_blocking(move || {
                // SAFETY: the owned process handle stays live throughout the wait.
                let result =
                    unsafe { WaitForSingleObject(HANDLE(browser.as_raw_handle()), 15_000) };
                if result == WAIT_OBJECT_0 {
                    app.request_restart();
                } else {
                    // Never reuse a browser that might still have the previous route.
                    eprintln!("WebView2 did not exit before restart: {result:?}");
                    app.exit(1);
                }
            });
        })
        .map_err(|_| "Could not restart the wallet.")
}

fn close_browser(view: tauri::webview::PlatformWebview) -> windows::core::Result<OwnedHandle> {
    let controller = view.controller();
    let mut pid = 0;
    // SAFETY: with_webview runs on the controller's UI thread. Acquire a
    // wait-only handle before closing the sole WebView to avoid PID reuse.
    unsafe {
        controller.CoreWebView2()?.BrowserProcessId(&mut pid)?;
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, false, pid)?;
        let browser = OwnedHandle::from_raw_handle(handle.0);
        controller.Close()?;
        Ok(browser)
    }
}

pub fn watch(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else { return };
    // SAFETY: the Tauri window was just created on this UI thread. The
    // callback and identifier live through WM_NCDESTROY and take no pointers.
    unsafe {
        if SetWindowSubclass(hwnd, Some(session), 1, 0).as_bool() {
            let _ = WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION);
        }
    }
}

unsafe extern "system" fn session(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    match (msg, wp.0 as u32) {
        (
            WM_WTSSESSION_CHANGE,
            WTS_SESSION_LOCK | WTS_CONSOLE_DISCONNECT | WTS_REMOTE_DISCONNECT,
        )
        | (WM_POWERBROADCAST, PBT_APMSUSPEND) => dispatch("system-lock"),
        (WM_WTSSESSION_CHANGE, WTS_SESSION_UNLOCK)
        | (WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC) => dispatch("wake"),
        (WM_NCDESTROY, _) => {
            let _ = WTSUnRegisterSessionNotification(hwnd);
            let _ = RemoveWindowSubclass(hwnd, Some(session), id);
        }
        _ => {}
    }
    DefSubclassProc(hwnd, msg, wp, lp)
}

fn dispatch(event: &'static str) {
    if let Some(app) = OWNER.get() {
        workspace::signal(app, event);
    }
}

pub fn copy_private(text: String) -> bool {
    write(&text).unwrap_or(false)
}

fn write(text: &str) -> windows::core::Result<bool> {
    let data = DataPackage::new()?;
    data.SetText(&HSTRING::from(text))?;
    let options = ClipboardContentOptions::new()?;
    options.SetIsRoamable(false)?;
    options.SetIsAllowedInHistory(false)?;
    if !Clipboard::SetContentWithOptions(&data, &options)? {
        return Ok(false);
    }
    // SAFETY: this function reads a scalar OS sequence number and does
    // not dereference clipboard data supplied by another application.
    let token = unsafe { GetClipboardSequenceNumber() };
    if token != 0 {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(60)).await;
            if let Some(owner) = OWNER.get() {
                let _ = owner.run_on_main_thread(move || {
                    if unsafe { GetClipboardSequenceNumber() } == token {
                        let _ = Clipboard::Clear();
                    }
                });
            }
        });
    }
    Ok(true)
}
