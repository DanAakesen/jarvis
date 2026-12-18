import Foundation
import Observation

/// What one project's defaults look like to the owner: the sandbox size and the merge rules, as one comparable value.
/// Blank rules and no rules are the same ("").
public struct JarvisProjectDefaultsValues: Equatable, Sendable {
    public var sandbox: String?
    public var rules: String

    public init(sandbox: String?, rules: String) {
        self.sandbox = sandbox
        self.rules = rules
    }

    public init(_ project: FactoryProject) {
        self.init(sandbox: project.sandboxSize, rules: Self.normalized(project.mergeRules))
    }

    public static func normalized(_ rules: String?) -> String {
        guard let rules, !rules.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return "" }
        return rules
    }

    /// A field the owner did not change follows the newer server value; a field the owner changed is kept.
    public static func merged(draft: Self, from: Self, onto next: Self) -> Self {
        Self(
            sandbox: draft.sandbox == from.sandbox ? next.sandbox : draft.sandbox,
            rules: draft.rules == from.rules ? next.rules : draft.rules
        )
    }
}

/// In-place saving of each existing Factory project's sandbox size and merge rules. The backend PATCH has no
/// revision, so a change made elsewhere is noticed when the project list is read again: the owner's draft is kept and
/// "Keep mine" or "Use latest" decides, never an automatic overwrite. Reading adopts and never writes; a save sends
/// only the field that changed, one at a time per project, and the last choice wins.
@MainActor @Observable
public final class JarvisFactoryProjectDefaultsModel {
    public typealias Field = JarvisGuardedAutosave<JarvisProjectDefaultsValues, JarvisProjectDefaultsValues>
    public typealias Saver = @Sendable (
        _ projectID: String, _ sandbox: String?, _ rules: String??, _ maximumRulesLength: Int
    ) async throws -> FactoryProject

    public private(set) var projects: [FactoryProject] = []
    public private(set) var fields: [String: Field] = [:]
    /// The longest rules text the server accepts, in UTF-16 units; set from the server's options.
    public var maximumRulesLength = 4_000

    @ObservationIgnored private let saver: Saver
    @ObservationIgnored private var completedWrites = 0
    @ObservationIgnored private let makeField: @MainActor () -> Field

    public init(
        maximumRulesLength: Int = 4_000,
        makeField: @escaping @MainActor () -> Field = {
            Field(merge: { JarvisProjectDefaultsValues.merged(draft: $0, from: $1, onto: $2) })
        },
        saver: @escaping Saver
    ) {
        self.maximumRulesLength = maximumRulesLength
        self.makeField = makeField
        self.saver = saver
    }

    /// Marks the start of a project-list read. A write that finishes after this makes the read older than the server.
    public func beginRead() -> Int { completedWrites }

    /// Takes a project list read from the server. Never writes. A read that began before a write finished, or that
    /// lands while a save is in flight, is older than that write and is dropped.
    @discardableResult
    public func adopt(_ list: [FactoryProject], since ticket: Int? = nil) -> Bool {
        if let ticket, ticket != completedWrites { return false }
        if ticket != nil, fields.values.contains(where: \.isSaving) { return false }
        projects = list.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        for project in list {
            let field = fields[project.id] ?? newField(for: project.id)
            field.adopt(.init(value: JarvisProjectDefaultsValues(project), revision: JarvisProjectDefaultsValues(project)))
        }
        return true
    }

    public func field(for id: String) -> Field? { fields[id] }

    public func displayed(for id: String) -> JarvisProjectDefaultsValues? { fields[id]?.displayed }

    /// A dropdown: saves at once.
    public func editSandbox(_ id: String, _ value: String) {
        guard let field = fields[id], var values = field.displayed else { return }
        values.sandbox = value
        field.edit(values, timing: .now)
    }

    /// Typed rules are staged and sent when the field is left.
    public func editRules(_ id: String, _ text: String) {
        guard let field = fields[id], var values = field.displayed else { return }
        values.rules = JarvisProjectDefaultsValues.normalized(text)
        field.edit(values, timing: .staged)
    }

    /// Whether the displayed rules fit the server's limit. A too-long draft stays on screen and is never sent.
    public func rulesTooLong(_ id: String) -> Bool {
        (fields[id]?.displayed?.rules.utf16.count ?? 0) > maximumRulesLength
    }

    public func commitRules(_ id: String) {
        guard let field = fields[id], !rulesTooLong(id) else { return }
        field.commit()
    }

    public func reset() {
        for field in fields.values { field.reset() }
        fields = [:]
        projects = []
    }

    private func newField(for id: String) -> Field {
        let field = makeField()
        field.bind { [weak self] values, base in
            guard let self else { throw CancellationError() }
            return try await self.write(id, values, base)
        }
        fields[id] = field
        return field
    }

    private func write(
        _ id: String, _ values: JarvisProjectDefaultsValues, _ base: JarvisProjectDefaultsValues
    ) async throws -> JarvisGuardedWrite<JarvisProjectDefaultsValues, JarvisProjectDefaultsValues> {
        let sandbox: String? = values.sandbox != base.sandbox ? values.sandbox : nil
        let rules: String?? = values.rules != base.rules ? .some(values.rules.isEmpty ? nil : values.rules) : nil
        guard sandbox != nil || rules != nil else { return .saved(.init(value: values, revision: values)) }
        let saved = try await saver(id, sandbox, rules, maximumRulesLength)
        completedWrites += 1
        if let index = projects.firstIndex(where: { $0.id == saved.id }) { projects[index] = saved }
        let next = JarvisProjectDefaultsValues(saved)
        return .saved(.init(value: next, revision: next))
    }
}
