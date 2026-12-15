import Foundation

@main
struct PaymentInboxTests {
    static func main() throws {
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
