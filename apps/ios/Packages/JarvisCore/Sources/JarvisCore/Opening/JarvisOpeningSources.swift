import Foundation

/// A source the opening may show flying into the orb.
public enum JarvisOpeningSource: String, CaseIterable, Sendable {
    case calendar, mail, tasks, vault, memory, health, chats, location, drive, github

    public var titleKey: JarvisNotesLocalizationKey {
        switch self {
        case .calendar: .openingSourceCalendar
        case .mail: .openingSourceMail
        case .tasks: .openingSourceTasks
        case .vault: .openingSourceVault
        case .memory: .openingSourceMemory
        case .health: .openingSourceHealth
        case .chats: .openingSourceChats
        case .location: .openingSourceLocation
        case .drive: .openingSourceDrive
        case .github: .openingSourceGitHub
        }
    }
}

/// Which sources last answered as connected, and the owner's given name, kept on this iPhone for the signed-in account
/// so the next opening knows them without asking. Only reads the app already makes write here. A sign-in or sign-out
/// starts a new account scope, and a read started under an earlier one records nothing.
public struct JarvisOpeningMemory {
    public static let accountKey = "jarvis.opening.account"
    public static let sourcesKey = "jarvis.opening.sources"
    public static let nameKey = "jarvis.opening.ownerName"

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    /// The current sign-in's scope, made on first use so a session signed in before this existed has one. Anything kept
    /// without a scope could be anyone's, so making one drops it. A read keeps the value it started with and records
    /// under it.
    public var account: String {
        defaults.string(forKey: Self.accountKey) ?? startAccount()
    }

    /// A sign-in or sign-out: nothing from before survives.
    @discardableResult
    public func startAccount() -> String {
        let account = UUID().uuidString
        defaults.set(account, forKey: Self.accountKey)
        defaults.removeObject(forKey: Self.sourcesKey)
        defaults.removeObject(forKey: Self.nameKey)
        return account
    }

    private var stored: Set<String> {
        _ = account
        return Set(defaults.stringArray(forKey: Self.sourcesKey) ?? [])
    }

    /// Connected sources in the design's order.
    public var sources: [JarvisOpeningSource] {
        let stored = stored
        return JarvisOpeningSource.allCases.filter { stored.contains($0.rawValue) }
    }

    /// False, and nothing changes, when the account has changed since `account` was taken.
    @discardableResult
    public func record(_ source: JarvisOpeningSource, connected: Bool, account: String) -> Bool {
        guard account == self.account else { return false }
        var stored = stored
        let changed = connected ? stored.insert(source.rawValue).inserted : stored.remove(source.rawValue) != nil
        if changed { defaults.set(stored.sorted(), forKey: Self.sourcesKey) }
        return true
    }

    public var ownerName: String? {
        _ = account
        return defaults.string(forKey: Self.nameKey)
    }

    @discardableResult
    public func setOwnerName(_ name: String, account: String) -> Bool {
        guard account == self.account else { return false }
        defaults.set(name, forKey: Self.nameKey)
        return true
    }
}

@MainActor
public extension JarvisMailStore {
    /// Connected only after a successful status read: a saved Inbox alone proves nothing. Nil when unknown.
    var openingConnection: Bool? {
        switch phase {
        case .reconnect, .notConnected: false
        case .ready: isConnected ? true : nil
        case .idle, .loading, .failed: nil
        }
    }
}

public extension FactoryDeliveryHomeState {
    /// GitHub is shown only for a current delivery report with work in it: never a failed, older or cached one.
    func provesGitHub(at now: Date) -> Bool {
        guard let data, !couldNotLoad, !isUpdating, !isStale(at: now) else { return false }
        return !data.isEmpty
    }
}
