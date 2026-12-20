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

    async def start(self, timeout=10):
        ready = self.root / "route-ready"
        ready.unlink(missing_ok=True)
        self.log = self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.verdict = asyncio.create_task(server.run(self.root, timeout=timeout))
        self.addAsyncCleanup(self.stop, self.verdict)
        while not ready.exists():
            if self.verdict.done():
                self.fail(f"Server stopped before listening: {self.verdict.exception()}")
            await asyncio.sleep(0.01)

    async def stop(self, verdict):
        verdict.cancel()
        await asyncio.gather(verdict, return_exceptions=True)

    async def request(self, path, *, proxy=False, method="GET"):
        if proxy:
            reader, writer = await asyncio.open_connection("127.0.0.1", 19651)
            self.addCleanup(writer.close)
            writer.write(b"\x05\x01\x00")
            self.assertEqual(await reader.readexactly(2), b"\x05\x00")
            host = server.HOST.encode()
            writer.write(b"\x05\x01\x00\x03" + bytes([len(host)]) + host + (19650).to_bytes(2, "big"))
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

    async def live_pair(self):
        await self.start()
        await self.direct_pair("direct")
        http, _ = await self.request("/proxied/http", proxy=True)
        self.assertIn(b"Content-Length: 32768", await http.readuntil(b"\r\n\r\n"))
        self.assertEqual(await http.readexactly(16384), b"x" * 16384)
        ws, client = await self.request("/proxied/ws", proxy=True)
        self.assertIn(b"101 Switching Protocols", await ws.readuntil(b"\r\n\r\n"))
        self.assertEqual(await ws.readexactly(4), b"\x81\x02ok")
        return http, ws, client

    async def test_cut_drops_both_live_tunnels_and_allows_direct_recovery(self):
        async with asyncio.timeout(5):
            http, ws, _ = await self.live_pair()
            ack, _ = await self.request("/cut", proxy=True)
            self.assertTrue((await ack.read()).endswith(b"\r\n\r\ncut"))
            for reader in (http, ws):
                self.assertEqual(await reader.read(), b"")
            with self.assertRaises(ConnectionRefusedError):
                await asyncio.open_connection("127.0.0.1", 19651)
            await self.direct_pair("recovered")
            await self.request("/finished")
            self.assertTrue(await self.verdict, self.log.getvalue())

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
