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

/// Which sources last answered as connected, and the owner's given name, kept on this iPhone so the next opening
/// knows them without asking. Only reads the app already makes write here; sign-out clears it.
public struct JarvisOpeningMemory {
    public static let sourcesKey = "jarvis.opening.sources"
    public static let nameKey = "jarvis.opening.ownerName"

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    private var stored: Set<String> { Set(defaults.stringArray(forKey: Self.sourcesKey) ?? []) }

    /// Connected sources in the design's order.
    public var sources: [JarvisOpeningSource] {
        let stored = stored
        return JarvisOpeningSource.allCases.filter { stored.contains($0.rawValue) }
    }

    public func record(_ source: JarvisOpeningSource, connected: Bool) {
        var stored = stored
        let changed = connected ? stored.insert(source.rawValue).inserted : stored.remove(source.rawValue) != nil
        if changed { defaults.set(stored.sorted(), forKey: Self.sourcesKey) }
    }

    public var ownerName: String? {
        get { defaults.string(forKey: Self.nameKey) }
        nonmutating set { defaults.set(newValue, forKey: Self.nameKey) }
    }

    public func clear() {
        defaults.removeObject(forKey: Self.sourcesKey)
        defaults.removeObject(forKey: Self.nameKey)
    }
}
