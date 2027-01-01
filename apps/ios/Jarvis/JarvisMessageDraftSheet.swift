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
    @State private var typedNumber: String?
    @State private var saveFailed = false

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
                        runtime.changeMessageDraft(draft, .approve)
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
        }
        .task { await observeBroadcast() }
        .onChange(of: draft?.searchID) { _, _ in
            choices = []
            typedNumber = nil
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
            let matches = await MessageRecipients.find(draft.recipient, granted: ids)
            guard !Task.isCancelled, !obscured, let current = self.draft,
                  draft.searchID == current.searchID, !current.composing, !current.picking else { return }
            searching = false
            choices = matches.choices
            if let choice = matches.unique { runtime.changeMessageDraft(current, .choose(choice)) }
        }
        .sheet(item: Binding(get: { draft?.picking == true ? draft : nil }, set: { value in
            if value == nil, draft?.picking == true { edit(.pick(false)) }
        })) { original in
            MessagePhonePicker { choice in
                guard let current = draft, !obscured, current.revision == original.revision else { return }
                typedNumber = nil
                runtime.changeMessageDraft(current, choice.map {
                    current.isToSelf ? Draft.Change.ownNumber($0.number) : .choose($0)
                } ?? .pick(false))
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
        if draft.isToSelf {
            JarvisField(label: "My number", text: Binding(
                get: {
                    // Keep his spacing while it still spells the chosen number; otherwise show the draft's.
                    let number = self.draft?.choice?.number
                    if let typedNumber, Draft.phoneNumber(typedNumber) == number { return typedNumber }
                    return number ?? ""
                },
                set: { value in
                    guard !obscured else { return }
                    typedNumber = value
                    saveFailed = false
                    edit(.ownNumber(value))
                }
            ), placeholder: "Phone number", error: saveFailed ? "Couldn’t update the saved number." : nil,
                        identifier: "messages.myNumber")
                .keyboardType(.phonePad)
                .textContentType(.telephoneNumber)
        } else if let choice = draft.choice {
            Text(subtitle(choice)).jarvisType(.body).foregroundStyle(design.palette.ink)
        } else {
            if !choices.isEmpty {
                Text("Which number?").jarvisType(.body).foregroundStyle(design.palette.ink)
                ForEach(choices, id: \.self) { choice in
                    JarvisLabelledButton(title: choice.name, subtitle: subtitle(choice), systemImage: "phone",
                                         identifier: "messages.number", isFullWidth: true, isLeading: true) {
                        runtime.changeMessageDraft(draft, .choose(choice))
                    }
                }
            } else if !searching {
                Text("Choose a phone number from Contacts or enter it above.")
                    .jarvisType(.body).foregroundStyle(design.palette.inkMuted)
            }
            let access = CNContactStore.authorizationStatus(for: .contacts)
            if (access == .limited || access == .notDetermined) && !draft.recipient.isEmpty {
                ContactAccessButton(queryString: draft.recipient) { ids in
                    guard !ids.isEmpty, self.draft?.searchID == draft.searchID else { return }
                    grant = Grant(searchID: draft.searchID, ids: ids)
                }
            }
        }
        JarvisLabelledButton(title: draft.isToSelf ? "Choose my number from Contacts" : "Choose from Contacts",
                             systemImage: "person.crop.circle", identifier: "messages.pick") {
            runtime.changeMessageDraft(draft, .pick(true))
        }
        if draft.isToSelf {
            if let choice = draft.choice, choice.number != draft.ownNumber {
                JarvisLabelledButton(title: "Remember as my number on this iPhone", systemImage: "checkmark",
                                     identifier: "messages.myNumber.remember") {
                    keep(choice.number, for: draft)
                }
            }
            if draft.ownNumber != nil {
                JarvisLabelledButton(title: "Forget saved number", systemImage: "trash",
                                     identifier: "messages.myNumber.forget", isDestructive: true) {
                    keep(nil, for: draft)
                }
            }
        }
    }

    private func keep(_ number: String?, for draft: Draft) {
        guard !obscured else { return }
        saveFailed = false
        Task {
            if await runtime.keepOwnNumber(number, for: draft) { typedNumber = nil } else { saveFailed = true }
        }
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
