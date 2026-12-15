import CryptoKit
import LocalAuthentication
import Security
import UIKit

// The only secret here is the decryption key for one encrypted wallet. The
// worker still authenticates that envelope and owns every signing operation.
final class DeviceVault {
    private let service = Bundle.main.bundleIdentifier! + ".biometric-vault"
    private var pending: LAContext?
    private let unavailable = "Biometric access was not completed. Use your wallet password."

    func cancel() {
        pending?.invalidate()
        pending = nil
    }

    func run(_ args: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard pending == nil, let action = args["action"] as? String,
              let binding = args["binding"] as? String, binding.utf8.count == 120,
              binding.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
        else { reply(nil, unavailable); return }

        let slot: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrSynchronizable as String: false
        ]
        var item = slot
        item[kSecAttrAccount as String] = Data(SHA256.hash(data: Data(binding.utf8))).base64EncodedString()
        if action == "disable" {
            let status = SecItemDelete(item as CFDictionary)
            reply(nil, status == errSecSuccess || status == errSecItemNotFound ? nil : unavailable)
            return
        }
        let context = LAContext()
        context.localizedFallbackTitle = ""
        context.localizedCancelTitle = "Use wallet password"
        let phone = UIDevice.current.userInterfaceIdiom == .phone && !ProcessInfo.processInfo.isiOSAppOnMac
        let supported = phone &&
            context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        if action == "status" {
            // An attributes-only lookup must never prompt.
            context.interactionNotAllowed = true
            item[kSecUseAuthenticationContext as String] = context
            item[kSecReturnAttributes as String] = true
            let status = SecItemCopyMatching(item as CFDictionary, nil)
            reply(["available": supported, "noneEnrolled": false,
                   "enabled": phone &&
                       (status == errSecSuccess || status == errSecInteractionNotAllowed)], nil)
            return
        }
        guard supported, UIApplication.shared.isProtectedDataAvailable,
              UIApplication.shared.applicationState == .active else { reply(nil, unavailable); return }
        pending = context
        let enrollment = item
        func complete(_ value: Any?, _ ok: Bool) {
            DispatchQueue.main.async {
                let current = self.pending === context
                if current { self.pending = nil }
                context.invalidate()
                if ok && current && UIApplication.shared.isProtectedDataAvailable &&
                    UIApplication.shared.applicationState != .background {
                    reply(value, nil)
                } else if ok && action == "enable" {
                    // The user left while Keychain was finishing the write.
                    // Revoke only this wallet's interrupted enrollment.
                    DispatchQueue.global(qos: .userInitiated).async {
                        SecItemDelete(enrollment as CFDictionary)
                        DispatchQueue.main.async { reply(nil, self.unavailable) }
                    }
                } else { reply(nil, self.unavailable) }
            }
        }
        if action == "enable", let encoded = args["key"] as? String, encoded.utf8.count == 44,
           var key = Data(base64Encoded: encoded), key.count == 32 {
            context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,
                                   localizedReason: "Enable biometric unlock for this wallet.") { success, _ in
                defer { key.resetBytes(in: 0..<key.count) }
                guard success, let protection = SecAccessControlCreateWithFlags(nil,
                    kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .biometryCurrentSet, nil)
                else { complete(nil, false); return }
                var record = item
                record[kSecAttrAccessControl as String] = protection
                record[kSecValueData as String] = key
                // Replace a previous enrollment only after explicit authentication.
                let removed = SecItemDelete(slot as CFDictionary)
                complete(nil, (removed == errSecSuccess || removed == errSecItemNotFound) &&
                         SecItemAdd(record as CFDictionary, nil) == errSecSuccess)
            }
        } else if action == "unlock" && args["key"] == nil {
            // A fresh context for every read. The ACL on the item performs
            // the authentication, with no passcode fallback or reusable grant.
            context.localizedReason = "Unlock your Arket wallet."
            item[kSecUseAuthenticationContext as String] = context
            item[kSecReturnData as String] = true
            let query = item
            DispatchQueue.global(qos: .userInitiated).async {
                var result: CFTypeRef?
                guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
                      var key = result as? Data, key.count == 32 else { complete(nil, false); return }
                defer { key.resetBytes(in: 0..<key.count) }
                complete(["key": key.base64EncodedString()], true)
            }
        } else { complete(nil, false) }
    }
}
