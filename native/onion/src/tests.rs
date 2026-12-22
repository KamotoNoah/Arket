use super::*;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::accept_hdr_async;
use tokio_tungstenite::tungstenite::handshake::server::{Request as Upgrade, Response};

const HOST: &str = "aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion";

async fn fixture() -> (TcpListener, Session) {
    let socks = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let endpoint = SocketAddrV4::new(Ipv4Addr::LOCALHOST, socks.local_addr().unwrap().port());
    let descriptor = json!({"torRelays":[format!("ws://{HOST}/relay/")]});
    let session = Session::new(endpoint, descriptor.to_string().as_bytes()).unwrap();
    (socks, session)
}

fn open() -> Value {
    json!({"op":"open","purpose":"coordinator","url":format!("ws://{HOST}/relay"),"id":"a"})
}

async fn accept(socks: &TcpListener, port: u16) -> TcpStream {
    let (mut socket, _) = socks.accept().await.unwrap();
    let mut greeting = [0; 3];
    socket.read_exact(&mut greeting).await.unwrap();
    assert_eq!(greeting, [5, 1, 0]);
    socket.write_all(&[5, 0]).await.unwrap();
    let mut connect = [0; 5];
    socket.read_exact(&mut connect).await.unwrap();
    assert_eq!(connect, [5, 1, 0, 3, HOST.len() as u8]);
    let mut host = [0; HOST.len()];
    socket.read_exact(&mut host).await.unwrap();
    assert_eq!(host, HOST.as_bytes());
    assert_eq!(socket.read_u16().await.unwrap(), port);
    socket
        .write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0])
        .await
        .unwrap();
    socket
}

#[tokio::test]
async fn only_approved_coordinator_routes_reach_socks() {
    let (socks, session) = fixture().await;
    for url in [
        "ws://127.0.0.1:8000/".to_owned(),
        "ws://public.test/".to_owned(),
        format!("ws://{HOST}/other"),
        format!("ws://{HOST}:80/relay?secret=1"),
        format!("ws://{HOST}:0/relay"),
        format!("ws://user@{HOST}/relay"),
        format!("wss://{HOST}/relay"),
        format!("ws://{HOST}./relay"),
        format!("ws://{HOST}/relay#fragment"),
        format!("ws://{HOST}:9000/relay"),
        format!("ws://{}/relay", HOST.replace("37ead", "37fad")),
    ] {
        let mut request = open();
        request["url"] = Value::String(url);
        assert_eq!(session.invoke(request).await.unwrap_err(), INVALID);
    }
    let mut request = open();
    request["proxy"] = json!("127.0.0.1:9000");
    assert_eq!(session.invoke(request).await.unwrap_err(), INVALID);
    assert!(timeout(Duration::from_millis(10), socks.accept())
        .await
        .is_err());
}

#[tokio::test]
async fn preserves_domain_and_websocket_frames_through_socks() {
    let (socks, session) = fixture().await;
    let server = tokio::spawn(async move {
        let tcp = accept(&socks, 80).await;
        let mut ws = accept_hdr_async(tcp, |req: &Upgrade, response: Response| {
            assert_eq!(req.uri().path(), "/relay");
            assert_eq!(req.headers()["host"], HOST);
            Ok(response)
        })
        .await
        .unwrap();
        ws.send(Message::Ping(vec![1].into())).await.unwrap();
        let mut pong = false;
        let mut count = 0;
        while count < 520 || !pong {
            match ws.next().await.unwrap().unwrap() {
                Message::Pong(data) => {
                    assert_eq!(data.as_ref(), [1]);
                    pong = true;
                }
                Message::Text(text) => {
                    assert_eq!(text.as_str(), format!(r#"["REQ","{count}",{{}}]"#));
                    count += 1;
                }
                other => panic!("Unexpected message {other:?}"),
            }
        }
        for text in [r#"["EOSE","519"]"#, r#"["NOTICE","完成"]"#] {
            ws.send(Message::Text(text.into())).await.unwrap();
        }
        ws.close(None).await.unwrap();
    });
    timeout(Duration::from_secs(10), async {
        session.invoke(open()).await.unwrap();
        assert_eq!(session.invoke(open()).await.unwrap_err(), INVALID);
        for i in 0..520 {
            let text = format!(r#"["REQ","{i}",{{}}]"#);
            session
                .invoke(json!({"op":"send","id":"a","text":text}))
                .await
                .unwrap();
        }
        let receive = json!({"op":"receive","id":"a"});
        let mut responses = vec![];
        while let Ok(batch) = session.invoke(receive.clone()).await {
            responses.extend(batch.as_array().unwrap().iter().cloned());
        }
        assert_eq!(
            responses,
            vec![json!(r#"["EOSE","519"]"#), json!(r#"["NOTICE","完成"]"#)]
        );
        server.await.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn recovery_uses_exact_saved_port_and_rejects_redirects() {
    let (socks, session) = fixture().await;
    let relay = tokio::spawn(async move {
        let mut socket = accept(&socks, 8888).await;
        let mut request = [0; 1024];
        let n = socket.read(&mut request).await.unwrap();
        assert!(request[..n].starts_with(b"GET /saved HTTP/1.1"));
        socket
            .write_all(
                b"HTTP/1.1 302 Found\r\nLocation: ws://example.test/\r\nContent-Length: 0\r\n\r\n",
            )
            .await
            .unwrap();
    });
    let request =
        json!({"op":"open","purpose":"recovery","url":format!("ws://{HOST}:8888/saved"),"id":"b"});
    assert_eq!(
        session.invoke(request).await.unwrap_err(),
        "Onion WebSocket handshake failed."
    );
    relay.await.unwrap();
}

#[tokio::test]
async fn document_replacement_and_revocation_cancel_pending_calls() {
    let (socks, mut session) = fixture().await;
    timeout(Duration::from_secs(3), async {
        for revoke in [false, true] {
            let copy = session.clone();
            let task = tokio::spawn(async move { copy.invoke(open()).await });
            let (mut socket, _) = socks.accept().await.unwrap();
            let mut greeting = [0; 3];
            socket.read_exact(&mut greeting).await.unwrap();
            let stale = session.clone();
            if revoke {
                session.revoke()
            } else {
                session.reset()
            }
            assert_eq!(stale.invoke(open()).await.unwrap_err(), CLOSED);
            assert_eq!(task.await.unwrap().unwrap_err(), CLOSED);
            assert_eq!(socket.read(&mut greeting).await.unwrap(), 0);
        }
        assert_eq!(session.invoke(open()).await.unwrap_err(), CLOSED);
    })
    .await
    .unwrap();
}
