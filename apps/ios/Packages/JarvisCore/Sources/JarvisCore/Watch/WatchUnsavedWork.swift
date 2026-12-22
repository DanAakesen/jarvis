import Foundation

// What each Watch form counts as something the person entered and has not saved. The Home glance asks before it
// replaces a page (`WatchGlanceReturn`), and a form that answers "yes" here stays open. Text fields report
// themselves; these cover what a text field cannot: a stepper, a picker, a toggle or a choice changed on its own.
// Each compares the form with what it opened with, so a form left as it was found never keeps the glance away.

public extension WatchLiftInput {
    /// The values a new lift opens with.
    static let blank = WatchLiftInput(exercise: "", kilograms: 0, reps: 8, sets: 3)

    /// Anything differs from `baseline`. The submission identity is not something the person entered.
    func hasChanges(since baseline: WatchLiftInput) -> Bool {
        exercise != baseline.exercise || kilograms != baseline.kilograms
            || reps != baseline.reps || sets != baseline.sets
    }
}

public extension WatchFactoryDraft {
    /// Something was written, or the agent is not the one the project starts with.
    func hasEntry(defaultAgent: FactoryAgent) -> Bool {
        !title.isEmpty || !request.isEmpty || agent != defaultAgent
    }
}

public extension WatchTaskDraft {
    /// The form an existing task opens with: Manual, with the task's own fields.
    init(editing task: VaultTask) {
        self.init()
        mode = .manual
        fields = .init(text: task.text, scope: task.scope, due: task.dueDate, time: task.dueTime,
                       priority: task.priority, notes: task.notes ?? "")
    }

    /// The draft or the reminder differs from what the form opened with: blank for a new task, the task for an edit.
    /// The due date and time are part of `fields`, so a picker or the include-time toggle shows up here too.
    func hasChanges(since task: VaultTask?, remindAtDue: Bool) -> Bool {
        guard let task else { return self != WatchTaskDraft() || remindAtDue }
        return self != WatchTaskDraft(editing: task) || remindAtDue != (task.remindAtDue == true)
    }
}
