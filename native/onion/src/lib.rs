//! WebSocket transport for the installed wallet's active Tor session.
//! Only the native shell supplies the SOCKS endpoint and coordinator routes.
use data_encoding::BASE32_NOPAD;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use sha3::{Digest, Sha3_256};
use std::{
    collections::{HashMap, HashSet},
    net::{Ipv4Addr, SocketAddrV4},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot, Mutex as AsyncMutex},
    task::JoinHandle,
    time::timeout,
};
use tokio_socks::tcp::Socks5Stream;
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
};
use url::Url;

type Result<T> = std::result::Result<T, &'static str>;
const CLOSED: &str = "Onion relay closed.";
const INVALID: &str = "Invalid onion relay.";
const MAX_MESSAGE: usize = 256 * 1024; // strfry maxWebsocketPayloadSize
const MAX_SOCKETS: usize = 16; // Includes old and new backup sets during a verified move.
const DEADLINE: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Purpose {
    Coordinator,
    Recovery,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Open {
        id: String,
        url: String,
        purpose: Purpose,
    },
    Send {
        id: String,
        text: String,
    },
    Receive {
        id: String,
    },
    Close {
        id: String,
    },
}

fn parse_onion(raw: &str) -> Result<Url> {
    if raw.len() > 512
        || !raw.starts_with("ws://")
        || raw.contains(['\\', '?', '#'])
        || raw[5..].split('/').next().unwrap_or_default().contains('@')
        || raw.bytes().any(|c| c <= 32 || c == 127)
    {
        return Err(INVALID);
    }
    let mut url = Url::parse(raw).map_err(|_| INVALID)?;
    let label = url
        .host_str()
        .and_then(|s| s.strip_suffix(".onion"))
        .ok_or(INVALID)?;
    if label.len() != 56 || !label.is_ascii() || url.port() == Some(0) {
        return Err(INVALID);
    }
    let address = BASE32_NOPAD
        .decode(label.to_ascii_uppercase().as_bytes())
        .map_err(|_| INVALID)?;
    let hash = Sha3_256::new()
        .chain_update(b".onion checksum")
        .chain_update(&address[..32])
        .chain_update([3])
        .finalize();
    if address[34] != 3 || address[32..34] != hash[..2] {
        return Err(INVALID);
    }
    // Match nostr-tools' socket key, including aliases of /relay/.
    let path = url
        .path()
        .split('/')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    url.set_path(&path);
    Ok(url)
}

struct Write {
    text: String,
    flushed: oneshot::Sender<()>,
}

struct Socket {
    outgoing: mpsc::Sender<Write>,
    incoming: AsyncMutex<mpsc::Receiver<String>>,
}

struct Entry {
    socket: Arc<Socket>,
    task: JoinHandle<()>,
}

impl Drop for Entry {
    fn drop(&mut self) {
        // Also cancels in-flight SOCKS and WebSocket handshakes.
        self.task.abort();
    }
}

#[derive(Clone)]
pub struct Session {
    endpoint: SocketAddrV4,
    routes: Arc<HashSet<Url>>,
    sockets: Arc<Mutex<Option<HashMap<String, Entry>>>>,
}

impl Session {
    pub fn new(endpoint: SocketAddrV4, descriptor: &[u8]) -> Result<Self> {
        #[derive(Deserialize)]
        struct Descriptor {
            #[serde(default, rename = "torRelays")]
            tor: Vec<String>,
        }
        let data: Descriptor = serde_json::from_slice(descriptor).map_err(|_| INVALID)?;
        if *endpoint.ip() != Ipv4Addr::LOCALHOST || endpoint.port() == 0 || data.tor.len() > 3 {
            return Err(INVALID);
        }
        let mut routes = HashSet::new();
        for raw in &data.tor {
            if !raw.starts_with("wss://") {
                let url = parse_onion(raw)?;
                if !routes.insert(url) {
                    return Err(INVALID);
                }
            }
        }
        Ok(Self {
            endpoint,
            routes: Arc::new(routes),
            sockets: Arc::new(Mutex::new(Some(HashMap::new()))),
        })
    }

    pub fn reset(&mut self) {
        // A command cloned just before navigation might not have registered
        // its socket yet. Retire its entire map before admitting the new page.
        self.revoke();
        self.sockets = Arc::new(Mutex::new(Some(HashMap::new())));
    }

    pub fn revoke(&self) {
        self.sockets.lock().unwrap().take();
    }

    pub async fn invoke(&self, request: Value) -> Result<Value> {
        let request: Request = serde_json::from_value(request).map_err(|_| INVALID)?;
        let (id, socket, opened) = {
            let mut locked = self.sockets.lock().unwrap();
            let sockets = locked.as_mut().ok_or(CLOSED)?;
            match &request {
                Request::Close { id } => {
                    sockets.remove(id);
                    return Ok(Value::Null);
                }
                Request::Open { id, url, purpose } => {
                    if id.is_empty()
                        || id.len() > 64
                        || sockets.len() >= MAX_SOCKETS
                        || sockets.contains_key(id)
                    {
                        return Err(INVALID);
                    }
                    let route = parse_onion(url)?;
                    // Recovery also connects to user-selected and retained addresses
                    // which need not occur in the installed service descriptor.
                    if matches!(purpose, Purpose::Coordinator) && !self.routes.contains(&route) {
                        return Err(INVALID);
                    }
                    let (outgoing, writes) = mpsc::channel(1);
                    let (reads, incoming) = mpsc::channel(4);
                    let (ready, opened) = oneshot::channel();
                    let socket = Arc::new(Socket {
                        outgoing,
                        incoming: AsyncMutex::new(incoming),
                    });
                    let task = tokio::spawn(run(self.endpoint, route, ready, writes, reads));
                    sockets.insert(
                        id.clone(),
                        Entry {
                            socket: socket.clone(),
                            task,
                        },
                    );
                    (id.clone(), socket, Some(opened))
                }
                Request::Send { id, .. } | Request::Receive { id } => (
                    id.clone(),
                    sockets.get(id).ok_or(CLOSED)?.socket.clone(),
                    None,
                ),
            }
        };
        // Never hold a session lock over a socket operation. The same worker
        // must be able to close an outstanding receive or a pending dial.
        let result = match request {
            Request::Open { .. } => opened
                .unwrap()
                .await
                .unwrap_or(Err(CLOSED))
                .map(|_| Value::Null),
            Request::Send { text, .. } => socket.send(text).await,
            Request::Receive { .. } => socket.receive().await,
            Request::Close { .. } => unreachable!(),
        };
        let mut locked = self.sockets.lock().unwrap();
        let sockets = locked.as_mut().ok_or(CLOSED)?;
        if !sockets
            .get(&id)
            .is_some_and(|s| Arc::ptr_eq(&s.socket, &socket))
        {
            return Err(CLOSED);
        }
        if result.is_err() {
            sockets.remove(&id);
        }
        result
    }
}

impl Socket {
    async fn send(&self, text: String) -> Result<Value> {
        if text.len() > MAX_MESSAGE
            || !["REQ", "CLOSE", "AUTH", "EVENT", "COUNT"]
                .iter()
                .any(|kind| text.starts_with(&format!("[\"{kind}\",")))
        {
            return Err("Invalid relay frame.");
        }
        let (flushed, ack) = oneshot::channel();
        self.outgoing
            .try_send(Write { text, flushed })
            .map_err(|_| CLOSED)?;
        ack.await.map_err(|_| CLOSED)?;
        Ok(Value::Null)
    }

    async fn receive(&self) -> Result<Value> {
        let mut queue = self.incoming.try_lock().map_err(|_| CLOSED)?;
        let first = queue.recv().await.ok_or(CLOSED)?;
        let mut bytes = first.len();
        let mut batch = vec![Value::String(first)];
        while bytes < 64 * 1024 && batch.len() < 16 {
            let Ok(text) = queue.try_recv() else {
                break;
            };
            bytes += text.len();
            batch.push(Value::String(text));
        }
        Ok(Value::Array(batch))
    }
}

async fn run(
    endpoint: SocketAddrV4,
    url: Url,
    ready: oneshot::Sender<Result<()>>,
    mut writes: mpsc::Receiver<Write>,
    reads: mpsc::Sender<String>,
) {
    let connect = async {
        // A hostname tuple is serialized as SOCKS5 ATYP=DOMAIN. Never resolve
        // the onion locally or call a WebSocket helper that opens its own TCP.
        let target = (url.host_str().ok_or(INVALID)?, url.port().unwrap_or(80));
        let stream = Socks5Stream::connect(endpoint, target)
            .await
            .map_err(|_| "Tor connection failed.")?;
        let config = WebSocketConfig::default()
            .read_buffer_size(16 * 1024)
            .write_buffer_size(0)
            .max_write_buffer_size(MAX_MESSAGE * 2)
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE));
        let (ws, _) = client_async_with_config(url.as_str(), stream, Some(config))
            .await
            .map_err(|_| "Onion WebSocket handshake failed.")?;
        Ok(ws)
    };
    let mut ws = match timeout(DEADLINE, connect)
        .await
        .unwrap_or(Err("Onion connection timed out."))
    {
        Ok(ws) => ws,
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    if ready.send(Ok(())).is_err() {
        return;
    }
    loop {
        tokio::select! {
            Some(write) = writes.recv() => {
                if !matches!(timeout(DEADLINE, ws.send(Message::Text(write.text.into()))).await, Ok(Ok(()))) {
                    return;
                }
                let _ = write.flushed.send(());
            }
            message = ws.next() => match message {
                Some(Ok(Message::Text(text))) => {
                    if !matches!(timeout(DEADLINE, reads.send(text.to_string())).await, Ok(Ok(()))) {
                        return;
                    }
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                _ => return,
            }
        }
    }
}

#[cfg(test)]
mod tests;
