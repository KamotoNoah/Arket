use super::workspace;
use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2_app_kit::{
    NSPasteboard, NSPasteboardTypeString, NSWorkspace, NSWorkspaceDidWakeNotification,
    NSWorkspaceScreensDidSleepNotification, NSWorkspaceScreensDidWakeNotification,
    NSWorkspaceSessionDidBecomeActiveNotification, NSWorkspaceSessionDidResignActiveNotification,
    NSWorkspaceWillSleepNotification,
};
use objc2_foundation::{
    NSDistributedNotificationCenter, NSNotification, NSNotificationCenter, NSOperationQueue,
    NSString,
};
use std::{ffi::c_void, ptr::NonNull, time::Duration};
use tauri::AppHandle;

pub fn tray_available(_: &AppHandle) -> bool {
    true
}

fn observe(app: &AppHandle, center: &NSNotificationCenter, name: &NSString, event: &'static str) {
    let owner = app.clone();
    let handler = RcBlock::new(move |_: NonNull<NSNotification>| workspace::signal(&owner, event));
    // SAFETY: Cocoa copies the block and retains its observer for the life of
    // this process. It receives notifications on the main queue only.
    unsafe {
        let _ = center.addObserverForName_object_queue_usingBlock(
            Some(name),
            None,
            Some(&NSOperationQueue::mainQueue()),
            &handler,
        );
    }
}

pub fn init(app: &AppHandle) {
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    // SAFETY: AppKit exports immutable notification names.
    unsafe {
        for name in [
            NSWorkspaceWillSleepNotification,
            NSWorkspaceScreensDidSleepNotification,
            NSWorkspaceSessionDidResignActiveNotification,
        ] {
            observe(app, &center, name, "system-lock");
        }
        for name in [
            NSWorkspaceDidWakeNotification,
            NSWorkspaceScreensDidWakeNotification,
            NSWorkspaceSessionDidBecomeActiveNotification,
        ] {
            observe(app, &center, name, "wake");
        }
    }
    let distributed = NSDistributedNotificationCenter::defaultCenter();
    observe(
        app,
        &distributed,
        &NSString::from_str("com.apple.screenIsLocked"),
        "system-lock",
    );
    observe(
        app,
        &distributed,
        &NSString::from_str("com.apple.screenIsUnlocked"),
        "wake",
    );
    watch_network(app);
}

// Network.framework delivers path changes even when online stays true.
// No reachability probe or DNS query goes outside the configured route.
#[link(name = "Network", kind = "framework")]
unsafe extern "C" {
    fn nw_path_monitor_create() -> *mut c_void;
    fn nw_path_monitor_set_queue(monitor: *mut c_void, queue: *const c_void);
    fn nw_path_monitor_set_update_handler(monitor: *mut c_void, handler: *const c_void);
    fn nw_path_monitor_start(monitor: *mut c_void);
}

fn watch_network(app: &AppHandle) {
    let owner = app.clone();
    let handler = RcBlock::new(move |_: *mut c_void| workspace::signal(&owner, "network"));
    // SAFETY: Network.framework owns a copy of the block and never lends
    // its path beyond the callback. This single monitor is process-lived.
    unsafe {
        let monitor = nw_path_monitor_create();
        if !monitor.is_null() {
            nw_path_monitor_set_queue(
                monitor,
                (DispatchQueue::main() as *const DispatchQueue).cast(),
            );
            nw_path_monitor_set_update_handler(monitor, RcBlock::as_ptr(&handler).cast());
            nw_path_monitor_start(monitor);
        }
    }
}

pub fn copy_private(text: String) -> bool {
    let board = NSPasteboard::generalPasteboard();
    board.clearContents();
    let _ = board.setString_forType(
        &NSString::from_str(""),
        &NSString::from_str("org.nspasteboard.ConcealedType"),
    );
    // SAFETY: NSPasteboardTypeString is a constant AppKit type identifier.
    if !board.setString_forType(&NSString::from_str(&text), unsafe {
        NSPasteboardTypeString
    }) {
        return false;
    }
    let token = board.changeCount();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(60)).await;
        DispatchQueue::main().exec_async(move || {
            let board = NSPasteboard::generalPasteboard();
            if board.changeCount() == token {
                board.clearContents();
            }
        });
    });
    true
}
