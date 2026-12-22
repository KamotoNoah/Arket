import Foundation

// The connection picker and native relay must use the same bundled routes.
enum InstalledRoutes {
    static let descriptor = Bundle.main.url(forResource: "service", withExtension: "json", subdirectory: "WebApp")
        .flatMap { try? Data(contentsOf: $0) }
    static let choices: Set<String> = {
        guard let descriptor, let data = (try? JSONSerialization.jsonObject(with: descriptor)) as? [String: Any]
        else { return [] }
        var routes = Set<String>()
        if let direct = data["relays"] as? [String], !direct.isEmpty { routes.insert("direct") }
        if let tor = data["torRelays"] as? [String], !tor.isEmpty { routes.insert("tor") }
        return routes
    }()
}

// The native wallet owns both inputs. A WebView request cannot choose a
// proxy, change the descriptor or retain a session across a navigation.
final class OnionRelay {
    private let session: OpaquePointer

    init?(port: UInt16) {
        guard let bytes = InstalledRoutes.descriptor,
              let handle = bytes.withUnsafeBytes({ buffer in
                  arti_mobile_onion_new(port, buffer.bindMemory(to: UInt8.self).baseAddress, buffer.count)
              }) else { return nil }
        session = handle
    }

    deinit { arti_mobile_onion_free(session) }

    func invoke(_ request: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard JSONSerialization.isValidJSONObject(request),
              let data = try? JSONSerialization.data(withJSONObject: request)
        else { reply(nil, "Invalid onion request"); return }
        let pending = RelayReply { [weak self] value, error in
            guard self != nil else { reply(nil, "Wallet closed"); return }
            reply(value, error)
        }
        let context = Unmanaged.passRetained(pending).toOpaque()
        data.withUnsafeBytes { buffer in
            arti_mobile_onion_invoke(session, buffer.bindMemory(to: UInt8.self).baseAddress,
                                     buffer.count, UInt(bitPattern: context), deliverRelayReply)
        }
    }
}

private final class RelayReply {
    let send: (Any?, String?) -> Void
    init(_ send: @escaping (Any?, String?) -> Void) { self.send = send }
}

// Rust calls this once, including on cancellation. Copy borrowed bytes here,
// then consume and release the WebKit reply handler on its owning thread.
private func deliverRelayReply(_ context: UInt, _ bytes: UnsafePointer<UInt8>?, _ length: Int, _ success: Bool) {
    let data = bytes.map { Data(bytes: $0, count: length) } ?? Data()
    DispatchQueue.main.async {
        let pointer = UnsafeRawPointer(bitPattern: context)!
        let pending = Unmanaged<RelayReply>.fromOpaque(pointer).takeRetainedValue()
        if success, let value = try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed) {
            pending.send(value, nil)
        } else {
            pending.send(nil, success ? "Invalid onion response" : String(decoding: data, as: UTF8.self))
        }
    }
}
