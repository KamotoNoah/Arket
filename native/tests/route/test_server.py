"""Exercise the route verifier with real TLS and half-open SOCKS clients."""
import asyncio
import contextlib
import io
import ssl
import subprocess
import tempfile
import unittest
from pathlib import Path

import server


class RouteServerTest(unittest.TestCase):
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

    async def exercise(self, request):
        ready = self.root / "route-ready"
        ready.unlink(missing_ok=True)
        verdict = asyncio.create_task(server.run(self.root, timeout=1 if request is None else 10))
        while not ready.exists():
            if verdict.done():
                self.fail(f"Server stopped before listening: {verdict.exception()}")
            await asyncio.sleep(0.01)

        # A WebView may connect speculatively and never send a CONNECT command.
        reader, idle = await asyncio.open_connection("127.0.0.1", 19651)
        client = None
        try:
            idle.write(b"\x05\x01\x00")
            self.assertEqual(await reader.readexactly(2), b"\x05\x00")
            if request:
                _, client = await asyncio.open_connection(
                    "127.0.0.1", 19650, ssl=self.tls, server_hostname=server.HOST)
                client.write(request + b" HTTP/1.1\r\nHost: route.arket.test\r\n\r\n")
                await client.drain()
            self.assertFalse(await asyncio.wait_for(verdict, 3))
        finally:
            if client:
                client.close()
            idle.close()

    def check_failure(self, request, expected):
        with contextlib.redirect_stdout(io.StringIO()) as log:
            asyncio.run(self.exercise(request), loop_factory=asyncio.SelectorEventLoop)
        self.assertIn(expected, log.getvalue())

    def test_idle_client_does_not_extend_deadline(self):
        self.check_failure(None, "Timed out waiting for route observations")

    def test_unexpected_direct_requests_fail_promptly(self):
        for request in (b"GET /proxied/ws", b"OPTIONS /interrupted/http", b"GET /finished"):
            with self.subTest(request=request):
                self.check_failure(request, "Unexpected request: direct " + request.decode())


if __name__ == "__main__":
    unittest.main()
