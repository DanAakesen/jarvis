import JarvisCore
import SwiftUI

/// Dictate on Home (#2301): press, say one thing, stop. The words are written down by the shared dictation route and
/// sent once to `POST /capture`, which files them as a task, a note or an order to Jarvis. The answer is one line with
/// Undo. A retry sends the very same submission, so nothing is filed twice; an order whose outcome is unknown is never
/// sent again by the app.
@MainActor
@Observable
final class JarvisDictateCapture {
    enum Phase: Equatable {
        case idle
        /// Listening, then writing the words down; `ChatDictation` says which.
        case dictating
        case sending
        case filed(JarvisCaptureResult)
        case undoing(JarvisCaptureResult)
        case undone(String)
        case failed(JarvisCaptureFailure)
        case undoFailed(JarvisCaptureResult, JarvisCaptureFailure)
        /// Nothing usable was heard, or the microphone was refused.
        case notHeard
    }

    private(set) var phase: Phase = .idle
    /// The capture that did not get an answer, kept so Try again sends the same submission.
    private(set) var pending: JarvisCaptureRequest?
    @ObservationIgnored private var work: Task<Void, Never>?

    var isBusy: Bool {
        switch phase {
        case .dictating, .sending, .undoing: true
        default: false
        }
    }

    func start(dictation: ChatDictation, client: JarvisClient?) {
        guard !isBusy else { return }
        guard let client else {
            phase = .notHeard
            return
        }
        pending = nil
        phase = .dictating
        dictation.toggle(client: client) { [weak self] text in
            guard let self, self.phase == .dictating else { return }
            guard let request = JarvisCaptureRequest(text: text) else {
                self.phase = .failed(.invalid)
                return
            }
            self.send(request, client: JarvisCaptureClient(client: client))
        } failed: { [weak self] in
            guard let self, self.phase == .dictating else { return }
            self.phase = .notHeard
        }
    }

    /// The second press: stop listening and write the words down.
    func finish(dictation: ChatDictation) {
        guard phase == .dictating, dictation.isListening else { return }
        dictation.toggle(client: nil, update: { _ in }, failed: {})
    }

    func cancel(dictation: ChatDictation) {
        guard phase == .dictating else { return }
        dictation.stop()
        phase = .idle
    }

    func retry(client: JarvisClient?) {
        guard case .failed(let failure) = phase, failure.canRetryCapture, let pending, let client else { return }
        send(pending, client: JarvisCaptureClient(client: client))
    }

    func undo(client: JarvisClient?) {
        let result: JarvisCaptureResult
        switch phase {
        case .filed(let filed) where filed.undoable: result = filed
        case .undoFailed(let filed, let failure) where failure.canRetryUndo: result = filed
        default: return
        }
        guard let client else { return }
        phase = .undoing(result)
        let captures = JarvisCaptureClient(client: client)
        work = Task { [weak self] in
            do {
                let undone = try await captures.undo(result)
                self?.phase = .undone(undone.summary)
            } catch is CancellationError {
            } catch {
                self?.phase = .undoFailed(result, JarvisCaptureFailure(error))
            }
        }
    }

    func dismiss() {
        guard !isBusy else { return }
        pending = nil
        phase = .idle
    }

    private func send(_ request: JarvisCaptureRequest, client: JarvisCaptureClient) {
        pending = request
        phase = .sending
        work = Task { [weak self] in
            do {
                let result = try await client.capture(request)
                self?.pending = nil
                self?.phase = .filed(result)
            } catch is CancellationError {
            } catch {
                let failure = JarvisCaptureFailure(error)
                if !failure.canRetryCapture { self?.pending = nil }
                self?.phase = .failed(failure)
            }
        }
    }
}

/// The Dictate button beside the folded composer: the same glyph treatment on the composer's own glass. While
/// listening it becomes Stop.
struct JarvisDictateButton: View {
    let capture: JarvisDictateCapture
    @ObservedObject var dictation: ChatDictation
    let isDisabled: Bool
    let onStart: () -> Void

    var body: some View {
        let listening = capture.phase == .dictating && dictation.isListening
        JarvisComposerIconButton(
            title: listening ? "Stop and file" : "Dictate",
            systemImage: listening ? "stop.circle.fill" : JarvisIconName.waveformBadgePlus.rawValue,
            identifier: "today.capture",
            hint: listening ? "" : "Say one thing; Jarvis files it as a task, a note or an order.",
            isDisabled: isDisabled || (capture.isBusy && !listening),
            isBusy: (capture.phase == .dictating && dictation.isTranscribing) || capture.phase == .sending,
            action: { listening ? capture.finish(dictation: dictation) : onStart() }
        )
        .padding(JarvisChatScreenMetrics.chatComposerSpacing / 2)
        .background {
            Color.clear
                .jarvisComposerGlassSurface(isFocused: false)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

/// The one line Dictate answers with, above the composer: what it is doing, the server's own sentence once filed
/// (with Undo while that is possible), or an honest reason it did not go through.
struct JarvisDictateStatus: View {
    let capture: JarvisDictateCapture
    @ObservedObject var dictation: ChatDictation
    let client: JarvisClient?
    let onOpenChat: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        if capture.phase != .idle {
            HStack(alignment: .center, spacing: theme.spacing.small) {
                content
            }
            .padding(.horizontal, theme.spacing.medium)
            .padding(.vertical, theme.spacing.small)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                JarvisPanelBackground(shape: RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous),
                                      showsGlow: false)
            }
            .padding(.horizontal, theme.spacing.large)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("today.capture.status")
        }
    }

    @ViewBuilder
    private var content: some View {
        switch capture.phase {
        case .idle:
            EmptyView()
        case .dictating:
            if dictation.isListening {
                JarvisWaveform(levels: dictation.levels)
                    .frame(maxWidth: .infinity, maxHeight: JarvisControlMetrics.iconButtonVisible)
                    .accessibilityLabel("Listening")
                button("Cancel", identifier: "today.capture.cancel") { capture.cancel(dictation: dictation) }
                JarvisLabelledButton(title: "Done", identifier: "today.capture.done", isCompact: true, role: .primary) {
                    capture.finish(dictation: dictation)
                }
            } else {
                working("Writing it down")
            }
        case .sending:
            working("Filing it")
        case .undoing:
            working("Undoing")
        case .filed(let result):
            line(result.summary)
            if result.undoable {
                button("Undo", identifier: "today.capture.undo") { capture.undo(client: client) }
            }
            close
        case .undone(let summary):
            line(summary)
            close
        case .failed(let failure):
            line(failure.captureMessage, isProblem: true)
            if failure == .outcomeUnknown {
                button("Open Chat", identifier: "today.capture.chat") {
                    capture.dismiss()
                    onOpenChat()
                }
            } else if failure.canRetryCapture {
                button("Try again", identifier: "today.capture.retry") { capture.retry(client: client) }
            }
            close
        case .undoFailed(_, let failure):
            line(failure.undoMessage, isProblem: true)
            if failure.canRetryUndo {
                button("Try again", identifier: "today.capture.undo.retry") { capture.undo(client: client) }
            }
            close
        case .notHeard:
            line("Jarvis did not catch that. Nothing was saved.", isProblem: true)
            close
        }
    }

    private func working(_ text: String) -> some View {
        HStack(spacing: theme.spacing.small) {
            JarvisProgressIndicator(controlSize: .small)
            Text(text).jarvisType(.body).foregroundStyle(design.palette.ink)
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }

    private func line(_ text: String, isProblem: Bool = false) -> some View {
        Text(text)
            .jarvisType(.body)
            .foregroundStyle(isProblem ? design.palette.critical : design.palette.ink)
            .lineLimit(3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("today.capture.line")
    }

    private func button(_ title: String, identifier: String, action: @escaping () -> Void) -> some View {
        JarvisLabelledButton(title: title, identifier: identifier, isCompact: true, role: .ghost, action: action)
    }

    private var close: some View {
        JarvisComposerIconButton(title: "Close", systemImage: "xmark", identifier: "today.capture.close") {
            capture.dismiss()
        }
    }
}
