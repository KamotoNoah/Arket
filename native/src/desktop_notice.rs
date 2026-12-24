use super::workspace;
use crate::trade_notice::{self, Reminder};
use serde_json::{json, Value};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};

#[cfg(target_os = "linux")]
#[path = "desktop_notice/linux.rs"]
mod linux;

const UNAVAILABLE: &str = "Trade notifications are unavailable.";
#[cfg(any(windows, target_os = "macos"))]
const ID: &str = "trade-updates";
type Content = (&'static str, &'static str);

// A browser handoff is only an opaque hint. The unlocked wallet matches it
// against its own trades. Never interpolate the URL into a webview event.
pub(super) fn trade_link(raw: &str) -> Option<&str> {
    raw.strip_prefix("arket-trade://open/").filter(|tag| {
        tag.len() == 64
            && tag
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    })
}

#[derive(Default)]
pub(super) struct Activation(Mutex<Option<(Instant, String)>>);

impl Activation {
    pub(super) fn save(&self, tag: &str, now: Instant) {
        *self.0.lock().unwrap() = Some((now, tag.to_owned()));
    }

    fn take(&self, now: Instant) -> Option<String> {
        let (saved, tag) = self.0.lock().unwrap().take()?;
        (now.duration_since(saved) < Duration::from_secs(600)).then_some(tag)
    }

    fn clear(&self) {
        self.0.lock().unwrap().take();
    }
}

// Only a live update can refer to the wallet's last live room. A system
// timer can fire after a different message, or even a different session.
#[derive(Clone, Copy)]
enum Target {
    Live,
    #[cfg(not(windows))]
    Inbox,
}

impl Target {
    fn open(self, app: &AppHandle) {
        workspace::focus(app);
        workspace::signal(
            app,
            match self {
                Self::Live => "open-updates",
                #[cfg(not(windows))]
                Self::Inbox => "open-inbox",
            },
        );
    }
}

#[tauri::command]
pub(super) async fn trade_notification(
    window: WebviewWindow,
    kind: String,
    portrait: Option<String>,
) -> Result<Value, &'static str> {
    workspace::wallet_only(&window)?;
    if kind == "activation" {
        return Ok(match window.state::<Activation>().take(Instant::now()) {
            Some(tag) => json!({"tag": tag}),
            None => json!({}),
        });
    }
    if kind == "prepare" {
        #[cfg(target_os = "macos")]
        if !mac_usernotifications::request_auth()
            .await
            .map_err(|_| UNAVAILABLE)?
        {
            return Err(UNAVAILABLE);
        }
        return Ok(Value::Null);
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
    tauri::async_runtime::spawn_blocking(move || linux::update(app, content, portrait))
        .await
        .map_err(|_| UNAVAILABLE)??;
    #[cfg(windows)]
    windows_update(app, content).map_err(|_| UNAVAILABLE)?;
    #[cfg(target_os = "macos")]
    mac_update(app, content).await.map_err(|_| UNAVAILABLE)?;
    Ok(Value::Null)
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
        return Toast::History()?.RemoveGroupWithId(&id, &app_id);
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
        Target::Live.open(&app);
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

    let Some((title, body)) = content else {
        check_bundle()?;
        close_delivered(ID).await;
        for id in mac_usernotifications::get_delivered_notification_ids().await {
            if id.starts_with(REMINDER_PREFIX) {
                close_delivered(&id).await;
            }
        }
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
            Target::Live.open(&app);
        }
    });
    Ok(())
}

// Replace a whole plan at a time. The account, access keys and the trade
// that produced a deadline stay in the wallet. Logout removes the OS plan.
#[derive(Default)]
pub(super) struct Schedule {
    tasks: tokio::sync::Mutex<Vec<tauri::async_runtime::JoinHandle<()>>>,
    #[cfg(target_os = "linux")]
    pub(super) resumed: tokio::sync::Notify,
}

#[tauri::command]
pub(super) async fn sync_reminders(
    window: WebviewWindow,
    events: Vec<Reminder>,
) -> Result<(), &'static str> {
    workspace::wallet_only(&window)?;
    trade_notice::validate(&events)?;
    replace(window.app_handle(), events).await
}

pub(super) async fn reset(app: &AppHandle) {
    app.state::<Activation>().clear();
    let _ = replace(app, Vec::new()).await;
    #[cfg(target_os = "linux")]
    {
        let owner = app.clone();
        let _ =
            tauri::async_runtime::spawn_blocking(move || linux::update(owner, None, None)).await;
    }
    #[cfg(windows)]
    let _ = windows_update(app.clone(), None);
    #[cfg(target_os = "macos")]
    let _ = mac_update(app.clone(), None).await;
}

async fn replace(app: &AppHandle, mut events: Vec<Reminder>) -> Result<(), &'static str> {
    let schedule = app.state::<Schedule>();
    let mut tasks = schedule.tasks.lock().await;
    for task in tasks.drain(..) {
        task.abort();
    }
    let now = trade_notice::now();
    // A deadline already in notification history is valid only while its
    // opaque reference is still in the wallet's current, unexpired plan.
    events.retain(|event| event.until > now);
    events.sort_by_key(|event| event.at);
    #[cfg(target_os = "linux")]
    if let Some(at) = tauri::async_runtime::spawn_blocking(move || linux::replace(events))
        .await
        .map_err(|_| UNAVAILABLE)??
    {
        tasks.push(tauri::async_runtime::spawn(linux_reminders(
            app.clone(),
            at,
        )));
    }
    #[cfg(windows)]
    windows_reminders(app, &events).map_err(|_| UNAVAILABLE)?;
    #[cfg(target_os = "macos")]
    mac_reminders(app, &events, &mut tasks)
        .await
        .map_err(|_| UNAVAILABLE)?;
    Ok(())
}

// Freedesktop notifications have no persistent scheduling facility. Keep
// one timer for the next deadline, including while the window is in the tray.
#[cfg(target_os = "linux")]
async fn linux_reminders(app: AppHandle, mut at: u64) {
    let schedule = app.state::<Schedule>();
    loop {
        let now = trade_notice::now();
        if at > now {
            let _ =
                tokio::time::timeout(Duration::from_secs(at - now), schedule.resumed.notified())
                    .await;
            continue;
        }
        let visible = app
            .get_webview_window("main")
            .is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false));
        let owner = app.clone();
        match tauri::async_runtime::spawn_blocking(move || linux::due(owner, visible)).await {
            Ok(Some(next)) => at = next,
            _ => return,
        }
    }
}

#[cfg(windows)]
fn windows_reminders(app: &AppHandle, events: &[Reminder]) -> windows::core::Result<()> {
    use windows::{
        core::{Interface, HSTRING},
        Foundation::{DateTime, IReference, PropertyValue},
        UI::Notifications::{
            NotificationMirroring, ScheduledToastNotification, ToastNotificationManager as Toast,
            ToastTemplateType,
        },
    };
    let group = HSTRING::from(ID);
    let app_id = HSTRING::from(app.config().identifier.as_str());
    let notifier = Toast::CreateToastNotifierWithId(&app_id)?;
    let pending = notifier.GetScheduledToastNotifications()?;
    for index in 0..pending.Size()? {
        let item = pending.GetAt(index)?;
        if item.Group()? == group {
            notifier.RemoveFromSchedule(&item)?;
        }
    }
    // Windows limits tags to 16 characters. Use the random part of the
    // reminder tag so changing queue order cannot retarget an old toast.
    let tag = |event: &Reminder| HSTRING::from(&event.tag[..16]);
    if let Ok(history) = Toast::History() {
        if let Ok(items) = history.GetHistoryWithId(&app_id) {
            for item in items {
                let (Ok(item_group), Ok(key)) = (item.Group(), item.Tag()) else {
                    continue;
                };
                if item_group == group && key != group && !events.iter().any(|e| tag(e) == key) {
                    let _ = history.RemoveGroupedTagWithId(&key, &group, &app_id);
                }
            }
        }
    }
    // WinRT timestamps count 100 ns intervals since January 1601.
    let instant = |seconds: u64| DateTime {
        UniversalTime: (seconds as i64 + 11_644_473_600) * 10_000_000,
    };
    for event in events.iter().filter(|event| event.at > trade_notice::now()) {
        let Some((title, body)) = trade_notice::content(&event.kind) else {
            continue;
        };
        let xml = Toast::GetTemplateContent(ToastTemplateType::ToastText02)?;
        let lines = xml.GetElementsByTagName(&HSTRING::from("text"))?;
        lines.Item(0)?.SetInnerText(&HSTRING::from(title))?;
        lines.Item(1)?.SetInnerText(&HSTRING::from(body))?;
        let notice =
            ScheduledToastNotification::CreateScheduledToastNotification(&xml, instant(event.at))?;
        notice.SetGroup(&group)?;
        notice.SetTag(&tag(event))?;
        notice.SetNotificationMirroring(NotificationMirroring::Disabled)?;
        let expiry: IReference<DateTime> =
            PropertyValue::CreateDateTime(instant(event.until))?.cast()?;
        notice.SetExpirationTime(&expiry)?;
        notifier.AddToSchedule(&notice)?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
const REMINDER_PREFIX: &str = "arket-deadline-";

#[cfg(target_os = "macos")]
async fn mac_reminders(
    app: &AppHandle,
    events: &[Reminder],
    tasks: &mut Vec<tauri::async_runtime::JoinHandle<()>>,
) -> Result<(), mac_usernotifications::Error> {
    use mac_usernotifications::{
        cancel_pending, check_bundle, close_delivered, get_delivered_notification_ids,
        get_pending_notification_ids, Notification,
    };
    check_bundle()?;
    for id in get_delivered_notification_ids().await {
        if id
            .strip_prefix(REMINDER_PREFIX)
            .is_some_and(|tag| !events.iter().any(|e| e.tag == tag))
        {
            close_delivered(&id).await;
        }
    }
    for id in get_pending_notification_ids().await {
        if id.starts_with(REMINDER_PREFIX) {
            cancel_pending(&id).await
        }
    }
    for event in events {
        let Some((title, body)) = trade_notice::content(&event.kind) else {
            continue;
        };
        let now = trade_notice::now();
        if event.at <= now {
            continue;
        }
        let id = format!("{REMINDER_PREFIX}{}", event.tag);
        let notice = Notification::new()
            .id(&id)
            .title(title)
            .message(body)
            .default_sound()
            .schedule_in(Duration::from_secs(event.at - now))
            .timeout(Duration::from_secs(event.until - now))
            .send()
            .await?;
        let owner = app.clone();
        tasks.push(tauri::async_runtime::spawn(async move {
            if notice
                .response()
                .await
                .is_ok_and(|response| response.is_default_action())
            {
                Target::Inbox.open(&owner);
            }
        }));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trade_link_accepts_only_the_exact_opaque_tag() {
        let tag = "0123456789abcdef".repeat(4);
        let raw = format!("arket-trade://open/{tag}");
        assert_eq!(trade_link(&raw), Some(tag.as_str()));
        for invalid in [
            raw.to_uppercase(),
            format!("arket-trade://open/{}", tag.to_uppercase()),
            format!("arket-trade://open/{}", "g".repeat(64)),
            format!("arket-trade://open:80/{tag}"),
            format!("arket-trade://open/../{tag}"),
            format!("ark://open/{tag}"),
            format!("https://open/{tag}"),
            format!(" {raw}"),
            format!("{raw}\n"),
            format!("{raw}/"),
            format!("{raw}?pay=1"),
            format!("{raw}#x"),
            format!("{raw}0"),
            raw[..raw.len() - 1].to_owned(),
            raw.replace('a', "%61"),
        ] {
            assert_eq!(trade_link(&invalid), None);
        }
    }

    #[test]
    fn only_the_latest_trade_tap_can_be_consumed_once_before_expiry_or_logout() {
        let entry = Activation::default();
        let now = Instant::now();
        let tag = "a".repeat(64);
        entry.save(&"b".repeat(64), now);
        entry.save(&tag, now);
        assert_eq!(
            entry.take(now + Duration::from_secs(599)),
            Some(tag.clone())
        );
        assert_eq!(entry.take(now + Duration::from_secs(599)), None);
        entry.save(&tag, now);
        assert_eq!(entry.take(now + Duration::from_secs(600)), None);
        entry.save(&tag, now);
        entry.clear();
        assert_eq!(entry.take(now), None);
    }
}
