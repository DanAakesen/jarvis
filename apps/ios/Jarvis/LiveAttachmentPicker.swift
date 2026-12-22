import JarvisCore
import SwiftUI

// Quick Photo: one still photo from a Live call without leaving it. The call screen opens it with `isRequested`, names
// the running call, stops its own sharing before the camera opens and hands the uploaded id to the call. Nothing is
// uploaded or sent before Dan presses Use, and a frame of live video is never the photo. Nothing here touches the
// call's audio or mute, and nothing restarts sharing: that is Dan's own tap.

extension View {
    /// Offer the + row only for a call whose `jarvis.live.entry` says `photoVersion: 1`.
    ///
    /// - Parameters:
    ///   - isRequested: Set by the + row; read and cleared at once.
    ///   - activeSessionID: The running call, nil without one. Read live; when it changes, the sheet closes, the photo
    ///     is dropped and waiting work is cancelled.
    ///   - prepare: Awaited before the camera opens, each time. Stop the call's camera and screen sharing, return only
    ///     once capture has really been released and leave them stopped. It must not wait for ever: throwing opens
    ///     nothing and says so.
    ///   - upload: Chat's `JarvisChatClient.uploadAttachment`.
    ///   - send: Sends one photo into `sessionID`. Returning means accepted. Throw `LiveAttachmentFilesGone`,
    ///     `LiveAttachmentUnreadable` or `LiveAttachmentBusy` for those refusals, `LiveAttachmentDeclined` when the same
    ///     message must not be sent again, and anything else for every other refusal or an unknown outcome. It must not
    ///     wait for ever.
    func liveAttachmentPicker(
        isRequested: Binding<Bool>,
        activeSessionID: @escaping @MainActor () -> UUID?,
        prepare: @escaping @MainActor () async throws -> Void,
        upload: @escaping @MainActor (ChatAttachmentUpload) async throws -> ChatAttachmentDescriptor,
        send: @escaping @MainActor (LiveAttachmentMessage) async throws -> Void
    ) -> some View {
        modifier(LiveAttachmentPicker(
            isRequested: isRequested, activeSessionID: activeSessionID, prepare: prepare, upload: upload, send: send
        ))
    }
}

private struct LiveAttachmentPicker: ViewModifier {
    @Binding var isRequested: Bool
    let activeSessionID: @MainActor () -> UUID?
    let prepare: @MainActor () async throws -> Void
    let upload: @MainActor (ChatAttachmentUpload) async throws -> ChatAttachmentDescriptor
    let send: @MainActor (LiveAttachmentMessage) async throws -> Void

    @Environment(\.jarvisTheme) private var theme
    @State private var delivery = LiveAttachmentDelivery()
    @State private var sheet: Sheet?
    @State private var detent: PresentationDetent = .medium
    @State private var photoRefusal: LiveAttachmentRefusal?
    /// Asked for again from the failure sheet, once that sheet has closed.
    @State private var reopens = false

    private enum Sheet: Identifiable {
        case camera, notReady

        var id: Self { self }
    }

    /// Also true while an accepted sheet is still closing, so a second press cannot send a second copy.
    private var isBusy: Bool { delivery.isSending || sheet == nil }

    func body(content: Content) -> some View {
        content
            .onChange(of: isRequested) { _, asked in
                guard asked else { return }
                isRequested = false
                open()
            }
            .onChange(of: activeSessionID()) { _, now in
                if now != delivery.sessionID { endSession() }
            }
            .sheet(item: $sheet, onDismiss: closed) { shown in
                Group {
                    switch shown {
                    case .camera: camera
                    case .notReady: notReady
                    }
                }
                // Dismissing during the upload drops it; once the call has the message, its answer is awaited.
                .interactiveDismissDisabled(delivery.isWithCall)
                .onDisappear { delivery.discard() }
            }
    }

    // MARK: Sheets

    private var camera: some View {
        JarvisCameraScreen(delivery: JarvisCameraDelivery(
            isCompact: detent != .large,
            isSending: isBusy,
            canUse: delivery.failure != .declined,
            failure: cameraFailure,
            use: sendPhoto,
            retake: {
                delivery.discard()
                photoRefusal = nil
            }
        ))
        .jarvisSheetChrome(detents: [.medium, .large], selection: $detent, dragIndicator: .visible)
    }

    private var notReady: some View {
        VStack(spacing: theme.spacing.medium) {
            JarvisFailureNotice(title: text(.attachNoCamera), message: text(.attachNotStopped), isPadded: false)
            JarvisLargeButton(title: text(.attachTryAgain), identifier: "live.attach.again") {
                reopens = true
                sheet = nil
            }
            JarvisLargeButton(title: text(.cameraCancel), role: .text, identifier: "live.attach.cancel") {
                sheet = nil
            }
        }
        .padding(theme.spacing.large)
        .frame(maxHeight: .infinity, alignment: .top)
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
    }

    // MARK: Actions

    private func open() {
        guard sheet == nil else { return }
        photoRefusal = nil
        delivery.open(activeSessionID: activeSessionID) {
            try await prepare()
        } then: { isReady in
            guard sheet == nil else { return }
            detent = .medium
            sheet = isReady ? .camera : .notReady
        }
    }

    private func sendPhoto(_ data: Data) {
        guard sheet != nil, let sessionID = delivery.sessionID else { return }
        photoRefusal = nil
        do {
            delivery.hold(try LiveAttachment.photo(data, sessionID: sessionID))
        } catch {
            photoRefusal = error as? LiveAttachmentRefusal ?? .unreadable
            return
        }
        delivery.send(upload: upload, send: send, activeSessionID: activeSessionID) { sheet = nil }
    }

    private func closed() {
        delivery.discard()
        guard reopens else { return }
        reopens = false
        // Through `open`, so sharing is stopped again first, and only for the call that asked.
        if delivery.sessionID == activeSessionID() { open() }
    }

    private func endSession() {
        reopens = false
        delivery.endSession()
        sheet = nil
    }

    // MARK: Text

    private var cameraFailure: (title: String, message: String)? {
        if let photoRefusal { return (text(.attachNotAdded), text(photoRefusal.messageKey)) }
        switch delivery.failure {
        case nil: return nil
        case .notUploaded: return (text(.attachNotSent), text(.attachNotUploaded))
        case .unreadable: return (text(.attachNotSent), text(.attachUnreadable))
        case .filesGone: return (text(.attachNotSent), text(.attachExpired))
        case .busy: return (text(.attachNotSent), text(.attachBusy))
        case .notConfirmed: return (text(.attachNotConfirmed), text(.attachNotConfirmedBody))
        case .declined: return (text(.attachNotConfirmed), text(.attachDeclined))
        }
    }

    private func text(_ key: JarvisVoiceLocalizationKey) -> String {
        JarvisVoiceLocalization.string(key)
    }
}
