import Combine
import JarvisCore
import SwiftUI

/// The delivery summary that Home and the Delivery widgets share (#2688): the overview of up to three projects, read
/// through the cache the Factory page uses, with each project's board for the test labels. The backend reconciles
/// GitHub itself, so these are reads of one source and never a second one.
enum FactoryDeliveryLoader {
    static func projects(client: JarvisFactoryClient, force: Bool = false) async -> JarvisResolved<[FactoryProject]> {
        let repository: JarvisRepository<[FactoryProject]> = await JarvisAppCache.repository(
            .factory, scope: "projects"
        ) { try await client.fetchProjects(validator: $0) }
        return await repository.resolve(force: force)
    }

    static func load(client: JarvisFactoryClient, now: Date = Date(), force: Bool = false) async throws -> JarvisDeliveryLoad {
        try await FactoryDeliveryReader.load(
            now: now,
            projects: { await projects(client: client, force: force) },
            overview: { (projectID: String) async -> JarvisResolved<FactoryOverview> in
                let repository: JarvisRepository<FactoryOverview> = await JarvisAppCache.repository(
                    .factory, scope: "overview:\(projectID)"
                ) { try await client.fetchOverview(projectId: projectID, validator: $0) }
                return await repository.resolve(force: force)
            },
            board: { (projectID: String) async -> JarvisResolved<FactoryBoard> in
                let repository: JarvisRepository<FactoryBoard> = await JarvisAppCache.repository(
                    .factory, scope: projectID
                ) { try await client.fetchBoard(projectId: projectID, validator: $0) }
                return await repository.resolve(force: force)
            }
        )
    }
}

/// What the Home delivery card shows and whether it exists. Home keeps the order (`JarvisHomeSection.delivery`), the
/// session owns the one instance and this owns the data. A lost or signed-out account drops it at once.
@MainActor
final class FactoryDeliveryHomeModel: ObservableObject {
    @Published private(set) var state = FactoryDeliveryHomeState()
    private var accessChanges: AnyCancellable?

    init() {
        accessChanges = NotificationCenter.default.publisher(for: .jarvisAccountAccessChanged)
            .sink { [weak self] _ in MainActor.assumeIsolated { self?.state.clear() } }
#if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--ui-test-delivery") {
            let summary = JarvisDeliveryWidgetData(
                generatedAt: Date(), needsDan: 1, working: 1, queued: 0, done: 2,
                items: [.init(id: 10, title: "Synthetic decision", tone: .needsDan, line: "Choose a synthetic option.")]
            )
            let request = state.begin()
            state.finish(request, .success(JarvisDeliveryLoad(data: summary)))
        }
#endif
    }

    var isAvailable: Bool { state.isAvailable }

    /// Call when Home appears, when the app returns to the foreground and when account access changes. Without account
    /// access the summary is dropped, so nothing old stays on Home; without a client there is nothing to read.
    func load(client: JarvisFactoryClient?, force: Bool = false) async {
        guard !JarvisComposition.accountAccessSuspended else {
            state.clear()
            return
        }
        guard let client else { return }
        let request = state.begin()
        let result: Result<JarvisDeliveryLoad, any Error>
        do {
            result = .success(try await FactoryDeliveryLoader.load(client: client, force: force))
        } catch {
            result = .failure(error)
        }
        guard !Task.isCancelled else { return }
        state.finish(request, result)
    }
}

/// Keeps the Home delivery card current: when Home appears, when the app returns to the front, every minute while it
/// stays there and when account access changes. A modifier so Home's own body type does not grow. The UI-test fixture
/// loads once and never polls.
struct HomeDeliveryUpdates: ViewModifier {
    let delivery: FactoryDeliveryHomeModel
    let client: JarvisFactoryClient?
    let fixtureMode: Bool
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content
            .task(id: scenePhase == .active) {
                guard scenePhase == .active else { return }
                await delivery.load(client: client)
                guard !fixtureMode else { return }
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(60)) } catch { return }
                    guard scenePhase == .active else { continue }
                    await delivery.load(client: client)
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .jarvisAccountAccessChanged)) { _ in
                if scenePhase == .active { reload() }
            }
    }

    private func reload() {
        Task { await delivery.load(client: client) }
    }
}

/// The Home card for the delivery overview: the counts and the one piece of work that needs Dan, else the first one
/// that is working. It reads only; tapping hands over to the caller, which opens the Factory Floor.
struct FactoryDeliveryHomeCard: View {
    @ObservedObject var model: FactoryDeliveryHomeModel
    var language: JarvisAppLanguage = .default
    let onOpen: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        if model.isAvailable {
            Button(action: onOpen) {
                JarvisPanel(title: "Delivery") {
                    VStack(alignment: .leading, spacing: theme.spacing.small) {
                        if let data = model.state.data {
                            summary(data, isStale: model.state.isStale(at: Date()))
                        } else {
                            quiet("Delivery could not be loaded.")
                        }
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityHint("Opens the Factory")
            .accessibilityIdentifier("home.delivery")
        }
    }

    @ViewBuilder
    private func summary(_ data: JarvisDeliveryWidgetData, isStale: Bool) -> some View {
        FactoryDeliveryCounts(
            needsDan: data.needsDan, tests: data.tests ?? 0, working: data.working, queued: data.queued,
            done: data.done, wraps: true
        )
        if let item = data.items.first {
            attention(item)
        } else if !isStale && data.needsYouTotal == 0 {
            quiet("Nothing needs you.")
        }
        if isStale { freshness(data) }
    }

    private func attention(_ item: JarvisDeliveryWidgetData.Item) -> some View {
        let palette = design.palette
        let factory = JarvisPalette.shared.factoryColors
        let needsDan = item.tone == .needsDan
        let isTest = item.tone == .test
        return VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            Text("#\(item.id) \(item.title)")
                .font(JarvisFont.font(size: 14, weight: .medium))
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.leading)
                .lineLimit(2)
            Text(item.line)
                .font(JarvisFont.font(size: 12.5, weight: needsDan || isTest ? .medium : .regular))
                .foregroundStyle(
                    needsDan ? factory.color(.decision) : isTest ? factory.color(.test) : palette.inkMuted
                )
                .multilineTextAlignment(.leading)
                .lineLimit(2)
            if item.stepCount > 0 {
                JarvisStatusStrip(
                    segments: (0..<item.stepCount).map { index -> JarvisStatusDot.Tone in
                        index < item.stepsDone ? .factory(.done) : .off
                    }
                )
            }
        }
    }

    private func quiet(_ text: String) -> some View {
        Text(text)
            .font(JarvisFont.font(size: 13))
            .foregroundStyle(design.palette.inkMuted)
    }

    private func freshness(_ data: JarvisDeliveryWidgetData) -> some View {
        JarvisFreshness(
            state: .stale,
            text: FactoryOverviewCopy.freshness(
                isLastAvailable: model.state.isLastAvailable, isStale: true,
                checked: JarvisFactoryTime.checked(data.generatedAt, language: language)
            )
        )
    }
}
