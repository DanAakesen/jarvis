import JarvisCore
import SwiftUI

/// The task the owner is writing. It lives in the Factory area, so closing the card keeps every word and choice;
/// only a created task clears it. Nothing is written until `create` runs from an explicit tap on Create task.
@MainActor
final class FactoryNewTaskModel: ObservableObject {
    @Published var projectID = ""
    @Published var agent: FactoryAgent = .copilot
    @Published var title = ""
    @Published var request = ""
    @Published var model = ""
    @Published var reasoning = ""
    @Published private(set) var deployments: [JarvisModelDeployment] = []
    @Published private(set) var policy: FactoryProjectPolicy = .deliverPullRequest
    @Published private(set) var creating = false
    @Published private(set) var savingPolicy = false
    @Published private(set) var createFailed = false
    @Published private(set) var policySaveFailed = false
    @Published private(set) var projectResetFrom: String?

    var isBusy: Bool { creating || savingPolicy }
    private var savedPolicies: [String: FactoryProjectPolicy] = [:]
    private var submissionsByDraft: [FactoryTaskDraft: FactoryTaskSubmission] = [:]
    private var loadingDeployments = false

    private var currentDraft: FactoryTaskDraft {
        FactoryTaskDraft(
            projectID: projectID,
            title: title.trimmingCharacters(in: .whitespacesAndNewlines),
            request: request.trimmingCharacters(in: .whitespacesAndNewlines),
            agent: agent,
            model: Self.optionalValue(model),
            reasoning: Self.optionalValue(reasoning)
        )
    }

    var isValidDraft: Bool {
        let draft = currentDraft
        return FactoryTaskSubmission(
            projectId: draft.projectID,
            title: draft.title,
            request: draft.request,
            agent: draft.agent,
            modelOverride: draft.model,
            reasoningOverride: draft.reasoning,
            submissionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        ).isValid
    }

    var canCreate: Bool { !creating && !savingPolicy && !policySaveFailed && isValidDraft }

    var modelNames: [String] { JarvisFactoryModelOptions.modelNames(deployments) }
    var reasoningEfforts: [String] {
        JarvisFactoryModelOptions.reasoningEfforts(deployments, selectedModel: model)
    }

    /// Starts the card on the project the owner is looking at. A kept draft that belonged to another project moves
    /// to the selected one and remembers the old name, so the card can say so before anything is created.
    func begin(projects: [FactoryProject], preferred: String) {
        let hasWords = !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !request.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let resolved = FactoryDraftProject.resolve(
            draftProjectID: projectID,
            selectedProjectID: preferred,
            availableIDs: projects.map(\.id),
            hasWords: hasWords
        )
        projectResetFrom = nil
        guard resolved.projectID != projectID else { return }
        let previousName = projects.first(where: { $0.id == projectID })?.name
        selectProject(resolved.projectID, in: projects, force: true)
        if resolved.wasReset { projectResetFrom = previousName }
    }

    func selectProject(_ id: String, in projects: [FactoryProject], force: Bool = false) {
        guard force || !savingPolicy, let project = projects.first(where: { $0.id == id }) else { return }
        projectResetFrom = nil
        projectID = id
        agent = project.defaultAgent
        policy = savedPolicies[id] ?? project.policy
        policySaveFailed = false
        savedPolicies[id] = savedPolicies[id] ?? project.policy
    }

    func selectModel(_ value: String) {
        model = value
        if !deployments.isEmpty, !reasoningEfforts.contains(reasoning) { reasoning = "" }
    }

    func loadDeployments(client: JarvisFactoryClient) async {
        guard deployments.isEmpty, !loadingDeployments else { return }
        loadingDeployments = true
        defer { loadingDeployments = false }
        deployments = (try? await client.deployedModels()) ?? []
    }

    func setPolicy(
        _ value: FactoryProjectPolicy,
        client: JarvisFactoryClient,
        projects: [FactoryProject],
        onUpdated: (FactoryProject) -> Void
    ) async {
        guard !savingPolicy, value != policy else { return }
        policy = value
        await savePolicy(client: client, projects: projects, onUpdated: onUpdated)
    }

    func savePolicy(
        client: JarvisFactoryClient,
        projects: [FactoryProject],
        onUpdated: (FactoryProject) -> Void
    ) async {
        let value = policy
        let id = projectID
        guard !savingPolicy,
              let project = projects.first(where: { $0.id == id }),
              (savedPolicies[id] ?? project.policy) != value else {
            policySaveFailed = false
            return
        }
        savingPolicy = true
        policySaveFailed = false
        defer { savingPolicy = false }
        do {
            let updatedProject = try await client.updatePolicy(projectId: id, policy: value)
            savedPolicies[id] = value
            onUpdated(updatedProject)
        } catch {
            policySaveFailed = true
        }
    }

    /// One task per tap. The same draft keeps its submission id, so a retry after a failure cannot create twice.
    func create(client: JarvisFactoryClient, language: JarvisAppLanguage, onCreated: () -> Void) async {
        guard canCreate else { return }
        creating = true
        createFailed = false
        defer { creating = false }
        let draft = currentDraft
        let submission: FactoryTaskSubmission
        if let cachedSubmission = submissionsByDraft[draft] {
            submission = cachedSubmission
        } else {
            submission = FactoryTaskSubmission(
                projectId: draft.projectID,
                title: draft.title,
                request: draft.request,
                agent: draft.agent,
                modelOverride: draft.model,
                reasoningOverride: draft.reasoning
            )
            submissionsByDraft[draft] = submission
        }
        do {
            let task = try await client.createTask(submission)
            await JarvisFactoryLiveActivityController.update(task: task, language: language)
            submissionsByDraft[draft] = nil
            await JarvisAppCache.invalidateAll(.factory)
            title = ""
            request = ""
            model = ""
            reasoning = ""
            onCreated()
        } catch {
            createFailed = true
        }
    }

    private static func optionalValue(_ value: String) -> String? {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

private struct FactoryTaskDraft: Hashable {
    let projectID: String
    let title: String
    let request: String
    let agent: FactoryAgent
    let model: String?
    let reasoning: String?
}

/// The New task card, in place at the top of the Floor: the words, then the choices as chips.
struct FactoryNewTaskCard: View {
    @ObservedObject var draft: FactoryNewTaskModel
    let client: JarvisFactoryClient
    let projects: [FactoryProject]
    let copy: JarvisFactoryCopy
    let onPolicyUpdated: (FactoryProject) -> Void
    let onClose: () -> Void
    @FocusState private var focus: Field?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private enum Field { case title, request }

    /// The area scrolls here when a save or a create fails, so a failed paid submit is never out of sight.
    static let failureAnchor = "factory-newtask-failure"

    var body: some View {
        let palette = design.palette
        FactoryExpandedCard(
            header: AnyView(
                Text(copy.text(.newTask))
                    .jarvisType(.heading)
                    .foregroundStyle(palette.ink)
                    .frame(minHeight: JarvisFactoryLayout.closeTouch, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
            ),
            closeTitle: copy.text(.cancel),
            identifier: "factory.newTask",
            closeDisabled: draft.isBusy,
            onClose: onClose
        ) {
            VStack(alignment: .leading, spacing: 0) {
                if let from = draft.projectResetFrom, let to = projects.first(where: { $0.id == draft.projectID }) {
                    Text("Project changed to \(to.name). This draft was for \(from).")
                        .font(JarvisFont.font(size: 12, weight: .medium))
                        .foregroundStyle(palette.caution)
                        .padding(.horizontal, theme.spacing.medium)
                        .padding(.bottom, theme.spacing.xSmall)
                        .accessibilityIdentifier("factory.newTask.projectChanged")
                }
                VStack(alignment: .leading, spacing: theme.spacing.small) {
                    TextField(
                        copy.text(.titleField), text: $draft.title,
                        prompt: Text(copy.text(.titleField)).foregroundStyle(palette.inkFaint)
                    )
                    .font(JarvisFont.font(size: 16, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .tint(palette.accent)
                    .focused($focus, equals: .title)
                    .submitLabel(.next)
                    .onSubmit { focus = .request }
                    .frame(minHeight: JarvisFactoryLayout.fieldMinHeight)
                    .accessibilityIdentifier("factory.newTask.title")
                    TextField(
                        copy.text(.requestField), text: $draft.request,
                        prompt: Text(copy.text(.requestField)).foregroundStyle(palette.inkFaint), axis: .vertical
                    )
                    .font(JarvisFont.font(size: 14))
                    .foregroundStyle(palette.ink)
                    .tint(palette.accent)
                    .lineLimit(JarvisFactoryMetrics.multilineMinimumLines...JarvisFactoryMetrics.multilineMaximumLines)
                    .focused($focus, equals: .request)
                    .frame(maxWidth: .infinity, minHeight: JarvisFactoryLayout.fieldMinHeight, alignment: .topLeading)
                    .accessibilityIdentifier("factory.newTask.request")
                }
                .disabled(draft.creating)
                .padding(.horizontal, theme.spacing.medium)
                .padding(.vertical, theme.spacing.small)
                JarvisDivider()
                VStack(alignment: .leading, spacing: 0) {
                    chipRow(
                        label: copy.text(.projectLabel),
                        options: projects.map { (id: $0.id, title: $0.name) },
                        selected: draft.projectID,
                        identifier: "factory.newTask.project",
                        isDisabled: draft.savingPolicy || draft.creating
                    ) { draft.selectProject($0, in: projects) }
                    chipRow(
                        label: copy.text(.agentLabel),
                        options: FactoryAgent.allCases.map { (id: $0.rawValue, title: copy.agent($0)) },
                        selected: draft.agent.rawValue,
                        identifier: "factory.newTask.agent",
                        isDisabled: draft.creating
                    ) { value in
                        if let agent = FactoryAgent(rawValue: value) { draft.agent = agent }
                    }
                    modelRows
                    chipRow(
                        label: "Finish",
                        options: [
                            (id: FactoryProjectPolicy.deliverPullRequest.rawValue, title: copy.text(.deliverPullRequest)),
                            (id: FactoryProjectPolicy.completeWithoutDeployment.rawValue,
                             title: copy.text(.completeWithoutDeployment)),
                        ],
                        selected: draft.policy.rawValue,
                        identifier: "factory.newTask.policy",
                        isDisabled: draft.savingPolicy || draft.creating
                    ) { value in
                        guard let policy = FactoryProjectPolicy(rawValue: value) else { return }
                        Task {
                            await draft.setPolicy(policy, client: client, projects: projects, onUpdated: onPolicyUpdated)
                        }
                    }
                }
                .padding(.horizontal, theme.spacing.medium)
                .padding(.vertical, theme.spacing.xSmall)
                if draft.savingPolicy {
                    JarvisLoadingView(title: copy.text(.policySaving), size: .inline)
                        .padding(.horizontal, theme.spacing.medium)
                }
                if draft.policySaveFailed {
                    JarvisFailureNotice(
                        title: copy.text(.policySaveFailed),
                        actionTitle: copy.text(.retry)
                    ) {
                        Task { await draft.savePolicy(client: client, projects: projects, onUpdated: onPolicyUpdated) }
                    }
                    .id(Self.failureAnchor)
                }
                if draft.createFailed {
                    JarvisFailureNotice(title: copy.text(.createFailed))
                        .id(Self.failureAnchor)
                }
            }
        }
        .task { await draft.loadDeployments(client: client) }
        .onAppear { focus = focus ?? .title }
    }

    @ViewBuilder
    private var modelRows: some View {
        if draft.deployments.isEmpty {
            optionalField(copy.text(.modelOptional), text: $draft.model, identifier: "factory.newTask.model")
            optionalField(copy.text(.reasoningOptional), text: $draft.reasoning, identifier: "factory.newTask.reasoning")
        } else {
            chipRow(
                label: "Model",
                options: [(id: "", title: copy.text(.defaultOption))] + draft.modelNames.map { (id: $0, title: $0) },
                selected: draft.model,
                identifier: "factory.newTask.model",
                isDisabled: draft.creating
            ) { draft.selectModel($0) }
            chipRow(
                label: "Effort",
                options: [(id: "", title: copy.text(.defaultOption))]
                    + draft.reasoningEfforts.map { (id: $0, title: $0) },
                selected: draft.reasoning,
                identifier: "factory.newTask.reasoning",
                isDisabled: draft.creating
            ) { draft.reasoning = $0 }
        }
    }

    private func optionalField(_ title: String, text: Binding<String>, identifier: String) -> some View {
        let palette = design.palette
        return TextField(title, text: text, prompt: Text(title).foregroundStyle(palette.inkFaint))
            .font(JarvisFont.font(size: 14))
            .foregroundStyle(palette.ink)
            .tint(palette.accent)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .disabled(draft.creating)
            .frame(minHeight: JarvisFactoryLayout.fieldMinHeight)
            .accessibilityIdentifier(identifier)
    }

    private func chipRow(
        label: String,
        options: [(id: String, title: String)],
        selected: String,
        identifier: String,
        isDisabled: Bool,
        onSelect: @escaping (String) -> Void
    ) -> some View {
        HStack(spacing: theme.spacing.small) {
            Text(label)
                .font(JarvisFont.font(size: 12, weight: .medium))
                .foregroundStyle(design.palette.inkMuted)
                .frame(minWidth: JarvisFactoryLayout.formLabel, alignment: .leading)
                .fixedSize(horizontal: true, vertical: false)
            ScrollView(.horizontal) {
                HStack(spacing: theme.spacing.compact) {
                    ForEach(options, id: \.id) { option in
                        JarvisChip(
                            title: option.title,
                            isOn: option.id == selected,
                            identifier: "\(identifier).\(option.id)"
                        ) { onSelect(option.id) }
                    }
                }
            }
            .scrollIndicators(.hidden)
            .disabled(isDisabled)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(identifier)
        }
    }
}

/// The bar that replaces the tabs while the New task card is open: Dictate, Cancel and the one main action.
struct FactoryNewTaskBar: View {
    @ObservedObject var draft: FactoryNewTaskModel
    let copy: JarvisFactoryCopy
    let projects: [FactoryProject]
    let onCancel: () -> Void
    let onCreate: () -> Void
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        VStack(alignment: .trailing, spacing: theme.spacing.xSmall) {
            if let project = projects.first(where: { $0.id == draft.projectID }) {
                Text("Starts in \(project.name)")
                    .font(JarvisFont.font(size: 12, weight: .medium))
                    .foregroundStyle(design.palette.inkMuted)
                    .lineLimit(1)
                    .padding(.trailing, theme.spacing.large)
                    .accessibilityIdentifier("factory.newTask.startsIn")
            }
            bar
        }
    }

    private var bar: some View {
        JarvisFloatingBar(isHug: true, showsSearch: false) {
            JarvisIconButton(
                title: "Dictate",
                systemImage: "mic",
                identifier: "factory.newTask.dictate",
                isDisabled: true,
                hint: "Dictation is not available in the Factory yet.",
                showsBackground: false
            ) {}
            JarvisFloatingBarSeparator()
            JarvisFloatingBarButton(
                title: copy.text(.cancel),
                systemImage: nil,
                identifier: "factory.newTask.cancel",
                action: onCancel
            )
            .disabled(draft.creating)
            JarvisLabelledButton(
                title: copy.text(.createTask),
                identifier: "factory.newTask.create",
                isBusy: draft.creating,
                isDisabled: !draft.canCreate,
                isEmphasised: true,
                action: onCreate
            )
        }
        .padding(.bottom, theme.spacing.small)
    }
}
