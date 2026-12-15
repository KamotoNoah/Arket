import Foundation

// The Share extension cannot launch its containing app. The only exchange
// is one short-lived payment string in this edition's protected App Group.
struct PaymentInput: Codable {
    let text: String
    let received: Date

    init?(_ value: String) {
        let input = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...12000).contains(input.utf8.count),
              input.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        text = input
        received = Date()
    }

    init?(link: URL) {
        guard ["bitcoin", "lightning", "ark"].contains(link.scheme?.lowercased() ?? "") else { return nil }
        self.init(link.absoluteString)
    }

    var current: Bool { (-600...0).contains(received.timeIntervalSinceNow) }
}

struct PaymentInbox {
    let file: URL?

    #if os(iOS)
    static let shared = PaymentInbox(file: groupFile)
    private static var groupFile: URL? {
        guard var app = Bundle.main.bundleIdentifier else { return nil }
        if app.hasSuffix(".share") { app.removeLast(".share".count) }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group." + app)?
            .appendingPathComponent("Library/Caches/payment-input")
    }
    #endif

    func save(_ input: PaymentInput) throws {
        guard let file else { throw CocoaError(.fileWriteNoPermission) }
        if let earlier = read(file) {
            if earlier.text == input.text { return }
            throw CocoaError(.fileWriteFileExists)
        }
        // Publish a complete file without overwriting a concurrent share.
        let folder = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let temp = folder.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: temp) }
        try JSONEncoder().encode(input).write(to: temp, options: .completeFileProtection)
        try FileManager.default.moveItem(at: temp, to: file)
    }

    func clear() {
        if let file { try? FileManager.default.removeItem(at: file) }
    }

    func take() -> PaymentInput? {
        guard let file, let input = read(file) else { return nil }
        do { try FileManager.default.removeItem(at: file); return input }
        catch { return nil }
    }

    private func read(_ file: URL) -> PaymentInput? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        guard data.count <= 80_000, let input = try? JSONDecoder().decode(PaymentInput.self, from: data),
              input.current, PaymentInput(input.text)?.text == input.text else { clear(); return nil }
        return input
    }
}
