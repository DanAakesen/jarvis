import AppIntents
import JarvisCore

/// The pages a Control Centre control opens.
enum JarvisControlPage: String, AppEnum {
    case voice
    case dictate

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Jarvis page"
    static let caseDisplayRepresentations: [JarvisControlPage: DisplayRepresentation] = [
        .voice: "Voice",
        .dictate: "Dictate",
    ]

    var topic: JarvisWidgetTopic {
        switch self {
        case .voice: .voice
        case .dictate: .dictate
        }
    }
}

/// Opens the app at a page from a Control Centre control (build 188). `OpenURLIntent` opens only universal links, so
/// a control holding it with the app's `jarvis-widget://` link did nothing. Apple's way for a control to open its app
/// is an `OpenIntent` that belongs to both the app and the widget extension (it is in both targets); the system brings
/// the app forward and runs `perform()` there, which hands the same link to the gate through `JarvisWidgetLinkInbox`,
/// so Face ID and the link routing stay as they are.
struct OpenJarvisPageIntent: OpenIntent {
    static let title: LocalizedStringResource = "Open Jarvis"
    static let isDiscoverable = false

    @Parameter(title: "Page")
    var target: JarvisControlPage

    init() {}

    init(_ target: JarvisControlPage) {
        self.target = target
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        JarvisWidgetLinkInbox.shared.deliver(JarvisWidgetLink.url(for: target.topic))
        return .result()
    }
}
