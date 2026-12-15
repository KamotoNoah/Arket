import UIKit
import UniformTypeIdentifiers
import Vision
import ImageIO

final class ShareController: UIViewController {
    private let status = UILabel()
    private let done = UIButton(type: .system)

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        status.font = .preferredFont(forTextStyle: .body)
        status.numberOfLines = 0
        status.textAlignment = .center
        status.text = "Reading payment request…"
        done.setTitle("Done", for: .normal)
        done.isEnabled = false
        done.addTarget(self, action: #selector(finish), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [status, done])
        stack.axis = .vertical
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            stack.leftAnchor.constraint(equalTo: view.layoutMarginsGuide.leftAnchor),
            stack.rightAnchor.constraint(equalTo: view.layoutMarginsGuide.rightAnchor)
        ])
        preferredContentSize = CGSize(width: 360, height: 180)
        let items = extensionContext?.inputItems as? [NSExtensionItem] ?? []
        let files = items.flatMap { $0.attachments ?? [] }
        guard files.count == 1, let item = files.first else { complete(nil); return }
        if item.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            item.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
                let value = url.flatMap(Self.qr)
                DispatchQueue.main.async { self.complete(value) }
            }
        } else if item.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
            item.loadItem(forTypeIdentifier: UTType.url.identifier) { value, _ in
                let input = (value as? URL).flatMap { PaymentInput(link: $0) }
                DispatchQueue.main.async { self.complete(input) }
            }
        } else {
            item.loadObject(ofClass: NSString.self) { value, _ in
                let input = (value as? String).flatMap { PaymentInput($0) }
                DispatchQueue.main.async { self.complete(input) }
            }
        }
    }

    // Downsample before decoding, and never write the source image to the group.
    nonisolated private static func qr(_ url: URL) -> PaymentInput? {
        guard url.isFileURL, let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
              values.isRegularFile == true, (values.fileSize ?? Int.max) <= 8 * 1024 * 1024,
              let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 1800
              ] as CFDictionary) else { return nil }
        let detection = VNDetectBarcodesRequest()
        detection.symbologies = [.qr]
        do { try VNImageRequestHandler(cgImage: image, options: [:]).perform([detection]) }
        catch { return nil }
        guard let symbols = detection.results, symbols.count == 1,
              let value = symbols.first?.payloadStringValue else { return nil }
        return PaymentInput(value)
    }

    private func complete(_ input: PaymentInput?) {
        done.isEnabled = true
        guard let input else { status.text = "Share one payment link, address or QR code."; return }
        do {
            try PaymentInbox.shared.save(input)
            status.text = "Open Arket to review this payment request."
        } catch CocoaError.fileWriteFileExists {
            status.text = "Open Arket to review the previous request first."
        } catch { status.text = "Couldn’t share this request. Paste it into Arket instead." }
    }

    @objc private func finish() { extensionContext?.completeRequest(returningItems: nil) }
}
