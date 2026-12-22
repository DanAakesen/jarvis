import JarvisCore
import SwiftUI
import UniformTypeIdentifiers

// Snapping a photo or sending a file from a Live call without leaving it. The call screen opens it with `request`,
// names the running call, stops its own sharing before anything opens and sends what Dan chose. Nothing here touches
// the call's audio or mute, and nothing restarts sharing: that is Dan's own tap.

/// What the call screen's + asks for.
enum LiveAttachmentRequest: Equatable {
    case camera, files
}

extension View {
    /// - Parameters:
    ///   - request: Set by the + rows; read and cleared at once.
    ///   - activeSessionID: The running call, nil without one. Read live; when it changes, the sheets close, the draft
    ///     is dropped and waiting work is cancelled.
    ///   - prepare: Awaited before the camera or the files open, each time. Stop the call's camera and screen sharing,
    ///     return only once capture has really been released and leave them stopped. It must not wait for ever:
    ///     throwing opens nothing and says so.
    ///   - send: Returning means accepted. Throwing keeps the picture or files for Dan to try again, under the same
    ///     `id`. Deliver only into the attachment's `sessionID`.
    func liveAttachmentPicker(
        request: Binding<LiveAttachmentRequest?>,
        activeSessionID: @escaping @MainActor () -> UUID?,
        prepare: @escaping @MainActor (LiveAttachmentRequest) async throws -> Void,
        send: @escaping @MainActor (LiveAttachment) async throws -> Void
    ) -> some View {
        modifier(LiveAttachmentPicker(
            request: request, activeSessionID: activeSessionID, prepare: prepare, send: send
        ))
    }
}

private struct LiveAttachmentPicker: ViewModifier {
    @Binding var request: LiveAttachmentRequest?
    let activeSessionID: @MainActor () -> UUID?
    let prepare: @MainActor (LiveAttachmentRequest) async throws -> Void
    let send: @MainActor (LiveAttachment) async throws -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var delivery = LiveAttachmentDelivery()
    @State private var sheet: Sheet?
    @State private var detent: PresentationDetent = .medium
    @State private var photoRefusal: LiveAttachmentRefusal?
    @State private var isImporting = false
    @State private var importTask: Task<Void, Never>?
    /// Asked for again from a failure sheet, once that sheet has closed.
    @State private var reopens: LiveAttachmentRequest?

    private enum Sheet: Identifiable, Equatable {
        case camera
        case files(LiveAttachment)
        case refused(LiveAttachmentRefusal)
        case notReady(LiveAttachmentRequest)

        var id: String {
            switch self {
            case .camera: "camera"
            case .files(let attachment): attachment.id.uuidString
            case .refused: "refused"
            case .notReady: "notReady"
            }
        }
    }

    /// Also true while an accepted sheet is still closing, so a second press cannot send a second copy.
    private var isBusy: Bool { delivery.isSending || sheet == nil }

    func body(content: Content) -> some View {
        content
            .onChange(of: request) { _, asked in
                guard let asked else { return }
                request = nil
                open(asked)
            }
            .onChange(of: activeSessionID()) { _, now in
                if now != delivery.sessionID { endSession() }
            }
            .fileImporter(
                isPresented: $isImporting,
                allowedContentTypes: [.item],
                allowsMultipleSelection: true,
                onCompletion: importFiles
            )
            .sheet(item: $sheet, onDismiss: closed) { shown in
                Group {
                    switch shown {
                    case .camera: camera
                    case .files(let attachment): review(attachment)
                    case .refused(let refusal):
                        failed(.attachNotAdded, refusal.messageKey, action: .attachChoose, asks: .files)
                    case .notReady(let asked):
                        failed(
                            asked == .camera ? .attachNoCamera : .attachNoFiles, .attachNotStopped,
                            action: .attachTryAgain, asks: asked
                        )
                    }
                }
                .interactiveDismissDisabled(delivery.isSending)
                .onDisappear { delivery.discard() }
            }
    }

    // MARK: Sheets

    private var camera: some View {
        JarvisCameraScreen(delivery: JarvisCameraDelivery(
            isCompact: detent != .large,
            isSending: isBusy,
            failure: cameraFailure,
            use: sendPhoto,
            retake: {
                delivery.discard()
                photoRefusal = nil
            }
        ))
        .jarvisSheetChrome(detents: [.medium, .large], selection: $detent, dragIndicator: .visible)
    }

    private func review(_ attachment: LiveAttachment) -> some View {
        form {
            JarvisPanel {
                VStack(spacing: 0) {
                    ForEach(Array(attachment.files.enumerated()), id: \.offset) { index, file in
                        JarvisKeyValueRow(
                            label: file.fileName,
                            value: Int64(file.data.count).formatted(.byteCount(style: .file)),
                            showsTopDivider: index > 0
                        )
                    }
                }
            }
        } actions: {
            if delivery.hasFailed {
                JarvisFailureNotice(
                    title: text(.attachNotConfirmed), message: text(.attachNotConfirmedBody), isPadded: false
                )
            }
            JarvisLargeButton(
                title: text(isBusy ? .attachSending : .attachSend), isBusy: isBusy, identifier: "live.attach.send"
            ) { sendHeld(attachment) }
        }
    }

    private func failed(
        _ title: JarvisVoiceLocalizationKey,
        _ message: JarvisVoiceLocalizationKey,
        action: JarvisVoiceLocalizationKey,
        asks: LiveAttachmentRequest
    ) -> some View {
        form {
            JarvisFailureNotice(title: text(title), message: text(message), isPadded: false)
        } actions: {
            JarvisLargeButton(title: text(action), identifier: "live.attach.again") {
                reopens = asks
                sheet = nil
            }
        }
    }

    /// The layout of the two file sheets: what was picked above, what to do with it low on the sheet.
    private func form<Picked: View, Actions: View>(
        @ViewBuilder picked: () -> Picked,
        @ViewBuilder actions: () -> Actions
    ) -> some View {
        let list = picked()
        let buttons = actions()
        return VStack(alignment: .leading, spacing: theme.spacing.medium) {
            Text(text(.attachTitle))
                .jarvisType(.heading)
                .foregroundStyle(design.palette.ink)
                .accessibilityAddTraits(.isHeader)
            ScrollView { list }
                .scrollIndicators(.hidden)
            buttons
            JarvisLargeButton(title: text(.cameraCancel), role: .text, identifier: "live.attach.cancel") {
                sheet = nil
            }
            .disabled(isBusy)
        }
        .padding(theme.spacing.large)
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
    }

    // MARK: Actions

    private func open(_ asked: LiveAttachmentRequest) {
        guard sheet == nil, !isImporting else { return }
        importTask?.cancel()
        photoRefusal = nil
        delivery.open(activeSessionID: activeSessionID) {
            try await prepare(asked)
        } then: { isReady in
            guard sheet == nil, !isImporting else { return }
            guard isReady else {
                sheet = .notReady(asked)
                return
            }
            switch asked {
            case .camera:
                detent = .medium
                sheet = .camera
            case .files:
                isImporting = true
            }
        }
    }

    private func importFiles(_ result: Result<[URL], Error>) {
        guard let sessionID = delivery.sessionID, sessionID == activeSessionID() else { return }
        importTask = Task {
            // Off the main thread: up to five large files are read while the call runs.
            let picked = await Task.detached(priority: .userInitiated) {
                Result { try LiveAttachment.reading(result.get(), sessionID: sessionID) }
            }.value
            guard !Task.isCancelled, sheet == nil, sessionID == activeSessionID() else { return }
            switch picked {
            case .success(let attachment): sheet = .files(attachment)
            case .failure(let error): sheet = .refused(error as? LiveAttachmentRefusal ?? .unreadable)
            }
        }
    }

    private func sendPhoto(_ data: Data) {
        guard let sessionID = delivery.sessionID else { return }
        photoRefusal = nil
        do {
            sendHeld(try LiveAttachment.photo(data, sessionID: sessionID))
        } catch {
            photoRefusal = error as? LiveAttachmentRefusal ?? .unreadable
        }
    }

    private func sendHeld(_ attachment: LiveAttachment) {
        guard sheet != nil else { return }
        delivery.hold(attachment)
        delivery.send(using: send, activeSessionID: activeSessionID) { sheet = nil }
    }

    private func closed() {
        delivery.discard()
        guard let asked = reopens else { return }
        reopens = nil
        // Through `open`, so sharing is stopped again first, and only for the call that asked.
        if delivery.sessionID == activeSessionID() { open(asked) }
    }

    private func endSession() {
        importTask?.cancel()
        reopens = nil
        delivery.endSession()
        sheet = nil
        isImporting = false
    }

    // MARK: Text

    private var cameraFailure: (title: String, message: String)? {
        if let photoRefusal { return (text(.attachNotAdded), text(photoRefusal.messageKey)) }
        guard delivery.hasFailed else { return nil }
        return (text(.attachNotConfirmed), text(.attachNotConfirmedBody))
    }

    private func text(_ key: JarvisVoiceLocalizationKey) -> String {
        JarvisVoiceLocalization.string(key)
    }
}
