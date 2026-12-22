import JarvisCore
import SwiftUI
import UniformTypeIdentifiers

// Snapping a photo or sending a file from a Live call without leaving it. The call screen opens it with `request`,
// says whether the call is still on, gives up its camera while ours is open and sends what Dan chose.

/// What the call screen's + asks for.
enum LiveAttachmentRequest: Equatable {
    case camera, files
}

extension View {
    /// - Parameters:
    ///   - request: Set by the + rows; read and cleared at once.
    ///   - isCallActive: False once the call ends: the sheets close, the draft is dropped and a send is cancelled.
    ///   - takeCamera: Called before this camera starts. The returned closure is called once after it has closed,
    ///     unless the call ended meanwhile, so the call screen can give its live video the camera back.
    ///   - send: Returning means accepted. Throwing keeps the picture or files for Dan to try again.
    func liveAttachmentPicker(
        request: Binding<LiveAttachmentRequest?>,
        isCallActive: Bool,
        takeCamera: @escaping @MainActor () -> (@MainActor () -> Void),
        send: @escaping @MainActor (LiveAttachment) async throws -> Void
    ) -> some View {
        modifier(LiveAttachmentPicker(
            request: request, isCallActive: isCallActive, takeCamera: takeCamera, send: send
        ))
    }
}

private struct LiveAttachmentPicker: ViewModifier {
    @Binding var request: LiveAttachmentRequest?
    let isCallActive: Bool
    let takeCamera: @MainActor () -> (@MainActor () -> Void)
    let send: @MainActor (LiveAttachment) async throws -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var delivery = LiveAttachmentDelivery()
    @State private var sheet: Sheet?
    @State private var detent: PresentationDetent = .medium
    @State private var photoRefusal: LiveAttachmentRefusal?
    @State private var returnCamera: (@MainActor () -> Void)?
    @State private var isImporting = false
    @State private var importTask: Task<Void, Never>?
    @State private var choosesAgain = false

    private enum Sheet: Identifiable, Equatable {
        case camera
        case files(LiveAttachment)
        case refused(LiveAttachmentRefusal)

        var id: String {
            switch self {
            case .camera: "camera"
            case .files(let attachment): attachment.id.uuidString
            case .refused: "refused"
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
            .onChange(of: isCallActive) { _, isActive in
                if !isActive { endCall() }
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
                    case .refused(let refusal): refused(refusal)
                    }
                }
                .interactiveDismissDisabled(delivery.isSending)
                .onDisappear {
                    delivery.discard()
                    giveCameraBack()
                }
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

    private func refused(_ refusal: LiveAttachmentRefusal) -> some View {
        form {
            JarvisFailureNotice(title: text(.attachNotAdded), message: text(refusal.messageKey), isPadded: false)
        } actions: {
            JarvisLargeButton(title: text(.attachChoose), identifier: "live.attach.choose") {
                choosesAgain = true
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
        guard isCallActive, sheet == nil, returnCamera == nil, !isImporting else { return }
        importTask?.cancel()
        photoRefusal = nil
        switch asked {
        case .camera:
            returnCamera = takeCamera()
            detent = .medium
            sheet = .camera
        case .files:
            isImporting = true
        }
    }

    private func importFiles(_ result: Result<[URL], Error>) {
        importTask = Task {
            // Off the main thread: up to five large files are read while the call runs.
            let picked = await Task.detached(priority: .userInitiated) {
                Result { try LiveAttachment.reading(result.get()) }
            }.value
            guard !Task.isCancelled, sheet == nil else { return }
            switch picked {
            case .success(let attachment): sheet = .files(attachment)
            case .failure(let error): sheet = .refused(error as? LiveAttachmentRefusal ?? .unreadable)
            }
        }
    }

    private func sendPhoto(_ data: Data) {
        photoRefusal = nil
        do {
            sendHeld(try LiveAttachment.photo(data))
        } catch {
            photoRefusal = error as? LiveAttachmentRefusal ?? .unreadable
        }
    }

    private func sendHeld(_ attachment: LiveAttachment) {
        guard sheet != nil else { return }
        delivery.hold(attachment)
        delivery.send(using: send) { sheet = nil }
    }

    private func closed() {
        delivery.discard()
        giveCameraBack()
        if choosesAgain {
            choosesAgain = false
            isImporting = true
        }
    }

    private func endCall() {
        importTask?.cancel()
        // The call is gone, so there is no live video to hand the camera back to.
        returnCamera = nil
        choosesAgain = false
        delivery.discard()
        sheet = nil
        isImporting = false
    }

    private func giveCameraBack() {
        let giveBack = returnCamera
        returnCamera = nil
        giveBack?()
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
