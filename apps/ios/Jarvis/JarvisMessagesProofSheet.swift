import JarvisCore
import SwiftUI

extension View {
    /// The no-send Messages proof (#2910): a test harness that no screen links to. Only `jarvis-widget://messages-proof`
    /// shows it, over wherever Dan is. The outcome comes back as one local notice; it is never a turn or a message.
    func jarvisMessagesProof(openedURL: JarvisOpenedURL?, session: Int) -> some View {
        modifier(JarvisMessagesProofPresenter(openedURL: openedURL, session: session))
    }
}

private struct JarvisMessagesProofPresenter: ViewModifier {
    let openedURL: JarvisOpenedURL?
    let session: Int
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisBackgroundPaused) private var isCovered
    @Environment(\.openURL) private var openURL
    /// Lives with the signed-in shell: signing out drops it.
    @State private var proof = JarvisMessagesProof()
    @State private var isPresented = false
    @State private var offersChooser = false

    /// Read only from actions, so the shell does not redraw with a running call.
    private var origin: JarvisMessagesProof.Origin {
        .init(session: session, call: LiveVoiceCall.shared.liveStartNumber)
    }

    func body(content: Content) -> some View {
        content
            // `initial` takes a link the gate released before this view was there; the proof takes each link once.
            .onChange(of: openedURL, initial: true) { _, opened in
                guard let opened else { return }
                switch proof.open(opened.url, linkID: opened.id, current: origin, now: Date()) {
                case .ignore: break
                case .show(let chooser):
                    offersChooser = chooser
                    isPresented = true
                case .report(let report): post(report)
                }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .background { proof.leftApp() }
            }
            .onChange(of: scenePhase == .active && !isCovered) { _, onScreen in
                if onScreen { post(proof.returned(current: origin)) }
            }
            .sheet(isPresented: $isPresented) {
                JarvisMessagesProofSheet(
                    offersChooser: offersChooser, isAwaitingShortcut: proof.isAwaitingShortcut, handOff: handOff
                )
            }
    }

    private func handOff(_ target: JarvisMessagesProof.Target) {
        let id = UUID()
        let url = proof.start(target, from: origin, now: Date(), id: id)
        // The sheet goes first, so Dan comes back to the call itself.
        isPresented = false
        openURL(url) { accepted in
            post(proof.didOpen(id, accepted: accepted, current: origin))
        }
    }

    private func post(_ report: JarvisMessagesProof.Report?) {
        guard let report else { return }
        JarvisInAppNoticeCenter.shared.post(text: text(for: report), kind: .reply)
    }

    private func text(for report: JarvisMessagesProof.Report) -> String {
        let app = report.target == .messages ? "Messages" : "Shortcuts"
        switch report.outcome {
        case .returned:
            return report.startedInCall
                ? "Back from Messages, same call. Jarvis sent nothing."
                : "Back from Messages. No Live call was on. Jarvis sent nothing."
        case .notOpened: return "\(app) didn't open. Nothing was handed off."
        case .chosen(let name): return "Your shortcut chose \(name). Nothing was sent."
        case .severalChosen: return "Uncertain: more than one chosen. Nothing was picked."
        case .nothingChosen: return "Nothing was chosen."
        case .unsupportedAnswer: return "Unsupported answer. Nothing was picked."
        case .cancelled: return "Cancelled in Shortcuts. Nothing was picked."
        case .failed(let message):
            return message.isEmpty ? "Shortcuts reported an error." : "Shortcuts reported: \(message)"
        case .unconfirmed: return "Unconfirmed: the call changed or the answer came too late."
        }
    }
}

private struct JarvisMessagesProofSheet: View {
    let offersChooser: Bool
    let isAwaitingShortcut: Bool
    let handOff: (JarvisMessagesProof.Target) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var isSharingScreen: Bool {
        LiveVoiceCall.shared.isSharingScreen || VoiceScreenModel.shared.isScreenSharing
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            Text("Messages handoff test")
                .jarvisType(.title)
                .foregroundStyle(design.palette.ink)
                .accessibilityAddTraits(.isHeader)
            JarvisNote(
                title: LiveVoiceCall.shared.liveStartNumber == nil ? "No Live call is on" : "A Live call is on",
                message: "Jarvis opens Messages and fills in or sends nothing."
            )
            .accessibilityIdentifier("messagesProof.status")
            if isSharingScreen {
                JarvisNote(
                    title: "Screen sharing is on", message: "Stop it first, or Jarvis would see your Messages.",
                    isCritical: true
                )
            }
            if offersChooser, isAwaitingShortcut {
                JarvisNote(title: "No answer from Shortcuts yet", message: "Nothing is confirmed.")
            }
            Spacer(minLength: 0)
            JarvisLargeButton(title: "Open Messages", identifier: "messagesProof.messages") { handOff(.messages) }
                .disabled(isSharingScreen)
            if offersChooser {
                JarvisLargeButton(
                    title: "Choose a fictional Kim in Shortcuts", role: .plain, identifier: "messagesProof.shortcut"
                ) { handOff(.shortcut) }
            }
            JarvisLargeButton(title: "Close", role: .text, identifier: "messagesProof.close") { dismiss() }
        }
        .padding(theme.spacing.large)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
    }
}
