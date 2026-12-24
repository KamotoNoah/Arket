import Foundation

// Links and notification taps share one in-memory slot. Only the unlocked
// wallet can match a tag to a trade. No incoming URL reaches the WebView.
struct TradeActivation {
    private var pending: String?
    private var expires: ContinuousClock.Instant?

    static func valid(_ tag: String?) -> Bool {
        guard let tag, tag.utf8.count == 64 else { return false }
        return tag.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    mutating func open(_ url: URL, now: ContinuousClock.Instant = .now) -> Bool {
        let link = url.absoluteString
        let prefix = "arket-trade://open/"
        guard link.utf8.count == prefix.utf8.count + 64, link.hasPrefix(prefix) else { return false }
        let tag = String(link.dropFirst(prefix.count))
        guard Self.valid(tag) else { return false }
        pending = tag
        expires = now + .seconds(600)
        return true
    }

    mutating func tap(_ tag: String?) {
        pending = Self.valid(tag) ? tag : "inbox"
        expires = nil
    }

    mutating func take(now: ContinuousClock.Instant = .now) -> String? {
        defer { pending = nil }
        if let expires, now >= expires { return nil }
        return pending
    }
}
