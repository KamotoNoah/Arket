use super::workspace;
use gio::{prelude::*, BusType, Cancellable, DBusProxy, DBusProxyFlags, DBusSignalFlags};
use gtk::{gdk, glib, Clipboard, TargetEntry, TargetFlags};
use std::{rc::Rc, time::Duration};
use tauri::{AppHandle, Manager};

struct TrayHost(DBusProxy);

fn host_present(proxy: &DBusProxy) -> bool {
    proxy.name_owner().is_some()
        && proxy
            .cached_property("IsStatusNotifierHostRegistered")
            .and_then(|value| value.get::<bool>())
            .unwrap_or(false)
}

pub fn tray_available(app: &AppHandle) -> bool {
    if let Some(host) = app.try_state::<TrayHost>() {
        return host_present(&host.0);
    }
    // The GTK tray backend loads this optional library lazily and panics
    // if it is absent. Such desktops must keep their normal close behavior.
    if ![c"libayatana-appindicator3.so.1", c"libappindicator3.so.1"]
        .iter()
        .any(|name| {
            // SAFETY: a constant, NUL-terminated library name. No symbols are
            // accessed via the handle. Balance only successful calls to dlopen.
            unsafe {
                let handle = libc::dlopen(name.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
                if handle.is_null() {
                    false
                } else {
                    libc::dlclose(handle);
                    true
                }
            }
        })
    {
        return false;
    }
    let service = "org.kde.StatusNotifierWatcher";
    let Ok(proxy) = DBusProxy::for_bus_sync(
        BusType::Session,
        DBusProxyFlags::DO_NOT_AUTO_START,
        None,
        service,
        "/StatusNotifierWatcher",
        service,
        Cancellable::NONE,
    ) else {
        return false;
    };
    let available = host_present(&proxy);
    let owner = app.clone();
    let restore = move || {
        if owner.tray_by_id("wallet-status").is_some() {
            workspace::disable(&owner);
            workspace::focus(&owner);
            workspace::signal(&owner, "tray-unavailable");
        }
    };
    let lost = restore.clone();
    proxy.connect_g_name_owner_notify(move |proxy| {
        if proxy.name_owner().is_none() {
            lost()
        }
    });
    proxy.connect_g_signal(move |_, _, event, _| {
        if event == "StatusNotifierHostUnregistered" {
            restore()
        }
    });
    app.manage(TrayHost(proxy));
    available
}

pub fn init(app: &AppHandle) {
    // The desktop screen saver handles session locking. logind also
    // covers explicit session-lock requests and suspend without a saver.
    for (bus, sender, interface, member) in [
        (
            BusType::Session,
            "org.freedesktop.ScreenSaver",
            "org.freedesktop.ScreenSaver",
            "ActiveChanged",
        ),
        (
            BusType::Session,
            "org.gnome.ScreenSaver",
            "org.gnome.ScreenSaver",
            "ActiveChanged",
        ),
        (
            BusType::System,
            "org.freedesktop.login1",
            "org.freedesktop.login1.Session",
            "Lock",
        ),
        (
            BusType::System,
            "org.freedesktop.login1",
            "org.freedesktop.login1.Manager",
            "PrepareForSleep",
        ),
    ] {
        let Ok(connection) = gio::bus_get_sync(bus, Cancellable::NONE) else {
            continue;
        };
        let owner = app.clone();
        connection.signal_subscribe(
            Some(sender),
            Some(interface),
            Some(member),
            None,
            None,
            DBusSignalFlags::NONE,
            move |_, _, _, _, _, args| {
                let lock = member == "Lock" || args.get::<(bool,)>().is_some_and(|v| v.0);
                if !lock {
                    owner
                        .state::<super::desktop_notice::Schedule>()
                        .resumed
                        .notify_one();
                }
                workspace::signal(&owner, if lock { "system-lock" } else { "wake" });
            },
        );
    }
    let owner = app.clone();
    gio::NetworkMonitor::default().connect_network_changed(move |_, online| {
        workspace::signal(&owner, if online { "network" } else { "offline" });
    });
}

pub fn copy_private(text: String) -> bool {
    let clipboard = Clipboard::get(&gdk::SELECTION_CLIPBOARD);
    // GTK drops this callback when another app (or this one) takes
    // ownership. A weak reference prevents clearing a subsequent copy.
    let secret = Rc::new(text);
    let token = Rc::downgrade(&secret);
    let targets = [
        "UTF8_STRING",
        "text/plain;charset=utf-8",
        "text/plain",
        "x-kde-passwordManagerHint",
    ]
    .map(|name| {
        TargetEntry::new(
            name,
            TargetFlags::empty(),
            u32::from(name.starts_with("x-kde")),
        )
    });
    if !clipboard.set_with_data(&targets, move |_, data, meta| {
        if meta == 1 {
            data.set(&data.target(), 8, b"secret");
        } else {
            data.set_text(&secret);
        }
    }) {
        return false;
    }
    glib::timeout_add_local_once(Duration::from_secs(60), move || {
        if token.upgrade().is_some() {
            clipboard.clear()
        }
    });
    true
}
