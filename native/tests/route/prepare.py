"""Prepare a disposable CI checkout. Release builds never use these test assets."""
import json
import struct
import sys
import zlib
from pathlib import Path

from server import ONION

platform = sys.argv[1]
native = Path("native")
fixture = native / "tests/route"
# The Android emulator maps this address to the host's loopback interface.
host = "10.0.2.2" if platform == "android" else "route.arket.test"
web = native / "ios/WebApp" if platform == "ios" else Path(".local/native-web")
web.mkdir(parents=True, exist_ok=True)
(web / "service.json").write_text(json.dumps({
    "relays": [f"wss://{host}:19650/"], "torRelays": [f"ws://{ONION}/relay"],
}))
for name in ["connection.html", "index.html"]:
    (web / name).write_text(
        '<!doctype html><title>Arket route regression</title>'
        '<script src="/diagnostics.js"></script><script src="/page.js" defer></script>'
    )
for name in ["diagnostics.js", "page.js", "probe.js"]:
    script = (fixture / name).read_text(encoding="utf-8").replace("route.arket.test", host)
    (web / name).write_text(script, encoding="utf-8")
config = native / "tauri.conf.json"
doc = json.loads(config.read_text())
csp = doc["app"]["security"]["csp"].replace("connect-src ", f"connect-src https://{host}:19650 ")
if platform == "ios":
    (web / "native-csp.txt").write_text(csp)
else:
    doc["app"]["security"]["csp"] = csp
    config.write_text(json.dumps(doc))

# Observe terminal JS errors even when IPC or SOCKS has failed. These hooks
# exist only in the test checkout and never grant the page a new command.
def insert_before(path, anchor, hook):
    source = path.read_text(encoding="utf-8")
    if source.count(anchor) != 1:
        raise RuntimeError(f"Expected one route diagnostics insertion point in {path}: {anchor}")
    if hook + anchor in source:
        return
    path.write_text(source.replace(anchor, hook + anchor), encoding="utf-8")


if platform == "ios":
    swift = native / "ios/App/Arket.swift"
    insert_before(swift, "    private var page: WKWebView?",
                  "    private var routeErrorObserver: NSKeyValueObservation?\n")
    insert_before(swift, "        next.load(", r'''        routeErrorObserver = next.observe(\.title, options: [.new]) { _, change in
            guard let title = change.newValue ?? nil, title.hasPrefix("ARKET_ROUTE_ERROR ") else { return }
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("route-error")
            try? title.write(to: file, atomically: true, encoding: .utf8)
        }
''')
else:
    # Android's app-private data directory is readable via run-as on a debug
    # APK. Desktop restarts through LaunchServices may drop runtime env vars.
    android = platform == "android"
    if android:
        # The OS can start a new process before adb ever sees an empty
        # pidof result. Identify the process that actually requested exit.
        insert_before(native / "android/ConnectionPlugin.kt", "        Process.killProcess(Process.myPid())",
                      '        File(activity.dataDir, "route-exit").writeText(Process.myPid().toString())\n')
    source = native / ("src/android.rs" if android else "src/linux.rs")
    directory = ('_window.state::<Connection>().directory' if android
                 else 'std::path::Path::new(env!("RUNNER_TEMP"))')
    insert_before(source, "        .on_navigation(move |url| {", f'''        .on_document_title_changed(|_window, title| {{
            if title.starts_with("ARKET_ROUTE_ERROR ") || title.starts_with("ARKET_ROUTE_STAGE ") {{
                let file = {directory}.join(if title.starts_with("ARKET_ROUTE_ERROR ") {{ "route-error" }} else {{ "route-stage" }});
                let pending = file.with_extension("pending");
                if std::fs::write(&pending, title).is_ok() {{
                    let _ = std::fs::rename(pending, file);
                }}
            }}
        }})
''')

# Both bundlers require a square icon even for a test-only shell.
def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

size = 1024 if platform == "ios" else 256
icon = native / ("ios/App/Assets.xcassets/AppIcon.appiconset/AppIcon.png" if platform == "ios" else "icons/icon.png")
icon.parent.mkdir(parents=True, exist_ok=True)
icon.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
                 + chunk(b"IDAT", zlib.compress((b"\0" + b"\x30\x30\x30\xff" * size) * size)) + chunk(b"IEND", b""))
