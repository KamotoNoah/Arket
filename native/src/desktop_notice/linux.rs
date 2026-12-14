use super::{open_updates, AppHandle, Content, UNAVAILABLE};
use base64::{engine::general_purpose::STANDARD, Engine};
use gio::{
    glib::{variant::FixedSizeVariantArray, Variant},
    prelude::*,
    BusType, Cancellable, DBusCallFlags, DBusProxy, DBusProxyFlags,
};
use std::{
    collections::HashMap,
    io::Cursor,
    sync::{
        atomic::{AtomicU32, Ordering},
        Mutex,
    },
};

const SERVICE: &str = "org.freedesktop.Notifications";
// Retain the connection that posted the notification to receive its click.
// IDs belong to the running notification daemon, never to a trade.
static SERVICE_PROXY: Mutex<Option<DBusProxy>> = Mutex::new(None);
static CURRENT: AtomicU32 = AtomicU32::new(0);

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
            CURRENT.store(0, Ordering::Relaxed);
        }
    });
    proxy.connect_g_signal(move |_, _, signal, args| match signal {
        "ActionInvoked" => {
            if let Some((id, action)) = args.get::<(u32, String)>() {
                if id != 0 && id == CURRENT.load(Ordering::Relaxed) && action == "default" {
                    open_updates(&app);
                }
            }
        }
        "NotificationClosed" => {
            if let Some((id, _)) = args.get::<(u32, u32)>() {
                let _ = CURRENT.compare_exchange(id, 0, Ordering::Relaxed, Ordering::Relaxed);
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
    let mut service = SERVICE_PROXY.lock().map_err(|_| UNAVAILABLE)?;
    let Some((title, body)) = content else {
        let id = CURRENT.swap(0, Ordering::Relaxed);
        if let Some(proxy) = service.as_ref().filter(|_| id != 0) {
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
        return Ok(());
    };
    let mut hints = HashMap::new();
    if let Some(icon) = encoded.as_deref().and_then(portrait).or_else(|| {
        app.default_window_icon()
            .map(|icon| image(icon.width() as i32, icon.height() as i32, 4, icon.rgba()))
    }) {
        hints.insert("image-data", icon);
    }
    let proxy = match service.as_ref() {
        Some(proxy) => proxy,
        None => service.insert(connect(app)?),
    };
    let args = (
        "Arket",
        CURRENT.load(Ordering::Relaxed),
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
    CURRENT.store(id, Ordering::Relaxed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
