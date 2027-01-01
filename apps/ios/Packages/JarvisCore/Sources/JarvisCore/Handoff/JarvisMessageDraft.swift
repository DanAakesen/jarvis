import Foundation

/// A private, transient handoff. No address book, recipient or draft text is part of the receipt.
public struct JarvisMessageDraft: Identifiable, Equatable, Sendable {
    public struct Call: Equatable, Sendable {
        public let sessionID: String
        public let grantID: String
        public let start: Int

        public init(sessionID: String, grantID: String, start: Int) {
            self.sessionID = sessionID
            self.grantID = grantID
            self.start = start
        }
    }

    public enum Outcome: String, Codable, Sendable, CaseIterable {
        case cancelled, submitted, failed, unavailable, unknown

        public var notice: String {
            switch self {
            case .cancelled: "Messages draft cancelled."
            case .submitted: "Accepted by Messages. Delivery unconfirmed."
            case .failed: "Messages reported a send failure."
            case .unavailable: "Messages unavailable. Nothing sent."
            case .unknown: "Messages outcome unconfirmed."
            }
        }
    }

    public struct Receipt: Encodable, Equatable, Sendable {
        public let commandId: String
        public let messageId: String
        public let outcome: Outcome
    }

    public let id: String
    public let messageID: String
    public let sessionID: String
    private let expectedGrant: String?
    public private(set) var recipient: String
    public private(set) var body: String
    public private(set) var choice: Choice?
    public private(set) var revision = UUID().uuidString
    public private(set) var searchID = UUID()
    public private(set) var composing = false
    public private(set) var picking = false
    /// Dan's own number as he last saved it on this device; nil until he chooses to remember one.
    public private(set) var ownNumber: String?
    public fileprivate(set) var origin: WorkspaceConnectionOrigin
    public let call: Call?

    public init?(command: WorkspaceCommand, origin: WorkspaceConnectionOrigin, call: Call?, ownNumber: String? = nil) {
        let fields = command.fields
        guard command.operation == "message-draft", UUID(uuidString: command.commandId) != nil,
              origin.sessionId != nil, fields["target"] == .string("phone"),
              case .string(let message)? = fields["messageId"], Self.validID(message),
              case .string(let session)? = fields["sessionId"], Self.validID(session),
              case .string(let name)? = fields["recipient"], name.utf16.count <= 256,
              name.rangeOfCharacter(from: .controlCharacters) == nil,
              !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              case .string(let text)? = fields["body"], text.utf16.count <= 20_000,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        if let grant = fields["grantId"] {
            guard fields.count == 6, let call, session == call.sessionID, !call.grantID.isEmpty,
                  grant == .string(call.grantID) else { return nil }
        } else if fields.count != 5 || (call != nil && call?.sessionID != session) { return nil }
        id = command.commandId
        sessionID = session
        expectedGrant = fields["grantId"] == nil ? nil : call?.grantID
        messageID = message
        recipient = name.trimmingCharacters(in: .whitespaces)
        body = text
        self.origin = origin
        self.call = call
        self.ownNumber = ownNumber.flatMap(Self.phoneNumber)
        choice = Self.directChoice(recipient, ownNumber: self.ownNumber)
    }

    public var isToSelf: Bool { Self.isSelf(recipient) }

    /// Only the whole recipient counts, so a name that merely contains "mig" or "me" stays an ordinary contact.
    public static func isSelf(_ recipient: String) -> Bool {
        selfRecipients.contains(recipient.lowercased()
            .split(whereSeparator: { $0.isWhitespace || $0.isPunctuation }).joined(separator: " "))
    }

    private static let selfRecipients: Set<String> = [
        "mig", "mig selv", "til mig", "til mig selv", "mit nummer", "mit eget nummer", "mit telefonnummer",
        "mit eget telefonnummer", "mit mobilnummer", "mit eget mobilnummer", "min telefon", "min egen telefon",
        "min mobil", "min egen mobil", "me", "myself", "my self", "to me", "to myself", "my number", "my own number",
        "my phone", "my own phone", "my phone number", "my own phone number", "my mobile", "my own mobile",
        "my mobile number", "my own mobile number",
    ]

    private static let ownNumberLabel = "My number"

    private static func directChoice(_ recipient: String, ownNumber: String?) -> Choice? {
        guard isSelf(recipient) else { return Choice(name: recipient, label: "", number: recipient) }
        return ownNumber.flatMap { Choice(name: recipient, label: ownNumberLabel, number: $0) }
    }

    public enum Change: Equatable, Sendable {
        case revise(recipient: String?, body: String?)
        case choose(Choice)
        /// A number Dan typed or picked for a draft to himself. The draft stays addressed to himself.
        case ownNumber(String)
        case pick(Bool)
        case approve
        case cancel
    }

    public func change(for command: WorkspaceCommand) -> Change? {
        let fields = command.fields
        guard !composing, !picking, command.operation == "message-draft", UUID(uuidString: command.commandId) != nil,
              fields["target"] == .string("phone"), fields["revision"] == .string(revision),
              fields["sessionId"] == .string(sessionID),
              case .string(let message)? = fields["messageId"], Self.validID(message), message != messageID,
              case .string(let action)? = fields["action"] else { return nil }
        // A Chat draft can already belong to the call when its first spoken correction arrives.
        if let grant = fields["grantId"] {
            guard let call, !call.grantID.isEmpty, grant == .string(call.grantID) else { return nil }
        } else if expectedGrant != nil { return nil }
        let count = fields["grantId"] == nil ? 5 : 6
        switch action {
        case "approve" where fields.count == count && canCompose: return .approve
        case "cancel" where fields.count == count: return .cancel
        case "revise":
            var name: String?
            var text: String?
            if case .string(let value)? = fields["recipient"] { name = value.trimmingCharacters(in: .whitespaces) }
            if case .string(let value)? = fields["body"] { text = value }
            guard fields.count == count + [name, text].compactMap({ $0 }).count,
                  name != nil || text != nil,
                  name.map({ !$0.isEmpty && $0.utf16.count <= 256 && $0.rangeOfCharacter(from: .controlCharacters) == nil }) ?? true,
                  text.map({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf16.count <= 20_000 }) ?? true
            else { return nil }
            return .revise(recipient: name, body: text)
        default: return nil
        }
    }

    public var canCompose: Bool {
        choice != nil && !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !composing && !picking
    }

    /// Once the user is in Apple's editor, ending the call alone needn't discard their edits.
    public func matchesCall(_ current: Call?, editorVisible: Bool) -> Bool {
        call == current || (composing && editorVisible && call != nil && current == nil)
    }

    fileprivate mutating func apply(_ change: Change) -> Bool {
        guard !composing else { return false }
        switch change {
        case .revise(let name, let text):
            if let name, name != recipient {
                // Another way of saying "me" keeps the number already chosen for it.
                if isToSelf, Self.isSelf(name), let current = choice {
                    choice = Choice(name: name, label: current.label, number: current.number)
                } else {
                    choice = Self.directChoice(name, ownNumber: ownNumber)
                }
                recipient = name
                searchID = UUID()
            }
            if let text { body = text }
        case .choose(let selection):
            picking = false
            choice = selection
            recipient = selection.name
            searchID = UUID()
        case .ownNumber(let number):
            guard isToSelf else { return false }
            picking = false
            choice = Choice(name: recipient, label: Self.ownNumberLabel, number: number)
        case .pick(let isPicking):
            picking = isPicking
        case .approve:
            guard canCompose else { return false }
            composing = true
        case .cancel: return false
        }
        revision = UUID().uuidString
        return true
    }

    fileprivate mutating func ownNumberChanged(to number: String?) {
        guard !composing else { return }
        // Forgetting the saved number also takes it off this preview.
        if number == nil, isToSelf, choice?.number == ownNumber, choice != nil {
            choice = nil
            revision = UUID().uuidString
        }
        ownNumber = number
    }

    private static func validID(_ value: String) -> Bool {
        guard let id = Int64(value), id > 0 else { return false }
        return String(id) == value
    }

    /// Keep a single number, including an international prefix. Never turn a list or an extension into a recipient.
    public static func phoneNumber(_ value: String) -> String? {
        let trimmed = value.trimmingCharacters(in: .whitespaces)
        guard trimmed.range(of: #"^\+?[0-9(][0-9 ().\-\u00a0\u202f]*$"#, options: .regularExpression) != nil else { return nil }
        let digits = trimmed.filter(\.isNumber)
        guard (3...15).contains(digits.count) else { return nil }
        return (trimmed.hasPrefix("+") ? "+" : "") + digits
    }

    public struct Choice: Equatable, Hashable, Sendable {
        public let name: String
        public let label: String
        public let number: String

        public init?(name: String, label: String, number: String) {
            guard let phone = JarvisMessageDraft.phoneNumber(number) else { return nil }
            self.name = name
            self.label = label
            self.number = phone
        }
    }

    /// Resolve only a single contact with a single usable number. A second contact without a number,
    /// or an unsupported extension on another number, must not silently break a tie.
    public struct Matches: Sendable {
        public let choices: [Choice]
        public let unique: Choice?

        public init(choices: [Choice] = [], contactCount: Int = 0, numberCount: Int = 0) {
            var seen = Set<Choice>()
            self.choices = choices.filter { seen.insert($0).inserted }
            unique = contactCount == 1 && numberCount == 1 && choices.count == 1 ? choices.first : nil
        }
    }

    /// Suggestions from Contacts may be prefix matches. Only an exact name and one phone number can skip selection.
    public static func matches(_ name: String, aliases: [String]) -> Bool {
        func normalized(_ value: String) -> String {
            value.split(whereSeparator: \.isWhitespace).joined(separator: " ").lowercased()
        }
        let key = normalized(name)
        return !key.isEmpty && aliases.contains { normalized($0) == key }
    }
}

/// The workspace command is acknowledged within its original deadline. Apple's editor then has its own lifetime.
/// Issuing another request, losing the stream before presentation or a late delegate cannot take over an earlier action.
public struct JarvisMessageHandoff: Equatable, Sendable {
    public private(set) var preparing: JarvisMessageDraft?
    public private(set) var presented: JarvisMessageDraft?

    public init() {}

    public mutating func reserve(_ draft: JarvisMessageDraft) -> Bool {
        guard preparing == nil, presented == nil else { return false }
        preparing = draft
        return true
    }

    public mutating func abandon(_ id: String) {
        if preparing?.id == id { preparing = nil }
    }

    /// A replacement stream of the same sign-in takes over the open preview, which stays pending.
    public mutating func rebind(_ origin: WorkspaceConnectionOrigin) {
        guard presented?.origin.sessionGeneration == origin.sessionGeneration else { return }
        presented?.origin = origin
    }

    /// After Dan remembered or removed his number on this device.
    public mutating func ownNumberChanged(to number: String?, draft id: String) {
        guard presented?.id == id else { return }
        presented?.ownNumberChanged(to: number)
    }

    /// Also used for local edits. Even changing a number back to its previous value creates a new revision.
    @discardableResult
    public mutating func apply(_ change: JarvisMessageDraft.Change, to revision: String) -> Bool {
        guard presented?.revision == revision else { return false }
        return presented?.apply(change) ?? false
    }

    public enum AppliedAction: Equatable, Sendable {
        case changed
        case cancelled(JarvisMessageDraft.Receipt)
    }

    /// Commit the visible revision before acknowledging. A lost acknowledgement must never replay the change.
    public mutating func applyFollowUp(
        _ command: WorkspaceCommand, current: WorkspaceConnectionOrigin,
        call: JarvisMessageDraft.Call?, visibleRevision: String?
    ) -> AppliedAction? {
        guard let draft = presented, draft.origin == current, draft.call == call,
              draft.revision == visibleRevision, let change = draft.change(for: command) else { return nil }
        if change == .cancel {
            return finish(draft.id, outcome: .cancelled, session: current.sessionGeneration, call: call)
                .map(AppliedAction.cancelled)
        }
        return apply(change, to: draft.revision) ? .changed : nil
    }

    public mutating func accepted(_ id: String, current: WorkspaceConnectionOrigin, call: JarvisMessageDraft.Call?,
                                  available: Bool) -> JarvisMessageDraft.Receipt? {
        guard let draft = preparing, draft.id == id else { return nil }
        preparing = nil
        guard draft.origin.sessionGeneration == current.sessionGeneration else { return nil }
        guard draft.origin == current, draft.call == call, available else {
            return .init(commandId: id, messageId: draft.messageID, outcome: .unavailable)
        }
        presented = draft
        return nil
    }

    public mutating func finish(_ id: String, outcome: JarvisMessageDraft.Outcome, session: Int,
                                call: JarvisMessageDraft.Call?) -> JarvisMessageDraft.Receipt? {
        guard let draft = presented, draft.id == id else { return nil }
        presented = nil
        guard draft.origin.sessionGeneration == session else { return nil }
        let sameReview = draft.matchesCall(call, editorVisible: draft.composing)
        return .init(commandId: id, messageId: draft.messageID, outcome: sameReview ? outcome : .unknown)
    }
}
