import JarvisCore
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

private enum JarvisMailComposeMetrics {
    static let inset: CGFloat = 18
    static let fieldLabel: CGFloat = 56
    static let fieldHeight: CGFloat = 40
    static let savedWidth: CGFloat = 64
    static let bodyMinimum: CGFloat = 126
    static let footerVertical: CGFloat = 8
    static let dot: CGFloat = 5
    static let autosave: Duration = .milliseconds(1200)
}

/// The compose, reply and review sheet. Closing keeps the draft; Send is only on the review of the saved text.
struct JarvisMailComposeSheet: View {
    let store: JarvisMailStore
    @Bindable var composer: JarvisMailComposer

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var showsPhotos = false
    @State private var showsFiles = false
    @State private var photo: PhotosPickerItem?

    private struct Typed: Equatable {
        let to, cc, subject, body: String
    }

    var body: some View {
        VStack(spacing: 0) {
            top
            if composer.step == .review { review } else { editor }
        }
        .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
        .task(id: Typed(to: composer.to, cc: composer.cc, subject: composer.subject, body: composer.body)) {
            try? await Task.sleep(for: JarvisMailComposeMetrics.autosave)
            if !Task.isCancelled { await composer.save() }
        }
        .photosPicker(isPresented: $showsPhotos, selection: $photo, matching: .images)
        .onChange(of: photo) { _, item in
            guard let item else { return }
            photo = nil
            Task { await attach(item) }
        }
        .fileImporter(isPresented: $showsFiles, allowedContentTypes: [.item]) { result in
            if case .success(let url) = result { Task { await attach(url) } }
        }
    }

    private var savedText: String {
        switch composer.saveState {
        case .idle: ""
        case .saving: "Saving"
        case .saved: "Saved"
        case .failed: "On iPhone"
        }
    }

    private var top: some View {
        HStack(spacing: theme.spacing.small) {
            JarvisSheetCloseButton(title: "Close and keep the draft") { store.closeComposer() }
                .frame(width: JarvisMailComposeMetrics.savedWidth, alignment: .leading)
            Text(composer.title)
                .jarvisType(.heading)
                .foregroundStyle(design.palette.ink)
                .frame(maxWidth: .infinity)
                .accessibilityAddTraits(.isHeader)
            Text(savedText)
                .jarvisType(.micro)
                .foregroundStyle(design.palette.inkFaint)
                .lineLimit(1)
                .frame(width: JarvisMailComposeMetrics.savedWidth, alignment: .trailing)
        }
        .padding(.horizontal, theme.spacing.medium)
        .padding(.top, theme.spacing.medium)
    }

    private func field(_ label: String, text: Binding<String>, isAddress: Bool) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: theme.spacing.small) {
                Text(label)
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkFaint)
                    .frame(width: JarvisMailComposeMetrics.fieldLabel, alignment: .leading)
                    .accessibilityHidden(true)
                TextField(label, text: text, prompt: Text(""))
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(design.palette.ink)
                    .keyboardType(isAddress ? .emailAddress : .default)
                    .textContentType(isAddress ? .emailAddress : nil)
                    .textInputAutocapitalization(isAddress ? .never : .sentences)
                    .autocorrectionDisabled(isAddress)
                    .accessibilityIdentifier("mail.compose." + label.lowercased())
            }
            .frame(minHeight: JarvisMailComposeMetrics.fieldHeight)
            JarvisDivider()
        }
        .padding(.horizontal, JarvisMailComposeMetrics.inset)
    }

    private var editor: some View {
        let palette = design.palette
        return VStack(spacing: 0) {
            field("To", text: $composer.to, isAddress: true)
            if composer.mode == .replyAll || !composer.cc.isEmpty {
                field("Cc", text: $composer.cc, isAddress: true)
            }
            field("Subject", text: $composer.subject, isAddress: false)
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.small) {
                    TextField("Message", text: $composer.body, prompt: Text("Write your message")
                        .foregroundStyle(palette.inkFaint), axis: .vertical)
                        .font(JarvisFont.font(.body))
                        .foregroundStyle(palette.ink)
                        .frame(minHeight: JarvisMailComposeMetrics.bodyMinimum, alignment: .top)
                        .accessibilityIdentifier("mail.compose.body")
                    if composer.isSuggesting { writing }
                    if composer.suggestion != nil {
                        JarvisChip(title: "Use this instead", identifier: "mail.compose.useSuggestion") {
                            composer.useSuggestion()
                        }
                        if let suggestion = composer.suggestion {
                            Text(suggestion).jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                        }
                    }
                    attachments(removable: true)
                    if !composer.quote.isEmpty {
                        JarvisDivider()
                        Text(composer.quote)
                            .jarvisType(.caption)
                            .foregroundStyle(palette.inkFaint)
                            .textSelection(.enabled)
                            .accessibilityLabel("Original message. " + composer.quote)
                    }
                }
                .padding(.horizontal, JarvisMailComposeMetrics.inset)
                .padding(.vertical, theme.spacing.medium)
            }
            problem
            editFooter
        }
    }

    private var writing: some View {
        HStack(spacing: theme.spacing.xxSmall) {
            ForEach(0..<3, id: \.self) { _ in
                Circle().fill(design.palette.accent)
                    .frame(width: JarvisMailComposeMetrics.dot, height: JarvisMailComposeMetrics.dot)
                    .jarvisBreathing()
            }
            Text("Jarvis is writing").jarvisType(.micro).foregroundStyle(design.palette.inkFaint)
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func attachments(removable: Bool) -> some View {
        ForEach(composer.attachments) { attachment in
            HStack(spacing: theme.spacing.small) {
                JarvisIcon(.paperclip).foregroundStyle(design.palette.inkMuted)
                Text(attachment.name).jarvisType(.caption).foregroundStyle(design.palette.ink).lineLimit(1)
                Spacer(minLength: 0)
                Text(ByteCountFormatter.string(fromByteCount: Int64(attachment.size), countStyle: .file))
                    .jarvisType(.micro)
                    .foregroundStyle(design.palette.inkFaint)
                if removable {
                    JarvisIconButton(title: "Remove \(attachment.name)", systemImage: "xmark",
                                     identifier: "mail.compose.remove", isCompact: true) {
                        Task { await composer.remove(attachment) }
                    }
                }
            }
        }
        if composer.uploading > 0 {
            HStack(spacing: theme.spacing.small) {
                JarvisProgressIndicator(controlSize: .small)
                Text("Attaching").jarvisType(.caption).foregroundStyle(design.palette.inkMuted)
            }
        }
    }

    @ViewBuilder private var problem: some View {
        if let error = composer.error ?? failure {
            Text(error)
                .jarvisType(.caption)
                .foregroundStyle(design.palette.critical)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, JarvisMailComposeMetrics.inset)
                .padding(.bottom, theme.spacing.xSmall)
                .accessibilityIdentifier("mail.compose.problem")
        }
    }

    private var failure: String? {
        if composer.needsRecipients { return "Choose who it goes to." }
        if case .failed(let text) = composer.saveState { return text }
        return nil
    }

    private var editFooter: some View {
        VStack(spacing: 0) {
            JarvisDivider()
            HStack(spacing: theme.spacing.small) {
                JarvisMenuButton(title: "Attach a file", systemImage: "paperclip", identifier: "mail.compose.attach",
                                 isDisabled: store.capabilities?.attachments == false) {
                    Button("Photo library", systemImage: "photo.on.rectangle") { showsPhotos = true }
                    Button("Choose a file", systemImage: "folder") { showsFiles = true }
                }
                if composer.canSuggest && store.capabilities?.assist == true {
                    JarvisChip(title: "Reply with Jarvis", systemImage: "sparkles",
                               identifier: "mail.compose.jarvis") { Task { await composer.suggest() } }
                        .disabled(composer.isSuggesting)
                }
                Spacer(minLength: 0)
                JarvisLabelledButton(title: "Review and send", identifier: "mail.compose.review",
                                     isDisabled: !composer.canReview, role: .primary) {
                    Task { await composer.review() }
                }
            }
            .padding(.horizontal, theme.spacing.medium)
            .padding(.vertical, JarvisMailComposeMetrics.footerVertical)
        }
    }

    private var review: some View {
        let palette = design.palette
        return VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.small) {
                    summary("To", composer.to)
                    if !composer.cc.isEmpty { summary("Cc", composer.cc) }
                    summary("Subject", composer.subject.isEmpty ? "(no subject)" : composer.subject)
                    Text(composer.body)
                        .jarvisType(.body)
                        .foregroundStyle(palette.ink)
                        .textSelection(.enabled)
                        .padding(.top, theme.spacing.small)
                    attachments(removable: false)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, JarvisMailComposeMetrics.inset)
                .padding(.vertical, theme.spacing.small)
            }
            problem
            JarvisDivider()
            HStack(spacing: theme.spacing.small) {
                JarvisLabelledButton(title: "Keep editing", identifier: "mail.compose.keepEditing") {
                    composer.keepEditing()
                }
                Spacer(minLength: 0)
                JarvisLabelledButton(title: "Send", systemImage: "paperplane", identifier: "mail.compose.send",
                                     isBusy: composer.isSending, role: .primary) {
                    Task { await store.send() }
                }
            }
            .padding(.horizontal, theme.spacing.medium)
            .padding(.vertical, JarvisMailComposeMetrics.footerVertical)
        }
    }

    private func summary(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                Text(label)
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkFaint)
                    .frame(width: JarvisMailComposeMetrics.fieldLabel, alignment: .leading)
                Text(value)
                    .jarvisType(.bodySmall)
                    .foregroundStyle(design.palette.ink)
                    .textSelection(.enabled)
            }
            JarvisDivider()
        }
        .accessibilityElement(children: .combine)
    }

    private func attach(_ item: PhotosPickerItem) async {
        let type = item.supportedContentTypes.first { $0.preferredMIMEType != nil } ?? .jpeg
        guard let data = try? await item.loadTransferable(type: Data.self) else {
            composer.error = "The photo could not be read. Nothing was attached."
            return
        }
        let name = "Photo." + (type.preferredFilenameExtension ?? "jpg")
        await composer.attach(name: name, mimeType: type.preferredMIMEType ?? "image/jpeg", data: data)
    }

    private func attach(_ url: URL) async {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url) else {
            composer.error = "The file could not be read. Nothing was attached."
            return
        }
        let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        await composer.attach(name: url.lastPathComponent, mimeType: mime, data: data)
    }
}
