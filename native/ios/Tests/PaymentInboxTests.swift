import Foundation

@main
struct PaymentInboxTests {
    static func tradeLinks() {
        var activation = TradeActivation()
        let now = ContinuousClock.now
        let tag = String(repeating: "0123456789abcdef", count: 4)
        let prefix = "arket-trade://open/"
        let link = URL(string: prefix + tag)!
        precondition(PaymentInput(link: link) == nil)
        precondition(activation.open(link, now: now))
        for invalid in [
            "ARKET-TRADE://open/" + tag, "arket-trade://OPEN/" + tag,
            "arket-trade://user@open/" + tag, "arket-trade://open:1/" + tag,
            "bitcoin:" + tag, prefix + tag.uppercased(), prefix + tag.dropLast(),
            prefix + tag + "0", prefix + tag + "/", prefix + tag + "?amount=1",
            prefix + tag + "#", prefix + "%30" + tag.dropFirst(), prefix + "../open/" + tag,
        ] {
            precondition(!activation.open(URL(string: invalid)!))
        }
        precondition(activation.take(now: now + .seconds(599)) == tag)
        precondition(activation.take() == nil)
        precondition(activation.open(link, now: now))
        precondition(activation.take(now: now + .seconds(600)) == nil)
        precondition(activation.open(link, now: now))
        activation.tap(nil)
        precondition(activation.take() == "inbox")
        activation.tap(tag)
        precondition(activation.take() == tag)
    }

    static func main() throws {
        tradeLinks()
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("payment-input")
        let inbox = PaymentInbox(file: file)
        precondition(PaymentInput(link: URL(string: "https://example.org")!) == nil)
        precondition(PaymentInput("alice\nother") == nil)
        precondition(PaymentInput(String(repeating: "a", count: 12001)) == nil)
        let first = PaymentInput(link: URL(string: "bitcoin:somewhere?amount=0.1")!)!
        try inbox.save(first)
        try inbox.save(first)
        do {
            try inbox.save(PaymentInput("bob@example.org")!)
            fatalError("Replaced a pending request")
        } catch CocoaError.fileWriteFileExists {}
        precondition(inbox.take()?.text == first.text)
        precondition(inbox.take() == nil)
        for offset in [-610.0, 60.0] {
            let date = Date().timeIntervalSinceReferenceDate + offset
            let data = try JSONSerialization.data(withJSONObject: ["received": date, "text": "stale"])
            try data.write(to: file)
            precondition(inbox.take() == nil)
            precondition(!FileManager.default.fileExists(atPath: file.path))
        }
        try Data([0, 255]).write(to: file)
        precondition(inbox.take() == nil)
        try inbox.save(PaymentInput("   alice@example.org\n")!)
        precondition(inbox.take()?.text == "alice@example.org")
        let files = try FileManager.default.contentsOfDirectory(atPath: folder.path)
        precondition(files.isEmpty)
    }
}
