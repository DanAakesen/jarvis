import JarvisCore
import SwiftUI

/// Settings > Factory, under the new-project defaults: the merge rules and sandbox size of each existing project.
/// Reading never writes. A project opens in place; the sandbox size saves at once and the merge rules when the field
/// is left, each sending only the field that changed, one save at a time and the last choice wins. A failed save or a
/// change made elsewhere keeps what was chosen and says so ("Retry", "Keep mine" or "Use latest"). The completion
/// policy stays in the New task sheet.
struct JarvisFactoryProjectDefaultsPanel: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let client: JarvisFactoryClient?
    let language: JarvisAppLanguage
    var readOnly = false

    @State private var defaults: JarvisFactoryProjectDefaultsModel?
    @State private var modelClient: ObjectIdentifier?
    @State private var hasLoaded = false
    @State private var options: FactoryProjectDefaultsOptions?
    @State private var optionsMissing = false
    @State private var loadFailed = false
    @State private var loading = false
    @State private var refreshFailed = false
    @State private var expanded: String?

    var body: some View {
        if client != nil {
            JarvisSettingsGroupPanel(
                title: "Existing projects",
                note: "Merge rules and sandbox size for each project. Changes are saved as you make them. New projects start from the defaults above."
            ) {
                VStack(alignment: .leading, spacing: 0) { content }
            }
            .accessibilityIdentifier("settings.factory.projects")
            .task(id: client.map { ObjectIdentifier($0) }) { await load() }
        }
    }

    @ViewBuilder private var content: some View {
        if let defaults, hasLoaded {
            if refreshFailed {
                JarvisOwnerStaleLine(
                    failure: .failed, loadedAt: nil, language: language, identifier: "settings.factory.projects.stale"
                ) { Task { await load() } }
            }
            if defaults.projects.isEmpty {
                Text("No projects yet.")
                    .font(JarvisFont.font(size: 13))
                    .foregroundStyle(design.palette.inkMuted)
                    .jarvisPadding(.large)
            }
            ForEach(Array(defaults.projects.enumerated()), id: \.element.id) { index, project in
                JarvisSettingsNavRow(
                    title: project.name,
                    note: project.repo,
                    value: summary(project, defaults),
                    showsDivider: index > 0,
                    identifier: "settings.factory.project.\(project.id)"
                ) {
                    expanded = expanded == project.id ? nil : project.id
                    // Opening a project reads it again, so a change made elsewhere shows up before editing.
                    if expanded == project.id { Task { await load() } }
                }
                if expanded == project.id { editor(project, defaults) }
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

    private func summary(_ project: FactoryProject, _ defaults: JarvisFactoryProjectDefaultsModel) -> String {
        (defaults.displayed(for: project.id)?.sandbox ?? project.sandboxSize).map { "Sandbox \($0)" } ?? "Sandbox not reported"
    }

    // MARK: Editor

    @ViewBuilder private func editor(_ project: FactoryProject, _ defaults: JarvisFactoryProjectDefaultsModel) -> some View {
        if optionsMissing || options == nil {
            Text(optionsMissing ? "Not on this server yet." : "Reading the choices")
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(design.palette.inkMuted)
                .jarvisPadding(.large)
        } else if let options, let field = defaults.field(for: project.id), let shown = field.displayed {
            let saved = field.saved?.value
            let choice = options.sandboxSizes.first { $0.value == shown.sandbox }
            let limit = options.mergeRules.maxLength
            JarvisSettingsDropdownRow(
                title: "Sandbox size",
                note: choice?.costImplication,
                options: options.sandboxSizes.map { .init(id: $0.value, title: $0.label) },
                selection: shown.sandbox ?? "",
                isUnsaved: saved.map { $0.sandbox != shown.sandbox } ?? false,
                isDisabled: readOnly,
                identifier: "settings.factory.project.\(project.id).sandbox"
            ) { value in defaults.editSandbox(project.id, value) }
            JarvisSettingsTextRow(
                title: "Merge rules", text: shown.rules, limit: limit, multiline: true,
                error: defaults.rulesTooLong(project.id) ? "Use at most \(limit) characters." : nil,
                isUnsaved: saved.map { $0.rules != shown.rules } ?? false,
                isDisabled: readOnly,
                identifier: "settings.factory.project.\(project.id).rules",
                onChange: { defaults.editRules(project.id, $0) },
                onCommit: { defaults.commitRules(project.id) }
            )
            Text(options.mergeRules.costImplication)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.bottom, .small)
            JarvisAutosaveLine(
                field: field,
                conflictMessage: "This project changed elsewhere. Your edit is kept.",
                identifier: "settings.factory.project.\(project.id)"
            )
        }
    }

    // MARK: Reads

    private func load() async {
        guard let client, !loading else { return }
        loading = true
        defer { loading = false }
        let model = ensureModel(for: client)
        do {
            let ticket = model.beginRead()
            model.adopt(try await client.projects(), since: ticket)
            hasLoaded = true
            loadFailed = false
            refreshFailed = false
        } catch {
            if model.projects.isEmpty { loadFailed = true } else { refreshFailed = true }
        }
        do {
            let read = try await client.projectDefaultsOptions()
            options = read
            optionsMissing = false
            model.maximumRulesLength = read.mergeRules.maxLength
        } catch {
            optionsMissing = options == nil
        }
    }

    /// One model per signed-in client; another client starts from nothing.
    private func ensureModel(for client: JarvisFactoryClient) -> JarvisFactoryProjectDefaultsModel {
        if let defaults, modelClient == ObjectIdentifier(client) { return defaults }
        let model = JarvisFactoryProjectDefaultsModel { id, sandbox, rules, maximum in
            try await client.updateProjectDefaults(
                projectId: id, sandboxSize: sandbox, mergeRules: rules, maximumMergeRulesLength: maximum
            )
        }
        defaults = model
        modelClient = ObjectIdentifier(client)
        hasLoaded = false
        return model
    }
}
