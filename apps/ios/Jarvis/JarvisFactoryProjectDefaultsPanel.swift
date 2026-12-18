import JarvisCore
import SwiftUI

/// Settings > Factory, under the new-project defaults: the merge rules and sandbox size of each existing project.
/// Reading never writes. A project opens in place; Save sends only the field that changed, and a failed save or a
/// change made elsewhere keeps what was typed. The completion policy stays in the New task sheet.
struct JarvisFactoryProjectDefaultsPanel: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let client: JarvisFactoryClient?
    let language: JarvisAppLanguage
    var readOnly = false

    private struct Draft: Equatable {
        var sandbox: String?
        var rules: String?
        let baseSandbox: String?
        let baseRules: String?
    }

    @State private var projects: [FactoryProject]?
    @State private var options: FactoryProjectDefaultsOptions?
    @State private var optionsMissing = false
    @State private var loadFailed = false
    @State private var loading = false
    @State private var refreshFailed = false
    @State private var expanded: String?
    @State private var drafts: [String: Draft] = [:]
    @State private var saving: String?
    @State private var messages: [String: (text: String, isBad: Bool)] = [:]

    var body: some View {
        if client != nil {
            JarvisSettingsGroupPanel(
                title: "Existing projects",
                note: "Merge rules and sandbox size for each project. New projects start from the defaults above."
            ) {
                VStack(alignment: .leading, spacing: 0) { content }
            }
            .accessibilityIdentifier("settings.factory.projects")
            .task { await load() }
        }
    }

    @ViewBuilder private var content: some View {
        if let projects {
            if refreshFailed {
                JarvisOwnerStaleLine(
                    failure: .failed, loadedAt: nil, language: language, identifier: "settings.factory.projects.stale"
                ) { Task { await load() } }
            }
            if projects.isEmpty {
                Text("No projects yet.")
                    .font(JarvisFont.font(size: 13))
                    .foregroundStyle(design.palette.inkMuted)
                    .jarvisPadding(.large)
            }
            ForEach(Array(projects.enumerated()), id: \.element.id) { index, project in
                JarvisSettingsNavRow(
                    title: project.name,
                    note: project.repo,
                    value: summary(project),
                    showsDivider: index > 0,
                    identifier: "settings.factory.project.\(project.id)"
                ) { expanded = expanded == project.id ? nil : project.id }
                if expanded == project.id { editor(project) }
            }
        } else if loadFailed {
            JarvisFailureNotice(
                title: "Could not read the projects", message: "Nothing was changed.",
                actionTitle: "Try again", action: { Task { await load() } }
            )
            .jarvisPadding(.large)
        } else {
            JarvisLoadingView(title: "Reading the projects", size: .inline).jarvisPadding(.large)
        }
    }

    private func summary(_ project: FactoryProject) -> String {
        project.sandboxSize.map { "Sandbox \($0)" } ?? "Sandbox not reported"
    }

    // MARK: Editor

    @ViewBuilder private func editor(_ project: FactoryProject) -> some View {
        if optionsMissing || options == nil {
            Text(optionsMissing ? "Not on this server yet." : "Reading the choices")
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(design.palette.inkMuted)
                .jarvisPadding(.large)
        } else if let options {
            let draft = drafts[project.id]
            let sandbox = draft?.sandbox ?? project.sandboxSize ?? ""
            let rulesText = draft?.rules ?? project.mergeRules ?? ""
            let choice = options.sandboxSizes.first { $0.value == sandbox }
            let limit = options.mergeRules.maxLength
            let tooLong = rulesText.count > limit
            let dirty = isDirty(project)
            let stale = isStale(project)
            JarvisSettingsDropdownRow(
                title: "Sandbox size",
                note: choice?.costImplication,
                options: options.sandboxSizes.map { .init(id: $0.value, title: $0.label) },
                selection: sandbox,
                isUnsaved: draft?.sandbox != nil && draft?.sandbox != project.sandboxSize,
                isDisabled: readOnly || saving != nil,
                identifier: "settings.factory.project.\(project.id).sandbox"
            ) { value in stage(project) { $0.sandbox = value } }
            JarvisSettingsTextRow(
                title: "Merge rules", text: rulesText, limit: limit, multiline: true,
                error: tooLong ? "Use at most \(limit) characters." : nil,
                isUnsaved: draft?.rules != nil && normalised(draft?.rules) != project.mergeRules,
                isDisabled: readOnly || saving != nil,
                identifier: "settings.factory.project.\(project.id).rules",
                onChange: { value in stage(project) { $0.rules = value } }
            )
            Text(options.mergeRules.costImplication)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.bottom, .small)
            if stale {
                JarvisOwnerStaleNotice(
                    message: "This project changed elsewhere. Your edit is kept.",
                    identifier: "settings.factory.project.\(project.id).stale",
                    onKeep: { keepMine(project) },
                    onUseLatest: { drafts[project.id] = nil }
                )
            }
            JarvisOwnerSaveBar(
                isDirty: dirty,
                canSave: !readOnly && dirty && !tooLong && !stale,
                isSaving: saving == project.id,
                message: messages[project.id]?.text, isBadMessage: messages[project.id]?.isBad ?? false,
                identifier: "settings.factory.project.\(project.id)",
                onSave: { Task { await save(project, maximum: limit) } },
                onReset: { drafts[project.id] = nil; messages[project.id] = nil }
            )
        }
    }

    // MARK: Draft

    /// Empty or blank rules mean none, so they compare with the server's nil.
    private func normalised(_ rules: String?) -> String? {
        guard let rules else { return nil }
        let trimmed = rules.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : rules
    }

    private func stage(_ project: FactoryProject, _ mutation: (inout Draft) -> Void) {
        var draft = drafts[project.id]
            ?? Draft(sandbox: nil, rules: nil, baseSandbox: project.sandboxSize, baseRules: project.mergeRules)
        mutation(&draft)
        drafts[project.id] = draft
        messages[project.id] = nil
    }

    private func isDirty(_ project: FactoryProject) -> Bool {
        guard let draft = drafts[project.id] else { return false }
        let sandboxChanged = draft.sandbox != nil && draft.sandbox != project.sandboxSize
        let rulesChanged = draft.rules != nil && normalised(draft.rules) != project.mergeRules
        return sandboxChanged || rulesChanged
    }

    private func isStale(_ project: FactoryProject) -> Bool {
        guard let draft = drafts[project.id] else { return false }
        return draft.baseSandbox != project.sandboxSize || draft.baseRules != project.mergeRules
    }

    private func keepMine(_ project: FactoryProject) {
        guard let draft = drafts[project.id] else { return }
        drafts[project.id] = Draft(sandbox: draft.sandbox, rules: draft.rules,
                                   baseSandbox: project.sandboxSize, baseRules: project.mergeRules)
    }

    // MARK: Reads and writes

    private func load() async {
        guard let client, !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let list = try await client.projects()
            projects = list.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
            loadFailed = false
            refreshFailed = false
        } catch {
            if projects == nil { loadFailed = true } else { refreshFailed = true }
        }
        do {
            options = try await client.projectDefaultsOptions()
            optionsMissing = false
        } catch {
            optionsMissing = options == nil
        }
    }

    private func save(_ project: FactoryProject, maximum: Int) async {
        guard let client, let draft = drafts[project.id], saving == nil, !isStale(project) else { return }
        let sandbox = draft.sandbox != project.sandboxSize ? draft.sandbox : nil
        let rules: String?? = draft.rules.flatMap { text -> String?? in
            normalised(text) == project.mergeRules ? nil : .some(normalised(text))
        }
        guard sandbox != nil || rules != nil else { return }
        saving = project.id
        messages[project.id] = nil
        defer { saving = nil }
        do {
            let saved = try await client.updateProjectDefaults(
                projectId: project.id, sandboxSize: sandbox, mergeRules: rules, maximumMergeRulesLength: maximum
            )
            if var list = projects, let index = list.firstIndex(where: { $0.id == saved.id }) {
                list[index] = saved
                projects = list
            }
            drafts[project.id] = nil
            messages[project.id] = ("Saved.", false)
        } catch {
            messages[project.id] = ("Could not save. Your edit is kept.", true)
        }
    }
}
