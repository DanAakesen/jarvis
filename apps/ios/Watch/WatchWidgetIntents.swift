import AppIntents
import JarvisCore

// The Watch's controls and Smart Stack buttons. The Watch app and the widget extension both compile this file: the
// system needs the open intent in both, and runs the Smart Stack buttons in the extension, which has no sign-in and no
// phone link.

enum WatchControlTarget: String, AppEnum {
    case talk

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Jarvis action"
    static let caseDisplayRepresentations: [WatchControlTarget: DisplayRepresentation] = [.talk: "Talk"]
}

/// Talk from the Action button or Control Center: opens the app, which starts Voice once the iPhone confirms sign-in.
struct WatchTalkIntent: OpenIntent {
    static let title: LocalizedStringResource = "Talk to Jarvis"
    static let isDiscoverable = false

    @Parameter(title: "Action")
    var target: WatchControlTarget

    init() { target = .talk }

    @MainActor
    func perform() async throws -> some IntentResult {
        WatchLinkInbox.shared.deliver(.voice)
        return .result()
    }
}

/// Done on the next-task card: records exactly the task version drawn; the Watch app sends it.
struct WatchTaskDoneIntent: AppIntent {
    static let title: LocalizedStringResource = "Done"
    static let isDiscoverable = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Task")
    var task: String

    @Parameter(title: "Revision")
    var revision: Int

    init() {}

    init(task: VaultTask, revision: Int) {
        self.task = (try? JSONEncoder().encode(task)).map { String(decoding: $0, as: UTF8.self) } ?? ""
        self.revision = revision
    }

    func perform() async throws -> some IntentResult {
        let value = try JSONDecoder().decode(VaultTask.self, from: Data(task.utf8))
        guard let queue = WatchTaskDoneQueue.appGroup() else { throw WatchFailure.failed }
        // A card drawn before the last send records nothing; it redraws with what is open now.
        try queue.enqueue(value, readAt: revision)
        return .result()
    }
}

/// Clears a shown failure; the task stays open.
struct WatchTaskFailureDismissIntent: AppIntent {
    static let title: LocalizedStringResource = "OK"
    static let isDiscoverable = false

    @Parameter(title: "Task")
    var taskID: String

    init() {}

    init(taskID: String) { self.taskID = taskID }

    func perform() async throws -> some IntentResult {
        WatchTaskDoneQueue.appGroup()?.dismiss(taskID)
        return .result()
    }
}

/// Next on the briefing card: after the message drawn. It marks nothing as seen.
struct WatchBriefingNextIntent: AppIntent {
    static let title: LocalizedStringResource = "Next"
    static let isDiscoverable = false
    static let rotationKey = "watch.briefing.rotation"

    @Parameter(title: "Message")
    var displayedID: String

    init() {}

    init(displayedID: String) { self.displayedID = displayedID }

    func perform() async throws -> some IntentResult {
        let data = WatchSnapshotStore.appGroup()?.load(.dashboard)
        let dashboard = data.flatMap { try? JSONDecoder().decode(WatchDashboardSnapshot.self, from: $0) }
        let live = dashboard?.homeBriefing?.section.value?.live(at: Date()).map(\.id) ?? []
        JarvisBriefingRotationStore.appGroup(Self.rotationKey)?
            .save(JarvisBriefingRotation.next(after: displayedID, liveIDs: live, now: Date()))
        return .result()
    }
}
