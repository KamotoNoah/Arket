"""Exercise the route verifier with real TLS and half-open SOCKS clients."""
import asyncio
import contextlib
import io
import ssl
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import server


class RouteServerTest(unittest.IsolatedAsyncioTestCase):
    loop_factory = asyncio.SelectorEventLoop

    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        cls.root = Path(directory.name)
        cert = cls.root / "route.crt"
        subprocess.run([
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-config", Path(__file__).with_name("cert.cnf"),
            "-keyout", cls.root / "route.key", "-out", cert,
        ], check=True, capture_output=True)
        cls.tls = ssl.create_default_context(cafile=str(cert))

    async def start(self, timeout=10, *, webview_only=False):
        ready = self.root / "route-ready"
        ready.unlink(missing_ok=True)
        self.log = self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.verdict = asyncio.create_task(server.run(self.root, timeout=timeout, webview_only=webview_only))
        self.addAsyncCleanup(self.stop, self.verdict)
        while not ready.exists():
            if self.verdict.done():
                self.fail(f"Server stopped before listening: {self.verdict.exception()}")
            await asyncio.sleep(0.01)

    async def stop(self, verdict):
        verdict.cancel()
        await asyncio.gather(verdict, return_exceptions=True)

    async def socks(self, hostname, port):
        reader, writer = await asyncio.open_connection("127.0.0.1", 19651)
        self.addCleanup(writer.close)
        writer.write(b"\x05\x01\x00")
        self.assertEqual(await reader.readexactly(2), b"\x05\x00")
        host = hostname.encode()
        writer.write(b"\x05\x01\x00\x03" + bytes([len(host)]) + host + port.to_bytes(2, "big"))
        return reader, writer

    async def request(self, path, *, proxy=False, method="GET"):
        if proxy:
            reader, writer = await self.socks(server.HOST, 19650)
            self.assertEqual((await reader.readexactly(10))[:2], b"\x05\x00")
            await writer.start_tls(self.tls, server_hostname=server.HOST)
        else:
            reader, writer = await asyncio.open_connection(
                "127.0.0.1", 19650, ssl=self.tls, server_hostname=server.HOST)
            self.addCleanup(writer.close)
        headers = f"{method} {path} HTTP/1.1\r\nHost: {server.HOST}\r\n"
        if path.endswith("/ws"):
            headers += "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
        writer.write((headers + "\r\n").encode())
        await writer.drain()
        return reader, writer

    async def test_idle_client_does_not_extend_deadline(self):
        await self.start(timeout=1)
        # A WebView may connect speculatively and never send a CONNECT command.
        reader, idle = await asyncio.open_connection("127.0.0.1", 19651)
        self.addCleanup(idle.close)
        idle.write(b"\x05\x01\x00")
        self.assertEqual(await reader.readexactly(2), b"\x05\x00")
        self.assertFalse(await asyncio.wait_for(self.verdict, 3))
        self.assertIn("Timed out waiting for route observations", self.log.getvalue())

    async def test_unexpected_direct_requests_fail_promptly(self):
        for method, path in (("GET", "/proxied/ws"), ("OPTIONS", "/interrupted/http"), ("GET", "/finished")):
            with self.subTest(path=path):
                await self.start()
                await self.request(path, method=method)
                self.assertFalse(await asyncio.wait_for(self.verdict, 3))
                self.assertIn(f"Unexpected request: direct {method} {path}", self.log.getvalue())

    async def direct_pair(self, phase):
        for endpoint, body in (("http", b"ok"), ("ws", b"\x81\x02ok")):
            reader, _ = await self.request(f"/{phase}/{endpoint}")
            await reader.readuntil(b"\r\n\r\n")
            self.assertEqual(await reader.readexactly(len(body)), body)

    async def native_onion(self):
        reader, writer = await self.socks(server.ONION, 80)
        self.assertEqual((await reader.readexactly(10))[:2], b"\x05\x00")
        writer.write(f"GET /relay HTTP/1.1\r\nHost: {server.ONION}\r\nUpgrade: websocket\r\n"
                     "Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n".encode())
        self.assertIn(b"101 Switching Protocols", await reader.readuntil(b"\r\n\r\n"))
        request = b'["REQ","probe",{}]'
        mask = b"mask"
        writer.write(bytes([0x81, 0x80 | len(request)]) + mask
                     + bytes(b ^ mask[i % 4] for i, b in enumerate(request)))
        reply = b'\x81\x10["EOSE","probe"]'
        self.assertEqual(await reader.readexactly(len(reply)), reply)
        return reader, writer

    async def live_pair(self, *, webview_only=False):
        await self.start(webview_only=webview_only)
        await self.direct_pair("direct")
        return await self.proxied_pair(webview_only=webview_only)

    async def proxied_pair(self, *, webview_only=False):
        if not webview_only:
            self.onion, self.onion_writer = await self.native_onion()
        http, _ = await self.request("/proxied/http", proxy=True)
        self.assertIn(b"Content-Length: 32768", await http.readuntil(b"\r\n\r\n"))
        self.assertEqual(await http.readexactly(16384), b"x" * 16384)
        ws, client = await self.request("/proxied/ws", proxy=True)
        self.assertIn(b"101 Switching Protocols", await ws.readuntil(b"\r\n\r\n"))
        self.assertEqual(await ws.readexactly(4), b"\x81\x02ok")
        return http, ws, client

    async def test_cut_drops_all_live_tunnels_and_allows_direct_recovery(self):
        async with asyncio.timeout(5):
            http, ws, _ = await self.live_pair()
            ack, _ = await self.request("/cut", proxy=True)
            self.assertTrue((await ack.read()).endswith(b"\r\n\r\ncut"))
            for reader in (http, ws, self.onion):
                self.assertEqual(await reader.read(), b"")
            with self.assertRaises(ConnectionRefusedError):
                await asyncio.open_connection("127.0.0.1", 19651)
            await self.direct_pair("recovered")
            await self.request("/finished")
            self.assertTrue(await self.verdict, self.log.getvalue())

    async def test_webview_only_requires_explicit_opt_in(self):
        async with asyncio.timeout(5):
            await self.start()
            await self.direct_pair("direct")
            await self.request("/proxied/http", proxy=True)
            self.assertFalse(await self.verdict)
            self.assertIn("Missing observations:", self.log.getvalue())
            self.assertIn("/relay", self.log.getvalue())
            await self.live_pair(webview_only=True)
            ack, _ = await self.request("/cut", proxy=True)
            self.assertTrue((await ack.read()).endswith(b"\r\n\r\ncut"))
            await self.direct_pair("recovered")
            await self.request("/finished")
            self.assertTrue(await self.verdict, self.log.getvalue())

    async def test_onion_cannot_use_tls_port_or_open_in_direct_phase(self):
        for direct in (True, False):
            with self.subTest(direct=direct):
                await self.start()
                if not direct:
                    await self.direct_pair("direct")
                await self.socks(server.ONION, 80 if direct else 443)
                self.assertFalse(await asyncio.wait_for(self.verdict, 3))
                message = "Unexpected onion connection" if direct else "Expected onion port 80"
                self.assertIn(message, self.log.getvalue())

    async def test_cut_requires_the_native_socket_to_remain_open(self):
        async with asyncio.timeout(5):
            await self.live_pair()
            self.onion_writer.close()
            await self.onion_writer.wait_closed()
            await self.request("/cut", proxy=True)
            self.assertFalse(await self.verdict)
            self.assertIn("Expected a live native onion WebSocket", self.log.getvalue())

    async def test_cut_after_one_tunnel_closed_is_invalid(self):
        async with asyncio.timeout(5):
            _, _, client = await self.live_pair()
            client.close()
            await client.wait_closed()
            await self.request("/cut", proxy=True)
            self.assertFalse(await self.verdict)
            self.assertIn("Expected live HTTP, WebSocket and /cut", self.log.getvalue())

    async def test_bypass_or_early_finish_after_cut_fails(self):
        for path in ("/interrupted/http", "/interrupted/ws", "/finished"):
            with self.subTest(path=path):
                async with asyncio.timeout(5):
                    await self.live_pair()
                    ack, _ = await self.request("/cut", proxy=True)
                    self.assertTrue((await ack.read()).endswith(b"\r\n\r\ncut"))
                    await self.request(path)
                    self.assertFalse(await self.verdict)
                    self.assertIn(f"Unexpected request: direct GET {path}", self.log.getvalue())

    async def test_local_error_aborts_before_timeout(self):
        failure = self.root / "route-error"
        self.addCleanup(failure.unlink)
        await self.start()
        failure.write_text("ARKET_ROUTE_ERROR interrupted: transport deadline exceeded")
        self.assertFalse(await asyncio.wait_for(self.verdict, 3))
        self.assertIn("WebView: ARKET_ROUTE_ERROR interrupted:", self.log.getvalue())

    async def android_through_cut(self):
        launches = asyncio.Queue()
        loop = asyncio.get_running_loop()

        def start(phase):
            state.return_value = {
                "direct": ("101", "direct", "unset", ""),
                "tor": ("102", "tor", "101", ""),
                "recovered": ("103", "direct", "102", ""),
            }[phase]
            loop.call_soon_threadsafe(launches.put_nowait, phase)

        self.enterContext(patch.object(server, "ANDROID", True))
        launch = self.enterContext(patch.object(server, "start_android", side_effect=start))
        state = self.enterContext(patch.object(server, "android_state"))
        remove = self.enterContext(patch.object(server, "remove_android_proxy"))
        await self.start()
        self.assertEqual(await asyncio.wait_for(launches.get(), 3), "direct")
        await self.direct_pair("direct")
        state.return_value = ("stopped", "tor", "101", "")
        self.assertEqual(await asyncio.wait_for(launches.get(), 3), "tor")
        await self.proxied_pair()
        ack, _ = await self.request("/cut", proxy=True)
        self.assertTrue((await ack.read()).endswith(b"\r\n\r\ncut"))
        remove.assert_called_once_with()
        return state, launch, launches

    async def test_android_switches_after_observed_traffic_and_persisted_choices(self):
        state, launch, launches = await self.android_through_cut()
        # A replacement PID is already present. A boolean pidof loop
        # never observes the gap and would wait until the server died.
        state.return_value = ("103", "direct", "102", "")
        self.assertEqual(await asyncio.wait_for(launches.get(), 3), "recovered")
        self.assertEqual(launch.call_count, 3)
        await self.direct_pair("recovered")
        self.assertFalse(self.verdict.done())
        await self.request("/finished")
        self.assertTrue(await self.verdict, self.log.getvalue())

    async def test_android_early_exit_adb_error_and_webview_error_are_distinct(self):
        for result, message in [
            (("stopped", "tor", "unset", ""), "Unexpected Android exit during direct"),
            (("stopped", "tor", "101", ""), "Unexpected Android handoff during direct"),
            (("101", "tor", "101", ""), "Android app did not exit during direct"),
            (subprocess.CalledProcessError(1, ["adb", "shell"]), "non-zero exit status"),
            (("101", "direct", "unset", "ARKET_ROUTE_ERROR direct: HTTP failed"), "WebView: ARKET_ROUTE_ERROR direct: HTTP failed"),
        ]:
            with self.subTest(message=message), patch.object(server, "ANDROID", True), \
                    patch.object(server, "ANDROID_EXIT_TIMEOUT", 0), \
                    patch.object(server, "start_android") as launch, patch.object(server, "android_state", side_effect=[result]):
                await self.start()
                self.assertFalse(await asyncio.wait_for(self.verdict, 3))
                launch.assert_called_once_with("direct")
                self.assertIn(message, self.log.getvalue())
                self.assertIn("Missing observations:", self.log.getvalue())

    async def test_android_cut_alone_cannot_start_recovery(self):
        # Replay the first six observations. Even a saved Direct preference
        # cannot stand in for the Tor process actually exiting.
        with patch.object(server, "ANDROID_EXIT_TIMEOUT", 2):
            state, launch, _ = await self.android_through_cut()
            state.return_value = ("102", "direct", "102", "ARKET_ROUTE_STAGE switch to direct")
            self.assertFalse(await asyncio.wait_for(self.verdict, 4))
            self.assertEqual(launch.call_count, 2)
            self.assertIn("Android app did not exit during tor: pid=102, saved=direct", self.log.getvalue())
            self.assertIn("Missing observations: [('direct', '/finished'), ('direct', '/recovered/http'), "
                          "('direct', '/recovered/ws')]", self.log.getvalue())

    async def test_android_server_failure_while_app_is_running_prevents_reopen(self):
        _, launch, _ = await self.android_through_cut()
        await self.request("/finished")
        self.assertFalse(await asyncio.wait_for(self.verdict, 3))
        self.assertEqual(launch.call_count, 2)
        self.assertIn("Unexpected request: direct GET /finished", self.log.getvalue())

    def test_android_reverse_must_disappear(self):
        with patch.object(subprocess, "run") as run, patch.object(subprocess, "check_output") as listing:
            listing.return_value = "emulator tcp:196510 tcp:196510\n"
            server.remove_android_proxy()
            run.assert_called_once_with(["adb", "reverse", "--remove", "tcp:19651"], check=True, timeout=4)
            listing.return_value = "emulator tcp:19651 tcp:19651\n"
            with self.assertRaisesRegex(RuntimeError, "still active"):
                server.remove_android_proxy()


if __name__ == "__main__":
    unittest.main()
