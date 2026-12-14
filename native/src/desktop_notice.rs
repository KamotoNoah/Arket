use tauri::{AppHandle, Manager, WebviewWindow};

#[cfg(target_os = "linux")]
#[path = "desktop_notice/linux.rs"]
mod linux;

const UNAVAILABLE: &str = "Trade notifications are unavailable.";
#[cfg(any(windows, target_os = "macos"))]
const ID: &str = "trade-updates";
type Content = (&'static str, &'static str);

// A tap opens the current inbox. No trade or wallet identifier leaves the app.
fn open_updates(app: &AppHandle) {
    if let Some(wallet) = app.get_webview_window("main") {
        let _ = wallet.show();
        let _ = wallet.unminimize();
        let _ = wallet.set_focus();
        let _ = wallet.eval("window.dispatchEvent(new Event('arket-open-updates'))");
    }
}

#[tauri::command]
pub(super) async fn trade_notification(
    window: WebviewWindow,
    kind: String,
    portrait: Option<String>,
) -> Result<(), &'static str> {
    if window.label() != "main" {
        return Err("Open the wallet first.");
    }
    if kind == "prepare" {
        #[cfg(target_os = "macos")]
        if !mac_usernotifications::request_auth()
            .await
            .map_err(|_| UNAVAILABLE)?
        {
            return Err(UNAVAILABLE);
        }
        return Ok(());
    }
    let content = match kind.as_str() {
        "clear" => None,
        _ => Some(crate::trade_notice::content(&kind).ok_or("Unknown trade update.")?),
    };
    let app = window.app_handle().clone();
    // Only the Linux service accepts in-memory portraits. Leave no files on disk.
    #[cfg(not(target_os = "linux"))]
    drop(portrait);
    #[cfg(target_os = "linux")]
    return tauri::async_runtime::spawn_blocking(move || linux::update(app, content, portrait))
        .await
        .map_err(|_| UNAVAILABLE)?;
    #[cfg(windows)]
    return windows_update(app, content).map_err(|_| UNAVAILABLE);
    #[cfg(target_os = "macos")]
    return mac_update(app, content).await.map_err(|_| UNAVAILABLE);
}

#[cfg(windows)]
fn windows_update(app: AppHandle, content: Option<Content>) -> windows::core::Result<()> {
    use windows::{
        core::HSTRING,
        Foundation::TypedEventHandler,
        UI::Notifications::{
            NotificationMirroring, ToastNotification, ToastNotificationManager as Toast,
            ToastTemplateType,
        },
    };

    // The installer registers the app identifier and icon for this edition.
    let app_id = HSTRING::from(app.config().identifier.as_str());
    let id = HSTRING::from(ID);
    let Some((title, body)) = content else {
        return Toast::History()?.RemoveGroupedTagWithId(&id, &id, &app_id);
    };
    let xml = Toast::GetTemplateContent(ToastTemplateType::ToastText02)?;
    let lines = xml.GetElementsByTagName(&HSTRING::from("text"))?;
    lines.Item(0)?.SetInnerText(&HSTRING::from(title))?;
    lines.Item(1)?.SetInnerText(&HSTRING::from(body))?;
    let toast = ToastNotification::CreateToastNotification(&xml)?;
    toast.SetNotificationMirroring(NotificationMirroring::Disabled)?;
    toast.SetTag(&id)?;
    toast.SetGroup(&id)?;
    toast.Activated(&TypedEventHandler::new(move |_, _| {
        open_updates(&app);
        Ok(())
    }))?;
    Toast::CreateToastNotifierWithId(&app_id)?.Show(&toast)
}

#[cfg(target_os = "macos")]
async fn mac_update(
    app: AppHandle,
    content: Option<Content>,
) -> Result<(), mac_usernotifications::Error> {
    use mac_usernotifications::{check_bundle, close_delivered, Notification};
    use std::time::Duration;

    let Some((title, body)) = content else {
        check_bundle()?;
        close_delivered(ID).await;
        return Ok(());
    };
    let notice = Notification::new()
        .id(ID)
        .title(title)
        .message(body)
        .default_sound()
        .timeout(Duration::from_secs(3600))
        .send()
        .await?;
    tauri::async_runtime::spawn(async move {
        if notice
            .response()
            .await
            .is_ok_and(|response| response.is_default_action())
        {
            open_updates(&app);
        }
    });
    Ok(())
}
