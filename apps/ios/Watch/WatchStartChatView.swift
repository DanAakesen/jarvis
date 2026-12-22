import JarvisCore
import SwiftUI

/// "Start a chat": the page the time and orb on Home open. Talk starts a voice session, Dictate records a
/// message and Write opens the system input, then shows the text in Chat for Dan to send. When there is a
/// conversation on the Watch, a row continues it.
struct WatchStartChatView: View {
    @EnvironmentObject private var model: WatchModel
    @EnvironmentObject private var connection: WatchConnection
    let talk: () -> Void
    let dictate: () -> Void
    let openChat: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CGFloat(WatchDesignMetrics.gap)) {
                if model.isSignedOut {
                    WatchStateView.signedOut(retry: { Task { await connection.refresh() } })
                } else {
                    options
                }
            }
            .padding(.horizontal, CGFloat(WatchDesignMetrics.pagePadding))
            .padding(.bottom, CGFloat(WatchDesignMetrics.pagePadding))
        }
        .background(WatchColor.ground)
        .navigationTitle("Start a chat")
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder
    private var options: some View {
        if let last = model.messages.last {
            Button(action: openChat) {
                WatchRow {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Last chat").watchType(.label).foregroundStyle(WatchColor.accentInk)
                        Text(last.text).watchType(.caption).foregroundStyle(WatchColor.inkMuted).lineLimit(2)
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Continue last chat")
            .accessibilityIdentifier("watch.startChat.last")
        }
        WatchPill(title: "Talk", icon: .waveform, kind: .go, identifier: "watch.startChat.talk", action: talk)
        WatchPill(title: "Dictate", icon: .micFill, identifier: "watch.startChat.dictate", action: dictate)
        if model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            WatchWriteLink(identifier: "watch.startChat.write", write: { model.draft = $0; openChat() }) {
                WatchPillLabel(title: "Write", icon: .pencil)
            }
        } else {
            // A draft is already waiting. Chat shows it, so writing can never replace it.
            WatchPill(title: "Write", icon: .pencil, identifier: "watch.startChat.write", action: openChat)
        }
        if !connection.reachable {
            Text("iPhone not reachable. Talk and sending need a connection.")
                .watchType(.small).foregroundStyle(WatchColor.inkMuted)
        }
    }
}
