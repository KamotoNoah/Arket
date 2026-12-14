import SwiftUI
import UIKit
import Network
import WebKit

@main struct Arket: App {
    var body: some Scene { WindowGroup { WalletHost() } }
}

struct WalletHost: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> WalletController { WalletController() }
    func updateUIViewController(_ controller: WalletController, context: Context) {}
}

final class WalletController: UIViewController, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private var page: WKWebView?
    private var wallet = false
    private var starting = false
    private var failed = false
    private let selection = UISelectionFeedbackGenerator()
    private let press = UIImpactFeedbackGenerator(style: .light)
    private let outcome = UINotificationFeedbackGenerator()
    private let preference = "connection"
    private var choice: String? { UserDefaults.standard.string(forKey: preference) }

    override func viewDidLoad() {
        super.viewDidLoad()
        open(wallet: choice == "direct")
    }

    private func open(wallet: Bool, port: UInt16? = nil) {
        page?.configuration.userContentController.removeScriptMessageHandler(forName: "arket", contentWorld: .page)
        page?.stopLoading()
        page?.removeFromSuperview()
        page = nil
        self.wallet = wallet
        let config = WKWebViewConfiguration()
        if let port {
            var proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!))
            proxy.allowFailover = false
            config.websiteDataStore.proxyConfigurations = [proxy]
        } else if wallet {
            config.websiteDataStore.proxyConfigurations = []
        }
        config.setURLSchemeHandler(WebAppSchemeHandler(), forURLScheme: "arket")
        let bridge = config.userContentController
        bridge.addScriptMessageHandler(self, contentWorld: .page, name: "arket")
        let script = """
        window.arketMobileShell=true;
        window.arketTorRoute=\(port != nil);
        window.__TAURI__={core:{invoke:(command,args={})=>window.webkit.messageHandlers.arket.postMessage({command,args})}};
        """
        bridge.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let next = WKWebView(frame: view.bounds, configuration: config)
        next.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        next.navigationDelegate = self
        view.addSubview(next)
        page = next
        let path = wallet ? "index.html" : "connection.html"
        next.load(URLRequest(url: URL(string: "arket://localhost/\(path)")!))
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let allowed = url?.scheme == "arket" && url?.host == "localhost" &&
            navigationAction.targetFrame?.isMainFrame == true && (wallet || url?.path == "/connection.html")
        decisionHandler(allowed ? .allow : .cancel)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.webView === page, message.frameInfo.isMainFrame,
              message.frameInfo.securityOrigin.protocol == "arket", message.frameInfo.securityOrigin.host == "localhost",
              let body = message.body as? [String: Any] else { replyHandler(nil, "Invalid caller"); return }
        switch body["command"] as? String {
        case "open_telegram" where wallet && !starting:
            guard view.window?.windowScene?.activationState == .foregroundActive,
                  message.frameInfo.request.url?.path == "/index.html",
                  let args = body["args"] as? [String: Any],
                  let link = args["link"] as? String,
                  link.range(of: #"\Ahttps://t\.me/[A-Za-z][A-Za-z0-9_]{4,31}\?start=[A-Za-z0-9_-]{43}\z"#,
                             options: .regularExpression) != nil,
                  let url = URL(string: link) else { replyHandler(nil, "Invalid Telegram link"); return }
            UIApplication.shared.open(url, options: [:]) { opened in
                replyHandler(nil, opened ? nil : "Could not open Telegram")
            }
        case "trade_haptic" where wallet:
            guard view.window?.windowScene?.activationState == .foregroundActive,
                  let args = body["args"] as? [String: Any] else { replyHandler(nil, nil); return }
            switch args["kind"] as? String {
            case "tick": selection.selectionChanged()
            case "press": press.impactOccurred()
            case "confirm": outcome.notificationOccurred(.success)
            case "reject": outcome.notificationOccurred(.error)
            default: replyHandler(nil, "Unknown trade feedback"); return
            }
            replyHandler(nil, nil)
        case "connection_choice":
            let status = wallet ? "running" : failed ? "offline" : choice == "tor" ? "starting" : "first"
            replyHandler([choice ?? "", status], nil)
        case "tor_progress":
            let progress = arti_mobile_bootstrap_progress()
            replyHandler([Int(progress), "Tor", progress == 100], nil)
        case "leave_wallet" where wallet && !starting:
            UserDefaults.standard.removeObject(forKey: preference)
            replyHandler(nil, nil)
            open(wallet: false)
            arti_mobile_destroy()
        case "set_connection" where !starting:
            guard let args = body["args"] as? [String: Any], let route = args["choice"] as? String,
                  ["direct","tor"].contains(route) else { replyHandler(nil, "Invalid connection"); return }
            UserDefaults.standard.set(route, forKey: preference)
            failed = false
            if route == "direct" {
                replyHandler(nil, nil)
                open(wallet: true)
                arti_mobile_destroy()
                return
            }
            if wallet {
                // Replace the old wallet before starting a different circuit.
                replyHandler(nil, nil)
                open(wallet: false)
                return
            }
            starting = true
            page?.isUserInteractionEnabled = false
            let path = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("tor").path
            DispatchQueue.global(qos: .userInitiated).async {
                arti_mobile_destroy()
                let port = path.withCString { arti_mobile_initialize($0) } == 0 ? arti_mobile_start_socks_proxy(0) : -1
                DispatchQueue.main.async {
                    self.starting = false
                    self.page?.isUserInteractionEnabled = true
                    guard let endpoint = UInt16(exactly: port), endpoint > 0 else {
                        self.failed = true
                        replyHandler(nil, "Could not start Tor.")
                        return
                    }
                    replyHandler(nil, nil)
                    self.open(wallet: true, port: endpoint)
                }
            }
        default: replyHandler(nil, "Unavailable command")
        }
    }
}
