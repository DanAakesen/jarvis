import Foundation
import JarvisCore

/// Illustrative data for the widget gallery and the Xcode previews. Never read from, or written to, the App Group.
enum JarvisWidgetSamples {
    static let now = Date()
    private static var calendar: Calendar { .current }

    static var gym: JarvisGymWidgetData {
        JarvisGymWidgetData(
            generatedAt: now,
            lastDay: calendar.startOfDay(for: now),
            stepGoal: 8_000,
            dailySteps: [5_200, 9_100, 7_400, 3_800, 8_600, 10_200, 6_400],
            liftsDone: 3, liftsTarget: 4, runsDone: 1, runsTarget: 2,
            trainedDays: [true, false, true, false, true, false, true],
            kilometers: 5.2, calories: 1_240,
            weeks: [
                .init(weekNumber: 40, lifts: 3, runs: 1), .init(weekNumber: 41, lifts: 4, runs: 2),
                .init(weekNumber: 42, lifts: 2, runs: 1), .init(weekNumber: 43, lifts: 4, runs: 2),
                .init(weekNumber: 44, lifts: 3, runs: 0), .init(weekNumber: 45, lifts: 4, runs: 1),
                .init(weekNumber: 46, lifts: 3, runs: 1),
            ]
        )
    }

    static func factory(language: JarvisAppLanguage = .en) -> JarvisFactoryWidgetData {
        return JarvisFactoryWidgetData(
            generatedAt: now,
            lastDay: calendar.startOfDay(for: now),
            running: 2, awaiting: 1, review: 1, failed: 1,
            doneLast7Days: [2, 4, 1, 3, 5, 2, 3],
            tasks: [
                .init(id: "c1", title: "Merge release PR",
                      detail: "Expires at 17:47", status: .awaiting, action: .approve),
                .init(id: "t1", title: "Home screen widgets",
                      detail: "Copilot · Writing tests", status: .running, action: .pause),
                .init(id: "t2", title: "Fix sync bug",
                      detail: "Failed · Session ended unexpectedly",
                      status: .failed, action: .retry),
                .init(id: "t3", title: "Update dependencies",
                      detail: "PR 134 · checks running", status: .review),
                .init(id: "t4", title: "Tidy logs",
                      detail: "Codex · Reading code", status: .running, action: .pause),
            ]
        )
    }

    static func notes(language: JarvisAppLanguage = .en) -> JarvisNotesWidgetData {
        let today = calendar.startOfDay(for: now)
        return JarvisNotesWidgetData(
            generatedAt: now,
            tasksToday: 3,
            tasks: [
                .init(id: "k1", title: "Call the dentist", time: "14:00", dueDate: today),
                .init(id: "k2", title: "Send invoice", dueDate: today),
                .init(id: "k3", title: "Plan the week", time: "17:30", dueDate: today),
            ],
            notes: [
                .init(id: "n1", title: "Widget ideas", editedAt: now.addingTimeInterval(-1_800)),
                .init(id: "n2", title: "Meeting notes", editedAt: now.addingTimeInterval(-90_000)),
                .init(id: "n3", title: "Shopping", editedAt: now.addingTimeInterval(-200_000)),
            ],
            futureTasks: [
                .init(id: "k4", title: "Pick up parcel", time: "10:00", dueDate: calendar.date(byAdding: .day, value: 2, to: today)),
                .init(id: "k5", title: "Book the car service", dueDate: calendar.date(byAdding: .day, value: 4, to: today)),
            ]
        )
    }

    static var home: JarvisHomeWidgetData {
        JarvisHomeWidgetData(generatedAt: now, approvals: 1, running: 2)
    }

    /// One item that waits for Dan and two being worked, as the Delivery widget draws them.
    static var delivery: JarvisDeliveryWidgetData {
        JarvisDeliveryWidgetData(
            generatedAt: now, needsDan: 1, working: 4, queued: 2, done: 3,
            items: [
                .init(id: 2688, title: "Factory project overview", tone: .needsDan,
                      line: "Decide the priority and area labels", area: "Factory", priority: .high,
                      stepsDone: 2, stepCount: 7, stepName: "PR open"),
                .init(id: 2689, title: "Home layout", tone: .working, line: "Checks running",
                      area: "iPhone", stepsDone: 3, stepCount: 7, stepName: "Checks"),
                .init(id: 2686, title: "Windows integration", tone: .working, line: "Deploy is running",
                      area: "Windows", stepsDone: 6, stepCount: 7, stepName: "Released"),
            ]
        )
    }

    /// A made-up day around `now`: one meeting running, then a few later today and one tomorrow.
    static var agenda: JarvisAgendaWidgetData {
        let day = calendar.startOfDay(for: now)
        func event(_ id: String, _ title: String, from start: Date, minutes: Int, location: String? = nil, slot: Int)
            -> JarvisAgendaWidgetData.Event
        {
            .init(id: id, title: title, start: start, end: start.addingTimeInterval(Double(minutes) * 60), location: location,
                  colourSlot: slot)
        }
        func at(_ hour: Int, _ minute: Int = 0) -> Date {
            calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day) ?? day
        }
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: day) ?? day
        return JarvisAgendaWidgetData(generatedAt: now, events: [
            event("e1", "Design review", from: now.addingTimeInterval(-15 * 60), minutes: 45, location: "Room 2", slot: 1),
            event("e2", "Lunch with the team", from: now.addingTimeInterval(45 * 60), minutes: 60, slot: 3),
            event("e3", "Planning", from: max(at(15), now.addingTimeInterval(3 * 3_600)), minutes: 30, location: "Online", slot: 0),
            event("e4", "Gym", from: max(at(18), now.addingTimeInterval(5 * 3_600)), minutes: 60, slot: 2),
            event("e5", "Morning sync", from: tomorrow.addingTimeInterval(9 * 3_600), minutes: 30, slot: 1),
        ])
    }

    /// The Home briefing as the widget keeps it: two messages in server order, the second expiring later.
    static var homeBriefing: JarvisHomeBriefingWidgetData {
        JarvisHomeBriefingWidgetData(
            generatedAt: now, state: .ready, serverGeneratedAt: now,
            entries: [
                .init(id: "b1", revision: "r1", headline: "Your afternoon moves: board prep is at 16:30",
                      highlights: ["Board prep at 16:30", "Leave by 14:20"], expiresAt: now.addingTimeInterval(2 * 3_600)),
                .init(id: "b2", revision: "r1", headline: "Two approvals wait for you",
                      highlights: ["Merge release PR", "Dependency update"], expiresAt: now.addingTimeInterval(6 * 3_600)),
            ]
        )
    }

    /// Made-up release figures for the gallery: Now and a few uploads and server releases, one of them failed.
    static var releases: JarvisReleaseWidgetData {
        func figures(_ values: [Int], added: [Int] = [0, 0, 0, 0], removed: [Int] = [0, 0, 0, 0])
            -> [JarvisReleaseWidgetData.Figure] {
            values.indices.map { .init(total: values[$0], added: added[$0], removed: removed[$0]) }
        }
        let names: [(String, JarvisReleaseWidgetData.Mark)] = [
            ("Server", .server), ("Build 12", .testflight), ("Build 11", .failed), ("Runner", .server),
            ("Build 10", .testflight), ("Server", .server), ("Build 9", .testflight), ("Server", .unconfirmed),
            ("Build 8", .testflight), ("Build 7", .testflight),
        ]
        let rows = names.enumerated().map { index, row in
            JarvisReleaseWidgetData.Release(
                id: String(index), name: row.0, mark: row.1,
                at: now.addingTimeInterval(-Double(index + 1) * 40 * 60),
                figures: figures(
                    [12, 5 + index, 9 - index / 2, 4], added: [0, index % 3 == 0 ? 1 : 0, index % 2, 0],
                    removed: [0, index % 3 == 1 ? 2 : 0, 0, 0]))
        }
        return JarvisReleaseWidgetData(
            projectID: "1", doneHours: 48, timeZone: TimeZone.current.identifier, observedAt: now,
            isServerStale: false, now: figures([12, 4, 10, 4], removed: [0, 1, 0, 0]),
            today: figures([12, 4, 10, 4], added: [2, 5, 6, 3], removed: [0, 4, 2, 1]),
            day: FactoryTimelineClock(timeZone: TimeZone.current.identifier, now: now, locale: .current).day(now),
            todayFrom: nil, releases: rows)
    }

    static func entry(
        gym: JarvisWidgetViewState<JarvisGymWidgetData>? = nil,
        factory: JarvisWidgetViewState<JarvisFactoryWidgetData>? = nil,
        notes: JarvisWidgetViewState<JarvisNotesWidgetData>? = nil,
        home: JarvisWidgetViewState<JarvisHomeWidgetData>? = nil,
        agenda: JarvisWidgetViewState<JarvisAgendaWidgetData>? = nil,
        briefing: JarvisWidgetViewState<JarvisHomeBriefingWidgetData>? = nil,
        delivery: JarvisWidgetViewState<JarvisDeliveryWidgetData>? = nil,
        releases: JarvisWidgetViewState<JarvisReleaseWidgetData>? = nil,
        language: JarvisAppLanguage = .en
    ) -> JarvisWidgetEntry {
        var entry = JarvisWidgetEntry(
            date: now, language: language,
            gym: gym ?? .content(Self.gym, isStale: false),
            factory: factory ?? .content(Self.factory(language: language), isStale: false),
            notes: notes ?? .content(Self.notes(language: language), isStale: false),
            home: home ?? .content(Self.home, isStale: false)
        )
        entry.agenda = agenda ?? .content(Self.agenda, isStale: false)
        entry.briefing = briefing ?? .content(Self.homeBriefing, isStale: false)
        entry.delivery = delivery ?? .content(Self.delivery, isStale: false)
        entry.releases = releases ?? .content(Self.releases, isStale: false)
        // A populated gallery illustration; missing readings in real snapshots stay missing.
        switch entry.gym {
        case .loading: entry.composition = .loading
        case .empty: entry.composition = .empty
        case .offline: entry.composition = .offline
        case .error: entry.composition = .error
        case .content(let data, let stale):
            func series(_ values: [Double]) -> [JarvisWidgetComposition.Point] {
                values.enumerated().map { index, value in .init(day: index * 29 / (values.count - 1), value: value) }
            }
            entry.composition = .content(.init(generatedAt: now,
                weight: series([74.2, 74.0, 74.1, 73.9, 74.0, 73.7, 73.8, 73.6]),
                leanMass: series([56.7, 56.9, 56.8, 57.0, 57.1, 57.0, 57.2, 57.3]),
                bodyFat: series([23.4, 23.1, 23.3, 22.9, 23.0, 22.7, 22.5, 22.1])), isStale: stale)
            entry.rollingActivity = .init(dailySteps: data.dailySteps.map { Optional($0) },
                                          workouts: 4, workoutKcal: 1240)
            entry.staleRollingActivityAt = stale ? data.generatedAt : nil
        }
        return entry
    }
}
