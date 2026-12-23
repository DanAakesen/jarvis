import ImageIO
import JarvisCore
import SwiftUI
import UIKit

/// The picture of the shared personal backdrop on this phone. The picture itself is private on the server and shared
/// with the Windows app through the Appearance profile (`backdrop` = image, `backdrop-image` = its revision); this
/// keeps the one revision the phone shows, in memory and in the system's cache folder, so a restart or no signal
/// still shows it. A picture that cannot be read leaves the saved choice alone and shows the dotted page.
@MainActor @Observable final class JarvisBackdropPictures {
    static let shared = JarvisBackdropPictures()

    /// The picture on screen and the revision it belongs to.
    private(set) var image: JarvisBackdropPicture?
    private(set) var revision: String?
    /// The revision that was chosen but could not be loaded or read, so the settings page can say so.
    private(set) var unavailable: String?

    @ObservationIgnored private var loading: Task<Void, Never>?
    @ObservationIgnored private var loadingRevision: String?

    private init() {
        guard let (name, data) = Self.cached(), let picture = UIImage(data: data) else { return }
        image = JarvisBackdropPicture(picture)
        revision = name
    }

    /// The picture to draw for a chosen revision; nil (the dotted page) until it is on the phone.
    func picture(for wanted: String) -> JarvisBackdropPicture? {
        revision == wanted ? image : nil
    }

    /// Keeps the picture the owner just uploaded, so the page shows it before the save has reached the server.
    @discardableResult
    func store(revision stored: String, data: Data) -> Bool {
        guard let picture = UIImage(data: data) else { return false }
        loading?.cancel()
        loading = nil
        loadingRevision = nil
        image = JarvisBackdropPicture(picture)
        revision = stored
        unavailable = nil
        Self.write(data, revision: stored)
        return true
    }

    /// Brings the phone's picture in line with the saved Appearance: nothing kept when no picture is saved, the
    /// picture of the saved revision when the choice is a picture. A colour or dots keeps the cached picture, so
    /// choosing it again is instant, but never one that was replaced.
    func refresh(client: JarvisSettingsClient, choice: JarvisBackdropChoice, saved: String?) async {
        guard let saved else {
            clear()
            return
        }
        if let revision, revision != saved { clear() }
        guard let wanted = choice.revision, wanted == saved else { return }
        if revision == wanted, image != nil { return }
        if loadingRevision == wanted, let loading {
            await loading.value
            return
        }
        loading?.cancel()
        let task = Task { @MainActor [weak self] in
            do {
                let data = try await client.loadBackdropPicture(revision: wanted)
                try Task.checkCancellation()
                guard let self else { return }
                if self.store(revision: wanted, data: data) { return }
                self.unavailable = wanted
            } catch is CancellationError {
                return
            } catch {
                self?.unavailable = wanted
            }
        }
        loading = task
        loadingRevision = wanted
        await task.value
        if loadingRevision == wanted {
            loading = nil
            loadingRevision = nil
        }
    }

    /// Forgets the picture: another account, or the picture was removed.
    func clear() {
        loading?.cancel()
        loading = nil
        loadingRevision = nil
        image = nil
        revision = nil
        unavailable = nil
        Self.removeCache()
    }

    // MARK: Cache

    private static var folder: URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("jarvis-backdrop", isDirectory: true)
    }

    private static func cached() -> (String, Data)? {
        guard let folder, let names = try? FileManager.default.contentsOfDirectory(atPath: folder.path) else { return nil }
        for name in names where name.hasSuffix(".jpg") {
            let revision = String(name.dropLast(4))
            guard JarvisBackdropRules.isRevision(revision),
                  let data = try? Data(contentsOf: folder.appendingPathComponent(name)),
                  JarvisBackdropRules.imageType(of: data) == .jpeg else { continue }
            return (revision, data)
        }
        return nil
    }

    private static func write(_ data: Data, revision: String) {
        guard let folder else { return }
        removeCache()
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? data.write(to: folder.appendingPathComponent(revision + ".jpg"),
                        options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private static func removeCache() {
        guard let folder else { return }
        try? FileManager.default.removeItem(at: folder)
    }
}

/// Gives every page of the app the owner's personal backdrop, read from the shared Appearance and the picture on this
/// phone. Reading them in the body follows later changes, so a choice made on the Windows app shows after a sync.
private struct JarvisBackdropRoot: ViewModifier {
    @State private var window = CGSize.zero

    /// Simulator tests pick a colour backdrop with `--appearance-backdrop=#RRGGBB` without writing the owner's settings.
    private static var launchBackdrop: JarvisBackdropChoice? {
        #if DEBUG && targetEnvironment(simulator)
        guard let value = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--appearance-backdrop=") })?
            .split(separator: "=", maxSplits: 1).last.map(String.init),
            JarvisBackdropRules.isColor(value) else { return nil }
        return .color(value.uppercased())
        #else
        return nil
        #endif
    }

    func body(content: Content) -> some View {
        let choice = Self.launchBackdrop ?? JarvisNativeAppearance.shared.backdrop
        let picture = choice.revision.flatMap { JarvisBackdropPictures.shared.picture(for: $0) }
        content
            .environment(\.jarvisBackdrop, JarvisBackdropState(choice: choice, picture: picture, window: window))
            .background {
                Color.clear
                    .onGeometryChange(for: CGSize.self) { $0.size } action: { window = $0 }
                    .ignoresSafeArea()
                    .accessibilityHidden(true)
            }
    }
}

extension View {
    func jarvisBackdropRoot() -> some View {
        modifier(JarvisBackdropRoot())
    }
}

/// Makes a chosen photo ready for the backdrop upload (a JPEG of at most the upload limit, its longest side at most the
/// backdrop's), off the main thread. A HEIC or oversized photo becomes a JPEG the server accepts.
enum JarvisBackdropPhoto {
    static func prepared(_ data: Data) async -> Data? {
        await Task.detached(priority: .userInitiated) { encode(data) }.value
    }

    nonisolated private static func encode(_ data: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let steps: [(side: Int, quality: CGFloat)] = [
            (JarvisBackdropRules.longestEdge, 0.85), (JarvisBackdropRules.longestEdge, 0.7), (2048, 0.7), (1600, 0.6),
        ]
        for step in steps {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: step.side,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
            if let jpeg = UIImage(cgImage: image).jpegData(compressionQuality: step.quality),
               jpeg.count <= JarvisBackdropRules.uploadLimit {
                return jpeg
            }
        }
        return nil
    }
}
