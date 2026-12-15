use super::workspace;
use std::{sync::OnceLock, time::Duration};
use tauri::{AppHandle, WebviewWindow};
use windows::{
    core::HSTRING,
    ApplicationModel::DataTransfer::{Clipboard, ClipboardContentOptions, DataPackage},
    Networking::Connectivity::{NetworkInformation, NetworkStatusChangedEventHandler},
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::{
            DataExchange::GetClipboardSequenceNumber,
            RemoteDesktop::{
                WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
                NOTIFY_FOR_THIS_SESSION,
            },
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
        | (WM_POWERBROADCAST, PBT_APMSUSPEND) => dispatch("lock"),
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
