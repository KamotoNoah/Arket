fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
    }
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "connection_choice",
            "set_connection",
            "device_vault",
            "share_payment_request",
            "open_telegram",
            "trade_haptic",
            "trade_notification",
            "sync_reminders",
            "take_payment_request",
            "copy_private",
            "protect_screen",
            "desktop_status",
            "tor_progress",
            "onion_relay",
            "leave_wallet",
        ]),
    ))
    .expect("failed to build Arket shell configuration");
}
