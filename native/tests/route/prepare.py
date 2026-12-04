"""Prepare a disposable CI checkout. Release builds never use these test assets."""
import json
import shutil
import struct
import sys
import zlib
from pathlib import Path

platform = sys.argv[1]
native = Path("native")
fixture = native / "tests/route"
web = native / "ios/WebApp" if platform == "ios" else Path(".local/native-web")
web.mkdir(parents=True, exist_ok=True)
for name in ["connection.html", "index.html"]:
    (web / name).write_text('<!doctype html><title>Arket route regression</title><script src="/page.js" defer></script>')
for name in ["page.js", "probe.js"]:
    shutil.copyfile(fixture / name, web / name)
config = native / ("tauri.linux.conf.json" if platform == "linux" else "tauri.conf.json")
doc = json.loads(config.read_text())
csp = doc["app"]["security"]["csp"].replace("connect-src ", "connect-src https://route.arket.test:19650 ")
if platform == "ios":
    (web / "native-csp.txt").write_text(csp)
else:
    doc["app"]["security"]["csp"] = csp
    config.write_text(json.dumps(doc))

# Both bundlers require a square icon even for a test-only shell.
def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

size = 1024 if platform == "ios" else 256
icon = native / ("ios/App/Assets.xcassets/AppIcon.appiconset/AppIcon.png" if platform == "ios" else "icons/icon.png")
icon.parent.mkdir(parents=True, exist_ok=True)
icon.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
                 + chunk(b"IDAT", zlib.compress((b"\0" + b"\x30\x30\x30\xff" * size) * size)) + chunk(b"IEND", b""))
