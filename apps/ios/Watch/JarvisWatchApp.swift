import AVFoundation
import Combine
import JarvisCore
import SwiftUI
import WatchKit

@main
struct JarvisWatchApp: App {
    @WKApplicationDelegateAdaptor(WatchAppDelegate.self) private var delegate
    @StateObject private var model = WatchModel()

    init() { WatchFonts.register() }

    var body: some Scene {
        WindowGroup {
            WatchRoot().environmentObject(model).environmentObject(model.connection)
                .tint(JarvisPalette.shared.primaryDarkColor)
        }
    }
}

enum WatchRoute: String, Hashable {
    case chat, startChat, menu, tasks, health, workouts, lifts, factory, agenda, bodyFat, notes, home, nutrition, logLift
    #if DEBUG
    case complications, logLiftComplication, taskDetail, taskEdit, personalNewTask, project, factoryNewTask, newLift
    #endif
}
struct WatchRoot: View {
    @EnvironmentObject private var model: WatchModel
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.scenePhase) private var scenePhase
    @State private var path: [WatchRoute] = []
    @State private var pendingDictation = false
    @State private var heldLink = JarvisHeldLink<WatchAppLink>()
    init() {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains("--watch-fixture") else { return }
        var path: [WatchRoute] = []
        if arguments.contains("--watch-screen=chat") { path = [.chat] }
        if arguments.contains("--watch-screen=start-chat") { path = [.startChat] }
        if arguments.contains("--watch-screen=actions") { path = [.menu] }
        if arguments.contains("--watch-screen=health") { path = [.health] }
        if arguments.contains("--watch-screen=tasks") { path = [.tasks] }
        if arguments.contains("--watch-screen=personal-new-task") ||
            arguments.contains("--watch-screen=task-auto") ||
            arguments.contains("--watch-screen=task-manual") { path = [.personalNewTask] }
        if arguments.contains("--watch-screen=task-detail") { path = [.taskDetail] }
        if arguments.contains("--watch-screen=task-edit") { path = [.taskEdit] }
        if arguments.contains("--watch-screen=agenda") { path = [.agenda] }
        if arguments.contains("--watch-screen=body-fat") { path = [.bodyFat] }
        if arguments.contains("--watch-screen=notes") { path = [.notes] }
        if arguments.contains("--watch-screen=home") { path = [.home] }
        if arguments.contains("--watch-screen=nutrition") { path = [.nutrition] }
        if arguments.contains("--watch-screen=complications") { path = [.complications] }
        if arguments.contains("--watch-screen=lifts") { path = [.lifts] }
        if arguments.contains("--watch-screen=new-lift") { path = [.newLift] }
        if arguments.contains("--watch-screen=new-task") { path = [.factoryNewTask] }
        if arguments.contains("--watch-screen=project") { path = [.project] }
        if arguments.contains("--watch-screen=log-lift") { path = [.logLift] }
        if arguments.contains("--watch-screen=log-lift-complication") { path = [.logLiftComplication] }
        _path = State(initialValue: path)
        #endif
    }

    var body: some View {
        NavigationStack(path: $path) {
            WatchHomeView(voiceActive: model.voiceID != nil)
            .navigationDestination(for: WatchRoute.self) { route in
                switch route {
                case .chat: WatchChatView(dictate: dictate, pendingDictation: $pendingDictation).watchCaptureReady("chat")
                case .startChat:
                    WatchStartChatView(
                        talk: { path = [.chat]; Task { await model.startVoice() } },
                        dictate: { path = [.chat]; pendingDictation = true },
                        write: { path = [.chat] }
                    )
                    .watchCaptureReady("start-chat")
                case .menu:
                    menu.watchCaptureReady("actions")
                case .health:
                    let now = Date()
                    JarvisThemeVStack(alignment: .leading, spacing: .xxSmall) {
                        WatchHealthView(entry: .init(date: now, health: connection.snapshot))
                        if let health = connection.snapshot, Calendar.current.isDate(now, inSameDayAs: health.dayStart),
                           !health.stepsAreCurrent(at: now) {
                            WatchSnapshotAge(date: health.stepsAsOf)
                        }
                    }
                    .frame(height: 100).navigationTitle("Health")
                    .task { await connection.refresh() }
                    .watchCaptureReady("health")
                case .tasks: WatchTasksView()
                case .workouts: WatchHealthList(lifts: false)
                case .lifts: WatchHealthList(lifts: true)
                case .factory: WatchFactoryView()
                case .agenda: WatchAgendaView().watchCaptureReady("agenda")
                case .bodyFat: WatchBodyFatView().watchCaptureReady("body-fat")
                case .notes: WatchNotesView().watchCaptureReady("notes")
                case .home: WatchHomeBriefView().watchCaptureReady("home")
                case .nutrition: WatchNutritionView().watchCaptureReady("nutrition")
                case .logLift:
                    WatchLiftCaptureView {
                        path.append(.chat); Task { await model.startVoice() }
                    }.watchCaptureReady("log-lift")
                #if DEBUG
                case .complications: WatchComplicationPreviewView().watchCaptureReady("complications")
                case .logLiftComplication:
                    WatchLogLiftComplicationView().frame(width: 52, height: 52)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .navigationTitle("Log lift")
                        .watchCaptureReady("log-lift-complication")
                case .taskDetail: WatchTaskDetailView(task: WatchPreview.captureTask()) { _ in }
                case .taskEdit: WatchPersonalTaskEditor(task: WatchPreview.captureTask()) { _ in }
                case .personalNewTask: WatchPersonalTaskEditor { _ in }
                case .newLift: WatchLiftEditor { }
                case .project:
                    if let project = try? WatchPreview.project() { WatchFactoryTasks(project: project) }
                case .factoryNewTask:
                    if let project = try? WatchPreview.project() { WatchFactoryTaskEditor(project: project) { } }
                #endif
                }
            }
        }
        .environment(\.jarvisThemeProfile, connection.themeProfile)
        .alert("Jarvis", isPresented: Binding(get: { model.error != nil }, set: { if !$0 { model.error = nil } })) {
            Button("OK") { model.error = nil }
        } message: { Text(model.error ?? "") }
        .onOpenURL { url in
            guard url.scheme?.lowercased() == "jarvis-watch" else { return }
            // An unknown address opens the Menu, and goes through the same gate as every other link.
            let link = WatchAppLink(url: url) ?? .menu
            #if DEBUG
            WatchPreview.openedURL(url)
            #endif
            guard WatchLinkGate.needsGate(link) else { open(link); return }
            applyHeld(heldLink.receive(link, access: linkAccess, now: Date()))
            if heldLink.link != nil {
                Task {
                    try? await Task.sleep(for: .seconds(JarvisHeldLink<WatchAppLink>.lifetime + 1))
                    applyHeld(heldLink.expire(now: Date()))
                }
            }
        }
        .onChange(of: linkAccess) { _, access in applyHeld(heldLink.accessChanged(access, now: Date())) }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .background else { return }
            applyHeld(heldLink.movedToBackground())
            connection.sessionNeedsRecheck()
        }
        .onAppear { openPendingReplyNotification() }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisWatchReplyNotificationOpened)) { _ in
            openPendingReplyNotification()
        }
        .onChange(of: model.busy) { _, busy in
            if !busy { Task { await model.routePendingReplyIfPossible() } }
        }
        .onChange(of: model.startingVoice) { _, starting in
            if !starting { Task { await model.routePendingReplyIfPossible() } }
        }
        .onChange(of: model.voiceID) { _, voiceID in
            if voiceID == nil { Task { await model.routePendingReplyIfPossible() } }
        }
        .onChange(of: model.dictationState) { _, dictationState in
            if dictationState == .idle { Task { await model.routePendingReplyIfPossible() } }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification).receive(on: DispatchQueue.main)) { notification in
            guard notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue else { return }
            let reason = notification.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt
            if model.voiceID != nil { model.handleVoiceAudioInterruption(reason: reason) }
            if model.dictationState != .idle { model.interruptDictation() }
        }
        .onReceive(audioRouteChanges, perform: recoverAudioRoute)
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await WatchStepsMonitor.shared.requestAccessIfNeeded()
            while !Task.isCancelled {
                await WatchStepsMonitor.shared.refresh()
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
            }
        }
        .task(id: scenePhase) {
            if scenePhase == .active {
                await model.reconcileVoice()
                await model.routePendingReplyIfPossible()
                await connection.maintainConnection()
            }
        }
        .onChange(of: connection.reachable) { _, reachable in
            if reachable {
                Task {
                    await model.reconcileVoice()
                    await model.routePendingReplyIfPossible()
                }
            } else {
                model.recoverVoiceConnection()
            }
        }
    }
    /// A widget or complication link waits here until the iPhone has confirmed it is signed in. While that is unknown
    /// (not yet read, or the read failed) the link is held and dropped after a minute; signed out, it is dropped at
    /// once. The screen already shows the signed-out state, and nothing starts.
    private var linkAccess: JarvisLinkAccess {
        WatchLinkGate.access(isSignedOut: model.isSignedOut, isSessionConfirmed: connection.sessionConfirmed)
    }
    private func applyHeld(_ outcome: JarvisHeldLinkOutcome<WatchAppLink>) {
        if case .open(let link) = outcome { open(link) }
    }
    private func open(_ link: WatchAppLink) {
        switch link {
        case .dictate: path = [.chat]; pendingDictation = true
        case .voice: path = [.chat]; Task { await model.startVoice() }
        case .tasks: path = [.tasks]
        case .health: path = [.health]
        case .agenda: path = [.agenda]
        case .bodyFat: path = [.bodyFat]
        case .notes: path = [.notes]
        case .home: path = [.home]
        case .nutrition: path = [.nutrition]
        case .dashboard: path = []
        case .logLift: path = [.logLift]
        case .chat: path = [.chat]
        case .menu: path = [.menu]
        case .endVoice: Task { await model.endVoice() }
        }
    }
    private var audioRouteChanges: some Publisher<Notification, Never> {
        NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)
            .merge(with: NotificationCenter.default.publisher(for: .AVAudioEngineConfigurationChange))
            .receive(on: DispatchQueue.main)
    }

    private func recoverAudioRoute(_ notification: Notification) {
        if notification.name == AVAudioSession.routeChangeNotification {
            model.handleAudioRouteChange(reason: notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt)
        } else if let engine = notification.object as? AVAudioEngine {
            model.handleAudioRouteChange(changedEngine: engine)
        }
    }

    private func openPendingReplyNotification() {
        guard let target = JarvisReplyNotificationTarget.pending()
            ?? JarvisReplyNotificationTarget.active() else {
            return
        }
        path = [.chat]
        Task { await model.openReplyTarget(target) }
    }

    private var menu: some View {
        ScrollView {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                menuGroup("Daily") {
                    menuLink("Agenda", "calendar", .agenda)
                    menuLink("Tasks", "checklist", .tasks)
                    menuLink("Notes", "note.text", .notes)
                    menuLink("Home brief", "sunrise", .home)
                }
                menuGroup("Health") {
                    menuLink("Log lift", "plus.circle", .logLift)
                    menuLink("Workouts", "figure.run", .workouts)
                    menuLink("Manage lifts", "dumbbell", .lifts)
                    menuLink("Nutrition", "fork.knife", .nutrition)
                    menuLink("Body Fat", "chart.line.uptrend.xyaxis", .bodyFat)
                    menuLink("Health summary", "heart", .health)
                }
                menuLink("Factory", "chevron.left.forwardslash.chevron.right", .factory)
            }.padding(.horizontal, 3)
        }
        .navigationTitle("Menu")
    }

    @Environment(\.dynamicTypeSize) private var menuTypeSize

    private func menuGroup<Content: View>(_ title: LocalizedStringKey, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.headline).accessibilityAddTraits(.isHeader)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 44), spacing: 6, alignment: .topLeading),
                                     count: menuTypeSize.isAccessibilitySize ? 1 : 2), spacing: 6) {
                content()
            }
        }
    }

    private func menuLink(_ title: LocalizedStringKey, _ symbol: String, _ route: WatchRoute) -> some View {
        NavigationLink(value: route) {
            VStack(alignment: .leading, spacing: 5) {
                Image(systemName: symbol)
                    .foregroundStyle(JarvisPalette.shared.primaryDarkColor).accessibilityHidden(true)
                Text(title).font(.system(.caption, design: .rounded, weight: .semibold))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .jarvisPadding(.compact)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .modifier(WatchSurface(radius: 14))
        }.buttonStyle(.plain)
    }

    private func dictate() {
        Task { await model.startDictation() }
    }
}
