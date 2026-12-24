import Foundation

/// The coarse session types of the Home workouts donut. The server derives one from a workout's muscle groups, and an
/// Apple Health workout maps onto one of them too.
public enum JarvisGymSessionType: String, CaseIterable, Identifiable, Sendable {
    case chest, back, arms, legs, cardio
    /// Apple Health strength workouts carry no muscle group, so they get their own type.
    case strength
    /// Any other Apple Health workout (yoga, tennis, ...).
    case other

    public var id: String { rawValue }

    var titleKey: JarvisTodayLocalizationKey {
        switch self {
        case .chest: .sessionChest
        case .back: .sessionBack
        case .arms: .sessionArms
        case .legs: .sessionLegs
        case .cardio: .sessionCardio
        case .strength: .sessionStrength
        case .other: .sessionOther
        }
    }

    var shortKey: JarvisTodayLocalizationKey {
        switch self {
        case .chest: .shortChest
        case .back: .shortBack
        case .arms: .shortArms
        case .legs: .shortLegs
        case .cardio: .shortCardio
        case .strength: .shortStrength
        case .other: .shortOther
        }
    }

    public func title(language: JarvisAppLanguage) -> String {
        JarvisTodayLocalization.string(titleKey, language: language)
    }

    public func shortTitle(language: JarvisAppLanguage) -> String {
        JarvisTodayLocalization.string(shortKey, language: language)
    }

    /// The type of a saved workout. The muscle groups decide: any group other than Cardio makes it a gym workout (the
    /// server's own type is kept when it names one, else it is plain strength), and Cardio alone is cardio. Only a
    /// legacy workout with no groups falls back on the server's coarse type.
    public static func derived(muscleGroups: [JarvisMuscleGroup], sessionType: JarvisWorkoutSessionType) -> Self {
        let specific: Self? = switch sessionType {
        case .chestTricepsCore: .chest
        case .backBicepsCore: .back
        case .armsShoulders: .arms
        case .legsCore: .legs
        case .cardio, .other: nil
        }
        if muscleGroups.isEmpty { return specific ?? (sessionType == .cardio ? .cardio : .other) }
        if muscleGroups.allSatisfy({ $0 == .cardio }) { return .cardio }
        return specific ?? .strength
    }
}

/// One workout on Home: a saved training workout, or an Apple Health workout.
public struct JarvisGymLogEntry: Equatable, Sendable {
    public let performedAt: Date
    public let session: JarvisGymSessionType
    /// The muscle groups trained; empty for an Apple Health workout and for a legacy log.
    public let muscleGroups: [JarvisMuscleGroup]
    /// Workout length in minutes and active energy in kilocalories; zero when the source does not know them.
    public let durationMinutes: Double
    public let activeKilocalories: Double
    public let manualWorkoutID: String?
    /// The minutes saved on the training workout itself; nil when it has none or the entry is not a saved workout.
    /// `durationMinutes` may come from an Apple Health workout merged into it.
    public let manualDurationMinutes: Int?
    public let healthKitID: String?
    public let healthActivity: String?
    public let healthActivityIdentifier: String?
    public let title: String?
    /// The distance Apple Health recorded; nil when unknown.
    public let distance: Double?
    public let distanceUnit: String?

    public var workoutType: String {
        if let healthActivity { return healthActivity }
        switch workoutKind {
        case .gym: return "gym"
        case .run: return "running"
        case .other: return "other"
        }
    }

    /// The Apple Health workout the owner linked to a saved workout; nil when unlinked, including when the two were
    /// only matched by time.
    public let linkedWorkoutID: String?

    public var workoutKind: JarvisHealthLogic.WorkoutKind {
        // A linked log's own category wins; the Watch decides only when the log names none.
        if linkedWorkoutID != nil, healthActivity != nil {
            let logged = JarvisHealthLogic.workoutKind(
                type: nil, session: session.rawValue, muscleGroups: muscleGroups, title: title, isManual: true
            )
            if logged.isCountedWorkout { return logged }
        }
        return JarvisHealthLogic.workoutKind(
            type: healthActivity,
            activityIdentifier: healthActivityIdentifier,
            session: session.rawValue,
            muscleGroups: muscleGroups,
            title: title,
            isManual: manualWorkoutID != nil
        )
    }

    /// Only gym (strength / manual gym splits) and running sessions count as workouts.
    public var isCountedWorkout: Bool { workoutKind.isCountedWorkout }

    public init(
        performedAt: Date,
        session: JarvisGymSessionType,
        muscleGroups: [JarvisMuscleGroup] = [],
        durationMinutes: Double = 0,
        activeKilocalories: Double = 0,
        manualWorkoutID: String? = nil,
        manualDurationMinutes: Int? = nil,
        healthKitID: String? = nil,
        healthActivity: String? = nil,
        healthActivityIdentifier: String? = nil,
        title: String? = nil,
        distance: Double? = nil,
        distanceUnit: String? = nil,
        linkedWorkoutID: String? = nil
    ) {
        self.linkedWorkoutID = linkedWorkoutID
        self.distance = distance
        self.distanceUnit = distanceUnit
        self.performedAt = performedAt
        self.session = session
        self.muscleGroups = muscleGroups
        self.durationMinutes = durationMinutes
        self.activeKilocalories = activeKilocalories
        self.manualWorkoutID = manualWorkoutID
        self.manualDurationMinutes = manualDurationMinutes
        self.healthKitID = healthKitID
        self.healthActivity = healthActivity
        self.healthActivityIdentifier = healthActivityIdentifier
        self.title = title
    }
}

public enum JarvisGymLogError: Error, Equatable, Sendable {
    /// No backend path is wired for this store; nothing was read.
    case unavailable
}

/// Where Home reads its workouts from.
public protocol JarvisGymLogStore: Sendable {
    /// Workouts performed on or after `since`.
    func entries(since: Date) async throws -> [JarvisGymLogEntry]
}

/// Placeholder for builds with no connection. It never reads and never pretends to.
public struct JarvisUnavailableGymLogStore: JarvisGymLogStore {
    public init() {}
    public func entries(since: Date) async throws -> [JarvisGymLogEntry] { throw JarvisGymLogError.unavailable }
}

/// Reads workouts from several sources. One source failing does not hide the others; an error is thrown only when
/// every source fails. The owner's link comes first: a linked log and its Apple Health workout count once, take no
/// other match, and the log takes the Watch's duration. Remaining sessions of the same kind within two hours still
/// count once, retaining the primary log and filling missing metrics and identities from the other source. Nothing
/// matched here is stored.
public struct JarvisCombinedGymLogStore: JarvisGymLogStore {
    /// A link may join a log and an Apple Health workout on adjacent days, so training sources are read this much
    /// further back than asked and the joined session is then kept or dropped by the log's time.
    public static let linkReach: TimeInterval = 48 * 3_600

    private let primary: any JarvisGymLogStore
    private let others: [any JarvisGymLogStore]
    private let reach: TimeInterval

    public init(primary: any JarvisGymLogStore, others: [any JarvisGymLogStore]) {
        self.init(primary: primary, others: others, reach: 0)
    }

    private init(primary: any JarvisGymLogStore, others: [any JarvisGymLogStore], reach: TimeInterval) {
        self.primary = primary
        self.others = others
        self.reach = reach
    }

    /// How the iPhone and the Watch read training, so one session counts once on both: the Jarvis logs, then this
    /// device's Apple Health, then the uploaded Apple Health rows.
    public static func training(
        saved: any JarvisGymLogStore, device: any JarvisGymLogStore, synced: any JarvisGymLogStore
    ) -> Self {
        Self(primary: Self(primary: saved, others: [device]), others: [synced], reach: linkReach)
    }

    /// Time-based merging requires both entries to belong to the same counted category (`.gym` or `.run`), so generic
    /// cardio or non-counted activities (walks, yoga, HIIT, bare treadmill) never merge with a run or gym session.
    static func sameWorkout(_ saved: JarvisGymLogEntry, _ health: JarvisGymLogEntry) -> Bool {
        let savedKind = saved.workoutKind
        guard savedKind.isCountedWorkout else { return false }
        return savedKind == health.workoutKind
    }

    public func entries(since: Date) async throws -> [JarvisGymLogEntry] {
        let from = since.addingTimeInterval(-reach)
        var firstError: Error?
        var primaryEntries: [JarvisGymLogEntry] = []
        var succeeded = false
        do {
            primaryEntries = try await primary.entries(since: from)
            succeeded = true
        } catch {
            firstError = error
        }
        var merged = primaryEntries
        for store in others {
            do {
                let extra = try await store.entries(since: from)
                succeeded = true
                var matched = Set<Int>()
                for candidate in extra {
                    // One source row can enrich only one primary row. Exact HealthKit identity, which a link gives a
                    // log, wins first; otherwise pick the nearest counted workout of the same kind within two hours.
                    let index: Int?
                    if let candidateID = candidate.healthKitID,
                       let exact = primaryEntries.indices.first(where: {
                           !matched.contains($0)
                               && primaryEntries[$0].healthKitID?.lowercased() == candidateID.lowercased()
                       }) {
                        index = exact
                    } else {
                        index = primaryEntries.indices.filter {
                            guard !matched.contains($0) else { return false }
                            if primaryEntries[$0].healthKitID != nil, candidate.healthKitID != nil {
                                return false
                            }
                            return Self.sameWorkout(primaryEntries[$0], candidate)
                                && abs(primaryEntries[$0].performedAt.timeIntervalSince(candidate.performedAt)) < 7200
                        }.min {
                            abs(primaryEntries[$0].performedAt.timeIntervalSince(candidate.performedAt))
                                < abs(primaryEntries[$1].performedAt.timeIntervalSince(candidate.performedAt))
                        }
                    }
                    guard let index else {
                        merged.append(candidate)
                        continue
                    }
                    matched.insert(index)
                    let existing = merged[index]
                    let measured = existing.linkedWorkoutID != nil && candidate.manualWorkoutID == nil
                        && candidate.durationMinutes > 0
                    merged[index] = JarvisGymLogEntry(
                        performedAt: existing.performedAt,
                        session: existing.session == .other ? candidate.session : existing.session,
                        muscleGroups: existing.muscleGroups.isEmpty ? candidate.muscleGroups : existing.muscleGroups,
                        durationMinutes: measured || existing.durationMinutes <= 0
                            ? candidate.durationMinutes : existing.durationMinutes,
                        activeKilocalories: existing.activeKilocalories > 0
                            ? existing.activeKilocalories : candidate.activeKilocalories,
                        manualWorkoutID: existing.manualWorkoutID ?? candidate.manualWorkoutID,
                        manualDurationMinutes: existing.manualDurationMinutes ?? candidate.manualDurationMinutes,
                        healthKitID: existing.healthKitID ?? candidate.healthKitID,
                        healthActivity: existing.healthActivity ?? candidate.healthActivity,
                        healthActivityIdentifier: existing.healthActivityIdentifier ?? candidate.healthActivityIdentifier,
                        title: existing.title ?? candidate.title,
                        distance: existing.distance ?? candidate.distance,
                        distanceUnit: existing.distance != nil ? existing.distanceUnit : candidate.distanceUnit,
                        linkedWorkoutID: existing.linkedWorkoutID ?? candidate.linkedWorkoutID
                    )
                }
            } catch {
                firstError = firstError ?? error
            }
        }
        if !succeeded, let firstError { throw firstError }
        let kept = reach > 0 ? merged.filter { $0.performedAt >= since } : merged
        return kept.sorted { $0.performedAt > $1.performedAt }
    }
}
