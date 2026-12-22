"""Loopback TLS origin and a SOCKS listener with one synthetic v3 onion."""
import asyncio
import base64
import hashlib
import os
import socket
import ssl
import subprocess
import sys
from pathlib import Path

ANDROID = sys.argv[1:2] == ["android"]
ANDROID_EXIT_TIMEOUT = 45  # The page has its own 35s watchdog.
HOST = "10.0.2.2" if ANDROID else "route.arket.test"
ADDRESS = socket.inet_aton(HOST if ANDROID else "127.0.0.1")
ONION = "aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion"
ONION_EVENT = ("proxy", "/relay")
# The two worker requests can arrive in either order within each phase.
PHASES = (
    {("direct", "/direct/http"), ("direct", "/direct/ws")},
    {("proxy", "/proxied/http"), ("proxy", "/proxied/ws")},
    {("proxy", "/cut")},
    {("direct", "/recovered/http"), ("direct", "/recovered/ws")},
    {("direct", "/finished")},
)


def websocket_upgrade(headers):
    key = headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    accept = base64.b64encode(hashlib.sha1(key.encode()).digest())
    return (b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            b"Sec-WebSocket-Accept: " + accept + b"\r\n\r\n")


def remove_android_proxy():
    # Closing the host port alone leaves adbd accepting connections in the
    # emulator. Remove the listener while the established /cut relay is alive.
    endpoint = "tcp:19651"
    subprocess.run(["adb", "reverse", "--remove", endpoint], check=True, timeout=4)
    mappings = subprocess.check_output(["adb", "reverse", "--list"], text=True, timeout=4)
    if any(endpoint in line.split() for line in mappings.splitlines()):
        raise RuntimeError("Android SOCKS reverse mapping is still active")


def start_android(phase):
    print("Android launch:", phase, flush=True)
    result = subprocess.run(
        ["adb", "shell", "am", "start", "-W", "-n", "org.arket.wallet/.MainActivity"],
        check=True, timeout=25, stdout=subprocess.PIPE, text=True)
    if "Status: ok" not in result.stdout.splitlines():
        raise RuntimeError(f"Android launch failed during {phase}: {result.stdout[:500]}")


def android_state():
    # One device shell per sample. An adb or run-as error is never an exit.
    # The debug APK records the PID immediately before closeProcess kills it.
    command = """if pid=$(pidof org.arket.wallet); then echo "$pid"
elif [ "$?" = 1 ]; then echo stopped
else exit 2; fi
run-as org.arket.wallet sh -ec '
    for file in connection route-exit; do
        if [ -f "$file" ]; then value=$(cat "$file"); echo "$value"; else echo unset; fi
    done
    if [ -f route-error ]; then cat route-error
    elif [ -f route-stage ]; then cat route-stage; fi'"""
    result = subprocess.run(["adb", "shell", command], check=True, timeout=4,
                            stdout=subprocess.PIPE, text=True, errors="replace")
    lines = result.stdout.splitlines()
    if len(lines) not in (3, 4):
        raise RuntimeError(f"Invalid Android status: {result.stdout[:500]}")
    pid, saved, closing = lines[:3]
    if not (pid.isdecimal() or pid == "stopped") or saved not in ("unset", "direct", "tor"):
        raise RuntimeError(f"Invalid Android process or route: {result.stdout[:500]}")
    return pid, saved, closing, lines[3] if len(lines) == 4 else ""


def route_error(root):
    file = Path(os.environ.get("ROUTE_ERROR_FILE", root / "route-error"))
    return file.read_text(encoding="utf-8") if file.is_file() else ""


async def run(root, timeout=120, *, webview_only=False):
    phases = list(PHASES)
    if not webview_only:
        phases.insert(1, {ONION_EVENT})
    expected = set().union(*phases)
    seen = set()
    unexpected = []
    finished = asyncio.Event()
    tunnels = {}
    pending = {}
    onion = None
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(root / "route.crt", root / "route.key")

    def phase():
        return next((p for p in phases if not p <= seen), set())

    async def wait_for_observation():
        try:
            await asyncio.wait_for(finished.wait(), 1)
        except TimeoutError:
            pass

    async def wait_for_result():
        while not finished.is_set():
            detail = await asyncio.to_thread(route_error, root)
            if detail.startswith("ARKET_ROUTE_ERROR "):
                raise RuntimeError("WebView: " + " ".join(detail[:800].splitlines()))
            await wait_for_observation()

    async def exercise_android():
        # Each switch must come from the page. In particular /cut precedes
        # the negative probes and is never permission to force a restart.
        previous_exit = None
        for launch, choice, required in (
            ("direct", "tor", PHASES[0]),
            ("tor", "direct", {("proxy", "/cut")}),
            ("recovered", None, set()),
        ):
            if finished.is_set():
                return
            await asyncio.to_thread(start_android, launch)
            deadline = asyncio.get_running_loop().time() + ANDROID_EXIT_TIMEOUT
            last = None
            while not unexpected:
                if not choice and finished.is_set():
                    return
                complete = finished.is_set()
                state = await asyncio.to_thread(android_state)
                pid, saved, closing, detail = state
                if state != last:
                    print(f"Android {launch}: pid={pid}, saved={saved}, last exit={closing}, {detail}", flush=True)
                    last = state
                if detail.startswith("ARKET_ROUTE_ERROR "):
                    raise RuntimeError("WebView: " + detail[:800])
                # A replacement may already exist. Wait for the closing PID
                # to disappear, not for a sample with no wallet processes.
                if closing.isdecimal() and closing != previous_exit and closing != pid:
                    if not choice or saved != choice or not required <= seen:
                        raise RuntimeError(f"Unexpected Android handoff during {launch}, saved route {saved!r}")
                    previous_exit = closing
                    break
                if pid == "stopped":
                    raise RuntimeError(f"Unexpected Android exit during {launch}, saved route {saved!r}")
                # A completion during the adb call can race its PID sample.
                # Only reject completion already observed before that sample.
                if choice and complete:
                    raise RuntimeError(f"Android finished without a verified handoff from {launch}")
                if choice and asyncio.get_running_loop().time() >= deadline:
                    raise RuntimeError(f"Android app did not exit during {launch}: pid={pid}, saved={saved}, {detail}")
                await wait_for_observation()

    async def interrupt(current):
        # Match each unfinished origin response to its own live SOCKS relay.
        # Keep the third connection open long enough to acknowledge the cut.
        peers = set(pending.values()) | {current}
        live = {peer for tunnel, peer in tunnels.items() if peer and not tunnel.is_closing()}
        if len(peers) != 3 or not peers <= live:
            raise RuntimeError("Expected live HTTP, WebSocket and /cut SOCKS tunnels")
        if not webview_only and (onion not in tunnels or onion.is_closing()):
            raise RuntimeError("Expected a live native onion WebSocket at /cut")
        proxy.close()
        for tunnel, peer in list(tunnels.items()):
            if peer != current:
                tunnel.transport.abort()
        if ANDROID:
            await asyncio.to_thread(remove_android_proxy)

    async def origin(reader, writer, route):
        try:
            raw = (await reader.readuntil(b"\r\n\r\n")).decode("latin1").split("\r\n")
            method, path, _ = raw[0].split()
            headers = {k.lower(): v.strip() for k, v in (line.split(":", 1) for line in raw[1:] if line)}
            cors = b"Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Private-Network: true\r\n"
            event = (route, path)
            websocket = headers.get("upgrade", "").lower() == "websocket"
            # Even a preflight on the wrong route is a leak. A preflight on
            # the right route is harmless, but never counts as a successful probe.
            valid_probe = (method == "GET" and websocket == path.endswith("/ws")
                           and (not websocket or "sec-websocket-key" in headers))
            if event not in phase() or (method != "OPTIONS" and not valid_probe):
                print("Unexpected request:", route, method, path, flush=True)
                unexpected.append(event)
                finished.set()
                return
            if method == "OPTIONS":
                writer.write(b"HTTP/1.1 204 No Content\r\n" + cors + b"Access-Control-Allow-Headers: *\r\n\r\n")
                await writer.drain()
                return
            print(route, path, flush=True)
            peer = writer.get_extra_info("peername")
            streaming = path.startswith("/proxied/")
            if path == "/cut":
                await interrupt(peer)
            seen.add(event)
            if websocket:
                writer.write(websocket_upgrade(headers) + b"\x81\x02ok")
            else:
                # Send enough data to flush WebView buffers, but promise
                # twice the length so even an EOF exposes the truncation.
                if streaming:
                    body, length = b"x" * 16384, 32768
                else:
                    body = b"cut" if path == "/cut" else b"ok"
                    length = len(body)
                writer.write(b"HTTP/1.1 200 OK\r\nConnection: close\r\nCache-Control: no-store\r\n" + cors
                             + b"Content-Length: " + str(length).encode() + b"\r\n\r\n" + body)
            await writer.drain()
            if streaming:
                pending[path] = peer
                try:
                    await reader.read(1)
                finally:
                    pending.pop(path, None)
            if path == "/finished":
                finished.set()
        except (asyncio.IncompleteReadError, ConnectionError):
            # WebViews can discard speculative connections on restart.
            return
        except Exception as error:
            print("Origin failed:", error, flush=True)
            unexpected.append(str(error))
            finished.set()
        finally:
            writer.close()

    async def onion_relay(reader, writer):
        # Terminate this exact domain locally. Never dial an onion or resolve DNS.
        nonlocal onion
        if onion is not None or ONION_EVENT not in phase():
            raise ValueError("Unexpected onion connection")
        onion = writer
        writer.write(b"\x05\x00\x00\x01\x7f\x00\x00\x01\x00\x00")
        raw = (await reader.readuntil(b"\r\n\r\n")).decode("latin1").split("\r\n")
        headers = {k.lower(): v.strip() for k, v in (line.split(":", 1) for line in raw[1:] if line)}
        if (raw[0] != "GET /relay HTTP/1.1" or headers.get("host") != ONION
                or headers.get("upgrade", "").lower() != "websocket"):
            raise ValueError("Invalid onion WebSocket upgrade")
        writer.write(websocket_upgrade(headers))
        # One short masked text frame from the native client, one unmasked reply.
        request = b'["REQ","probe",{}]'
        if await reader.readexactly(2) != bytes([0x81, 0x80 | len(request)]):
            raise ValueError("Invalid onion WebSocket frame")
        mask = await reader.readexactly(4)
        data = await reader.readexactly(len(request))
        if bytes(b ^ mask[i % 4] for i, b in enumerate(data)) != request:
            raise ValueError("Invalid onion relay request")
        reply = b'["EOSE","probe"]'
        writer.write(bytes([0x81, len(reply)]) + reply)
        await writer.drain()
        print(*ONION_EVENT, flush=True)
        seen.add(ONION_EVENT)
        if await reader.read(1):
            raise ValueError("Unexpected second onion frame")

    async def socks(reader, writer):
        upstream = None
        # Include handshakes still in progress when the proxy is cut.
        tunnels[writer] = None
        try:
            version, count = await reader.readexactly(2)
            methods = await reader.readexactly(count)
            if version != 5 or 0 not in methods: return
            writer.write(b"\x05\x00")
            version, cmd, _, kind = await reader.readexactly(4)
            if (version, cmd) != (5, 1): return
            if kind == 3:
                size = (await reader.readexactly(1))[0]
                host = (await reader.readexactly(size)).decode()
                if host == ONION:
                    if await reader.readexactly(2) != b"\x00\x50":
                        raise ValueError("Expected onion port 80")
                    await onion_relay(reader, writer)
                    return
                if host != HOST: return
            elif kind == 1:
                if await reader.readexactly(4) != ADDRESS: return
            else: return
            if int.from_bytes(await reader.readexactly(2), "big") != 19650: return
            remote, upstream = await asyncio.open_connection("127.0.0.1", 19652)
            if not proxy.is_serving(): return
            tunnels[writer] = upstream.get_extra_info("sockname")
            writer.write(b"\x05\x00\x00\x01\x7f\x00\x00\x01\x00\x00")
            async def copy(source, dest):
                while chunk := await source.read(16384):
                    dest.write(chunk)
                    await dest.drain()
            tasks = [asyncio.create_task(copy(reader, upstream)), asyncio.create_task(copy(remote, writer))]
            try:
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in tasks: task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        except (asyncio.IncompleteReadError, ConnectionError):
            return
        except Exception as error:
            print("SOCKS failed:", error, flush=True)
            unexpected.append(str(error))
            finished.set()
        finally:
            tunnels.pop(writer, None)
            writer.close()
            if upstream:
                upstream.close()

    direct = await asyncio.start_server(lambda r,w: origin(r,w,"direct"), "127.0.0.1", 19650, ssl=tls)
    behind = await asyncio.start_server(lambda r,w: origin(r,w,"proxy"), "127.0.0.1", 19652, ssl=tls)
    proxy = await asyncio.start_server(socks, "127.0.0.1", 19651)
    servers = (direct, behind, proxy)
    try:
        (root / "route-ready").touch()
        await asyncio.wait_for(exercise_android() if ANDROID else wait_for_result(), timeout)
    except TimeoutError:
        unexpected.append("Deadline exceeded")
        print("Timed out waiting for route observations. Next expected:", sorted(phase() - seen), flush=True)
    except (RuntimeError, subprocess.SubprocessError) as error:
        print("Route exercise failed:", error, flush=True)
        unexpected.append(str(error))
    finally:
        print("Missing observations:", sorted(expected - seen), flush=True)
        # Server.__aexit__ waits for every accepted socket, including idle
        # WebView preconnects. Close listeners first, then drop their clients.
        for server in servers:
            server.close()
            server.abort_clients()
        await asyncio.wait_for(asyncio.gather(*(s.wait_closed() for s in servers)), 5)
    return finished.is_set() and not unexpected and seen == expected

if __name__ == "__main__":
    # This fixture needs sockets only. Windows' proactor can raise WinError
    # 10054 during transport shutdown before detaching the client from its server.
    success = asyncio.run(run(Path(os.environ["RUNNER_TEMP"]), webview_only="--webview-only" in sys.argv),
                          loop_factory=asyncio.SelectorEventLoop)
    sys.exit(0 if success else 1)
