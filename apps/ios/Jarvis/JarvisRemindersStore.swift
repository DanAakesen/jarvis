import EventKit
import Foundation
import JarvisCore

/// EventKit behind the grocery bridge. It reads only the list it is asked for and writes only title and completion,
/// so every other reminder field and other people's edits stay as Apple holds them.
final class JarvisRemindersStore: JarvisAppleRemindersAccess, @unchecked Sendable {
    private let events = EKEventStore()
    private let lock = NSLock()
    private var drafts: [String: EKReminder] = [:]

    func authorization() async -> JarvisAppleRemindersAuthorization {
        switch EKEventStore.authorizationStatus(for: .reminder) {
        case .notDetermined: .notDetermined
        case .restricted: .restricted
        case .fullAccess: .fullAccess
        default: .denied
        }
    }

    func requestAccess() async -> JarvisAppleRemindersAuthorization {
        if (try? await events.requestFullAccessToReminders()) == true { events.reset() }
        return await authorization()
    }

    func refreshSources() async {
        events.refreshSourcesIfNecessary()
    }

    func editableLists() async -> [JarvisAppleReminderList] {
        guard await authorization() == .fullAccess else { return [] }
        return events.calendars(for: .reminder).filter(\.allowsContentModifications).map(Self.summary)
            .sorted {
                ($0.title.localizedLowercase, $0.sourceTitle, $0.id) < ($1.title.localizedLowercase, $1.sourceTitle, $1.id)
            }
    }

    func list(id: String, sourceID: String) async -> JarvisAppleReminderList? {
        guard await authorization() == .fullAccess, let calendar = calendar(id),
              calendar.source?.sourceIdentifier == sourceID else { return nil }
        return Self.summary(calendar)
    }

    func reminders(listID: String) async throws -> [JarvisAppleReminder] {
        guard await authorization() == .fullAccess else { throw JarvisAppleRemindersError.accessDenied }
        // The predicate always names one list; a nil list would read every list.
        guard let calendar = calendar(listID) else { throw JarvisAppleRemindersError.listMissing }
        let predicate = events.predicateForReminders(in: [calendar])
        let found: [JarvisAppleReminder]? = await withCheckedContinuation { continuation in
            _ = events.fetchReminders(matching: predicate) { reminders in
                continuation.resume(returning: reminders?
                    .filter { $0.calendar?.calendarIdentifier == listID }
                    .map(Self.value))
            }
        }
        guard let found else { throw JarvisAppleRemindersError.unreadable }
        return found
    }

    func draft(title: String, listID: String) async throws -> String {
        guard let calendar = calendar(listID), calendar.allowsContentModifications else {
            throw JarvisAppleRemindersError.readOnly
        }
        let reminder = EKReminder(eventStore: events)
        reminder.calendar = calendar
        reminder.title = title
        let id: String = reminder.calendarItemIdentifier
        lock.withLock { drafts[id] = reminder }
        return id
    }

    func saveDraft(_ id: String, listID: String) async throws -> String {
        guard let reminder = lock.withLock({ drafts.removeValue(forKey: id) }),
              reminder.calendar?.calendarIdentifier == listID else { throw JarvisAppleRemindersError.itemMissing }
        try commit(reminder)
        return reminder.calendarItemIdentifier
    }

    func update(listID: String, expected: JarvisAppleReminder, title: String?, completed: Bool?) async throws {
        guard let reminder = events.calendarItem(withIdentifier: expected.id) as? EKReminder, reminder.refresh(),
              reminder.calendar?.calendarIdentifier == listID else { throw JarvisAppleRemindersError.itemMissing }
        let current = Self.value(reminder)
        let moved = current.modifiedAt.map { abs($0.timeIntervalSince(expected.modifiedAt ?? .distantPast)) >= 1 }
        guard current.title == expected.title, current.isCompleted == expected.isCompleted, moved != true else {
            throw JarvisAppleRemindersError.changed
        }
        if let title { reminder.title = title }
        if let completed { reminder.isCompleted = completed }
        try commit(reminder)
    }

    func color(of listID: String) -> CGColor? {
        calendar(listID)?.cgColor
    }

    private func commit(_ reminder: EKReminder) throws {
        do {
            try events.save(reminder, commit: true)
        } catch {
            events.reset()
            throw error
        }
    }

    private func calendar(_ id: String) -> EKCalendar? {
        guard let calendar = events.calendar(withIdentifier: id),
              calendar.allowedEntityTypes.contains(.reminder) else { return nil }
        return calendar
    }

    private static func summary(_ calendar: EKCalendar) -> JarvisAppleReminderList {
        JarvisAppleReminderList(
            id: calendar.calendarIdentifier, sourceID: calendar.source?.sourceIdentifier ?? "",
            title: calendar.title, sourceTitle: calendar.source?.title ?? "",
            isEditable: calendar.allowsContentModifications
        )
    }

    private static func value(_ reminder: EKReminder) -> JarvisAppleReminder {
        JarvisAppleReminder(
            id: reminder.calendarItemIdentifier, externalID: reminder.calendarItemExternalIdentifier,
            title: reminder.title ?? "", isCompleted: reminder.isCompleted, createdAt: reminder.creationDate,
            modifiedAt: reminder.lastModifiedDate, completedAt: reminder.completionDate
        )
    }
}
