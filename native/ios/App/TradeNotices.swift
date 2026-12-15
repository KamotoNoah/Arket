import UIKit
import UserNotifications

// The system owns the timers. This delegate also receives cold-start taps
// before there is a web page or an unlocked wallet to resolve them.
final class TradeNotices: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static let tapped = Notification.Name("ArketNoticeTap")
    private static var activation: String?
    private static let center = UNUserNotificationCenter.current()
    private static let live = "trade-update"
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
        DispatchQueue.main.async {
            defer { done() }
            guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
            let tag = response.notification.request.content.userInfo["tag"] as? String
            Self.activation = Self.valid(tag) ? tag : "inbox"
            NotificationCenter.default.post(name: Self.tapped, object: nil)
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notice: UNNotification,
                                withCompletionHandler show: @escaping (UNNotificationPresentationOptions) -> Void) {
        DispatchQueue.main.async {
            show(!Self.active || notice.request.identifier == Self.test ? [.banner, .sound, .list] : [])
        }
    }

    private static func valid(_ tag: String?) -> Bool {
        guard let tag, tag.utf8.count == 64 else { return false }
        return tag.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    private static func content(_ kind: String, tag: String?) throws -> UNMutableNotificationContent {
        guard let text = copy[kind], text.count == 2 else { throw CocoaError(.coderInvalidValue) }
        let message = UNMutableNotificationContent()
        message.title = text[0]
        message.body = text[1]
        message.sound = .default
        if let tag, valid(tag) { message.userInfo = ["tag": tag] }
        return message
    }

    @MainActor private static var revision = 0
    @MainActor private static var lastReset = 0
    @MainActor private static var plan: [String: [String: Any]] = [:]

    private static func isReminder(_ request: UNNotificationRequest) -> Bool {
        request.trigger != nil && valid(request.content.userInfo["tag"] as? String)
    }

    @MainActor static func reset() {
        revision += 1
        lastReset = revision
        active = false
        plan = [:]
        activation = nil
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
    }

    @MainActor private static func add(_ request: UNNotificationRequest) async throws {
        let token = revision
        try await center.add(request)
        // The system may finish accepting a request after a logout or
        // withdrawal has already cleared the old schedule.
        guard token != revision else { return }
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
        var validTags = Set<String>()
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        for item in events {
            guard let tag = item["tag"] as? String, valid(tag),
                  let kind = item["kind"] as? String,
                  ["funding_due","payment_due","statement_due","recover_due","offer_due","escrow_due","private"].contains(kind),
                  let at = item["at"] as? Int, let until = item["until"] as? Int,
                  at > 0, at < until, until <= now + 366 * 86400 else { throw CocoaError(.coderInvalidValue) }
            guard until > now else { continue }
            guard validTags.insert(tag).inserted else { throw CocoaError(.coderInvalidValue) }
            // Keep the tap tag stable, but never let a delayed detailed alert
            // replace a discreet one for the same deadline.
            let id = kind == "private" ? "private-" + tag : tag
            next[id] = item
            if at <= now { continue }
            let date = calendar.dateComponents([.timeZone,.year,.month,.day,.hour,.minute,.second],
                                               from: Date(timeIntervalSince1970: TimeInterval(at)))
            let trigger = UNCalendarNotificationTrigger(dateMatching: date, repeats: false)
            let message = try content(kind, tag: tag)
            requests[id] = UNNotificationRequest(identifier: id, content: message, trigger: trigger)
        }
        plan = next
        revision += 1
        let token = revision
        let pending = await center.pendingNotificationRequests()
        let delivered = await center.deliveredNotifications()
        guard token == revision else { return }
        let stale = pending.filter { isReminder($0) && requests[$0.identifier] == nil }.map(\.identifier)
        if !stale.isEmpty { center.removePendingNotificationRequests(withIdentifiers: stale) }
        let obsolete = delivered.map(\.request).filter { isReminder($0) && plan[$0.identifier] == nil }.map(\.identifier)
        if !obsolete.isEmpty { center.removeDeliveredNotifications(withIdentifiers: obsolete) }
        for request in requests.values {
            guard token == revision else { return }
            try await add(request)
        }
    }

    @MainActor static func run(_ args: [String: Any], reply: @escaping (Any?, String?) -> Void) async throws {
        guard let kind = args["kind"] as? String else { throw CocoaError(.coderInvalidValue) }
        switch kind {
        case "activation":
            let tag = activation ?? ""
            activation = nil
            reply(["tag": tag], nil)
            return
        case "prepare":
            active = true
            let granted = try await center.requestAuthorization(options: [.alert, .sound])
            if granted && !plan.isEmpty { try await schedule(Array(plan.values)) }
        case "stop": active = false
        case "clear": center.removeAllDeliveredNotifications()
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
            try await add(UNNotificationRequest(identifier: live, content: message, trigger: nil))
        }
        reply(nil, nil)
    }
}
