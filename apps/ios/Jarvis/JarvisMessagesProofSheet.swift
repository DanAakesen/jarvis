import JarvisCore
import SwiftUI

extension View {
    /// The no-send Messages proof (#2910). No screen shows it; it opens only for `jarvis-widget://messages-proof` and
    /// that proof's own answers, over wherever Dan is, so the page and call underneath are untouched.
    /// `conversationID` is read only by the sheet, so the shell does not redraw with a running call.
    func jarvisMessagesProof(
        openedURL: JarvisOpenedURL?, conversationID: @escaping @MainActor () -> String?
    ) -> some View {
        modifier(JarvisMessagesProofPresenter(openedURL: openedURL, conversationID: conversationID))
    }
}

private struct JarvisMessagesProofPresenter: ViewModifier {
    let openedURL: JarvisOpenedURL?
    let conversationID: @MainActor () -> String?
    /// Lives with the signed-in shell: signing out drops the request, so no later answer can reach another account.
    @State private var proof = JarvisMessagesProof()
    @State private var isPresented = false

    func body(content: Content) -> some View {
        content
            .onChange(of: openedURL) { _, opened in
                guard let opened, proof.open(opened.url, now: Date()) else { return }
                isPresented = true
            }
            .sheet(isPresented: $isPresented) {
                JarvisMessagesProofSheet(proof: $proof, conversationID: conversationID)
            }
    }
}

private struct JarvisMessagesProofSheet: View {
    @Binding var proof: JarvisMessagesProof
    let conversationID: @MainActor () -> String?
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            Text("Messages handoff test")
                .jarvisType(.title)
                .foregroundStyle(design.palette.ink)
                .accessibilityAddTraits(.isHeader)
            JarvisNote(title: status.title, message: status.message, isCritical: status.isCritical)
                .accessibilityIdentifier("messagesProof.status")
            if let callNote {
                Text(callNote).jarvisType(.caption).foregroundStyle(design.palette.inkMuted)
            }
            Spacer(minLength: 0)
            if case .chosen? = proof.outcome {
                JarvisLargeButton(title: "Open Messages", identifier: "messagesProof.messages") { openMessages() }
            }
            JarvisLargeButton(
                title: proof.outcome == nil ? "Choose in Shortcuts" : "Run again",
                role: .plain,
                identifier: "messagesProof.run"
            ) { run() }
            JarvisLargeButton(title: "Close", role: .text, identifier: "messagesProof.close") { dismiss() }
        }
        .padding(theme.spacing.large)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
    }

    private var status: (title: String, message: String?, isCritical: Bool) {
        if proof.openedMessages == true {
            return ("Handed off to Messages", "Jarvis can't see or confirm anything there, and sends nothing.", false)
        }
        if proof.openedMessages == false {
            return ("Messages didn't open", "Nothing was handed off.", true)
        }
        guard let outcome = proof.outcome else {
            return ("Two matches for “Proof Kim”", "Jarvis won't guess. Both are made up. Nothing is sent.", false)
        }
        switch outcome {
        case .waiting:
            return ("Handed to Shortcuts", "Nothing is confirmed yet. If the shortcut is missing, add it and run again.", false)
        case .shortcutsUnavailable:
            return ("Shortcuts didn't open", "Nothing was handed off.", true)
        case .chosen(let name):
            return ("Chosen: \(name)", "Confirmed by your shortcut. Nothing was sent.", false)
        case .severalChosen:
            return ("Uncertain: more than one chosen", "Nothing was picked.", true)
        case .nothingChosen:
            return ("Nothing chosen", nil, false)
        case .unsupportedAnswer:
            return ("Unsupported answer", "It was not one of the two names, so it was not kept.", true)
        case .cancelled:
            return ("Cancelled in Shortcuts", "Nothing was picked.", false)
        case .failed(let message):
            return ("Shortcuts reported an error", message.isEmpty ? nil : message, true)
        case .tooLate:
            return ("Answer came too late", "It was not used.", true)
        case .unmatched:
            return ("No matching request", "Jarvis made no request this answer belongs to. Nothing was recorded.", true)
        }
    }

    private var callNote: String? {
        guard let origin = proof.conversationID else { return nil }
        return origin == conversationID()
            ? "Same call conversation as when you started."
            : "The call you started this in is no longer the current one."
    }

    private func run() {
        let url = proof.start(conversationID: conversationID(), now: Date())
        openURL(url) { accepted in
            if !accepted { proof.shortcutsDidNotOpen() }
        }
    }

    private func openMessages() {
        openURL(JarvisMessagesProof.messagesURL) { accepted in
            proof.didOpenMessages(accepted: accepted)
        }
    }
}
