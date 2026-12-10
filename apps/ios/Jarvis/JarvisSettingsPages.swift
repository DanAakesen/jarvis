import JarvisCore
import SwiftUI

/// The pages Settings pushes. Rows that need the older resource views (routines, targets, deployments and so on)
/// keep those views until they are rebuilt.
enum JarvisSettingsPageID: Hashable {
    case instructions, models, roleModels, limits, factory, appearance, proactive, account, location
    case savedMemories, routines, trainingTargets, nutritionTargets, healthGoals, healthCredential
    case deployments, newDeployment
}

// MARK: - Instructions

struct JarvisSettingsInstructionsPage: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage

    @State private var history: [JarvisProfileHistoryEntry] = []
    @State private var historyState: HistoryState = .closed

    private enum HistoryState { case closed, loading, loaded, failed }

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    var body: some View {
        JarvisSettingsPage(title: "Instructions", model: model) {
            JarvisSettingsGroupPanel(title: "Who Jarvis is") {
                fields.text("Soul", path: "identity.description", limit: 3000, multiline: true, divider: false)
                fields.text("About me", path: "aboutMe.text", limit: 3000, multiline: true)
                fields.choice("Response style", path: "personality.responseStyle",
                              options: model.options("personalityResponseStyles"))
                fields.toggle("Show the work", note: "Show what Jarvis did while it answers", path: "presentation.showWork")
            }
            JarvisSettingsGroupPanel(title: "Presence", note: "Extra instructions for where you are.") {
                fields.text("Present", path: "personality.modeInstructions.present", limit: 2000, multiline: true, divider: false)
                fields.text("Away", path: "personality.modeInstructions.away", limit: 2000, multiline: true)
                fields.text("On the move", path: "personality.modeInstructions.on_the_move", limit: 2000, multiline: true)
            }
            JarvisSettingsGroupPanel(title: "Daily brief") {
                fields.text("Instruction", path: "homeBrief.instruction", limit: 2000, multiline: true, divider: false)
                fields.stepper("Visible lines", path: "homeBrief.maxVisibleLines", range: 1...6)
            }
            historyPanel
        }
    }

    @ViewBuilder private var historyPanel: some View {
        JarvisSettingsGroupPanel(title: JarvisSettingsLocalization.string(.profileHistory, language: language)) {
            switch historyState {
            case .closed:
                JarvisSettingsNavRow(title: "Show earlier versions", note: "Soul and About me, newest first",
                                     showsDivider: false, identifier: "settings.history.open") {
                    Task { await loadHistory() }
                }
            case .loading:
                JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline).jarvisPadding(.large)
            case .failed:
                JarvisSettingsNavRow(title: JarvisSettingsCopy.loadFailed, value: JarvisSettingsCopy.retry,
                                     showsChevron: false, showsDivider: false) {
                    Task { await loadHistory() }
                }
            case .loaded:
                let newest = Dictionary(grouping: history, by: \.field).compactMapValues { $0.map(\.revision).max() }
                if history.isEmpty {
                    Text(JarvisSettingsLocalization.string(.profileHistoryEmpty, language: language))
                        .font(JarvisFont.font(size: 13))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .jarvisPadding(.large)
                }
                ForEach(Array(history.sorted { $0.changedAt > $1.changedAt }.enumerated()), id: \.element.id) { index, entry in
                    let isCurrent = newest[entry.field] == entry.revision
                    let name = entry.field == "soul" ? "Soul" : "About me"
                    JarvisSettingsRow(
                        title: "\(name), revision \(entry.revision)",
                        note: String(entry.content.prefix(90)), showsDivider: index > 0
                    ) {
                        if isCurrent {
                            Text(JarvisSettingsLocalization.string(.currentProfileRevision, language: language))
                                .font(JarvisFont.font(size: 12))
                                .foregroundStyle(JarvisTextTone.secondary.style)
                        } else {
                            Button(JarvisSettingsLocalization.string(.restore, language: language)) { restore(entry) }
                                .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                                .disabled(!model.canEdit)
                        }
                    }
                }
            }
        }
    }

    private func loadHistory() async {
        guard let client = model.client else {
            historyState = .failed
            return
        }
        historyState = .loading
        do {
            history = try await client.loadProfileHistory()
            historyState = .loaded
        } catch {
            historyState = .failed
        }
    }

    private func restore(_ entry: JarvisProfileHistoryEntry) {
        let path = entry.field == "soul" ? "identity.description" : "aboutMe.text"
        model.set(path, .string(entry.content))
    }
}

// MARK: - Models

struct JarvisSettingsModelsPage: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage
    let onOpen: (JarvisSettingsPageID) -> Void

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    private var chatReasoning: [String] {
        model.reasoningOptions(role: "chat", model: model.string("jarvis.model") ?? "")
    }

    var body: some View {
        JarvisSettingsPage(title: JarvisSettingsCopy.groupModels, model: model) {
            JarvisSettingsGroupPanel(title: "Jarvis") {
                fields.dropdown(JarvisSettingsCopy.chatModel, path: "jarvis.model", options: model.options("jarvisModels"),
                                divider: false)
                fields.choice(JarvisSettingsCopy.reasoning, note: JarvisSettingsCopy.reasoningNote, path: "jarvis.reasoning",
                              options: chatReasoning)
                fields.choice(JarvisSettingsCopy.decisionProvider, path: "decisions.provider",
                              options: model.options("decisionProviders"))
            }
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.codingAgents) {
                fields.dropdown(JarvisSettingsCopy.codexModel, path: "codex.model", options: model.options("codexModels"),
                                divider: false)
                fields.choice(JarvisSettingsCopy.codexEffort, path: "codex.reasoning",
                              options: model.options("codexReasoningEfforts"))
                fields.dropdown(JarvisSettingsCopy.copilotModel, path: "copilot.model", options: model.options("copilotModels"))
            }
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.alsoInModels) {
                JarvisSettingsNavRow(title: JarvisSettingsCopy.roleModels, showsDivider: false,
                                     identifier: "settings.open.roleModels") { onOpen(.roleModels) }
                JarvisSettingsNavRow(title: JarvisSettingsCopy.modelDeployments,
                                     identifier: "settings.open.deployments") { onOpen(.deployments) }
                JarvisSettingsNavRow(title: JarvisSettingsLocalization.string(.addDeployment, language: language),
                                     isDisabled: !model.canEdit, identifier: "settings.open.newDeployment") { onOpen(.newDeployment) }
                JarvisSettingsNavRow(title: JarvisSettingsCopy.limits,
                                     identifier: "settings.open.limits") { onOpen(.limits) }
            }
        }
    }
}

/// One model and reasoning pair per role. The research role is not shown: research is being retired.
struct JarvisSettingsRoleModelsPage: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    private var roles: [String] {
        (model.response?.settings["roles"]?.objectValues.keys.sorted() ?? []).filter { $0 != "research" }
    }

    private func title(_ role: String) -> String {
        let key: JarvisSettingsLocalizationKey? = switch role {
        case "chat": .roleChat
        case "vision": .roleVision
        case "image": .roleImage
        case "voice": .roleVoice
        case "embedding": .roleEmbedding
        case "codex": .roleCodex
        case "copilot": .roleCopilot
        default: nil
        }
        return key.map { JarvisSettingsLocalization.string($0, language: language) } ?? role.capitalized
    }

    var body: some View {
        JarvisSettingsPage(title: JarvisSettingsCopy.roleModels, model: model) {
            ForEach(roles, id: \.self) { role in
                JarvisSettingsGroupPanel(title: title(role)) {
                    fields.dropdown(
                        JarvisSettingsLocalization.string(.model, language: language),
                        path: "roles.\(role).model",
                        options: model.response?.options["roles"]?[role]?["models"]?.arrayValues ?? [],
                        divider: false
                    )
                    fields.choice(
                        JarvisSettingsCopy.reasoning,
                        path: "roles.\(role).reasoningEffort",
                        options: model.reasoningOptions(role: role, model: model.string("roles.\(role).model") ?? "")
                    )
                }
            }
        }
    }
}

struct JarvisSettingsLimitsPage: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    var body: some View {
        JarvisSettingsPage(title: JarvisSettingsCopy.limits, model: model) {
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.limits) {
                fields.number("Parallel tasks", path: "global.maxParallelTasks", range: 1...100, divider: false)
                fields.number("Check attempts", path: "global.maxCheckAttempts", range: 0...10)
                fields.number("Screen share frames a day", path: "global.screenShareDailyFrameCap", range: 1...300)
                fields.number("Vision budget a day (USD)", path: "global.visionDailyBudgetUsd", range: 0...100, integer: false)
                fields.number("Conversation summaries a day", path: "global.conversationSummaryDailyLimit", range: 0...48)
            }
        }
    }
}

// MARK: - Factory

struct JarvisSettingsFactoryPage: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage
    let onOpen: (JarvisSettingsPageID) -> Void

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    var body: some View {
        JarvisSettingsPage(title: JarvisSettingsCopy.groupFactory, model: model) {
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.projectDefaults) {
                fields.text("Owner", path: "newProjects.owner", limit: 39, divider: false)
                fields.choice("Visibility", path: "newProjects.visibility", options: model.options("projectVisibilities"))
                fields.text("Templates repository", path: "newProjects.templatesRepository", limit: 140)
                fields.choice("Default agent", path: "newProjects.defaultAgent", options: model.options("projectAgents"))
                fields.dropdown("Policy", path: "newProjects.policy", options: model.options("projectPolicies"))
                fields.stepper("Parallel tasks", path: "newProjects.maxParallelTasks", range: 1...100)
                fields.text("Default branch", path: "newProjects.defaultBranch", limit: 255)
            }
            JarvisSettingsGroupPanel(title: "Deployments") {
                JarvisSettingsNavRow(title: JarvisSettingsCopy.modelDeployments, showsDivider: false,
                                     identifier: "settings.open.deployments") { onOpen(.deployments) }
            }
        }
    }
}

// MARK: - Memory (opens in place in the Jarvis group)

struct JarvisSettingsMemoryRows: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    var body: some View {
        if model.value("memory.automaticCapture") == nil {
            Text(JarvisSettingsCopy.memoryUnavailable)
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .jarvisPadding(.large)
        } else {
            fields.toggle(JarvisSettingsCopy.captureAutomatically, path: "memory.automaticCapture", divider: false)
            fields.toggle(JarvisSettingsCopy.captureHealthFinance, path: "memory.captureHealthAndFinance")
            fields.stepper(JarvisSettingsCopy.searchResults, note: JarvisSettingsCopy.searchResultsNote,
                           path: "memory.searchTopK", range: 1...8)
            fields.slider(JarvisSettingsCopy.similarity, path: "memory.similarityThreshold", range: 0...1, step: 0.01, digits: 2)
            fields.slider(JarvisSettingsCopy.graphSimilarity, path: "memory.graphTextSimilarityThreshold", range: 0...1,
                          step: 0.01, digits: 2)
        }
    }
}
