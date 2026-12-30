use super::{trade_notice, AppHandle, Content, Notice, Reminder, Target, UNAVAILABLE};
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

fn take_target(current: &mut Option<(u32, Target)>, id: u32) -> Option<Target> {
    current
        .take_if(|(active, _)| *active == id)
        .map(|(_, target)| target)
}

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
                if action != "default" {
                    return;
                }
                let target = take_target(&mut CURRENT.lock().unwrap(), id);
                if let Some(target) = target {
                    target.open(&app);
                }
            }
        }
        "NotificationClosed" => {
            if let Some((id, _)) = args.get::<(u32, u32)>() {
                take_target(&mut CURRENT.lock().unwrap(), id);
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
    notice: Option<Notice>,
    encoded: Option<String>,
) -> Result<(), &'static str> {
    // Serialize replacements and clears on blocking workers, off the GTK thread.
    let mut state = NOTICES.lock().map_err(|_| UNAVAILABLE)?;
    match notice {
        Some(notice) => state.show(app, notice, encoded, None),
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
    state.deliver(trade_notice::now(), |state, event, content| {
        visible
            || state
                .show(app, (content, Target::Inbox), None, Some(event))
                .is_ok()
    })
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

    fn deliver(
        &mut self,
        now: u64,
        show: impl FnOnce(&mut Self, Reminder, Content) -> bool,
    ) -> Option<u64> {
        self.pending.retain(|e| e.until > now);
        let n = self.pending.partition_point(|e| e.at <= now);
        if n > 0 {
            let event = self.pending[0].clone();
            let content = trade_notice::content(if n > 1 { "private" } else { &event.kind })?;
            if !show(self, event, content) {
                // A missing notification daemon must not consume the deadline
                // or spin. Check again at resume, expiry or the next alarm.
                return self
                    .pending
                    .iter()
                    .map(|e| if e.at <= now { e.until } else { e.at })
                    .min();
            }
            self.pending.drain(..n);
        }
        self.pending.first().map(|e| e.at)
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
        ((title, body), target): Notice,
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
            CURRENT.lock().unwrap().as_ref().map_or(0, |(id, _)| *id),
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
    fn stale_or_repeated_desktop_signals_do_not_redirect_a_tap() {
        let tag = "a".repeat(64);
        let mut current = Some((7, Target::live("reported", Some(tag.clone()))));
        assert_eq!(take_target(&mut current, 6), None);
        assert_eq!(take_target(&mut current, 7), Some(Target::Trade(tag)));
        assert_eq!(take_target(&mut current, 7), None);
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
        assert_eq!(
            state.deliver(13, |state, delivered, _| {
                assert_eq!(delivered, event);
                state.posted = Some(delivered);
                true
            }),
            Some(20)
        );
        assert_eq!(state.replace(vec![event, reminder(20)], 14), Some(20));
        assert!(state.posted.is_some());
        assert_eq!(state.deliver(15, |_, _, _| panic!()), Some(20));
        assert_eq!(state.replace(vec![], 19), None);
        assert!(state.posted.is_none());
        assert_eq!(state.deliver(21, |_, _, _| panic!()), None);
    }

    #[test]
    fn wake_skips_expired_items_and_combines_simultaneous_warnings() {
        let mut state = Notifications::default();
        state.replace(
            vec![reminder(1), reminder(20), reminder(25), reminder(60)],
            0,
        );
        assert_eq!(state.deliver(40, |_, _, _| false), Some(50));
        assert_eq!(
            state.deliver(41, |_, first, content| {
                assert_eq!(first.at, 20);
                assert_eq!(content, trade_notice::content("private").unwrap());
                true
            }),
            Some(60)
        );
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
