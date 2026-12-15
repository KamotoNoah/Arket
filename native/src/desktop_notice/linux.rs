use super::{trade_notice, AppHandle, Content, Reminder, Target, UNAVAILABLE};
use base64::{engine::general_purpose::STANDARD, Engine};
use gio::{
    glib::{variant::FixedSizeVariantArray, Variant},
    prelude::*,
    BusType, Cancellable, DBusCallFlags, DBusProxy, DBusProxyFlags,
};
use std::{
    collections::HashMap,
    io::Cursor,
    sync::{LazyLock, Mutex},
};

const SERVICE: &str = "org.freedesktop.Notifications";
// Retain the connection that posted the notification to receive its click.
// IDs belong to the running notification daemon, never to a trade.
#[derive(Default)]
struct Notifications {
    proxy: Option<DBusProxy>,
    pending: Vec<Reminder>,
    posted: Option<Reminder>,
}
static NOTICES: LazyLock<Mutex<Notifications>> = LazyLock::new(Mutex::default);
static CURRENT: Mutex<Option<(u32, Target)>> = Mutex::new(None);

fn connect(app: AppHandle) -> Result<DBusProxy, &'static str> {
    let proxy = DBusProxy::for_bus_sync(
        BusType::Session,
        DBusProxyFlags::DO_NOT_LOAD_PROPERTIES,
        None,
        SERVICE,
        "/org/freedesktop/Notifications",
        SERVICE,
        Cancellable::NONE,
    )
    .map_err(|_| UNAVAILABLE)?;
    proxy.connect_g_name_owner_notify(|proxy| {
        if proxy.name_owner().is_none() {
            CURRENT.lock().unwrap().take();
        }
    });
    proxy.connect_g_signal(move |_, _, signal, args| match signal {
        "ActionInvoked" => {
            if let Some((id, action)) = args.get::<(u32, String)>() {
                let current = *CURRENT.lock().unwrap();
                if let Some((_, target)) =
                    current.filter(|(active, _)| id == *active && action == "default")
                {
                    target.open(&app);
                }
            }
        }
        "NotificationClosed" => {
            if let Some((id, _)) = args.get::<(u32, u32)>() {
                let mut current = CURRENT.lock().unwrap();
                if current.is_some_and(|(active, _)| id == active) {
                    *current = None;
                }
            }
        }
        _ => {}
    });
    Ok(proxy)
}

// The freedesktop image-data hint uses packed, uncompressed RGB(A) pixels.
fn image(width: i32, height: i32, channels: i32, pixels: &[u8]) -> Variant {
    (
        width,
        height,
        width * channels,
        channels == 4,
        8,
        channels,
        FixedSizeVariantArray::from(pixels),
    )
        .to_variant()
}

fn portrait(encoded: &str) -> Option<Variant> {
    if encoded.len() > 65536 {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    let mut decoder =
        png::Decoder::new_with_limits(Cursor::new(bytes), png::Limits { bytes: 262144 });
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let mut reader = decoder.read_info().ok()?;
    let info = reader.info();
    if (info.width, info.height) != (96, 96)
        || info.bit_depth != png::BitDepth::Eight
        || info.animation_control.is_some()
    {
        return None;
    }
    let channels = match info.color_type {
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        _ => return None,
    };
    let mut pixels = vec![0; 96 * 96 * channels];
    reader.next_frame(&mut pixels).ok()?;
    Some(image(96, 96, channels as i32, &pixels))
}

pub(super) fn update(
    app: AppHandle,
    content: Option<Content>,
    encoded: Option<String>,
) -> Result<(), &'static str> {
    // Serialize replacements and clears on blocking workers, off the GTK thread.
    let mut state = NOTICES.lock().map_err(|_| UNAVAILABLE)?;
    match content {
        Some(content) => state.show(app, content, encoded, None),
        None => state.clear(),
    }
}

pub(super) fn replace(events: Vec<Reminder>) -> Result<Option<u64>, &'static str> {
    let mut state = NOTICES.lock().map_err(|_| UNAVAILABLE)?;
    Ok(state.replace(events, trade_notice::now()))
}

// An already dispatched timer can outlive an aborted async task. Read
// the latest plan under the same lock that owns delivery and withdrawal.
pub(super) fn due(app: AppHandle, visible: bool) -> Option<u64> {
    let mut state = NOTICES.lock().ok()?;
    if let Some((event, content)) = state.take_due(trade_notice::now()).filter(|_| !visible) {
        let _ = state.show(app, content, None, Some(event));
    }
    state.pending.first().map(|e| e.at)
}

impl Notifications {
    fn replace(&mut self, mut events: Vec<Reminder>, now: u64) -> Option<u64> {
        if self
            .posted
            .as_ref()
            .is_some_and(|item| !events.contains(item))
        {
            let _ = self.clear();
        }
        // If a replacement beat the timer to a due event, keep it exactly once.
        events.retain(|e| e.at > now || self.pending.contains(e));
        self.pending = events;
        self.pending.first().map(|e| e.at)
    }

    fn take_due(&mut self, now: u64) -> Option<(Reminder, Content)> {
        let n = self.pending.partition_point(|e| e.at <= now);
        let mut due = self.pending.drain(..n).filter(|e| e.until > now);
        let event = due.next()?;
        let kind = if due.next().is_some() {
            "private"
        } else {
            &event.kind
        };
        let content = trade_notice::content(kind)?;
        Some((event, content))
    }

    fn clear(&mut self) -> Result<(), &'static str> {
        self.posted = None;
        let id = CURRENT.lock().unwrap().take().map_or(0, |(id, _)| id);
        if let Some(proxy) = self.proxy.as_ref().filter(|_| id != 0) {
            proxy
                .call_sync(
                    "CloseNotification",
                    Some(&(id,).to_variant()),
                    DBusCallFlags::NONE,
                    2000,
                    Cancellable::NONE,
                )
                .map_err(|_| UNAVAILABLE)?;
        }
        Ok(())
    }

    fn show(
        &mut self,
        app: AppHandle,
        (title, body): Content,
        encoded: Option<String>,
        event: Option<Reminder>,
    ) -> Result<(), &'static str> {
        let mut hints = HashMap::new();
        if let Some(icon) = encoded.as_deref().and_then(portrait).or_else(|| {
            app.default_window_icon()
                .map(|icon| image(icon.width() as i32, icon.height() as i32, 4, icon.rgba()))
        }) {
            hints.insert("image-data", icon);
        }
        let proxy = match self.proxy.as_ref() {
            Some(proxy) => proxy,
            None => self.proxy.insert(connect(app)?),
        };
        let args = (
            "Arket",
            CURRENT.lock().unwrap().map_or(0, |(id, _)| id),
            "",
            title,
            body,
            vec!["default", ""],
            hints,
            -1i32,
        )
            .to_variant();
        let (id,) = proxy
            .call_sync(
                "Notify",
                Some(&args),
                DBusCallFlags::NONE,
                2000,
                Cancellable::NONE,
            )
            .map_err(|_| UNAVAILABLE)?
            .get::<(u32,)>()
            .ok_or(UNAVAILABLE)?;
        let target = if event.is_some() {
            Target::Inbox
        } else {
            Target::Live
        };
        self.posted = event;
        *CURRENT.lock().unwrap() = Some((id, target));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reminder(at: u64) -> Reminder {
        Reminder {
            tag: format!("{at:064x}"),
            kind: "payment_due".into(),
            at,
            until: at + 30,
        }
    }

    #[test]
    fn a_replacement_racing_the_timer_never_loses_or_replays_a_deadline() {
        let mut state = Notifications::default();
        let event = reminder(10);
        assert_eq!(state.replace(vec![event.clone()], 1), Some(10));
        assert_eq!(
            state.replace(vec![event.clone(), reminder(20)], 12),
            Some(10)
        );
        assert_eq!(state.take_due(13).unwrap().0, event);
        state.posted = Some(event.clone());
        assert_eq!(state.replace(vec![event, reminder(20)], 14), Some(20));
        assert!(state.posted.is_some());
        assert!(state.take_due(15).is_none());
        assert_eq!(state.replace(vec![], 19), None);
        assert!(state.posted.is_none());
        assert!(state.take_due(21).is_none());
    }

    #[test]
    fn wake_skips_expired_items_and_combines_simultaneous_warnings() {
        let mut state = Notifications::default();
        state.replace(
            vec![reminder(1), reminder(20), reminder(25), reminder(60)],
            0,
        );
        let (first, content) = state.take_due(40).unwrap();
        assert_eq!(first.at, 20);
        assert_eq!(content, trade_notice::content("private").unwrap());
        assert_eq!(state.pending, [reminder(60)]);
    }

    fn encoded_png(edge: u32) -> String {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, edge, edge);
        encoder.set_color(png::ColorType::Rgba);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&vec![42; (edge * edge * 4) as usize])
            .unwrap();
        STANDARD.encode(bytes)
    }

    #[test]
    fn portrait_accepts_only_bounded_png_pixels_and_preserves_alpha() {
        let hint = portrait(&encoded_png(96)).unwrap();
        assert_eq!(hint.type_().as_str(), "(iiibiiay)");
        assert_eq!(hint.child_get::<i32>(2), 384);
        assert!(hint.child_get::<bool>(3));
        assert_eq!(hint.child_get::<Vec<u8>>(6), vec![42; 96 * 96 * 4]);
        assert!(portrait("bogus").is_none());
        assert!(portrait(&"A".repeat(65537)).is_none());
        assert!(portrait(&encoded_png(97)).is_none());
    }
}
