"""Run the publication step against a disposable release with no credentials."""

import json
import os
import re
import subprocess
import tempfile
import threading
import unittest
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import workflows


class ReleaseTests(unittest.TestCase):
    def test_downloads_and_concurrent_release_creation(self):
        steps = workflows.read(Path(".forgejo/workflows/release.yml"))["jobs"]["build"]["steps"]
        publish = steps[-1]["run"]
        tag = "v1.2.3"

        class Fixture(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def release(self):
                requests.append((self.command, self.path))
                self.send_response(next(responses))
                self.end_headers()
                self.wfile.write(json.dumps({"tag_name": returned_tag, "id": 27}).encode())

            do_GET = release

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                if self.path == "/releases":
                    return self.release()
                url = urlsplit(self.path)
                requests.append((self.command, url.path))
                name, = parse_qs(url.query)["name"]
                message = BytesParser().parsebytes(b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + body)
                part, = message.get_payload()
                if Path(name).name != name or part.get_filename() != name:
                    return self.send_error(400)
                (download / name).write_bytes(part.get_payload(decode=True))
                self.send_response(201)
                self.end_headers()

        server = HTTPServer(("127.0.0.1", 0), Fixture)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        script, changes = re.subn(r'https://codeberg\.org/api/v1/repos/[^"\s]+', f"http://127.0.0.1:{server.server_port}", publish)
        self.assertEqual(changes, 1)
        with tempfile.TemporaryDirectory() as work:
            dist = Path(work, "dist")
            (dist / "web").mkdir(parents=True)
            (dist / "stale.tar.gz").touch()
            for network, codes, returned_tag, success in [
                ("mainnet", [404, 201], tag, True),
                ("mutinynet", [404, 409, 200], tag, True),
                ("mainnet", [404, 422, 200], tag, True),
                ("mutinynet", [200], tag, True),
                ("mainnet", [503], tag, False),
                ("mainnet", [200], "other", False),
            ]:
                with self.subTest(network=network, codes=codes, tag=returned_tag):
                    requests, responses = [], iter(codes)
                    download = Path(tempfile.mkdtemp(dir=work))
                    files = [f"{network}-web.tar.gz", f"arket-{network}-linux-amd64"]
                    for name in files:
                        (dist / name).write_bytes(name.encode())
                    result = subprocess.run(["bash", "-c", script], cwd=work, timeout=10, capture_output=True,
                                            env={"PATH": os.environ["PATH"], "TOKEN": "fixture", "TAG": tag, "NETWORK": network})
                    self.assertEqual(result.returncode == 0, success, result.stderr)
                    expected = [("GET", f"/releases/tags/{tag}"), ("POST", "/releases"), ("GET", f"/releases/tags/{tag}")]
                    self.assertEqual(requests, expected[:len(codes)] + [("POST", "/releases/27/assets")] * (3 if success else 0))
                    if success:
                        manifest = f"SHA256SUMS-{network}.txt"
                        self.assertCountEqual([p.name for p in download.iterdir()], [*files, manifest])
                        self.assertCountEqual([line.split()[1] for line in (download / manifest).read_text().splitlines()], files)
                        subprocess.run(["sha256sum", "-c", manifest], cwd=download, check=True, capture_output=True)
