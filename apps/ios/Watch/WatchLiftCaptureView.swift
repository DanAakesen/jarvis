import Combine
import Foundation
import JarvisCore
import SwiftUI

@MainActor
final class WatchLiftCaptureModel: ObservableObject {
    static let shared = WatchLiftCaptureModel()
    @Published private(set) var draft = WatchLiftCaptureDraft()
    @Published private(set) var error: String?
    @Published private(set) var storageAvailable = true
    private var store: WatchLiftCaptureStore?
    /// Every write below is refused while signed out: a request that failed because of the sign-out resumes after the
    /// drafts were deleted, and must not write the file back.
    private var signedOut: Bool { WatchConnection.shared.isSignedOut }

    init() {
        do {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--watch-fixture") {
                draft = WatchLiftCaptureFixture.draft()
                return
            }
            #endif
            let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                       appropriateFor: nil, create: true)
            let store = try WatchLiftCaptureStore(fileURL: directory.appendingPathComponent("lift-capture.json"))
            self.store = store
            draft = store.draft
        } catch { storageFailure() }
    }

    func updateText(_ text: String) {
        guard storageAvailable, !signedOut else { return }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") {
            draft.updateText(text)
            return
        }
        #endif
        do { try store?.updateText(text); sync() } catch {
            draft.updateText(text)
            storageFailure()
        }
    }

    func save(connection: WatchConnection) async {
        guard storageAvailable, connection.reachable, !connection.isSignedOut else { return }
        let submission: JarvisLiftCaptureRequest
        do {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--watch-fixture") {
                guard let request = draft.beginSubmission(reachable: connection.reachable) else { return }
                submission = request
            } else {
                guard let request = try store?.beginSubmission(reachable: connection.reachable) else { return }
                submission = request
                sync()
            }
            #else
            guard let request = try store?.beginSubmission(reachable: connection.reachable) else { return }
            submission = request
            sync()
            #endif
        } catch { storageFailure(); return }
        error = nil
        do {
            // Wire IDs identify individual attempts; the durable operation key
            // lives in the body and survives reconnects and clarifying edits.
            let reply = try await connection.request(.init(action: .captureLift, data: WatchCodec.encode(submission)))
            guard let data = reply.data else { throw WatchFailure.failed }
            let result = try JSONDecoder().decode(JarvisLiftCaptureResult.self, from: data)
            guard !signedOut else { return }
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--watch-fixture") {
                draft.receive(result)
                return
            }
            #endif
            do { try store?.receive(result); sync() } catch { storageFailure() }
        } catch {
            if signedOut || (error as? WatchFailure) == .signInRequired { return }
            self.error = (error as? WatchFailure)?.message ?? "Could not confirm the save. Retry the same lift when connected."
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--watch-fixture") {
                draft.failSubmission()
                return
            }
            #endif
            do { try store?.failSubmission(); sync() } catch { storageFailure() }
        }
    }

    /// Sign-out drops the pending lift: its file is already removed, so start from an empty draft.
    func reset() {
        error = nil
        storageAvailable = true
        draft = WatchLiftCaptureDraft()
        store = nil
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") { return }
        #endif
        if let directory = try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                        appropriateFor: nil, create: true),
           let fresh = try? WatchLiftCaptureStore(fileURL: directory.appendingPathComponent("lift-capture.json")) {
            store = fresh
        } else { storageFailure() }
    }

    func startAnother() {
        guard storageAvailable, !signedOut else { return }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") {
            draft.startAnother()
            return
        }
        #endif
        do { try store?.startAnother(); sync(); error = nil } catch { storageFailure() }
    }

    private func sync() {
        if let store { draft = store.draft }
    }
    private func storageFailure() {
        storageAvailable = false
        error = "Could not preserve this draft safely. Restart Jarvis on your Watch before saving. Your pending lift has not been replaced."
    }
}

struct WatchLiftCaptureView: View {
    @EnvironmentObject private var connection: WatchConnection
    @EnvironmentObject private var model: WatchModel
    @StateObject private var capture = WatchLiftCaptureModel.shared
    var voice: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                if connection.isSignedOut {
                    WatchStateView.signedOut(retry: { Task { await connection.recheckSession() } })
                } else if case .saved(let entry, _) = capture.draft.result, capture.draft.phase == .saved {
                    WatchStateView(icon: .checkmarkCircleFill, title: "Saved", message: nil)
                    WatchFactRow(label: entry.exerciseName,
                                 value: "\(entry.weightKg.formatted()) kg · \(entry.reps) reps × \(entry.sets) sets")
                    WatchPill(title: "Log another lift", kind: .go, isEnabled: capture.storageAvailable,
                              action: capture.startAnother)
                } else if capture.draft.phase == .deleted {
                    WatchStateView(icon: .tray, title: "Lift deleted",
                                   message: "This lift was deleted. Check history before starting a new lift.")
                    if !capture.draft.text.isEmpty { WatchNote(text: capture.draft.text) }
                    WatchPill(title: "Log another lift", kind: .go, isEnabled: capture.storageAvailable,
                              action: capture.startAnother)
                } else {
                    entry
                }
                if let error = capture.error, !connection.isSignedOut { WatchNote(text: error, kind: .critical) }
                if !connection.reachable && !connection.isSignedOut {
                    WatchNote(text: "Open Jarvis on your iPhone to connect. Nothing is sent offline.", kind: .caution)
                }
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle("Log lift")
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder private var entry: some View {
        WatchTextInput(title: "Lift details", text: Binding(
            get: { capture.draft.text },
            set: { capture.updateText($0) }
        ), multiline: true)
        .disabled(!capture.draft.canEdit || !capture.storageAvailable)
        if capture.draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            WatchNote(text: "Enter exercise, weight and reps. Sets are optional.")
        } else if capture.draft.text.utf16.count > JarvisLiftCaptureRequest.maximumTextUTF16Count ||
                    capture.draft.text.utf8.count > JarvisLiftCaptureRequest.maximumTextBytes {
            WatchNote(text: "Use up to 2,000 characters.", kind: .caution)
        } else if JarvisLiftCaptureRequest.containsUnsupportedCharacters(in: capture.draft.text) {
            WatchNote(text: "Remove unsupported invisible characters.", kind: .caution)
        }
        if case .needsDetails(let question) = capture.draft.result {
            WatchNote(text: question, kind: .caution)
        }
        if capture.draft.phase == .uncertain {
            WatchNote(text: "Save not confirmed. Retry checks the same lift; details stay locked to prevent duplicates.",
                      kind: .caution)
        }
        WatchPill(title: capture.draft.phase == .submitting ? "Saving…" : saveTitle, kind: .go,
                  isEnabled: !(!capture.draft.canSubmit || !capture.storageAvailable || !connection.reachable
                               || model.voiceID != nil)) {
            Task { await capture.save(connection: connection) }
        }
        WatchPill(title: "Voice", icon: .micFill,
                  isEnabled: !(!connection.reachable || capture.draft.phase == .submitting
                               || capture.draft.phase == .uncertain),
                  action: voice)
        if model.voiceID != nil {
            WatchNote(text: "End voice before saving a typed lift.", kind: .caution)
        }
    }

    private var saveTitle: String {
        capture.draft.phase == .uncertain ? "Retry save" : "Save"
    }
}
struct WatchLogLiftShortcut: View {
    var body: some View {
        NavigationLink(value: WatchRoute.logLift) {
            WatchRow {
                HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
                    JarvisIcon(.plus).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.accentInk)
                    Text("Log lift").watchType(.rowTitle).foregroundStyle(WatchColor.ink)
                }
            }
        }.buttonStyle(.plain).accessibilityIdentifier("watch.logLift")
    }
}
