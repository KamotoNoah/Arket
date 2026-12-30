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
    raw.strip_prefix("arket-trade://open/")
        .filter(|tag| valid_tag(tag))
}

fn valid_tag(tag: &str) -> bool {
    tag.len() == 64
        && tag
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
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

// Bind the tap to the notification that actually reached the desktop.
// A failed replacement must leave the previous target intact.
#[derive(Debug, PartialEq)]
enum Target {
    Trade(String),
    Inbox,
}

impl Target {
    fn live(kind: &str, tag: Option<String>) -> Self {
        match tag {
            Some(tag) if kind != "multiple" && valid_tag(&tag) => Self::Trade(tag),
            _ => Self::Inbox,
        }
    }

    fn activate(&self, activation: &Activation, now: Instant) -> &'static str {
        match self {
            Self::Trade(tag) => {
                activation.save(tag, now);
                "notice-tap"
            }
            Self::Inbox => {
                activation.clear();
                "open-inbox"
            }
        }
    }

    fn open(&self, app: &AppHandle) {
        workspace::focus(app);
        workspace::signal(
            app,
            self.activate(&app.state::<Activation>(), Instant::now()),
        );
    }
}

type Notice = (Content, Target);

#[tauri::command]
pub(super) async fn trade_notification(
    window: WebviewWindow,
    kind: String,
    portrait: Option<String>,
    tag: Option<String>,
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
    let notice = match kind.as_str() {
        "clear" => None,
        "discreet" => {
            // Remove previously scheduled details before the wallet sends
            // its redacted plan. A pending tap still belongs to the user.
            replace(window.app_handle(), Vec::new()).await?;
            None
        }
        _ => Some((
            trade_notice::content(&kind).ok_or("Unknown trade update.")?,
            Target::live(&kind, tag),
        )),
    };
    let app = window.app_handle().clone();
    // Only the Linux service accepts in-memory portraits. Leave no files on disk.
    #[cfg(not(target_os = "linux"))]
    drop(portrait);
    #[cfg(target_os = "linux")]
    let portrait = portrait.filter(|_| !matches!(kind.as_str(), "private" | "multiple"));
    #[cfg(target_os = "linux")]
    tauri::async_runtime::spawn_blocking(move || linux::update(app, notice, portrait))
        .await
        .map_err(|_| UNAVAILABLE)??;
    #[cfg(windows)]
    windows_update(app, notice).map_err(|_| UNAVAILABLE)?;
    #[cfg(target_os = "macos")]
    mac_update(app, notice).await.map_err(|_| UNAVAILABLE)?;
    Ok(Value::Null)
}

#[cfg(windows)]
fn windows_update(app: AppHandle, notice: Option<Notice>) -> windows::core::Result<()> {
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
    let Some(((title, body), target)) = notice else {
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
        target.open(&app);
        Ok(())
    }))?;
    Toast::CreateToastNotifierWithId(&app_id)?.Show(&toast)
}

#[cfg(target_os = "macos")]
async fn mac_update(
    app: AppHandle,
    notice: Option<Notice>,
) -> Result<(), mac_usernotifications::Error> {
    use mac_usernotifications::{check_bundle, close_delivered, Notification};

    // mac-usernotifications registers the response listener by ID *before*
    // posting. Alternate two slots so a rejected post cannot steal a tap.
    const NEXT: &str = "trade-updates-next";
    let schedule = app.state::<Schedule>();
    let mut live = schedule.live.lock().await;
    let Some(((title, body), target)) = notice else {
        check_bundle()?;
        // Focusing the window may clear history before the click arrives.
        // Keep the listener through that handoff, until replacement or expiry.
        for id in mac_usernotifications::get_delivered_notification_ids().await {
            if id == ID || id == NEXT || id.starts_with(REMINDER_PREFIX) {
                close_delivered(&id).await;
            }
        }
        return Ok(());
    };
    let id = if live.as_ref().is_some_and(|(id, _)| *id == ID) {
        NEXT
    } else {
        ID
    };
    let notice = Notification::new()
        .id(id)
        .title(title)
        .message(body)
        .default_sound()
        .timeout(Duration::from_secs(3600))
        .send()
        .await?;
    if let Some((previous, task)) = live.take() {
        task.abort();
        close_delivered(previous).await;
    }
    let owner = app.clone();
    let listener = tauri::async_runtime::spawn(async move {
        if notice
            .response()
            .await
            .is_ok_and(|response| response.is_default_action())
        {
            target.open(&owner);
        }
    });
    *live = Some((id, listener));
    Ok(())
}

#[cfg(not(windows))]
type Listener = tauri::async_runtime::JoinHandle<()>;

// Replace a whole plan at a time. The account, access keys and the trade
// that produced a deadline stay in the wallet. Logout removes the OS plan.
#[derive(Default)]
pub(super) struct Schedule {
    #[cfg(target_os = "linux")]
    timer: tokio::sync::Mutex<Option<Listener>>,
    #[cfg(target_os = "linux")]
    pub(super) resumed: tokio::sync::Notify,
    #[cfg(windows)]
    reminders: tokio::sync::Mutex<Vec<Reminder>>,
    #[cfg(target_os = "macos")]
    live: tokio::sync::Mutex<Option<(&'static str, Listener)>>,
    #[cfg(target_os = "macos")]
    reminders: tokio::sync::Mutex<Vec<(Reminder, Listener)>>,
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
    {
        let _ = mac_update(app.clone(), None).await;
        if let Some((_, task)) = app.state::<Schedule>().live.lock().await.take() {
            task.abort();
        }
    }
    app.state::<Activation>().clear();
}

async fn replace(app: &AppHandle, mut events: Vec<Reminder>) -> Result<(), &'static str> {
    let schedule = app.state::<Schedule>();
    #[cfg(target_os = "linux")]
    let mut timer = schedule.timer.lock().await;
    #[cfg(windows)]
    let mut previous = schedule.reminders.lock().await;
    #[cfg(target_os = "macos")]
    let mut tasks = schedule.reminders.lock().await;
    let now = trade_notice::now();
    // A deadline already in notification history is valid only while its
    // opaque reference is still in the wallet's current, unexpired plan.
    events.retain(|event| event.until > now);
    events.sort_by_key(|event| event.at);
    #[cfg(target_os = "linux")]
    {
        let next = tauri::async_runtime::spawn_blocking(move || linux::replace(events))
            .await
            .map_err(|_| UNAVAILABLE)??;
        if let Some(task) = timer.take() {
            task.abort();
        }
        *timer = next.map(|at| tauri::async_runtime::spawn(linux_reminders(app.clone(), at)));
    }
    // A rejected plan enables the wallet's live fallback for *all* entries.
    // Withdraw partial schedules so those timers cannot fire a second time.
    #[cfg(windows)]
    {
        if windows_reminders(app, &events, &previous).is_err() {
            previous.clear();
            if !events.is_empty() {
                let _ = windows_reminders(app, &[], &[]);
            }
            return Err(UNAVAILABLE);
        }
        *previous = events;
    }
    #[cfg(target_os = "macos")]
    if mac_reminders(app, &events, &mut tasks).await.is_err() {
        for (event, listener) in tasks.extract_if(.., |(event, _)| event.at > now) {
            listener.abort();
            mac_usernotifications::cancel_pending(&format!("{REMINDER_PREFIX}{}", event.tag)).await;
        }
        return Err(UNAVAILABLE);
    }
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
        }
        // A focused unlock screen has no inbox to show a due warning.
        let visible = app
            .state::<workspace::Workspace>()
            .unlocked
            .load(std::sync::atomic::Ordering::Relaxed)
            && app.get_webview_window("main").is_some_and(|w| {
                w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false)
            });
        let owner = app.clone();
        match tauri::async_runtime::spawn_blocking(move || linux::due(owner, visible)).await {
            Ok(Some(next)) => at = next,
            _ => return,
        }
    }
}

#[cfg(windows)]
fn windows_reminders(
    app: &AppHandle,
    events: &[Reminder],
    previous: &[Reminder],
) -> windows::core::Result<()> {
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
    // Windows limits tags to 16 characters. Use the random part of the
    // reminder tag so changing queue order cannot retarget an old toast.
    let tag = |event: &Reminder| HSTRING::from(&event.tag[..16]);
    let mut queue: Vec<_> = events.iter().collect();
    let pending = notifier.GetScheduledToastNotifications()?;
    for index in 0..pending.Size()? {
        let item = pending.GetAt(index)?;
        if item.Group()? == group {
            // Leave unchanged timers armed even if they just became due.
            let key = item.Tag()?;
            if let Some(index) = queue
                .iter()
                .position(|event| tag(event) == key && previous.contains(event))
            {
                queue.remove(index);
            } else {
                notifier.RemoveFromSchedule(&item)?;
            }
        }
    }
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
    for event in queue
        .into_iter()
        .filter(|event| event.at > trade_notice::now())
    {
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
    tasks: &mut Vec<(Reminder, Listener)>,
) -> Result<(), mac_usernotifications::Error> {
    use mac_usernotifications::{
        cancel_pending, check_bundle, close_delivered, get_delivered_notification_ids,
        get_pending_notification_ids, Notification,
    };
    check_bundle()?;
    // The OS may have delivered a reminder just as the plan changed.
    // Preserve its listener until the deadline is withdrawn or expires.
    tasks.retain(|(event, listener)| {
        if events.contains(event) {
            return true;
        }
        listener.abort();
        false
    });
    let stale = |id: &str| {
        id.strip_prefix(REMINDER_PREFIX)
            .is_some_and(|tag| !tasks.iter().any(|(event, _)| event.tag == tag))
    };
    for id in get_delivered_notification_ids().await {
        if stale(&id) {
            close_delivered(&id).await;
        }
    }
    for id in get_pending_notification_ids().await {
        if stale(&id) {
            cancel_pending(&id).await
        }
    }
    for event in events {
        let Some((title, body)) = trade_notice::content(&event.kind) else {
            continue;
        };
        let now = trade_notice::now();
        if event.at <= now || tasks.iter().any(|(current, _)| current == event) {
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
        let listener = tauri::async_runtime::spawn(async move {
            if notice
                .response()
                .await
                .is_ok_and(|response| response.is_default_action())
            {
                Target::Inbox.open(&owner);
            }
        });
        tasks.push((event.clone(), listener));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tap_uses_its_own_notice_even_if_a_newer_one_was_prepared() {
        let entry = Activation::default();
        let now = Instant::now();
        let first = "a".repeat(64);
        let next = "b".repeat(64);
        let shown = Target::live("accepted", Some(first.clone()));
        let replacement = Target::live("private", Some(next.clone()));
        assert_eq!(entry.take(now), None);
        assert_eq!(shown.activate(&entry, now), "notice-tap");
        assert_eq!(entry.take(now), Some(first));
        assert_eq!(entry.take(now), None);
        assert_eq!(replacement.activate(&entry, now), "notice-tap");
        assert_eq!(entry.take(now), Some(next));
    }

    #[test]
    fn group_locked_and_invalid_taps_open_only_the_inbox() {
        let entry = Activation::default();
        let now = Instant::now();
        for target in [
            Target::live("multiple", Some("b".repeat(64))),
            Target::live("private", None),
            Target::live("reported", Some("trade-id".into())),
            Target::live("message", Some("A".repeat(64))),
        ] {
            entry.save(&"a".repeat(64), now);
            assert_eq!(target.activate(&entry, now), "open-inbox");
            assert_eq!(entry.take(now), None);
        }
    }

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
