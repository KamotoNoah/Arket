"""A loopback TLS origin and a SOCKS listener restricted to that origin."""
import asyncio
import base64
import hashlib
import os
import socket
import ssl
import sys
from pathlib import Path

ANDROID = sys.argv[1:] == ["android"]
HOST = "10.0.2.2" if ANDROID else "route.arket.test"
ADDRESS = socket.inet_aton(HOST if ANDROID else "127.0.0.1")
ROOT = Path(os.environ["RUNNER_TEMP"])
EXPECTED = {("direct", "/direct/http"), ("direct", "/direct/ws"),
            ("proxy", "/proxied/http"), ("proxy", "/proxied/ws"),
            ("proxy", "/cut"), ("direct", "/finished")}


async def run():
    seen = set()
    finished = asyncio.Event()
    tunnels = {}
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(ROOT / "route.crt", ROOT / "route.key")

    async def origin(reader, writer, route):
        try:
            raw = (await reader.readuntil(b"\r\n\r\n")).decode("latin1").split("\r\n")
            method, path, _ = raw[0].split()
            headers = {k.lower(): v.strip() for k, v in (line.split(":", 1) for line in raw[1:] if line)}
            cors = b"Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Private-Network: true\r\n"
            if method == "OPTIONS":
                if path.startswith("/interrupted/"):
                    seen.add((route, path))
                    finished.set()
                writer.write(b"HTTP/1.1 204 No Content\r\n" + cors + b"Access-Control-Allow-Headers: *\r\n\r\n")
            else:
                print(route, path, flush=True)
                seen.add((route, path))
                if (route, path) not in EXPECTED:
                    finished.set()
                if headers.get("upgrade", "").lower() == "websocket":
                    key = headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
                    accept = base64.b64encode(hashlib.sha1(key.encode()).digest())
                    writer.write(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n\x81\x02ok")
                else:
                    body = b"cut" if path == "/cut" else b"ok"
                    if path == "/cut":
                        proxy.close()
                        current = writer.get_extra_info("peername")
                        for peer, tunnel in list(tunnels.items()):
                            if peer != current:
                                tunnel.close()
                    writer.write(b"HTTP/1.1 200 OK\r\nConnection: close\r\nCache-Control: no-store\r\n" + cors + b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body)
                if path == "/finished":
                    finished.set()
            await writer.drain()
        finally:
            writer.close()

    async def socks(reader, writer):
        upstream = None
        try:
            version, count = await reader.readexactly(2)
            methods = await reader.readexactly(count)
            if version != 5 or 0 not in methods: return
            writer.write(b"\x05\x00")
            version, cmd, _, kind = await reader.readexactly(4)
            if (version, cmd) != (5, 1): return
            if kind == 3:
                size = (await reader.readexactly(1))[0]
                if (await reader.readexactly(size)).decode() != HOST: return
            elif kind == 1:
                if await reader.readexactly(4) != ADDRESS: return
            else: return
            if int.from_bytes(await reader.readexactly(2), "big") != 19650: return
            remote, upstream = await asyncio.open_connection("127.0.0.1", 19652)
            tunnels[upstream.get_extra_info("sockname")] = writer
            writer.write(b"\x05\x00\x00\x01\x7f\x00\x00\x01\x00\x00")
            async def copy(source, dest):
                while chunk := await source.read(16384):
                    dest.write(chunk)
                    await dest.drain()
            tasks = [asyncio.create_task(copy(reader, upstream)), asyncio.create_task(copy(remote, writer))]
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in tasks: task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            writer.close()
            if upstream:
                tunnels.pop(upstream.get_extra_info("sockname"), None)
                upstream.close()

    direct = await asyncio.start_server(lambda r,w: origin(r,w,"direct"), "127.0.0.1", 19650, ssl=tls)
    behind = await asyncio.start_server(lambda r,w: origin(r,w,"proxy"), "127.0.0.1", 19652, ssl=tls)
    proxy = await asyncio.start_server(socks, "127.0.0.1", 19651)
    async with direct, behind, proxy:
        (ROOT / "route-ready").touch()
        try:
            await asyncio.wait_for(finished.wait(), 120)
        finally:
            print("Missing observations:", sorted(EXPECTED - seen), flush=True)
        if seen != EXPECTED: sys.exit(1)

if __name__ == "__main__":
    asyncio.run(run())
