import ImageIO
import JarvisCore
import QuickLook
import SwiftUI
import UIKit

/// A picture in a note (#2530, `ScreenPhoneNoteEmbed`): as wide as the note in its own proportions, with a hairline
/// edge and the design's 12 pt corner. A tap opens it full size; a hold offers Share and, in the editor, Remove from
/// note, which takes the line out of the note and leaves the file in the vault. While it loads its place is drawn; when
/// it cannot be loaded a plain box names the file. The embed's text is never shown.
struct JarvisNotePictureView: View {
    let client: JarvisNotesClient?
    /// The note the embed is written in: the server resolves the file from it, as the note does. Nil before the first
    /// save, when no file can be attached yet.
    let notePath: String?
    let target: String
    var onRemove: (() -> Void)?

    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @State private var phase: Phase = .loading
    @State private var preview: URL?

    private enum Phase: Equatable {
        case loading
        case loaded(UIImage, Data)
        case failed
    }

    private static let placeholderHeight: CGFloat = 150
    private static let designCorner: CGFloat = 12
    private static let maximumHeight: CGFloat = 520
    private let hairline: CGFloat = 1

    private var name: String { (target as NSString).lastPathComponent }
    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: theme.radius.scaled(Self.designCorner), style: .continuous)
    }

    var body: some View {
        content
            .frame(maxWidth: .infinity)
            .clipShape(shape)
            .overlay(shape.strokeBorder(design.palette.line, lineWidth: hairline))
            .contentShape(shape)
            .quickLookPreview($preview)
            .task(id: (notePath ?? "") + "|" + target) { await load() }
            .accessibilityIdentifier("note.picture")
    }

    @ViewBuilder
    private var content: some View {
        switch phase {
        case .loading:
            shape.fill(design.palette.track)
                .frame(height: Self.placeholderHeight)
                .jarvisBreathing()
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Loading picture \(name)")
        case .loaded(let image, let data):
            Button { open(data) } label: {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: Self.maximumHeight)
                    .background(design.palette.surfaceSunken)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Picture \(name)")
            .accessibilityHint("Opens it full size.")
            .contextMenu { menu(image) }
        case .failed:
            ZStack(alignment: .bottomLeading) {
                design.palette.surfaceSunken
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
        let key = JarvisNotePictureCache.key(note: notePath, target: target)
        if let cached = JarvisNotePictureCache.shared.object(forKey: key) {
            phase = .loaded(cached.image, cached.data)
            return
        }
        guard let client, let notePath else {
            phase = .failed
            return
        }
        phase = .loading
        do {
            let data = try await client.attachmentData(note: notePath, target: target)
            guard !Task.isCancelled else { return }
            guard let image = Self.downsampled(data) else {
                phase = .failed
                return
            }
            JarvisNotePictureCache.shared.setObject(.init(image: image, data: data), forKey: key)
            phase = .loaded(image, data)
        } catch {
            if !Task.isCancelled { phase = .failed }
        }
    }

    /// Full size in Quick Look, from a copy in the app's temporary folder, as the attach sheet opens a file.
    private func open(_ data: Data) {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("note-files", isDirectory: true)
        let file = folder.appendingPathComponent(name)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try data.write(to: file, options: [.atomic, .completeFileProtection])
            preview = file
        } catch {
            preview = nil
        }
    }

    /// A picture drawn in a note never needs more pixels than a phone screen shows, so a large photo is decoded small.
    private static func downsampled(_ data: Data) -> UIImage? {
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

/// Pictures already loaded, so scrolling a note or reopening it does not fetch them again. Memory only; the system
/// empties it under pressure.
final class JarvisNotePictureCache {
    final class Entry {
        let image: UIImage
        let data: Data
        init(image: UIImage, data: Data) {
            self.image = image
            self.data = data
        }
    }

    static let shared: NSCache<NSString, Entry> = {
        let cache = NSCache<NSString, Entry>()
        cache.countLimit = 40
        return cache
    }()

    static func key(note: String?, target: String) -> NSString {
        ((note ?? "") + "\n" + target) as NSString
    }
}
