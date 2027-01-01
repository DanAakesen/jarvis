import Combine
import JarvisCore
import SwiftUI

/// The delivery summary that Home and the Delivery widgets share (#2688): the overview of up to three projects, read
/// through the cache the Factory page uses, with each project's board for the test labels. The backend reconciles
/// GitHub itself, so these are reads of one source and never a second one.
enum FactoryDeliveryLoader {
    static func projects(
        client: JarvisFactoryClient, force: Bool = false, newerThan: Date? = nil, cacheOnly: Bool = false,
        revalidate: Bool = false
    ) async -> JarvisResolved<[FactoryProject]> {
        let repository: JarvisRepository<[FactoryProject]> = await JarvisAppCache.repository(
            .factory, scope: "projects"
        ) { try await client.fetchProjects(validator: $0) }
        return await repository.resolve(cacheOnly: cacheOnly, force: force, newerThan: newerThan, revalidate: revalidate)
    }

    static func load(
        client: JarvisFactoryClient, now: Date = Date(), force: Bool = false, newerThan: Date? = nil,
        cacheOnly: Bool = false, revalidate: Bool = false
    ) async throws -> JarvisDeliveryLoad {
        try await FactoryDeliveryReader.load(
            now: now,
            projects: {
                await projects(client: client, force: force, newerThan: newerThan, cacheOnly: cacheOnly, revalidate: revalidate)
            },
            overview: { (projectID: String) async -> JarvisResolved<FactoryOverview> in
                let repository: JarvisRepository<FactoryOverview> = await JarvisAppCache.repository(
                    .factory, scope: JarvisFactoryClient.overviewCacheScope(projectID),
                    refreshTimeout: JarvisFactoryClient.readTimeout
                ) { try await client.fetchOverview(projectId: projectID, validator: $0) }
                return await repository.resolve(cacheOnly: cacheOnly, force: force, newerThan: newerThan, revalidate: revalidate)
            },
            board: { (projectID: String) async -> JarvisResolved<FactoryBoard> in
                let repository: JarvisRepository<FactoryBoard> = await JarvisAppCache.repository(
                    .factory, scope: projectID, refreshTimeout: JarvisFactoryClient.readTimeout
                ) { try await client.fetchBoard(projectId: projectID, validator: $0) }
                return await repository.resolve(cacheOnly: cacheOnly, force: force, newerThan: newerThan, revalidate: revalidate)
            },
            answered: { report in await MainActor.run { JarvisFactoryVerdicts.shared.answering(report) } }
        )
    }
}

/// What the Home delivery card shows and whether it exists. Home keeps the order (`JarvisHomeSection.delivery`), the
/// session owns the one instance and this owns the data. A lost or signed-out account drops it at once.
@MainActor
final class FactoryDeliveryHomeModel: ObservableObject {
    @Published private(set) var state = FactoryDeliveryHomeState()
    private var accessChanges: AnyCancellable?
    private var refusals: AnyCancellable?

    init() {
        accessChanges = NotificationCenter.default.publisher(for: .jarvisAccountAccessChanged)
            .sink { [weak self] _ in MainActor.assumeIsolated { self?.state.clear() } }
        refusals = NotificationCenter.default.publisher(for: .jarvisFactoryAccessWithdrawn)
            .sink { [weak self] _ in MainActor.assumeIsolated { self?.state.refuse() } }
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

    /// Call when Home appears, when the app returns to the foreground and when account access changes. `opening`
    /// shows the copy on the phone at once, marked as updating, and reads again unless that copy was asked for just
    /// now, as by the launch warm-up or a Factory visit. Without account access the summary is dropped, so nothing old
    /// stays on Home; without a client there is nothing to read.
    func load(client: JarvisFactoryClient?, force: Bool = false, opening: Bool = false) async {
        guard !JarvisComposition.accountAccessSuspended else {
            state.clear()
            return
        }
        guard let client else { return }
        let since = opening ? Date().addingTimeInterval(-FactoryReadPolicy.homeOpeningAge) : nil
        let request = state.begin(opening: opening)
        // The kept copy, with tests just answered taken out, shows at once while the read runs.
        if opening, !state.requiresRevalidation,
           let cached = try? await FactoryDeliveryLoader.load(client: client, cacheOnly: true) {
            state.showCached(cached, for: request)
        }
        let result: Result<JarvisDeliveryLoad, any Error>
        do {
            result = .success(try await FactoryDeliveryLoader.load(
                client: client, force: force, newerThan: since, revalidate: state.requiresRevalidation
            ))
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
                await delivery.load(client: client, opening: true)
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
        Task { await delivery.load(client: client, opening: true) }
    }
}

/// The Home card for delivery: what waits for Dan's decision and for his test, and the one to open first. Working,
/// queued and done stay in the Factory. It reads only; each row opens that work in the Factory.
struct FactoryDeliveryHomeCard: View {
    @ObservedObject var model: FactoryDeliveryHomeModel
    var language: JarvisAppLanguage = .default
    /// nil opens the Factory as it is.
    let onOpen: (FactoryWorkFocus?) -> Void
    let onRetry: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
    }

    var body: some View {
        if model.isAvailable {
            JarvisPanel(title: copy(.sectionDelivery), isFlush: true) {
                if let data = model.state.data {
                    let isStale = model.state.isStale(at: Date())
                    let isUpdating = model.state.isUpdating
                    content(JarvisHomeDelivery(data), scope: data.scope, isStale: isStale || isUpdating)
                    if isUpdating {
                        JarvisFreshness(state: .partial, text: copy(.deliveryUpdating))
                            .padding(.horizontal, theme.spacing.large)
                            .padding(.bottom, theme.spacing.medium)
                            .accessibilityIdentifier("home.delivery.updating")
                    } else if isStale {
                        freshness(data)
                            .padding(.horizontal, theme.spacing.large)
                            .padding(.bottom, theme.spacing.medium)
                    }
                } else {
                    JarvisFailureNotice(title: copy(.deliveryLoadFailed), actionTitle: copy(.retry), action: onRetry)
                }
            }
            .accessibilityIdentifier("home.delivery")
        }
    }

    @ViewBuilder
    private func content(_ delivery: JarvisHomeDelivery, scope: JarvisProjectScope?, isStale: Bool) -> some View {
        if delivery.decisions > 0 || delivery.tests > 0 {
            let layout = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(spacing: theme.spacing.small))
                : AnyLayout(HStackLayout(spacing: theme.spacing.small))
            layout {
                if delivery.decisions > 0 {
                    JarvisCountLink(
                        title: delivery.decisions == 1
                            ? copy(.deliveryOneDecision)
                            : JarvisTodayLocalization.string(.deliveryDecisions, count: delivery.decisions, language: language),
                        role: .decision, isEmphasised: true, identifier: "home.delivery.decisions",
                        hint: copy(.deliveryOpenHint)
                    ) { onOpen(delivery.focus(on: .needsDan)) }
                }
                if delivery.tests > 0 {
                    JarvisCountLink(
                        title: JarvisTodayLocalization.string(.deliveryTests, count: delivery.tests, language: language),
                        role: .test, identifier: "home.delivery.tests", hint: copy(.deliveryOpenHint)
                    ) { onOpen(delivery.focus(on: .test)) }
                }
            }
            .padding(theme.spacing.medium)
            if let item = delivery.next {
                JarvisDivider()
                next(item, in: delivery)
            }
            if let scope {
                JarvisDivider()
                scopeRow(JarvisTodayLocalization.string(.deliveryScope, text: scope.text, language: language))
            }
        } else if let scope {
            // Part of the projects can never say that nothing needs him anywhere.
            scopeRow(isStale
                ? JarvisTodayLocalization.string(.deliveryScope, text: scope.text, language: language)
                : JarvisTodayLocalization.string(.deliveryQuietScoped, text: scope.text, language: language))
        } else {
            // An old copy cannot say that nothing needs him.
            HStack(spacing: theme.spacing.small) {
                if !isStale {
                    Text(copy(.deliveryQuiet))
                        .font(JarvisFont.font(size: 13))
                        .foregroundStyle(design.palette.inkMuted)
                }
                Spacer(minLength: 0)
                openButton(copy(.deliveryOpenFactory))
            }
            .padding(.leading, theme.spacing.large)
            .padding(.trailing, theme.spacing.small)
        }
    }

    private func scopeRow(_ text: String) -> some View {
        HStack(spacing: theme.spacing.small) {
            Text(text)
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(design.palette.inkMuted)
                .multilineTextAlignment(.leading)
                .accessibilityIdentifier("home.delivery.scope")
            Spacer(minLength: 0)
            openButton(copy(.deliveryAllProjects))
        }
        .padding(.leading, theme.spacing.large)
        .padding(.trailing, theme.spacing.small)
    }

    /// Opens the Factory on every project.
    private func openButton(_ title: String) -> some View {
        Button(title) { onOpen(nil) }
            .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
            .frame(minHeight: theme.size.touchTarget)
            .accessibilityIdentifier("home.delivery.open")
    }

    private func next(_ item: JarvisDeliveryWidgetData.Item, in delivery: JarvisHomeDelivery) -> some View {
        let isTest = item.tone == .test
        var details = [copy(isTest ? .deliveryReady : .deliveryDecide)]
        if isTest, item.line.hasPrefix(FactoryAwaitingTest.failedChecks) { details.append(copy(.deliveryChecksFailed)) }
        if let area = item.area { details.append(area) }
        return Button {
            onOpen(delivery.focus(on: item.tone, projectID: item.projectId, issue: item.id))
        } label: {
            HStack(spacing: theme.spacing.small) {
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text(JarvisHomeDelivery.headline(item.title))
                        .font(JarvisFont.font(size: 14, weight: .medium))
                        .foregroundStyle(design.palette.ink)
                        .multilineTextAlignment(.leading)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    HStack(spacing: theme.spacing.compact) {
                        JarvisStatusDot(tone: .factory(isTest ? .test : .decision))
                        Text(details.joined(separator: " \u{00b7} "))
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(design.palette.inkMuted)
                            .multilineTextAlignment(.leading)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                JarvisIcon(.chevronRight)
                    .font(JarvisFont.font(size: 11, weight: .semibold))
                    .foregroundStyle(design.palette.inkFaint)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.vertical, theme.spacing.small)
            .frame(minHeight: theme.size.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint(copy(.deliveryOpenHint))
        .accessibilityIdentifier("home.delivery.item")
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
