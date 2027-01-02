import Contacts
import ContactsUI
import JarvisCore
import MessageUI
import SwiftUI

extension View {
    func jarvisMessageDraft(runtime: WorkspaceRuntime) -> some View {
        modifier(MessageDraftPresenter(runtime: runtime))
    }
}

private struct MessageDraftPresenter: ViewModifier {
    @ObservedObject var runtime: WorkspaceRuntime
    @State private var mountedID: String?

    func body(content: Content) -> some View {
        let draft = runtime.messageHandoff.presented
        content
            .sheet(item: Binding(get: {
                // A new draft waits for the previous sheet's dismissal and frame barrier release.
                mountedID == nil || mountedID == draft?.id ? draft : nil
            }, set: { newValue in
                guard mountedID == nil || mountedID == draft?.id else { return }
                guard newValue == nil, let current = runtime.messageHandoff.presented, current.id == draft?.id else { return }
                runtime.finishMessageDraft(current, current.composing ? .unknown : .cancelled)
            }), onDismiss: {
                if let mountedID { VoiceScreenShareBridge.privateReview?.end(id: mountedID) }
                mountedID = nil
            }) { original in
                Group {
                    if mountedID == original.id {
                        MessageDraftSheet(runtime: runtime, id: original.id)
                    } else {
                        JarvisScreenBackground()
                            .onAppear {
                                guard runtime.messageHandoff.presented?.id == original.id else { return }
                                guard VoiceScreenShareBridge().runningOwner == nil else {
                                    runtime.finishMessageDraft(original, .unavailable)
                                    return
                                }
                                // Withhold frames before rendering anything, including the picker and Apple editor.
                                do {
                                    try VoiceScreenShareBridge.privateReview?.begin(id: original.id)
                                    mountedID = original.id
                                } catch {
                                    runtime.finishMessageDraft(original, .unavailable)
                                }
                            }
                    }
                }
            }
            .task(id: draft?.id) {
                guard let draft else { return }
                // A competing modal may prevent presentation. Never let a delayed sheet open on a later page.
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                if mountedID != draft.id { runtime.finishMessageDraft(draft, .unavailable) }
            }
    }
}

private struct MessageDraftSheet: View {
    typealias Draft = JarvisMessageDraft
    @ObservedObject var runtime: WorkspaceRuntime
    let id: String
    @Environment(\.jarvisBackgroundPaused) private var covered
    @Environment(\.scenePhase) private var phase
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var choices: [Draft.Choice] = []
    @State private var searching = false
    @State private var grant: Grant?
    @State private var result: Draft.Outcome?
    @State private var editorVisible = false
    /// For a draft to himself: the name to share his card by, and whether the chosen card gave no number.
    @State private var cardQuery: String?
    @State private var cardLost = false

    private struct Grant: Equatable {
        let searchID: UUID
        let ids: [String]
    }

    private var draft: Draft? {
        guard let current = runtime.messageHandoff.presented, current.id == id else { return nil }
        return current
    }

    private var invalid: Bool {
        guard let draft else { return true }
        let live = LiveVoiceCall.shared
        return !draft.matchesCall(live.messagesCall, editorVisible: editorVisible && live.liveStartNumber == nil) ||
            live.isSharingScreen ||
            VoiceScreenModel.shared.isScreenSharing || JarvisComposition.accountAccessSuspended
    }

    private var obscured: Bool { invalid || phase != .active || covered }

    var body: some View {
        Group {
            if let draft {
                VStack(spacing: theme.spacing.medium) {
                    ScrollView {
                        VStack(alignment: .leading, spacing: theme.spacing.medium) {
                            Text("Messages draft").jarvisType(.title).foregroundStyle(design.palette.ink)
                                .accessibilityAddTraits(.isHeader)
                            recipient(draft)
                            JarvisField(label: "Message", text: Binding(
                                get: { self.draft?.body ?? "" },
                                set: { value in edit(.revise(recipient: nil, body: value)) }
                            ), identifier: "messages.body", isMultiline: true)
                        }
                    }
                    JarvisLargeButton(title: "Open in Messages", identifier: "messages.open") {
                        Task {
                            // A changed card gives a new revision, which this tap then no longer approves.
                            await runtime.verifyMessageRecipient()
                            runtime.changeMessageDraft(draft, .approve)
                        }
                    }
                    .disabled(!draft.canCompose)
                    JarvisLargeButton(title: "Cancel", role: .text, identifier: "messages.cancel") {
                        runtime.changeMessageDraft(draft, .cancel)
                    }
                }
                .padding(theme.spacing.large)
            }
        }
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
        .privacySensitive()
        .messagePrivacy(obscured)
        .onChange(of: invalid, initial: true) { _, expired in
            if expired { close() }
        }
        .onChange(of: phase) { _, value in
            // The preview waits for him, for example while he looks up a number. Only Apple's editor closes here.
            if value == .background && draft?.composing == true { close() }
            // He may have edited the card while he was away.
            if value == .active { Task { await runtime.verifyMessageRecipient() } }
        }
        .onReceive(NotificationCenter.default.publisher(for: .CNContactStoreDidChange)) { _ in
            Task { await runtime.verifyMessageRecipient() }
        }
        .task { await observeBroadcast() }
        .onChange(of: draft?.searchID) { _, _ in
            choices = []
            cardLost = false
        }
        .task(id: draft?.revision) {
            guard let draft else { return }
            do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
            runtime.messagePreviewChanged(draft)
        }
        .task(id: Search(id: draft?.searchID, grant: grant, obscured: obscured || draft?.picking == true)) {
            guard let draft, draft.choice == nil, !draft.picking, !obscured else { return }
            searching = true
            do { try await Task.sleep(for: .milliseconds(220)) } catch { return }
            let ids = grant?.searchID == draft.searchID ? grant?.ids : nil
            var query: String?
            var lost = false
            let matches: MessageRecipients.Matches
            if draft.isToSelf {
                (matches, query, lost) = await MessageRecipients.findOwn(granted: ids) { await runtime.ownerName() }
            } else {
                matches = await MessageRecipients.find(draft.recipient, granted: ids)
            }
            guard !Task.isCancelled, !obscured, let current = self.draft,
                  draft.searchID == current.searchID, !current.composing, !current.picking else { return }
            searching = false
            choices = matches.choices
            cardQuery = matches.unique == nil ? query : nil
            cardLost = lost
            guard let found = matches.unique else { return }
            // Sharing a card for himself chooses it; a card found by name is his once he approves it.
            if ids != nil { choose(found, for: current) } else {
                runtime.changeMessageDraft(current, .choose(found))
            }
        }
        .sheet(item: Binding(get: { draft?.picking == true ? draft : nil }, set: { value in
            if value == nil, draft?.picking == true { edit(.pick(false)) }
        })) { original in
            MessagePhonePicker { choice in
                guard let current = draft, !obscured, current.revision == original.revision else { return }
                if let choice { choose(choice, for: current) } else { runtime.changeMessageDraft(current, .pick(false)) }
            }
            .messagePrivacy(obscured)
            .task { await observeBroadcast() }
        }
        .fullScreenCover(isPresented: Binding(
            get: { draft?.composing == true && result == nil },
            set: { if !$0 && result == nil { result = .unknown } }
        ), onDismiss: {
            if let draft { runtime.finishMessageDraft(draft, result ?? .unknown) }
        }) {
            if let draft, let choice = draft.choice {
                AppleMessageComposer(number: choice.number, bodyText: draft.body) { outcome in
                    if result == nil { result = outcome }
                }
                .interactiveDismissDisabled()
                .messagePrivacy(obscured)
                .onAppear { editorVisible = true }
                .task { await observeBroadcast() }
            }
        }
    }

    private struct Search: Equatable {
        let id: UUID?
        let grant: Grant?
        let obscured: Bool
    }

    // A full-screen cover can suspend the presenting view's task. Watch from the visible surface too.
    // An unrelated recording or mirror has no Jarvis broadcast marker.
    private func observeBroadcast() async {
        let bridge = VoiceScreenShareBridge()
        while !Task.isCancelled {
            if await bridge.hasRunningBroadcast() {
                if !Task.isCancelled { close() }
                return
            }
            do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
        }
    }

    private func close() {
        guard let draft else { return }
        runtime.finishMessageDraft(draft, result ?? (draft.composing ? .unknown : .unavailable))
    }

    private func edit(_ change: Draft.Change) {
        guard let draft, !obscured else { return }
        runtime.changeMessageDraft(draft, change)
    }

    @ViewBuilder
    private func recipient(_ draft: Draft) -> some View {
        JarvisField(label: "To", text: Binding(
            get: { self.draft?.recipient ?? "" },
            set: { value in edit(.revise(recipient: value, body: nil)) }
        ), placeholder: "Name or phone number", identifier: "messages.to")
        if let choice = draft.choice {
            Text(subtitle(choice)).jarvisType(.body).foregroundStyle(design.palette.ink)
        } else if !choices.isEmpty {
            Text("Which number?").jarvisType(.body).foregroundStyle(design.palette.ink)
            ForEach(choices, id: \.self) { option in
                JarvisLabelledButton(title: option.name, subtitle: subtitle(option), systemImage: "phone",
                                     identifier: "messages.number", isFullWidth: true, isLeading: true) {
                    choose(option, for: draft)
                }
            }
        } else if !searching {
            Text(!draft.isToSelf ? "Choose a phone number from Contacts or enter it above." :
                    cardLost ? "Your card isn’t available or has no number. Choose it again." : "Choose your contact card.")
                .jarvisType(.body).foregroundStyle(design.palette.inkMuted)
        }
        let access = CNContactStore.authorizationStatus(for: .contacts)
        // Sharing lets Jarvis read a card again: a searched name, or his own card for a draft to himself.
        let query = draft.isToSelf ? cardQuery : (draft.choice == nil ? draft.recipient : nil)
        if let query, !query.isEmpty, access == .limited || access == .notDetermined {
            ContactAccessButton(queryString: query) { ids in
                guard let first = ids.first, self.draft?.searchID == draft.searchID else { return }
                if draft.choice == nil {
                    grant = Grant(searchID: draft.searchID, ids: ids)
                } else {
                    cardQuery = nil
                    Task { await MessageOwnCard.save(first) }
                }
            }
        }
        if draft.isToSelf, let choice = draft.choice, choice.contactID == nil,
           access == .denied || access == .restricted {
            Text("Allow Contacts access to reuse this card.").jarvisType(.body).foregroundStyle(design.palette.inkMuted)
        }
        JarvisLabelledButton(title: draft.isToSelf ? "Choose my contact card" : "Choose from Contacts",
                             systemImage: "person.crop.circle", identifier: "messages.pick") {
            runtime.changeMessageDraft(draft, .pick(true))
        }
    }

    /// Dan's own selection. For a draft to himself, its card is what later drafts read.
    private func choose(_ choice: Draft.Choice, for draft: Draft) {
        if draft.isToSelf {
            cardQuery = choice.contactID == nil ? choice.name : nil
            if let id = choice.contactID { Task { await MessageOwnCard.save(id) } }
        }
        runtime.changeMessageDraft(draft, .choose(choice))
    }

    private func subtitle(_ choice: Draft.Choice) -> String {
        [choice.label, choice.number].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

private extension View {
    func messagePrivacy(_ obscured: Bool) -> some View {
        allowsHitTesting(!obscured)
            .accessibilityHidden(obscured)
            .overlay { if obscured { JarvisScreenBackground().ignoresSafeArea() } }
    }
}

private struct AppleMessageComposer: UIViewControllerRepresentable {
    let number: String
    let bodyText: String
    let finished: (JarvisMessageDraft.Outcome) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(finished) }

    func makeUIViewController(context: Context) -> MFMessageComposeViewController {
        let composer = MFMessageComposeViewController()
        composer.messageComposeDelegate = context.coordinator
        composer.recipients = [number]
        composer.body = bodyText
        return composer
    }

    // Only the user edits recipients and text once Apple's controller is visible.
    func updateUIViewController(_ controller: MFMessageComposeViewController, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, MFMessageComposeViewControllerDelegate {
        private var finished: ((JarvisMessageDraft.Outcome) -> Void)?
        init(_ finished: @escaping (JarvisMessageDraft.Outcome) -> Void) { self.finished = finished }

        func messageComposeViewController(_ controller: MFMessageComposeViewController, didFinishWith result: MessageComposeResult) {
            let completion = finished
            finished = nil
            switch result {
            case .sent: completion?(.submitted)
            case .cancelled: completion?(.cancelled)
            case .failed: completion?(.failed)
            @unknown default: completion?(.unknown)
            }
        }
    }
}
