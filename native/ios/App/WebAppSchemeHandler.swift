// Adapted from RoboSats Exp. (AGPL-3.0).
import Foundation
import WebKit

final class WebAppSchemeHandler: NSObject, WKURLSchemeHandler {
    private let root = Bundle.main.resourceURL!.appendingPathComponent("WebApp")
    private let contentSecurityPolicy: String

    override init() {
        contentSecurityPolicy = (try? String(contentsOf: root.appendingPathComponent("native-csp.txt"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)) ?? "default-src 'none'"
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let requestURL = urlSchemeTask.request.url,
              requestURL.host == "localhost" else {
            urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
            return
        }

        let rawPath = requestURL.path == "/" ? "/index.html" : requestURL.path
        let relativePath = String(rawPath.drop(while: { $0 == "/" }))
        let fileURL = root.appendingPathComponent(relativePath).standardizedFileURL
        let resolvedURL: URL
        if fileURL.pathExtension.isEmpty && !FileManager.default.fileExists(atPath: fileURL.path) {
            resolvedURL = root.appendingPathComponent("index.html")
        } else {
            resolvedURL = fileURL
        }
        let rootPath = root.standardizedFileURL.path + "/"
        guard resolvedURL.path.hasPrefix(rootPath),
              let data = try? Data(contentsOf: resolvedURL),
              let response = HTTPURLResponse(
                url: requestURL,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: [
                    "Content-Type": mimeType(for: resolvedURL.pathExtension),
                    "Content-Security-Policy": contentSecurityPolicy,
                    "Cache-Control": ["index.html", "connection.html", "service.json"].contains(relativePath) ? "no-store" : "public, max-age=31536000, immutable"
                ]
              ) else {
            urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}

    private func mimeType(for fileExtension: String) -> String {
        switch fileExtension.lowercased() {
        case "html": "text/html; charset=utf-8"
        case "js": "application/javascript; charset=utf-8"
        case "css": "text/css; charset=utf-8"
        case "json": "application/json; charset=utf-8"
        case "wasm": "application/wasm"
        case "svg": "image/svg+xml"
        case "png": "image/png"
        case "webp": "image/webp"
        case "jpg", "jpeg": "image/jpeg"
        case "woff2": "font/woff2"
        default: "application/octet-stream"
        }
    }
}
