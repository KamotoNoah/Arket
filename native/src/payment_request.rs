use super::workspace::{signal, wallet_only};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::Read,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::sync::oneshot;

const LIMIT: u64 = 4 * 1024 * 1024;
const LIFE: Duration = Duration::from_secs(600);

// An external launch can only supply a candidate for the existing send form.
// The JS event carries no arguments. No paths or payment data enter a script.
#[derive(Default)]
pub struct Inbox(Mutex<Option<(Instant, oneshot::Receiver<Value>)>>);

impl Inbox {
    pub fn clear(&self) {
        self.0.lock().unwrap().take();
    }

    // Reserve before file I/O. A later link cannot overtake a slow drop and
    // clearing the receiver on logout also discards any late reader result.
    fn reserve(&self, now: Instant) -> Option<oneshot::Sender<Value>> {
        let mut pending = self.0.lock().unwrap();
        if pending
            .as_ref()
            .is_some_and(|(saved, _)| now.duration_since(*saved) < LIFE)
        {
            return None;
        }
        let (sender, receiver) = oneshot::channel();
        *pending = Some((now, receiver));
        Some(sender)
    }

    fn take(&self, now: Instant) -> Option<Value> {
        let mut pending = self.0.lock().unwrap();
        let (saved, receiver) = pending.as_mut()?;
        let result = if now.duration_since(*saved) < LIFE {
            match receiver.try_recv() {
                Ok(item) => Some(item),
                Err(oneshot::error::TryRecvError::Empty) => return None,
                Err(oneshot::error::TryRecvError::Closed) => None,
            }
        } else {
            None
        };
        *pending = None;
        result
    }
}

fn deliver(app: &AppHandle, sender: oneshot::Sender<Value>, item: Value) {
    if sender.send(item).is_ok() {
        signal(app, "request-ready");
    }
}

fn link(raw: &str) -> bool {
    raw.len() <= 12000
        && !raw.chars().any(char::is_control)
        && raw.split_once(':').is_some_and(|(scheme, body)| {
            !body.is_empty()
                && ["bitcoin", "lightning", "ark"]
                    .iter()
                    .any(|known| scheme.eq_ignore_ascii_case(known))
        })
}

pub fn launch(app: &AppHandle, mut args: impl Iterator<Item = String>) {
    let Some(raw) = args.next() else { return };
    if args.next().is_none() && link(&raw) {
        if let Some(sender) = app.state::<Inbox>().reserve(Instant::now()) {
            deliver(app, sender, json!({"text":raw}));
        }
    }
}

fn read_image(path: &Path) -> Option<Value> {
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(std::path::Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_)))
    {
        return None;
    }
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > LIMIT {
        return None;
    }
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.read(true).open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > LIMIT
        || !(bytes.starts_with(b"\x89PNG\r\n\x1a\n")
            || bytes.starts_with(b"\xff\xd8\xff")
            || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP")))
    {
        return None;
    }
    Some(json!({"image":STANDARD.encode(bytes)}))
}

pub fn drop_image(app: AppHandle, paths: Vec<std::path::PathBuf>) {
    let Some(sender) = app.state::<Inbox>().reserve(Instant::now()) else {
        return;
    };
    tauri::async_runtime::spawn_blocking(move || {
        let image = match paths.as_slice() {
            [path] => read_image(path),
            _ => None,
        };
        deliver(
            &app,
            sender,
            image.unwrap_or_else(|| json!({"invalid":true})),
        );
    });
}

#[tauri::command]
pub async fn take_payment_request(
    window: WebviewWindow,
    inbox: State<'_, Inbox>,
) -> Result<Option<Value>, &'static str> {
    wallet_only(&window)?;
    Ok(inbox.take(Instant::now()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_payment_links_enter_the_wallet() {
        for raw in ["bitcoin:tb1x?amount=0.01", "LIGHTNING:lnbc1", "ark:tark1"] {
            assert!(link(raw));
        }
        for raw in [
            "file:///private",
            "https://example.com",
            "javascript:alert()",
            "bitcoin:",
            "bitcoin:a\nb",
        ] {
            assert!(!link(raw));
        }
        assert!(!link(&format!("bitcoin:{}", "x".repeat(12000))));
    }

    #[test]
    fn one_shot_links_are_never_replaced_and_expire() {
        let inbox = Inbox::default();
        let now = Instant::now();
        inbox.reserve(now).unwrap().send(json!("one")).unwrap();
        assert!(inbox.reserve(now).is_none());
        assert_eq!(inbox.take(now), Some(json!("one")));
        assert!(inbox.take(now).is_none());
        inbox.reserve(now).unwrap().send(json!("stale")).unwrap();
        assert!(inbox.take(now + LIFE).is_none());
        inbox.reserve(now).unwrap().send(json!("logout")).unwrap();
        inbox.clear();
        assert!(inbox.take(now).is_none());
    }

    #[test]
    fn a_slow_drop_keeps_its_turn_but_cannot_cross_logout_or_expiry() {
        let inbox = Inbox::default();
        let now = Instant::now();
        let slow = inbox.reserve(now).unwrap();
        assert!(inbox.take(now).is_none());
        assert!(inbox.reserve(now).is_none());
        slow.send(json!("image")).unwrap();
        assert_eq!(inbox.take(now), Some(json!("image")));
        let old = inbox.reserve(now).unwrap();
        inbox.clear();
        let waiting = inbox.reserve(now).unwrap();
        assert!(old.send(json!("previous wallet")).is_err());
        let fresh = inbox.reserve(now + LIFE).unwrap();
        assert!(waiting.send(json!("expired image")).is_err());
        fresh.send(json!("new link")).unwrap();
        assert_eq!(inbox.take(now + LIFE), Some(json!("new link")));
    }

    #[test]
    fn unrelated_files_are_not_passed_to_the_wallet() {
        assert!(read_image(Path::new("Cargo.toml")).is_none());
        assert!(read_image(Path::new("src")).is_none());
    }
}
