import ImageIO
import JarvisCore
import QuickLook
import SwiftUI
import UIKit

/// A picture in a note (#2530, `ScreenPhoneNoteEmbed`): as wide as the note in its own proportions, with a hairline
/// edge and the design's 12 pt corner. A tap opens it full size; a hold offers Share and, in the editor, Remove from
/// note, which takes the line out of the note and leaves the file in the vault. While it loads its place is drawn; when
/// it cannot be loaded a plain box names the file. The embed's text is never shown.
///
/// Memory: a picture is fetched only when it comes within a screen of the visible part of the note, decoded off the
/// main actor to at most 2048 px, and only that small copy is kept. The original is fetched again only to open it full
/// size.
struct JarvisNotePictureView: View {
    let client: JarvisNotesClient?
    /// The note the embed is written in: the server resolves the file from it, as the note does. Nil before the first
    /// save, when no file can be attached yet.
    let notePath: String?
    let target: String
    var onRemove: (() -> Void)?

    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @State private var phase: Phase = .waiting
    @State private var isNear = false
    @State private var opening = false
    @State private var openFailed = false
    @State private var preview: URL?

    private enum Phase: Equatable {
        case waiting
        case loaded(UIImage)
        case failed
    }

    private static let placeholderHeight: CGFloat = 150
    private static let designCorner: CGFloat = 12
    private static let maximumHeight: CGFloat = 520
    private let hairline: CGFloat = 1

    private var name: String { (target as NSString).lastPathComponent }
    private var key: String { (notePath ?? "") + "\n" + target }
    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: theme.radius.scaled(Self.designCorner), style: .continuous)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            content
                .frame(maxWidth: .infinity)
                .clipShape(shape)
                .overlay(shape.strokeBorder(design.palette.line, lineWidth: hairline))
                .overlay { if opening { JarvisLoadingView(title: "Opening", size: .inline) } }
                .contentShape(shape)
            if openFailed {
                Text("The full picture could not be opened.")
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.critical)
            }
        }
        .onGeometryChange(for: Bool.self) { proxy in
            // Within one screen of what the scroll view shows; outside a scroll view, always.
            guard let visible = proxy.bounds(of: .scrollView) else { return true }
            let frame = CGRect(origin: .zero, size: proxy.size)
            return visible.insetBy(dx: 0, dy: -visible.height).intersects(frame)
        } action: { near in
            if near { isNear = true }
        }
        .quickLookPreview($preview)
        .task(id: isNear ? key : "") {
            guard isNear else { return }
            await load()
        }
        .accessibilityIdentifier("note.picture")
    }

    @ViewBuilder
    private var content: some View {
        switch phase {
        case .waiting:
            shape.fill(design.palette.track)
                .frame(height: Self.placeholderHeight)
                .jarvisBreathing()
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Loading picture \(name)")
        case .loaded(let image):
            Button { Task { await open() } } label: {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: Self.maximumHeight)
                    .background(design.palette.surfaceSunken) // design-guard: allow opaqueSurfaceFill — picture letterbox
            }
            .buttonStyle(.plain)
            .disabled(opening)
            .accessibilityLabel("Picture \(name)")
            .accessibilityHint("Opens it full size.")
            .contextMenu { menu(image) }
        case .failed:
            ZStack(alignment: .bottomLeading) {
                design.palette.surfaceSunken // design-guard: allow opaqueSurfaceFill — picture placeholder
                JarvisIcon(systemName: "photo")
                    .font(JarvisFont.font(size: 22))
                    .foregroundStyle(design.palette.inkFaint)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .accessibilityHidden(true)
                Text(name)
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkMuted)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .jarvisPadding(.all, .small)
            }
            .frame(height: Self.placeholderHeight)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Picture \(name), could not be loaded")
            .contextMenu { if let onRemove { removeButton(onRemove) } }
        }
    }

    @ViewBuilder
    private func menu(_ image: UIImage) -> some View {
        ShareLink(item: Image(uiImage: image), preview: SharePreview(name, image: Image(uiImage: image))) {
            Label("Share", systemImage: "square.and.arrow.up")
        }
        if let onRemove { removeButton(onRemove) }
    }

    private func removeButton(_ action: @escaping () -> Void) -> some View {
        Button(role: .destructive, action: action) {
            Label("Remove from note", systemImage: "minus.circle")
        }
    }

    private func load() async {
        if let cached = JarvisNotePictureCache.shared.object(forKey: key as NSString) {
            phase = .loaded(cached)
            return
        }
        guard let client, let notePath else {
            phase = .failed
            return
        }
        do {
            let data = try await client.attachmentData(note: notePath, target: target)
            guard !Task.isCancelled else { return }
            // Decoded off the main actor; the fetched bytes are dropped once the small copy exists.
            let image = await Task.detached(priority: .userInitiated) { Self.downsampled(data) }.value
            guard !Task.isCancelled else { return }
            guard let image else {
                phase = .failed
                return
            }
            JarvisNotePictureCache.shared.setObject(image, forKey: key as NSString)
            phase = .loaded(image)
        } catch {
            if !Task.isCancelled { phase = .failed }
        }
    }

    /// Full size in Quick Look: the original is fetched now and written to the app's temporary folder, as the attach
    /// sheet opens a file.
    private func open() async {
        guard let client, let notePath, !opening else { return }
        opening = true
        openFailed = false
        defer { opening = false }
        do {
            let data = try await client.attachmentData(note: notePath, target: target)
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("note-files", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let file = folder.appendingPathComponent(name)
            try data.write(to: file, options: [.atomic, .completeFileProtection])
            preview = file
        } catch {
            openFailed = true
        }
    }

    /// A picture drawn in a note never needs more pixels than a phone screen shows, so a large photo is decoded small.
    nonisolated private static func downsampled(_ data: Data) -> UIImage? {
        let maximumPixels = 2048
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maximumPixels,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }
}

/// The small copies of pictures already loaded, so scrolling a note or reopening it does not fetch them again. Memory
/// only; the system empties it under pressure.
enum JarvisNotePictureCache {
    static let shared: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 40
        return cache
    }()
}
