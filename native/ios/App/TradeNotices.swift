import UIKit
import UserNotifications

// The system owns the timers. This delegate also receives cold-start taps
// before there is a web page or an unlocked wallet to resolve them.
final class TradeNotices: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static let tapped = Notification.Name("ArketNoticeTap")
    @MainActor private static var activation = TradeActivation()
    @MainActor private static var leftWallet: ContinuousClock.Instant?
    private static let center = UNUserNotificationCenter.current()
    private static let test = "trade-test"
    private static var active = false
    private static let copy: [String: [String]] = {
        guard let url = Bundle.main.url(forResource: "notice-content", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return [:] }
        return (try? JSONDecoder().decode([String: [String]].self, from: data)) ?? [:]
    }()

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        Self.center.delegate = self
        return true
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler done: @escaping () -> Void) {
        let received = ContinuousClock.Instant.now
        DispatchQueue.main.async {
            defer { done() }
            if let left = Self.leftWallet, received <= left { return }
            guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
            let tag = response.notification.request.content.userInfo["tag"] as? String
            Self.activation.tap(tag)
            NotificationCenter.default.post(name: Self.tapped, object: nil)
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notice: UNNotification,
                                withCompletionHandler show: @escaping (UNNotificationPresentationOptions) -> Void) {
        DispatchQueue.main.async {
            show(!Self.active || notice.request.identifier == Self.test ? [.banner, .sound, .list] : [])
        }
    }

    @MainActor static func open(_ url: URL) {
        guard activation.open(url) else { return }
        NotificationCenter.default.post(name: tapped, object: nil)
    }

    private static func content(_ kind: String, tag: String?) throws -> UNMutableNotificationContent {
        guard let text = copy[kind], text.count == 2 else { throw CocoaError(.coderInvalidValue) }
        let message = UNMutableNotificationContent()
        message.title = text[0]
        message.body = text[1]
        message.sound = .default
        if let tag, TradeActivation.valid(tag) { message.userInfo = ["tag": tag] }
        return message
    }

    @MainActor private static var revision = 0
    @MainActor private static var lastReset = 0
    @MainActor private static var issued = 0
    @MainActor private static var displayed = (sequence: 0, id: String?.none)
    @MainActor private static var plan: [String: [String: Any]] = [:]

    private static func isReminder(_ request: UNNotificationRequest) -> Bool {
        request.trigger != nil && TradeActivation.valid(request.content.userInfo["tag"] as? String)
    }

    @MainActor private static func clearDelivered() {
        displayed = (issued, nil)
        center.removeAllDeliveredNotifications()
    }

    @MainActor private static func clearPlan() {
        revision += 1
        lastReset = revision
        plan = [:]
        center.removeAllPendingNotificationRequests()
        clearDelivered()
    }

    @MainActor static func reset() {
        active = false
        leftWallet = .now
        activation = TradeActivation()
        clearPlan()
    }

    // Only retire the previous banner after the system accepts its replacement.
    // A late completion must never erase a newer alert sharing the same trade.
    @MainActor private static func post(_ message: UNNotificationContent) async throws {
        issued += 1
        let sequence = issued
        let id = UUID().uuidString
        try await center.add(UNNotificationRequest(identifier: id, content: message, trigger: nil))
        if sequence <= displayed.sequence {
            center.removePendingNotificationRequests(withIdentifiers: [id])
            center.removeDeliveredNotifications(withIdentifiers: [id])
            return
        }
        if let previous = displayed.id { center.removeDeliveredNotifications(withIdentifiers: [previous]) }
        displayed = (sequence, id)
    }

    @MainActor private static func add(_ request: UNNotificationRequest) async throws {
        let token = revision
        try await center.add(request)
        // The system may finish accepting a request after a logout or
        // withdrawal has already cleared the old schedule.
        let id = request.identifier
        if token < lastReset || (isReminder(request) && plan[id] == nil) {
            center.removePendingNotificationRequests(withIdentifiers: [id])
            center.removeDeliveredNotifications(withIdentifiers: [id])
        }
    }

    @MainActor static func schedule(_ events: [[String: Any]]) async throws {
        guard events.count <= 48 else { throw CocoaError(.coderInvalidValue) }
        let now = Int(Date().timeIntervalSince1970)
        var requests: [String: UNNotificationRequest] = [:]
        var next: [String: [String: Any]] = [:]
        let previous = plan
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        for item in events {
            guard let tag = item["tag"] as? String, TradeActivation.valid(tag),
                  let kind = item["kind"] as? String,
                  ["funding_due","payment_due","statement_due","recover_due","offer_due","escrow_due","private"].contains(kind),
                  let at = item["at"] as? Int, let until = item["until"] as? Int,
                  at > 0, at < until, until <= now + 366 * 86400 else { throw CocoaError(.coderInvalidValue) }
            guard until > now else { continue }
            guard next.updateValue(item, forKey: tag) == nil else { throw CocoaError(.coderInvalidValue) }
            if at <= now { continue }
            let date = calendar.dateComponents([.timeZone,.year,.month,.day,.hour,.minute,.second],
                                               from: Date(timeIntervalSince1970: TimeInterval(at)))
            let trigger = UNCalendarNotificationTrigger(dateMatching: date, repeats: false)
            let message = try content(kind, tag: tag)
            requests[tag] = UNNotificationRequest(identifier: tag, content: message, trigger: trigger)
        }
        plan = next
        revision += 1
        let token = revision
        let pending = await center.pendingNotificationRequests()
        let delivered = await center.deliveredNotifications()
        guard token == revision else { return }
        // Don't cancel a retained alarm while it is becoming due.
        let stale = pending.filter { isReminder($0) && next[$0.identifier] == nil }.map(\.identifier)
        for request in pending {
            let id = request.identifier
            if let old = previous[id], let item = next[id],
               old["kind"] as? String == item["kind"] as? String,
               old["at"] as? Int == item["at"] as? Int,
               old["until"] as? Int == item["until"] as? Int {
                requests.removeValue(forKey: id)
            }
        }
        if !stale.isEmpty { center.removePendingNotificationRequests(withIdentifiers: stale) }
        let obsolete = delivered.map(\.request).filter { isReminder($0) && plan[$0.identifier] == nil }.map(\.identifier)
        if !obsolete.isEmpty { center.removeDeliveredNotifications(withIdentifiers: obsolete) }
        do {
            for request in requests.values {
                guard token == revision else { return }
                try await add(request)
            }
        } catch {
            // The wallet takes over all deadlines if a plan fails.
            if token == revision { center.removePendingNotificationRequests(withIdentifiers: Array(next.keys)) }
            throw error
        }
    }

    @MainActor static func run(_ args: [String: Any], reply: @escaping (Any?, String?) -> Void) async throws {
        guard let kind = args["kind"] as? String else { throw CocoaError(.coderInvalidValue) }
        switch kind {
        case "activation":
            reply(["tag": activation.take() ?? ""], nil)
            return
        case "prepare":
            active = true
            let granted = try await center.requestAuthorization(options: [.alert, .sound])
            if granted && !plan.isEmpty { try await schedule(Array(plan.values)) }
        case "stop": active = false
        case "clear": clearDelivered()
        case "discreet": clearPlan()
        case "settings":
            await UIApplication.shared.open(URL(string: UIApplication.openNotificationSettingsURLString)!)
        case "status":
            let settings = await center.notificationSettings()
            let status = settings.authorizationStatus
            reply(["status": status == .notDetermined ? "unknown" : status == .denied || settings.alertSetting == .disabled ? "blocked" : "enabled"], nil)
            return
        case "test":
            let message = UNMutableNotificationContent()
            message.title = "Arket test"
            message.body = "Trade notifications can appear on this device."
            message.sound = .default
            try await add(UNNotificationRequest(identifier: test, content: message, trigger: nil))
        default:
            let message = try content(kind, tag: args["tag"] as? String)
            try await post(message)
        }
        reply(nil, nil)
    }
}
