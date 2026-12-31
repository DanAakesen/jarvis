import JarvisCore
import QuickLook
import SwiftUI

private enum JarvisMailMessageMetrics {
    static let inset: CGFloat = 20
    static let top: CGFloat = 8
    static let rowVertical: CGFloat = 9
    static let divider: CGFloat = 1
    static let attachmentIcon: CGFloat = 18
    static let skeletonShort: CGFloat = 140
}

/// One conversation: earlier messages folded, the newest open, attachments, Reply with Jarvis and Summarize.
/// An opened message shows the sender's layout and pictures when there is one. Its parts are their own view types:
/// one body type for the whole page is too large to build on the phone (#2454).
struct JarvisMailMessagePage: View {
    let store: JarvisMailStore
    let conversation: JarvisMailConversation
    let onSummarize: (JarvisMailMessage) -> Void

    @State private var showsAddresses = false
    @State private var preview: URL?
    @State private var openingAttachment: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                JarvisMailMessageHeading(store: store, conversation: conversation)
                if let error = conversation.error {
                    JarvisFailureNotice(title: error, actionTitle: "Try again") { store.retryOpen() }
                }
                JarvisMailMessageList(
                    store: store, conversation: conversation, showsAddresses: $showsAddresses,
                    attachments: JarvisMailAttachmentOpening(id: openingAttachment) { attachment, message in
                        Task { await open(attachment, of: message) }
                    },
                    onSummarize: onSummarize
                )
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, JarvisMailMessageMetrics.top)
        }
        .jarvisDockArea()
        .background { JarvisScreenBackground().ignoresSafeArea() }
        // Scrolled mail passes behind the status bar blurred, as under Chat's header. The fade ends where the
        // heading begins, so nothing moves or dims at rest.
        .overlay(alignment: .top) { JarvisTopBackdrop(height: 0, fade: JarvisMailMessageMetrics.top) }
        .quickLookPreview($preview)
        .onChange(of: preview) { old, new in
            if let old, new == nil { try? FileManager.default.removeItem(at: old.deletingLastPathComponent()) }
        }
        .accessibilityIdentifier("mail.message")
    }

    private func open(_ attachment: JarvisMailAttachment, of message: JarvisMailMessage) async {
        openingAttachment = attachment.id
        defer { openingAttachment = nil }
        guard let data = await store.download(attachment, of: message.messageId) else { return }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("mail-" + UUID().uuidString)
        let name = (attachment.name as NSString).lastPathComponent
        let url = folder.appendingPathComponent(name.isEmpty || name.hasPrefix(".") ? "attachment" : name)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try data.write(to: url, options: [.atomic, .completeFileProtection])
            preview = url
        } catch {
            try? FileManager.default.removeItem(at: folder)
        }
    }
}

/// The attachment being fetched and how to open one, handed down to each message's rows.
struct JarvisMailAttachmentOpening {
    let id: String?
    let open: (JarvisMailAttachment, JarvisMailMessage) -> Void
}

private extension JarvisMailMessage {
    var shownSender: String {
        if labelIds.contains("SENT") { return "You" }
        if from.isUnknown { return from.name ?? "Unknown sender" }
        return from.name ?? from.email
    }
}

struct JarvisMailMessageHeading: View {
    let store: JarvisMailStore
    let conversation: JarvisMailConversation

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let count = conversation.messages.isEmpty ? conversation.row.count : conversation.messages.count
        let place = JarvisMailFormat.title(store.place, labels: store.labels)
        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            Text(conversation.row.subject.isEmpty ? "No subject" : conversation.row.subject)
                .jarvisType(.title)
                .foregroundStyle(design.palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            Text(count > 1 ? "\(place) · \(count) messages" : place)
                .jarvisType(.micro)
                .foregroundStyle(design.palette.inkFaint)
        }
        .padding(.horizontal, JarvisMailMessageMetrics.inset)
        .padding(.bottom, theme.spacing.small)
    }
}

/// The messages in order with the newest open, or lines standing in while the conversation is read.
struct JarvisMailMessageList: View {
    let store: JarvisMailStore
    let conversation: JarvisMailConversation
    @Binding var showsAddresses: Bool
    let attachments: JarvisMailAttachmentOpening
    let onSummarize: (JarvisMailMessage) -> Void

    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let all = conversation.messages
        if let latest = conversation.latest, let index = all.firstIndex(where: { $0.messageId == latest.messageId }) {
            ForEach(all.prefix(index)) { earlier($0) }
            JarvisMailMessageDivider()
            JarvisMailLatestMessage(store: store, message: latest, showsAddresses: $showsAddresses,
                                    attachments: attachments, onSummarize: onSummarize)
            ForEach(all.suffix(from: index + 1)) { earlier($0) }
        } else if conversation.isLoading {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                JarvisSkeletonLine(width: JarvisMailMessageMetrics.skeletonShort)
                JarvisSkeletonLine()
                JarvisSkeletonLine()
            }
            .padding(.horizontal, JarvisMailMessageMetrics.inset)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Loading message")
        }
    }

    private func earlier(_ message: JarvisMailMessage) -> JarvisMailEarlierMessage {
        JarvisMailEarlierMessage(store: store, message: message,
                                 isExpanded: conversation.expanded.contains(message.messageId),
                                 attachments: attachments)
    }
}

struct JarvisMailMessageDivider: View {
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Rectangle().fill(design.palette.line).frame(height: JarvisMailMessageMetrics.divider)
    }
}

/// A folded message: its sender and first words, opening in place. A draft opens in compose instead.
struct JarvisMailEarlierMessage: View {
    let store: JarvisMailStore
    let message: JarvisMailMessage
    let isExpanded: Bool
    let attachments: JarvisMailAttachmentOpening

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 0) {
            JarvisMailMessageDivider()
            JarvisRowButton(identifier: "mail.earlier." + message.messageId, action: {
                if message.isDraft {
                    Task { await store.openDraft(messageId: message.messageId) }
                } else {
                    store.toggleExpanded(message.messageId)
                }
            }) {
                HStack(spacing: theme.spacing.small) {
                    Text(message.isDraft ? "Draft" : message.shownSender)
                        .font(JarvisFont.font(.caption, weight: .semibold))
                        .foregroundStyle(message.isDraft ? palette.critical : palette.ink)
                        .lineLimit(1)
                    Text(isExpanded ? "" : JarvisMailFormat.readableText(message).replacingOccurrences(of: "\n", with: " "))
                        .font(JarvisFont.font(.caption, weight: .regular))
                        .foregroundStyle(palette.inkFaint)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    Text(JarvisMailFormat.listTime(message.date))
                        .jarvisType(.micro)
                        .foregroundStyle(palette.inkFaint)
                }
                .padding(.horizontal, JarvisMailMessageMetrics.inset)
                .padding(.vertical, JarvisMailMessageMetrics.rowVertical)
            }
            .accessibilityValue(message.isDraft ? "" : isExpanded ? "Expanded" : "Collapsed")
            if isExpanded {
                JarvisMailMessageContent(store: store, message: message, tone: palette.inkMuted,
                                         attachments: attachments)
                    .padding(.bottom, theme.spacing.small)
            }
        }
        .jarvisMotion(.base, value: isExpanded)
    }
}

struct JarvisMailLatestMessage: View {
    let store: JarvisMailStore
    let message: JarvisMailMessage
    @Binding var showsAddresses: Bool
    let attachments: JarvisMailAttachmentOpening
    let onSummarize: (JarvisMailMessage) -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let isSent = message.labelIds.contains("SENT")
        let recipients = message.to.map { $0.name ?? $0.email }.joined(separator: ", ")
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                Text(message.shownSender)
                    .jarvisType(.subheading)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Text(JarvisMailFormat.messageTime(message.date))
                    .jarvisType(.micro)
                    .foregroundStyle(palette.inkFaint)
            }
            .padding(.horizontal, JarvisMailMessageMetrics.inset)
            .padding(.top, theme.spacing.medium)
            JarvisRowButton(identifier: "mail.addresses", isCompact: true, action: { showsAddresses.toggle() }) {
                HStack(spacing: theme.spacing.xxSmall) {
                    Text(isSent ? "to \(recipients)" : "to me").lineLimit(1)
                    JarvisIcon(showsAddresses ? .chevronUp : .chevronDown)
                        .font(JarvisFont.glyph(size: JarvisMailMessageMetrics.rowVertical))
                }
                .jarvisType(.micro)
                .foregroundStyle(palette.inkFaint)
            }
            .padding(.horizontal, JarvisMailMessageMetrics.inset)
            if showsAddresses {
                VStack(alignment: .leading, spacing: 0) {
                    Text("From \(message.from.email.isEmpty ? message.shownSender : message.from.email)")
                    Text("To \(message.to.map(\.email).joined(separator: ", "))")
                    if !message.cc.isEmpty { Text("Cc \(message.cc.map(\.email).joined(separator: ", "))") }
                }
                .jarvisType(.micro)
                .foregroundStyle(palette.inkFaint)
                .textSelection(.enabled)
                .padding(.horizontal, JarvisMailMessageMetrics.inset)
            }
            JarvisMailMessageContent(store: store, message: message, tone: palette.ink, attachments: attachments)
            if store.capabilities?.assist == true && !message.isDraft {
                HStack(spacing: theme.spacing.small) {
                    JarvisChip(title: "Reply with Jarvis", systemImage: "sparkles", identifier: "mail.replyWithJarvis") {
                        store.reply(.reply, to: message, suggest: true)
                    }
                    JarvisChip(title: "Summarize", identifier: "mail.summarize") { onSummarize(message) }
                        .disabled(store.isPreparingChat)
                }
                .padding(.horizontal, JarvisMailMessageMetrics.inset)
                .padding(.top, theme.spacing.medium)
            }
        }
        .padding(.bottom, theme.spacing.large)
    }
}

/// A message's own content: why it may be incomplete, its body and its attachments.
struct JarvisMailMessageContent: View {
    let store: JarvisMailStore
    let message: JarvisMailMessage
    let tone: Color
    let attachments: JarvisMailAttachmentOpening

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        if message.bodyState == .pending {
            gap("Jarvis is still reading this message.")
        } else if message.bodyState == .unavailable || message.contentGap.map({ $0.status != .alternative }) == true {
            gap("Part of this message cannot be shown.")
        }
        JarvisMailBodyView(store: store, message: message) {
            let text = JarvisMailFormat.readableText(message)
            if !text.isEmpty {
                Text(JarvisMailBody.linked(text))
                    .jarvisType(.body)
                    .foregroundStyle(tone)
                    .tint(design.palette.accentInk)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, JarvisMailMessageMetrics.inset)
                    .padding(.top, theme.spacing.medium)
            }
        }
        // A newer message in the same place starts from its own text.
        .id(message.messageId)
        ForEach(message.attachments) { attachment in
            JarvisMailAttachmentRow(attachment: attachment, message: message, opening: attachments)
        }
    }

    private func gap(_ text: String) -> some View {
        JarvisStatusBanner(systemImage: "exclamationmark.circle", title: text, actionTitle: "Read again") {
            Task { await store.readAgain() }
        }
        .padding(.horizontal, JarvisMailMessageMetrics.inset)
        .padding(.top, theme.spacing.small)
    }
}

struct JarvisMailAttachmentRow: View {
    let attachment: JarvisMailAttachment
    let message: JarvisMailMessage
    let opening: JarvisMailAttachmentOpening

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        JarvisRowGroup {
            JarvisRowButton(identifier: "mail.attachment." + attachment.id, action: {
                opening.open(attachment, message)
            }) {
                HStack(spacing: theme.spacing.medium) {
                    JarvisIcon(.doc)
                        .font(JarvisFont.glyph(size: JarvisMailMessageMetrics.attachmentIcon))
                        .foregroundStyle(design.palette.inkMuted)
                    Text(attachment.name)
                        .jarvisType(.caption)
                        .foregroundStyle(design.palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    if opening.id == attachment.id {
                        JarvisProgressIndicator(controlSize: .small)
                    } else {
                        Text(ByteCountFormatter.string(fromByteCount: Int64(attachment.size), countStyle: .file))
                            .jarvisType(.micro)
                            .foregroundStyle(design.palette.inkFaint)
                    }
                }
                .padding(.horizontal, theme.spacing.medium)
                .padding(.vertical, JarvisMailMessageMetrics.rowVertical)
            }
            .disabled(opening.id != nil)
        }
        .padding(.horizontal, JarvisMailMessageMetrics.inset)
        .padding(.top, theme.spacing.small)
    }
}

enum JarvisMailBody {
    /// Links and addresses in the text become tappable; `mailto:` opens Jarvis's own compose.
    static func linked(_ text: String) -> AttributedString {
        var result = AttributedString(text)
        guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else {
            return result
        }
        for match in detector.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let url = match.url, ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? ""),
                  let range = Range(match.range, in: text),
                  let target = Range(range, in: result) else { continue }
            result[target].link = url
        }
        return result
    }
}
