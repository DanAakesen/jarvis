import JarvisCore
import SwiftUI

struct WatchFactoryTaskEditor: View {
    let project: FactoryProject
    var created: () -> Void
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    @State private var request = ""
    @State private var agent: FactoryAgent
    @State private var busy = false
    @State private var failure: String?
    @State private var submissions = WatchFactorySubmissions()
    init(project: FactoryProject, created: @escaping () -> Void) {
        self.project = project; self.created = created
        _agent = State(initialValue: project.defaultAgent)
    }
    private var draft: WatchFactoryDraft {
        .init(projectID: project.id, title: title, request: request, agent: agent)
    }
    /// An entry, a changed agent or a start on its way. The text fields report themselves; the agent choice needs this.
    private var holdsWork: Bool { busy || draft.hasEntry(defaultAgent: project.defaultAgent) }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                WatchTextInput(title: "Title", text: $title).disabled(busy)
                WatchTextInput(title: "Request", text: $request, multiline: true).disabled(busy)
                WatchSectionLabel(title: "Agent")
                WatchChoiceBar(choices: [(FactoryAgent.codex, "Codex"), (FactoryAgent.copilot, "Copilot")],
                               selection: $agent)
                    .disabled(busy)
                if title.utf16.count > 200 { WatchNote(text: "Keep the title within 200 characters.", kind: .caution) }
                if request.utf8.count > 8_000 {
                    WatchNote(text: "This request is too long for Watch. Continue on iPhone.", kind: .caution)
                }
                if !connection.reachable { WatchNote(text: WatchFailure.unavailable.message, kind: .caution) }
                if let failure { WatchNote(text: failure, kind: .critical) }
                WatchPill(title: busy ? "Starting…" : "Start task", kind: .go,
                          isEnabled: !(busy || !draft.isValid || !connection.reachable)) {
                    Task { await submit() }
                }
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle("New task")
        .navigationBarTitleDisplayMode(.inline)
        .interactiveDismissDisabled(busy)
        .watchDismissOnSignOut()
        .watchKeepsOpen(.editing, when: holdsWork)
        .onChange(of: connection.signOutGeneration) { _, _ in
            title = ""; request = ""; failure = nil; submissions = WatchFactorySubmissions()
        }
        .watchCaptureReady("new-task")
    }

    private func submit() async {
        guard !busy, connection.reachable else { return }
        guard let value = submissions.submission(for: draft),
              let id = UUID(uuidString: value.submissionId) else {
            failure = "Check the request. If too many drafts were attempted, reopen New task."; return
        }
        busy = true; failure = nil; defer { busy = false }
        do {
            _ = try await connection.request(.init(action: .createFactoryTask, itemID: project.id,
                                                  data: WatchCodec.encode(value), id: id))
            created(); dismiss()
        } catch {
            failure = (error as? WatchFailure)?.message ?? "Could not confirm the task. Your draft is kept."
            failure = (failure ?? "") + " Check project tasks before retrying. An unchanged retry uses the same submission."
        }
    }
}
