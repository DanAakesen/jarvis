import Foundation

/// What a note draft holds: the whole unsaved text and the version it was written against.
public struct JarvisNoteDraftBody: Codable, Equatable, Sendable {
    /// An existing note: its file. A new note: the file chosen before the first create, so every retry aims at the
    /// same file and a create that landed without the app learning of it is found again instead of repeated.
    public var path: String?
    /// The folder a new note is created in.
    public var folder: String
    /// The title typed for a new note; an existing note keeps its title inside `content`.
    public var title: String
    /// An existing note: the whole file text. A new note: the text under the title.
    public var content: String
    /// The text of the existing note at the base version, so the page knows which edits are the owner's.
    public var baseContent: String?
    /// The text the server refused, while the draft still holds exactly that text. Nothing sends it again by itself:
    /// not autosave, Back, a restart or the background resend. Drafts written before it existed decode without it.
    public var refused: JarvisNoteHeldText?

    public init(path: String?, folder: String = "", title: String = "", content: String, baseContent: String? = nil,
                refused: JarvisNoteHeldText? = nil) {
        self.path = path
        self.folder = folder
        self.title = title
        self.content = content
        self.baseContent = baseContent
        self.refused = refused
    }

    /// What a refusal holds back: a new note's title and text, or an existing note's whole file text.
    public func text(isNew: Bool) -> JarvisNoteHeldText {
        JarvisNoteHeldText(isNew: isNew, title: title, content: content)
    }

    /// The draft still holds the text the server refused, so only an edit or the owner's own retry sends it.
    public func isHeld(isNew: Bool) -> Bool {
        refused != nil && refused == text(isNew: isNew)
    }

    /// This draft with the hold kept while it still holds the refused text, and dropped once the text changed.
    public func holding(_ held: JarvisNoteHeldText?, isNew: Bool) -> JarvisNoteDraftBody {
        var body = self
        body.refused = held == text(isNew: isNew) ? held : nil
        return body
    }

    /// The file and text a new note is created with. The name is chosen as when the owner leaves the page, so text
    /// is never held back for lack of a title.
    public func newNoteWrite(stamp: String = JarvisNoteSavePolicy.stamp()) -> (path: String, content: String)? {
        guard let naming = JarvisNoteSavePolicy.keepingCreated(
            JarvisNoteSavePolicy.naming(folder: folder, typedTitle: title, body: content, leaving: true, stamp: stamp),
            unconfirmedPath: path, body: content
        ) else { return nil }
        return (naming.path, JarvisNoteParts(newTitle: naming.title, body: content).content)
    }
}

/// The text of a note draft that the server refused (#2530). An existing note keeps its title inside its text, so only
/// a new note's typed title counts on its own.
public struct JarvisNoteHeldText: Codable, Equatable, Sendable {
    public var title: String
    public var content: String

    public init(isNew: Bool, title: String, content: String) {
        self.title = isNew ? title : ""
        self.content = content
    }

    /// True when `text` is the refused text and the owner did not ask to send it again.
    public func holdsBack(_ text: JarvisNoteHeldText, ownerRetry: Bool) -> Bool {
        !ownerRetry && text == self
    }
}

/// The calls a draft needs from the notes client.
public protocol JarvisNoteDraftTransport: Sendable {
    func readNote(path: String) async throws -> VaultNote
    func createDraftNote(path: String, content: String) async throws
    func saveDraftNote(path: String, content: String, sha: String) async throws
}

extension JarvisNotesClient: JarvisNoteDraftTransport {
    public func createDraftNote(path: String, content: String) async throws {
        _ = try await createNote(path: path, content: content)
    }

    public func saveDraftNote(path: String, content: String, sha: String) async throws {
        _ = try await saveNote(path: path, content: content, sha: sha)
    }
}

public enum JarvisNoteDraftOutcome: Equatable, Sendable {
    /// The server holds this content and the draft is gone.
    case confirmed
    /// The note changed on the server since the draft was based on it, or a different note is at the new note's
    /// file. Nothing was written; the owner decides.
    case conflict(VaultNote)
    /// The note no longer exists on the server. The draft stays, marked as needing the owner, and is not retried.
    case missing
    /// The server refused this text. Nothing was written. The draft stays, marked as needing the owner, and is not sent
    /// again by itself: only an edit of it or the owner's own retry sends it.
    case refused
    /// The draft was discarded or replaced while it was being sent. Nothing was written.
    case changed
    /// Not sent (offline, server error): the draft stays and is tried again.
    case failed
}

/// Sends every stored note draft that no open page is holding. What cannot be sent stays on disk, so this is safe to
/// run whenever the network is likely to be back: at app start and when the notes area opens.
public struct JarvisNoteDraftResender: Sendable {
    private let sender: JarvisNoteDraftSender
    private let store: JarvisDraftStore

    public init(transport: any JarvisNoteDraftTransport, store: JarvisDraftStore = .shared) {
        sender = JarvisNoteDraftSender(transport: transport, store: store)
        self.store = store
    }

    /// The number of drafts that reached the server.
    @discardableResult
    public func resendAll() async -> Int {
        var sent = 0
        for record in store.all(.note) where !record.needsOwner && !store.isClaimed(.note, key: record.key)
            && record.body(JarvisNoteDraftBody.self)?.isHeld(isNew: record.isNew) != true {
            if Task.isCancelled { break }
            if await sender.send(record) == .confirmed { sent += 1 }
        }
        return sent
    }
}

/// Sends a note draft without overwriting and without making a second note. The draft is removed only after the
/// server confirmed the content; every other outcome keeps it.
public struct JarvisNoteDraftSender: Sendable {
    private let transport: any JarvisNoteDraftTransport
    private let store: JarvisDraftStore

    public init(transport: any JarvisNoteDraftTransport, store: JarvisDraftStore = .shared) {
        self.transport = transport
        self.store = store
    }

    public func send(_ record: JarvisDraftRecord, stamp: String = JarvisNoteSavePolicy.stamp()) async -> JarvisNoteDraftOutcome {
        guard record.kind == .note, let body = record.body(JarvisNoteDraftBody.self) else { return .failed }
        return record.isNew ? await sendNew(record, body, stamp: stamp) : await sendEdit(record, body)
    }

    private func sendNew(_ record: JarvisDraftRecord, _ body: JarvisNoteDraftBody, stamp: String) async -> JarvisNoteDraftOutcome {
        guard store.isUnchanged(record) else { return .changed }
        guard let target = body.newNoteWrite(stamp: stamp) else { return .failed }
        var record = record
        var body = body
        if body.path != target.path {
            // The file name is stored before the create, so a retry cannot pick a different one.
            var named = body
            named.path = target.path
            guard let updated = try? JarvisDraftRecord(
                kind: .note, key: record.key, baseVersion: nil, savedAt: record.savedAt,
                idempotencyKey: record.idempotencyKey, isNew: true, body: named
            ), (try? store.write(updated)) != nil else { return .failed }
            record = updated
            body = named
        }
        guard store.isUnchanged(record) else { return .changed }
        do {
            try await transport.createDraftNote(path: target.path, content: target.content)
            return confirm(record)
        } catch {
            let exists = (error as? JarvisNotesClientError) == .destinationExists
            if exists || JarvisNoteSaveFailure.classify(error) == .conflict {
                guard let existing = try? await transport.readNote(path: target.path) else { return .failed }
                return existing.content == target.content ? confirm(record) : .conflict(existing)
            }
            if JarvisNoteSaveFailure.classify(error) == .refused { return refused(record, body) }
            if JarvisNoteSaveFailure.classify(error) == .outcomeUnknown,
               let existing = try? await transport.readNote(path: target.path), existing.content == target.content {
                return confirm(record)
            }
            return .failed
        }
    }

    private func sendEdit(_ record: JarvisDraftRecord, _ body: JarvisNoteDraftBody) async -> JarvisNoteDraftOutcome {
        guard let path = body.path else { return .failed }
        let latest: VaultNote
        do {
            latest = try await transport.readNote(path: path)
        } catch {
            return JarvisNoteSaveFailure.classify(error) == .notFound ? gone(record) : .failed
        }
        if latest.content == body.content { return confirm(record) }
        if latest.sha != record.baseVersion { return .conflict(latest) }
        guard store.isUnchanged(record) else { return .changed }
        do {
            try await transport.saveDraftNote(path: path, content: body.content, sha: latest.sha)
            return confirm(record)
        } catch {
            switch JarvisNoteSaveFailure.classify(error) {
            case .notFound:
                return gone(record)
            case .refused:
                return refused(record, body)
            case .conflict, .outcomeUnknown:
                // A save whose answer was lost may have landed: the note then already holds this text.
                guard let current = try? await transport.readNote(path: path) else { return .failed }
                if current.content == body.content { return confirm(record) }
                return current.sha != record.baseVersion ? .conflict(current) : .failed
            default:
                return .failed
            }
        }
    }

    /// The note is gone: the draft stays for the owner and the background resend stops trying it.
    private func gone(_ record: JarvisDraftRecord) -> JarvisNoteDraftOutcome {
        store.markNeedsOwner(record) ? .missing : .changed
    }

    /// The server refused the text: the draft stays for the owner with the refused text recorded in it, so neither the
    /// background resend nor a page that opens it later sends that text again by itself.
    private func refused(_ record: JarvisDraftRecord, _ body: JarvisNoteDraftBody) -> JarvisNoteDraftOutcome {
        var held = body
        held.refused = body.text(isNew: record.isNew)
        let payload = try? JarvisDraftStore.encoder().encode(held)
        return store.markNeedsOwner(record, payload: payload) ? .refused : .changed
    }

    private func confirm(_ record: JarvisDraftRecord) -> JarvisNoteDraftOutcome {
        store.removeIfUnchanged(record)
        return .confirmed
    }
}
