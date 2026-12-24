import SwiftUI
import UIKit
import Network
import WebKit
import UniformTypeIdentifiers

@main struct Arket: App {
    @UIApplicationDelegateAdaptor(TradeNotices.self) private var notices
    var body: some Scene {
        WindowGroup { WalletHost().onOpenURL { WalletController.receive($0) } }
    }
}

struct WalletHost: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> WalletController { WalletController() }
    func updateUIViewController(_ controller: WalletController, context: Context) {}
}

final class WalletController: UIViewController, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private static var incoming: PaymentInput?
    private static let payment = Notification.Name("ArketPayment")
    static func receive(_ url: URL) {
        if url.scheme?.lowercased() == "arket-trade" {
            TradeNotices.open(url)
            return
        }
        guard let request = PaymentInput(link: url), incoming?.current != true else { return }
        incoming = PaymentInbox.shared.take() ?? request
        NotificationCenter.default.post(name: payment, object: nil)
    }
    private var page: WKWebView?
    private var torPort: UInt16?
    private var onionRelay: OnionRelay?
    private let vault = DeviceVault()
    private let monitor = NWPathMonitor()
    private var lastPath: NWPath?
    private var protectedScreen = false
    private var inactive = false
    private var backgrounded = false
    private var deviceLocked = false
    private var wallet = false
    private var starting = false
    private var failed = false
    private let selection = UISelectionFeedbackGenerator()
    private let press = UIImpactFeedbackGenerator(style: .light)
    private let outcome = UINotificationFeedbackGenerator()
    private let preference = "connection"
    private var choice: String? {
        guard let saved = UserDefaults.standard.string(forKey: preference),
              InstalledRoutes.choices.contains(saved) else { return nil }
        return saved
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(tap), name: TradeNotices.tapped, object: nil)
        center.addObserver(self, selector: #selector(paymentReady), name: Self.payment, object: nil)
        center.addObserver(self, selector: #selector(cover), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(paused), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(resume), name: UIApplication.didBecomeActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(lock), name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
        center.addObserver(self, selector: #selector(refreshCover), name: UIScreen.capturedDidChangeNotification, object: nil)
        monitor.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async {
                guard let self else { return }
                defer { self.lastPath = path }
                guard let previous = self.lastPath, previous != path else { return }
                self.signal(path.status == .satisfied ? "network" : "offline")
            }
        }
        monitor.start(queue: DispatchQueue(label: "org.arket.route"))
        open(wallet: choice == "direct")
    }

    deinit { monitor.cancel() }

    private func signal(_ name: String) {
        guard wallet else { return }
        page?.evaluateJavaScript("window.dispatchEvent(new Event('arket-\(name)'))")
    }

    @objc private func refreshCover() {
        // UIKit snapshots the app after it resigns active. Also cover secrets
        // during screen recording and mirroring. iOS has no screenshot veto.
        page?.isHidden = inactive || deviceLocked || (protectedScreen && UIScreen.main.isCaptured)
    }

    @objc private func cover() { inactive = true; refreshCover() }
    @objc private func tap() { signal("notice-tap") }
    @objc private func paymentReady() { signal("request-ready") }
    @objc private func paused() {
        backgrounded = true
        vault.cancel()
        signal("suspend")
        cover()
    }

    @objc private func lock() {
        deviceLocked = true
        refreshCover()
        vault.cancel()
        signal("lock")
    }

    @objc private func resume() {
        guard UIApplication.shared.isProtectedDataAvailable else { lock(); return }
        inactive = false
        if deviceLocked, wallet, let current = page {
            // WebKit may have been suspended before it received the first event.
            current.evaluateJavaScript("window.dispatchEvent(new Event('arket-lock'))") { [weak self] _, _ in
                guard let self, !self.inactive, UIApplication.shared.isProtectedDataAvailable else { return }
                self.deviceLocked = false
                self.refreshCover()
            }
        } else {
            deviceLocked = false
            refreshCover()
        }
        if backgrounded { signal("wake") }
        paymentReady()
        backgrounded = false
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard page === webView else { return }
        onionRelay = nil
        vault.cancel()
        webView.reload()
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if page === webView { onionRelay = nil }
    }

    private func open(wallet: Bool, port: UInt16? = nil) {
        onionRelay = nil
        torPort = port
        vault.cancel()
        protectedScreen = false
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
        refreshCover()
        let path = wallet ? "index.html" : "connection.html"
        next.load(URLRequest(url: URL(string: "arket://localhost/\(path)")!))
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let allowed = url?.scheme == "arket" && url?.host == "localhost" && url?.port == nil &&
            navigationAction.targetFrame?.isMainFrame == true && url?.path == (wallet ? "/index.html" : "/connection.html")
        decisionHandler(allowed ? .allow : .cancel)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.webView === page, message.frameInfo.isMainFrame,
              message.frameInfo.securityOrigin.protocol == "arket", message.frameInfo.securityOrigin.host == "localhost",
              message.frameInfo.request.url?.path == (wallet ? "/index.html" : "/connection.html"),
              let body = message.body as? [String: Any] else { replyHandler(nil, "Invalid caller"); return }
        let args = body["args"] as? [String: Any] ?? [:]
        let active = wallet && !starting && view.window?.windowScene?.activationState == .foregroundActive
        switch body["command"] as? String {
        case "onion_relay" where wallet && !starting:
            guard let port = torPort, let request = args["request"] as? [String: Any] else {
                replyHandler(nil, "Open the Tor wallet first.")
                return
            }
            if onionRelay == nil { onionRelay = OnionRelay(port: port) }
            guard let relay = onionRelay else { replyHandler(nil, "Onion relay unavailable"); return }
            relay.invoke(request, reply: replyHandler)
        case "take_payment_request" where wallet && !starting:
            let current = [Self.incoming, PaymentInbox.shared.take()].compactMap { $0 }.filter { $0.current }
                .min { $0.received < $1.received }
            Self.incoming = nil
            if let current { replyHandler(["text": current.text], nil) }
            else { replyHandler([String: String](), nil) }
        case "trade_notification" where wallet && !starting:
            Task { @MainActor in
                guard message.webView === page, wallet else { replyHandler(nil, "Wallet closed"); return }
                do { try await TradeNotices.run(args, reply: replyHandler) }
                catch { replyHandler(nil, "Trade notifications unavailable") }
            }
        case "sync_reminders" where wallet && !starting:
            guard let events = args["events"] as? [[String: Any]] else { replyHandler(nil, "Invalid deadlines"); return }
            Task { @MainActor in
                guard message.webView === page, wallet else { replyHandler(nil, "Wallet closed"); return }
                do { try await TradeNotices.schedule(events); replyHandler(nil, nil) }
                catch { replyHandler(nil, "Could not schedule reminders") }
            }
        case "device_vault" where wallet && !starting:
            vault.run(args, reply: replyHandler)
        case "protect_screen" where wallet:
            protectedScreen = args["active"] as? Bool == true
            refreshCover()
            replyHandler(nil, nil)
        case "copy_private" where active:
            guard let text = args["text"] as? String, (1...16384).contains(text.utf8.count)
            else { replyHandler(nil, "Could not copy"); return }
            UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: text]],
                options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(60)])
            replyHandler(nil, nil)
        case "share_payment_request" where active:
            guard let text = args["text"] as? String, (1...65536).contains(text.utf8.count),
                  presentedViewController == nil else { replyHandler(nil, "Sharing unavailable"); return }
            let sheet = UIActivityViewController(activityItems: [text], applicationActivities: nil)
            sheet.popoverPresentationController?.sourceView = view
            sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
            present(sheet, animated: true)
            replyHandler(nil, nil)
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
            let saved = choice
            let status = wallet ? "running" : failed ? "offline" : saved == "tor" ? "starting" : "first"
            let route: Any = saved ?? NSNull()
            replyHandler([
                "saved": route, "status": status,
                "torAvailable": InstalledRoutes.choices.contains("tor"),
                "directAvailable": InstalledRoutes.choices.contains("direct"),
                "processRoute": wallet ? route : NSNull()
            ], nil)
        case "tor_progress":
            let progress = arti_mobile_bootstrap_progress()
            replyHandler([Int(progress), "Tor", progress == 100], nil)
        case "leave_wallet" where wallet && !starting:
            TradeNotices.reset()
            Self.incoming = nil
            PaymentInbox.shared.clear()
            UserDefaults.standard.removeObject(forKey: preference)
            replyHandler(nil, nil)
            open(wallet: false)
            arti_mobile_destroy()
        case "set_connection" where !starting:
            guard let args = body["args"] as? [String: Any], let route = args["choice"] as? String,
                  InstalledRoutes.choices.contains(route) else { replyHandler(nil, "Invalid connection"); return }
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
