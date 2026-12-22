import Foundation
import Observation

/// A submitted editor is a different input session from the next draft. Text-input
/// systems may deliver a final edit after submit; that edit must not restore it.
public struct ComposerDraft: Equatable, Sendable {
    public private(set) var text: String
    public private(set) var revision = UUID()
    /// Counts every change to the text inside this input session, whoever made it, so a later reader can tell that the
    /// draft is exactly as it was left without comparing words. A write that changes nothing does not count.
    public private(set) var editCount = 0
    /// True when the text now in the box was last changed by what the owner typed or dictated, and false for a text the
    /// app put back or swapped in. A later reader can tell fresh words from a restored send even when both read the same.
    public private(set) var lastEditByOwner = false

    public init(text: String = "") { self.text = text }

    public mutating func replace(with text: String) { set(text) }

    public mutating func appendDictation(_ transcript: String) {
        guard !transcript.isEmpty else { return }
        var appended = text
        if let last = appended.last, !last.isWhitespace { appended.append(" ") }
        appended.append(transcript)
        set(appended, byOwner: true)
    }

    public mutating func edit(_ text: String, revision: UUID) {
        guard revision == self.revision else { return }
        set(text, byOwner: true)
    }

    public mutating func consume() -> String {
        let submitted = text
        revision = UUID()
        text = ""
        editCount = 0
        lastEditByOwner = false
        return submitted
    }

    /// Put back an unacknowledged send without overwriting a newer draft.
    @discardableResult
    public mutating func restore(_ submitted: String, revision: UUID) -> Bool {
        guard revision == self.revision, text.isEmpty else { return false }
        set(submitted)
        return true
    }

    private mutating func set(_ newText: String, byOwner: Bool = false) {
        guard newText != text else { return }
        text = newText
        editCount += 1
        lastEditByOwner = byOwner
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

/// What Paste does in the message field. Text keeps the system's own path, newlines and cursor included. A picture is
/// taken only in a field whose screen opted in, only while that field takes edits, and only when the clipboard holds
/// nothing the field could paste as text, so a clipboard with words and a picture still pastes its words. Whether the
/// clipboard holds a picture is asked last and only when it can change the answer: a field that never takes pictures
/// (Home, Voice, Notes), a disabled one, or one that can paste text never asks. What the clipboard holds is never read
/// here, and the picture itself is read only after the owner's Paste.
public enum ComposerPasteRoute: Equatable, Sendable {
    /// The system's text paste, as before.
    case text
    /// A picture goes to the screen's attachment path, and the text and the cursor stay as they are.
    case image
    /// Nothing to paste here.
    case none

    public static func route(
        acceptsImages: Bool,
        isEditable: Bool,
        textCanPaste: Bool,
        hasImages: @autoclosure () -> Bool
    ) -> ComposerPasteRoute {
        if textCanPaste { return .text }
        guard acceptsImages, isEditable, hasImages() else { return .none }
        return .image
    }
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

    public struct Request: Equatable, Sendable {
        public let token: UInt64
        public let action: Action

        public init(token: UInt64, action: Action) {
            self.token = token
            self.action = action
        }
    }

    private var lastSyncedFocus: Bool
    private var pendingResign = false
    private var pendingSyncBlur = false
    private var generation: UInt64 = 0

    public init(isFocused: Bool = false) {
        self.lastSyncedFocus = isFocused
    }

    /// Record that UIKit began editing and SwiftUI's focus binding is now `true`,
    /// invalidating any earlier queued focus request so stale delivery cannot overwrite a later blur.
    public mutating func didSyncFocused() {
        generation &+= 1
        lastSyncedFocus = true
        pendingResign = false
        pendingSyncBlur = false
    }

    /// Record that UIKit ended editing and invalidate any earlier queued focus request.
    /// When `duringUpdate` is true, SwiftUI's binding cannot be written synchronously, so keep it
    /// from re-focusing until the deferred blur sync lands.
    public mutating func didEndEditing(duringUpdate: Bool) {
        generation &+= 1
        lastSyncedFocus = false
        pendingResign = false
        pendingSyncBlur = duringUpdate
    }

    /// Reconcile SwiftUI state with UIKit and mint a request token, invalidating any earlier queued request.
    public mutating func scheduleReconcile(
        wantsFocus: Bool,
        isDisabled: Bool,
        isFirstResponder: Bool
    ) -> Request? {
        generation &+= 1
        let action = reconcile(
            wantsFocus: wantsFocus,
            isDisabled: isDisabled,
            isFirstResponder: isFirstResponder
        )
        guard action != .none else { return nil }
        return Request(token: generation, action: action)
    }

    /// Returns `true` only if no newer reconcile or delegate transition has invalidated `request`.
    public func isCurrent(_ request: Request) -> Bool {
        request.token == generation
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
