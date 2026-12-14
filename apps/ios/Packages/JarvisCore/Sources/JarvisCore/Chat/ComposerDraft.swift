import Foundation
import Observation

/// A submitted editor is a different input session from the next draft. Text-input
/// systems may deliver a final edit after submit; that edit must not restore it.
public struct ComposerDraft: Equatable, Sendable {
    public private(set) var text: String
    public private(set) var revision = UUID()

    public init(text: String = "") { self.text = text }

    public mutating func replace(with text: String) { self.text = text }

    public mutating func appendDictation(_ transcript: String) {
        guard !transcript.isEmpty else { return }
        if let last = text.last, !last.isWhitespace { text.append(" ") }
        text.append(transcript)
    }

    public mutating func edit(_ text: String, revision: UUID) {
        guard revision == self.revision else { return }
        self.text = text
    }

    public mutating func consume() -> String {
        let submitted = text
        revision = UUID()
        text = ""
        return submitted
    }

    /// Put back an unacknowledged send without overwriting a newer draft.
    @discardableResult
    public mutating func restore(_ submitted: String, revision: UUID) -> Bool {
        guard revision == self.revision, text.isEmpty else { return false }
        text = submitted
        return true
    }
}

/// Chat observes text edits in the composer, not through its transcript model.
@MainActor
@Observable
public final class ChatComposerDraft {
    public var value = ComposerDraft() {
        didSet {
            if oldValue.revision == value.revision, oldValue.text != value.text { onEdit?(value.text) }
            let containsText = value.text.unicodeScalars.contains { !CharacterSet.whitespacesAndNewlines.contains($0) }
            if containsText != hasMessage { hasMessage = containsText }
        }
    }

    @ObservationIgnored public var onEdit: ((String) -> Void)?

    // Send and the composer rim observe only transitions between empty and sendable.
    public private(set) var hasMessage = false

    public init() {}
}

/// Reconciles SwiftUI's focus binding with UIKit's first responder so an unrelated view update
/// never resigns a native composer that just became first responder from a tap, while explicit
/// SwiftUI focus/blur changes and disabled transitions still drive UIKit deterministically.
public struct ComposerFocusSync: Equatable, Sendable {
    public enum Action: Equatable, Sendable {
        case none
        case becomeFirstResponder
        case resignFirstResponder(clearBinding: Bool)
        case syncBindingFocused
        case syncBindingBlurred
    }

    private var lastSyncedFocus: Bool
    private var pendingResign = false
    private var pendingSyncBlur = false

    public init(isFocused: Bool = false) {
        self.lastSyncedFocus = isFocused
    }

    /// Record that UIKit began editing and SwiftUI's focus binding is now `true`.
    public mutating func didSyncFocused() {
        lastSyncedFocus = true
        pendingResign = false
        pendingSyncBlur = false
    }

    /// Record that UIKit ended editing. When `duringUpdate` is true, SwiftUI's binding cannot be
    /// written synchronously, so keep it from re-focusing until the deferred blur sync lands.
    public mutating func didEndEditing(duringUpdate: Bool) {
        lastSyncedFocus = false
        pendingResign = false
        pendingSyncBlur = duringUpdate
    }

    /// Decide how `updateUIView` or `onWindowReady` should reconcile SwiftUI state with UIKit.
    public mutating func reconcile(
        wantsFocus: Bool,
        isDisabled: Bool,
        isFirstResponder: Bool
    ) -> Action {
        let bindingChanged = wantsFocus != lastSyncedFocus
        if isDisabled {
            lastSyncedFocus = false
            pendingResign = isFirstResponder
            pendingSyncBlur = false
            if isFirstResponder || wantsFocus {
                return .resignFirstResponder(clearBinding: wantsFocus)
            }
            return .none
        }

        if pendingSyncBlur {
            if !wantsFocus || isFirstResponder {
                pendingSyncBlur = false
            } else {
                return .syncBindingBlurred
            }
        }

        if wantsFocus {
            lastSyncedFocus = true
            pendingResign = false
            return isFirstResponder ? .none : .becomeFirstResponder
        }

        if isFirstResponder {
            if bindingChanged || pendingResign {
                lastSyncedFocus = false
                pendingResign = true
                return .resignFirstResponder(clearBinding: false)
            }
            // Keep lastSyncedFocus false until the deferred sync writes SwiftUI's binding so a
            // back-to-back updateUIView on the same frame never mistakes it for an explicit blur.
            return .syncBindingFocused
        }

        lastSyncedFocus = false
        pendingResign = false
        return .none
    }
}

