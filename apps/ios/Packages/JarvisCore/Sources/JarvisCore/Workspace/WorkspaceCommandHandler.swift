import Foundation

public enum WorkspaceCommandIntent: Equatable, Sendable {
    case navigate(page: String, taskId: String?)
    case present(viewId: String, view: GeneratedView)
    case focus(viewId: String)
    case dismiss(viewId: String)
    case voiceWindow(VoiceWindowAction)
    /// Hides what is on screen; `forget` also drops the views so they cannot be shown again.
    case dismissAll(forget: Bool)
    case restoreLast
}

public enum WorkspaceCommandInterpretation: Equatable, Sendable {
    case supported(WorkspaceCommandIntent)
    case refused(reason: String)
    case error(reason: String)
}

public enum WorkspaceCommandInterpreter {
    private static let navigationPages: Set<String> = [
        "home", "factory", "settings", "usage", "notes", "knowledge",
        "workspaces", "folio", "status", "daily", "health",
    ]

    public static func interpret(
        _ command: WorkspaceCommand,
        trustedBlobHost: String? = nil,
        language: JarvisAppLanguage = .en
    ) -> WorkspaceCommandInterpretation {
        switch command.operation {
        case "voice-window":
            guard case .string(let value)? = command.fields["action"], let action = VoiceWindowAction(rawValue: value) else {
                return .refused(reason: JarvisWorkspaceLocalization.string(.operationUnsupported, language: language))
            }
            return .supported(.voiceWindow(action))
        case "navigate":
            guard case .string(let page)? = command.fields["page"], navigationPages.contains(page) else {
                return .refused(reason: JarvisWorkspaceLocalization.string(.unsupportedDestination, language: language))
            }
            var taskId: String?
            if page == "factory", case .string(let value)? = command.fields["taskId"],
               value.range(of: #"^[1-9][0-9]{0,18}$"#, options: .regularExpression) != nil {
                taskId = value
            }
            return .supported(.navigate(page: page, taskId: taskId))
        case "create", "update":
            guard case .string(let viewId)? = command.fields["viewId"], validViewID(viewId),
                  let value = command.fields["view"] else {
                return .refused(reason: JarvisWorkspaceLocalization.string(.incompleteView, language: language))
            }
            let decoder = JSONDecoder()
            if let trustedBlobHost {
                decoder.userInfo[GeneratedViewDecodingContext.trustedBlobHostKey] = trustedBlobHost
            }
            do {
                let view = try decoder.decode(GeneratedView.self, from: JSONEncoder().encode(value))
                // Dan: plain prose never opens a window, in Voice or Chat. The refusal tells Jarvis to say it or give it
                // as an ordinary answer instead, so nothing is lost and nothing is shown twice.
                if view.isPlainProse {
                    return .refused(reason: JarvisWorkspaceLocalization.string(.plainProse, language: language))
                }
                // A renderer or version this build cannot draw would only show an "unsupported" placeholder while the
                // server believes the visual was displayed, so nothing would be shown or said. Refusing lets the
                // server fall back to the Chat archive and lets Jarvis answer instead.
                switch view {
                case .unknown, .unsupportedVersion:
                    return .refused(reason: JarvisWorkspaceLocalization.string(.unsupportedViewKind, language: language))
                default:
                    break
                }
                return .supported(.present(viewId: viewId, view: view))
            } catch {
                return .error(reason: JarvisWorkspaceLocalization.string(.validationFailed, language: language))
            }
        // A phone shows one view at a time, so naming a view, placing, moving or resizing it all bring it forward.
        case "show", "focus", "restore", "place", "move", "resize":
            guard case .string(let viewId)? = command.fields["viewId"], validViewID(viewId) else {
                return .refused(reason: JarvisWorkspaceLocalization.string(.viewUnavailable, language: language))
            }
            return .supported(.focus(viewId: viewId))
        case "arrange":
            guard case .array(let items)? = command.fields["viewIds"],
                  let viewId = items.compactMap({ item -> String? in
                      if case .string(let value) = item, validViewID(value) { return value }
                      return nil
                  }).first else {
                return .refused(reason: JarvisWorkspaceLocalization.string(.viewUnavailable, language: language))
            }
            return .supported(.focus(viewId: viewId))
        case "minimise-all":
            return .supported(.dismissAll(forget: false))
        case "close-all":
            return .supported(.dismissAll(forget: true))
        case "restore-all":
            return .supported(.restoreLast)
        case "close", "minimise":
            guard case .string(let viewId)? = command.fields["viewId"], validViewID(viewId) else {
                return .refused(reason: JarvisWorkspaceLocalization.string(.viewUnavailable, language: language))
            }
            return .supported(.dismiss(viewId: viewId))
        default:
            return .refused(reason: JarvisWorkspaceLocalization.string(.operationUnsupported, language: language))
        }
    }

    private static func validViewID(_ value: String) -> Bool {
        value.range(of: #"^[A-Za-z0-9_-]{1,128}$"#, options: .regularExpression) != nil
    }
}

public enum WorkspaceCommandResult: Equatable, Sendable {
    case applied
    case refused(reason: String)
    case error(reason: String)
}

public struct WorkspaceCommandProcessor: Sendable {
    public init() {}

    public func acknowledge(
        command: WorkspaceCommand,
        expiresAtMilliseconds: Int64,
        trustedBlobHost: String?,
        sessionId: String? = nil,
        using client: JarvisWorkspaceClient,
        apply: @escaping @Sendable (WorkspaceCommand, String?) async -> WorkspaceCommandResult
    ) async throws {
        let result = await apply(command, trustedBlobHost)
        switch result {
        case .applied:
            try await client.acknowledge(
                commandId: command.commandId,
                expiresAtMilliseconds: expiresAtMilliseconds,
                applied: true,
                sessionId: sessionId
            )
        case .refused(let reason):
            try await client.acknowledge(
                commandId: command.commandId,
                expiresAtMilliseconds: expiresAtMilliseconds,
                applied: false,
                outcome: .refused,
                reason: reason,
                sessionId: sessionId
            )
        case .error(let reason):
            try await client.acknowledge(
                commandId: command.commandId,
                expiresAtMilliseconds: expiresAtMilliseconds,
                applied: false,
                outcome: .error,
                reason: reason,
                sessionId: sessionId
            )
        }
    }
}
