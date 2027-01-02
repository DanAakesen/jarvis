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
    case menu, today, health, notes, agenda, tasks, homeMessage, logLift, logSession
    #if DEBUG
    case complications, taskDetail, taskEdit, personalNewTask
    #endif
}
struct WatchRoot: View {
    @EnvironmentObject private var model: WatchModel
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isLuminanceReduced) private var isDimmed
    @State private var path: [WatchRoute] = []
    @State private var pendingDictation = false
    @State private var heldLink = JarvisHeldLink<WatchAppLink>()
    /// The message the last `home-message` link named; the page it opens keeps that identity.
    @State private var linkedMessage: JarvisHomeBriefingRef?
    // The idle return: see `WatchGlanceReturn`. The marker is the last chat message when the person looked away, so
    // a reply that came in meanwhile is not hidden by the return.
    @State private var glanceReturn = WatchGlanceReturn()
    @State private var messageAtLeave: String?
    @State private var returnsToTop = 0
    init() {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains("--watch-fixture") else { return }
        var path: [WatchRoute] = []
        if arguments.contains("--watch-screen=menu") { path = [.menu] }
        if arguments.contains("--watch-screen=today") { path = [.today] }
        if arguments.contains("--watch-screen=health") { path = [.health] }
        if arguments.contains("--watch-screen=tasks") { path = [.tasks] }
        if arguments.contains("--watch-screen=personal-new-task") ||
            arguments.contains("--watch-screen=task-auto") ||
            arguments.contains("--watch-screen=task-manual") { path = [.personalNewTask] }
        if arguments.contains("--watch-screen=task-detail") { path = [.taskDetail] }
        if arguments.contains("--watch-screen=task-edit") { path = [.taskEdit] }
        if arguments.contains("--watch-screen=agenda") { path = [.agenda] }
        if arguments.contains("--watch-screen=notes") { path = [.notes] }
        if arguments.contains("--watch-screen=home-message") { path = [.homeMessage] }
        if arguments.contains("--watch-screen=complications") { path = [.complications] }
        if arguments.contains("--watch-screen=log-lift") { path = [.logLift] }
        if arguments.contains("--watch-screen=log-session") { path = [.logSession] }
        _path = State(initialValue: path)
        #endif
    }

    var body: some View {
        let shown = connection.notificationReceipt
        NavigationStack(path: $path) {
            WatchSessionView(pendingDictation: $pendingDictation, returnToTop: returnsToTop) { path.append(.menu) }
            .navigationDestination(for: WatchRoute.self) { route in
                switch route {
                case .menu: WatchMenuView().watchCaptureReady("menu")
                case .today: WatchTasksView(isTodayPage: true)
                case .health: WatchHealthPage()
                case .tasks: WatchTasksView()
                case .agenda: WatchAgendaView().watchCaptureReady("agenda")
                case .notes: WatchNotesView().watchCaptureReady("notes")
                case .homeMessage:
                    WatchHomeMessageView(opened: linkedMessage).id(linkedMessage).watchCaptureReady("home-message")
                case .logLift:
                    WatchLiftCaptureView {
                        path = []; Task { await model.startVoice() }
                    }.watchCaptureReady("log-lift")
                case .logSession: WatchSessionLogView().watchCaptureReady("log-session")
                #if DEBUG
                case .complications: WatchComplicationPreviewView().watchCaptureReady("complications")
                case .taskDetail:
                    WatchTaskDetailView(task: WatchPreview.captureTask(), revision: connection.taskRevision) { _ in }
                case .taskEdit: WatchPersonalTaskEditor(task: WatchPreview.captureTask()) { _ in }
                case .personalNewTask: WatchPersonalTaskEditor { _ in }
                #endif
                }
            }
        }
        // A new identity on sign-out tears down every pushed view and sheet, so no screen can keep the last account's data.
        .id(connection.signOutGeneration)
        .environment(\.jarvisThemeProfile, connection.themeProfile)
        .alert("Jarvis", isPresented: Binding(get: { model.error != nil }, set: { if !$0 { model.error = nil } })) {
            Button("OK") { model.error = nil }
        } message: { Text(model.error ?? "") }
        .alert(connection.notificationTitle(shown), isPresented: Binding(
            get: { shown != nil && model.error == nil && scenePhase != .background },
            set: { if !$0, let shown { connection.dismissNotification(shown.id) } }
        ), presenting: shown) { receipt in
            if let action = receipt.retry {
                Button("Retry") {
                    connection.receiveNotification(action, label: receipt.retryLabel, session: receipt.session,
                                                   unconfirmed: receipt.unconfirmed)
                }
            }
            if let action = receipt.confirmDelete, linkAccess == .open {
                Button("Delete task", role: .destructive) {
                    if linkAccess == .open {
                        connection.receiveNotification(action, label: receipt.retryLabel, session: receipt.session)
                    }
                }
            }
            if receipt.showTasks, linkAccess == .open {
                Button("Tasks") { if linkAccess == .open { path = [.tasks] } }
            }
            Button(receipt.confirmDelete == nil ? "OK" : "Cancel", role: .cancel) {}
        } message: { receipt in Text(receipt.message) }
        .onOpenURL { url in
            guard url.scheme?.lowercased() == "jarvis-watch" else { return }
            // An unknown address goes to Home, and goes through the same gate as every other link.
            let link = WatchAppLink(url: url) ?? .dashboard
            #if DEBUG
            WatchPreview.openedURL(url)
            #endif
            if link == .homeMessage { linkedMessage = WatchAppLink.messageRef(url) }
            receive(link)
        }
        // The Talk control (Action button) runs in this process and hands its link here; a cold start keeps it.
        .onAppear { WatchLinkInbox.shared.handler = { receive($0) } }
        .onChange(of: linkAccess) { _, access in applyHeld(heldLink.accessChanged(access, now: Date())) }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .background else { return }
            applyHeld(heldLink.movedToBackground())
            connection.sessionNeedsRecheck()
        }
        // Looking away is leaving the foreground or dimming; looking again is being active and lit.
        .onChange(of: scenePhase == .active && !isDimmed) { _, attending in
            attending ? attentionRegained() : attentionLost()
        }
        .onAppear { openPendingReplyNotification() }
        .onChange(of: connection.signOutGeneration) { _, _ in
            path = []
            linkedMessage = nil
            pendingDictation = false
            WatchLiftCaptureModel.shared.reset()
            WatchSessionLogModel.shared.reset()
            WatchActiveWork.shared.reset()
        }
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
        WatchLinkGate.access(isSignedOut: connection.isSignedOut, isSessionConfirmed: connection.sessionConfirmed)
    }
    /// A link that shows something chose the destination, so this wake does not also return to Home, whichever of the
    /// two came first.
    private func receive(_ link: WatchAppLink) {
        guard WatchLinkGate.needsGate(link) else { open(link); return }
        glanceReturn.receivedDestination()
        applyHeld(heldLink.receive(link, access: linkAccess, now: Date()))
        if heldLink.link != nil {
            Task {
                try? await Task.sleep(for: .seconds(JarvisHeldLink<WatchAppLink>.lifetime + 1))
                applyHeld(heldLink.expire(now: Date()))
            }
        }
    }
    private func applyHeld(_ outcome: JarvisHeldLinkOutcome<WatchAppLink>) {
        if case .open(let link) = outcome { open(link) }
    }
    private func open(_ link: WatchAppLink) {
        switch link {
        case .dictate: path = []; pendingDictation = true
        case .voice: path = []; Task { await model.startVoice() }
        case .today: path = [.today]
        case .health: path = [.health]
        case .notes: path = [.notes]
        case .homeMessage: path = [.homeMessage]
        // The session at its orb. Nothing starts. It is held to the same rule as the return after an idle pause: a
        // page with work in progress (an open form, a draft, Voice, a reply on its way) stays exactly as it is, so a
        // tap on the way past costs nothing.
        case .dashboard:
            guard WatchGlanceReturn.glanceLink(blockers: glanceBlockers(), isOnHome: path.isEmpty) == .returnToGlance else { return }
            path = []; returnsToTop += 1
        case .logLift: path = [.logLift]
        case .chat: path = []; model.revealsConversation = true
        case .endVoice: Task { await model.endVoice() }
        }
    }

    /// What is going on that a jump back to the orb would cut off, read from the model and the open pages.
    private func glanceBlockers(conversationMoved: Bool = false) -> WatchGlanceReturn.Blockers {
        WatchGlanceReturn.Blockers(
            voiceActive: model.voiceID != nil, startingVoice: model.startingVoice,
            dictating: model.dictationState != .idle, replyInFlight: model.busy, conversationMoved: conversationMoved,
            draft: model.draft, hasUnsentMessage: !model.unsentTurns.isEmpty,
            isEditing: WatchActiveWork.shared.isEditing, isCapturing: WatchActiveWork.shared.isCapturing)
    }

    private func attentionLost() {
        if !glanceReturn.isAway { messageAtLeave = model.messages.last?.id }
        glanceReturn.attentionLost(at: Date())
    }

    /// The person looks again. After a long enough pause the session's orb replaces whatever page was left open,
    /// unless something is going on there that the return would cut off.
    private func attentionRegained() {
        let moved = path.isEmpty && model.messages.last?.id != messageAtLeave
        guard glanceReturn.attentionRegained(at: Date(), blockers: glanceBlockers(conversationMoved: moved)) == .returnToGlance else { return }
        path = []
        returnsToTop += 1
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
        glanceReturn.receivedDestination()
        path = []
        Task { await model.openReplyTarget(target) }
    }
}
