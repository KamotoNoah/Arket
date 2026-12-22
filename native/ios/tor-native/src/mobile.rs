#[cfg(feature = "embedded-arti")]
mod arti;

use arket_onion::Session;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::OnceLock;
use tokio::runtime::Runtime;

fn runtime() -> anyhow::Result<&'static Runtime> {
    static RUNTIME: OnceLock<Runtime> = OnceLock::new();
    if let Some(runtime) = RUNTIME.get() {
        return Ok(runtime);
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    Ok(RUNTIME.get_or_init(|| runtime))
}

// Swift owns one handle per Tor wallet document. Tasks clone the session before
// leaving the calling thread so replacing a page can revoke it synchronously.
pub struct ArtiOnionSession {
    runtime: &'static Runtime,
    session: Session,
}

/// # Safety
/// The descriptor bytes are borrowed only during this call.
#[no_mangle]
pub unsafe extern "C" fn arti_mobile_onion_new(
    port: u16,
    bytes: *const u8,
    len: usize,
) -> *mut ArtiOnionSession {
    if port == 0 || bytes.is_null() {
        return std::ptr::null_mut();
    }
    let endpoint = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
    let descriptor = std::slice::from_raw_parts(bytes, len);
    let (Ok(session), Ok(runtime)) = (Session::new(endpoint, descriptor), runtime()) else {
        return std::ptr::null_mut();
    };
    Box::into_raw(Box::new(ArtiOnionSession { runtime, session }))
}

/// # Safety
/// The handle must be live and freed exactly once on the calling thread.
#[no_mangle]
pub unsafe extern "C" fn arti_mobile_onion_free(handle: *mut ArtiOnionSession) {
    Box::from_raw(handle).session.revoke();
}

/// # Safety
/// The handle and request are borrowed for this call. The callback owns its
/// context until invoked once, and must copy the reply bytes before returning.
#[no_mangle]
pub unsafe extern "C" fn arti_mobile_onion_invoke(
    handle: &ArtiOnionSession,
    bytes: *const u8,
    len: usize,
    context: usize,
    reply: extern "C" fn(usize, *const u8, usize, bool),
) {
    let request = std::slice::from_raw_parts(bytes, len);
    let Ok(request) = serde_json::from_slice(request) else {
        let error = b"Invalid onion request";
        reply(context, error.as_ptr(), error.len(), false);
        return;
    };
    let session = handle.session.clone();
    handle.runtime.spawn(async move {
        let result = session
            .invoke(request)
            .await
            .and_then(|value| serde_json::to_vec(&value).map_err(|_| "Invalid onion response"));
        match result {
            Ok(data) => reply(context, data.as_ptr(), data.len(), true),
            Err(error) => reply(context, error.as_ptr(), error.len(), false),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;
    use tokio::{io::AsyncReadExt, net::TcpListener, sync::oneshot, time::timeout};

    type Response = oneshot::Sender<(bool, Vec<u8>)>;

    extern "C" fn reply(context: usize, bytes: *const u8, len: usize, success: bool) {
        // Mirror the Swift callback's ownership of the retained reply handler.
        let sender = unsafe { Box::from_raw(context as *mut Response) };
        let response = unsafe { std::slice::from_raw_parts(bytes, len) }.to_vec();
        let _ = sender.send((success, response));
    }

    #[test]
    fn closing_the_document_releases_a_pending_socks_call() {
        runtime().unwrap().block_on(async {
            let proxy = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let port = proxy.local_addr().unwrap().port();
            let url = "ws://aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion/relay";
            let descriptor = json!({"torRelays":[url]}).to_string();
            let request = json!({"op":"open","id":"test","url":url,"purpose":"coordinator"}).to_string();
            let (sender, receiver) = oneshot::channel::<(bool, Vec<u8>)>();
            let handle = unsafe { arti_mobile_onion_new(port, descriptor.as_ptr(), descriptor.len()) };
            assert!(!handle.is_null());
            unsafe {
                arti_mobile_onion_invoke(
                    &*handle,
                    request.as_ptr(),
                    request.len(),
                    Box::into_raw(Box::new(sender)) as usize,
                    reply,
                );
            }
            drop(request);
            timeout(Duration::from_secs(5), async {
                let (mut stream, _) = proxy.accept().await.unwrap();
                let mut greeting = [0; 3];
                stream.read_exact(&mut greeting).await.unwrap();
                assert_eq!(greeting, [5, 1, 0]);
                unsafe { arti_mobile_onion_free(handle) };
                let (success, data) = receiver.await.unwrap();
                assert!(!success);
                assert_eq!(data, b"Onion relay closed.");
                assert_eq!(stream.read(&mut greeting).await.unwrap(), 0);
            })
            .await
            .unwrap();
        });
    }
}
