import JarvisCore
import PhotosUI
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

/// Attach (ScreenPhoneNoteInsert): a photo from the library, a new photo or a file (image or PDF) is stored in the
/// vault next to the note, and the embed the server returns is written where the caret was. Below, the files this note
/// shows; one opens in Quick Look. The server's limits and refusals are shown as it words them. A photo is scaled to a
/// JPEG first. An upload whose answer was lost is sent again as the same bytes, which the server never stores twice.
struct JarvisNoteAttachSheet: View {
    private struct Pending: Equatable {
        let data: Data
        let name: String
        let mimeType: String
    }

    let client: JarvisNotesClient
    let copy: JarvisNotesCopy
    /// Nil until the note has been saved once: a file is stored next to its note.
    let notePath: String?
    let content: String
    let onInsert: (String) -> Void
    let onClose: () -> Void
    @Environment(\.jarvisDesign) private var design
    @State private var photo: PhotosPickerItem?
    @State private var showsCamera = false
    @State private var showsFiles = false
    @State private var uploading = false
    @State private var pending: Pending?
    @State private var problem: String?
    @State private var canRetry = false
    @State private var stored: [VaultNoteAttachment] = []
    @State private var opening: String?
    @State private var preview: URL?

    var body: some View {
        VStack(alignment: .leading, spacing: NoteSpace.s3) {
            JarvisNoteSheetHeader(title: "Attach", closeTitle: copy.done, onClose: onClose)
            ScrollView {
                VStack(alignment: .leading, spacing: NoteSpace.s3) {
                    if notePath == nil {
                        Text("Save the note first: a file is stored next to its note.")
                            .jarvisType(.body).foregroundStyle(design.palette.inkMuted)
                    }
                    options
                    status
                    files
                }
            }
        }
        .padding(NoteSpace.s4)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityIdentifier("note.attach.sheet")
        .fullScreenCover(isPresented: $showsCamera) {
            JarvisMealCamera(captured: { data in
                showsCamera = false
                if let data { Task { await sendPhoto(data) } }
            }, failed: {
                showsCamera = false
                show("The photo could not be read. Nothing was attached.", retry: false)
            })
            .ignoresSafeArea()
        }
        .fileImporter(isPresented: $showsFiles, allowedContentTypes: [.image, .pdf]) { result in
            if case let .success(url) = result { Task { await sendFile(url) } }
        }
        .onChange(of: photo) { _, item in
            guard let item else { return }
            photo = nil
            Task {
                guard let data = try? await item.loadTransferable(type: Data.self) else {
                    show("The photo could not be read. Nothing was attached.", retry: false)
                    return
                }
                await sendPhoto(data)
            }
        }
        .task(id: notePath) { await loadStored() }
        .quickLookPreview($preview)
    }

    private var options: some View {
        let disabled = notePath == nil || uploading
        return JarvisPanel(isFlush: true) {
            PhotosPicker(selection: $photo, matching: .images) { optionLabel("Photo library", "photo.on.rectangle") }
                .buttonStyle(.plain)
                .disabled(disabled)
                .accessibilityIdentifier("note.attach.library")
            JarvisDivider()
            JarvisRowButton(identifier: "note.attach.camera", action: { showsCamera = true }) {
                optionLabel("Take a photo", "camera")
            }
            .disabled(disabled || !UIImagePickerController.isSourceTypeAvailable(.camera))
            JarvisDivider()
            JarvisRowButton(identifier: "note.attach.file", action: { showsFiles = true }) {
                optionLabel("Choose a file", "folder")
            }
            .disabled(disabled)
        }
    }

    private func optionLabel(_ title: String, _ image: String) -> some View {
        HStack(spacing: NoteSpace.s3) {
            Image(systemName: image).foregroundStyle(design.palette.inkMuted).accessibilityHidden(true)
            Text(title).jarvisType(.body).foregroundStyle(notePath == nil ? design.palette.inkFaint : design.palette.ink)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s3)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private var status: some View {
        if uploading {
            HStack(spacing: NoteSpace.s2) {
                JarvisProgressIndicator(controlSize: .small)
                Text("Attaching").jarvisType(.body).foregroundStyle(design.palette.ink)
            }
            .accessibilityElement(children: .combine)
        } else if let problem {
            VStack(alignment: .leading, spacing: NoteSpace.s2) {
                Text(problem).jarvisType(.body).foregroundStyle(design.palette.critical)
                    .accessibilityIdentifier("note.attach.problem")
                if canRetry, pending != nil {
                    JarvisLabelledButton(title: "Try again", systemImage: "arrow.clockwise", identifier: "note.attach.retry") {
                        Task { await upload() }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var files: some View {
        let embeds = JarvisNoteAttachmentRules.embeddedFiles(in: content)
        if !embeds.isEmpty {
            Text("In this note").jarvisType(.caption).foregroundStyle(design.palette.inkMuted)
            JarvisPanel(isFlush: true) {
                ForEach(Array(embeds.enumerated()), id: \.element) { index, target in
                    fileRow(target)
                    if index < embeds.count - 1 { JarvisDivider() }
                }
            }
        }
    }

    private func fileRow(_ target: String) -> some View {
        let name = (target as NSString).lastPathComponent
        let file = stored.first { $0.path.hasSuffix("/" + target) || $0.path == target || $0.name == name }
        let isPDF = (name as NSString).pathExtension.lowercased() == "pdf"
        return JarvisRowButton(identifier: "note.attach.open." + name, action: { Task { await open(target) } }) {
            HStack(spacing: NoteSpace.s3) {
                Image(systemName: fileGlyph(isPDF)).foregroundStyle(design.palette.inkMuted).accessibilityHidden(true)
                Text(name).jarvisType(.body).foregroundStyle(design.palette.ink).lineLimit(1)
                Spacer(minLength: NoteSpace.s2)
                if opening == target {
                    JarvisProgressIndicator(controlSize: .small)
                } else if let size = file?.size {
                    Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
                        .jarvisType(.caption).foregroundStyle(design.palette.inkFaint)
                }
            }
            .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s3)
        }
        .disabled(notePath == nil || opening != nil)
    }

    private func fileGlyph(_ isPDF: Bool) -> String { isPDF ? "doc" : "photo" }

    // MARK: Work

    private func show(_ message: String, retry: Bool) {
        problem = message
        canRetry = retry
    }

    private func sendPhoto(_ data: Data) async {
        guard let jpeg = await JarvisMealPhoto.prepared(data) else {
            show("The photo could not be prepared. Nothing was attached.", retry: false)
            return
        }
        // The phone's own clock time: the ISO 8601 style is in UTC unless it is given a time zone (build 188).
        let stamp = Date().formatted(
            Date.ISO8601FormatStyle(timeZone: .current).year().month().day().time(includingFractionalSeconds: false)
        )
            .replacingOccurrences(of: ":", with: "")
        pending = Pending(data: jpeg, name: "Photo \(stamp).jpg", mimeType: "image/jpeg")
        await upload()
    }

    private func sendFile(_ url: URL) async {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let type = UTType(filenameExtension: url.pathExtension)
        guard let data = try? Data(contentsOf: url) else {
            show("The file could not be read. Nothing was attached.", retry: false)
            return
        }
        if type?.conforms(to: .pdf) == true {
            pending = Pending(data: data, name: url.lastPathComponent, mimeType: "application/pdf")
            await upload()
        } else {
            await sendPhoto(data)
        }
    }

    private func upload() async {
        guard let notePath, let pending, !uploading else { return }
        uploading = true
        problem = nil
        defer { uploading = false }
        do {
            let stored = try await client.uploadAttachment(note: notePath, data: pending.data, filename: pending.name,
                                                           mimeType: pending.mimeType)
            self.pending = nil
            onInsert(stored.embed)
            onClose()
        } catch JarvisNoteAttachmentError.refused(let reason) {
            self.pending = nil
            show(reason, retry: false)
        } catch is CancellationError {
        } catch {
            // The file may already be stored; sending the same bytes again never stores a second copy.
            show("It is not known whether the file was stored. Try again; it will not be stored twice.", retry: true)
        }
    }

    private func loadStored() async {
        guard let notePath else { return }
        stored = (try? await client.attachments(note: notePath)) ?? []
    }

    private func open(_ target: String) async {
        guard let notePath, opening == nil else { return }
        opening = target
        defer { opening = nil }
        do {
            let data = try await client.attachmentData(note: notePath, target: target)
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("note-files", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let file = folder.appendingPathComponent((target as NSString).lastPathComponent)
            try data.write(to: file, options: [.atomic, .completeFileProtection])
            problem = nil
            preview = file
        } catch JarvisNoteAttachmentError.refused(let reason) {
            show(reason, retry: false)
        } catch {
            show(copy.message(for: error), retry: false)
        }
    }
}
