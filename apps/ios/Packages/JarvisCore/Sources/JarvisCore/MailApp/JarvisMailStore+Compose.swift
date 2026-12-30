import Foundation

/// Composing, drafts and sends.
extension JarvisMailStore {
    // MARK: Opening compose

    /// A new mail, optionally from a `mailto:` link tapped in Jarvis.
    public func composeNew(_ link: JarvisMailLink? = nil) {
        guard let adapter, allowCompose() else { return }
        let key = link.map { "mailto:\($0.to.joined(separator: ",")):\($0.subject)" } ?? "new"
        if let next = unsent(key) ?? (link == nil ? Self.keptSlots.lazy.compactMap(unsent).first : nil) {
            return composer = next
        }
        composer = watched(JarvisMailComposer(key: storageKey(key), mode: .compose, adapter: adapter, drafts: drafts,
                                              to: link?.to.joined(separator: ", ") ?? "",
                                              cc: link?.cc.joined(separator: ", ") ?? "",
                                              subject: link?.subject ?? "", body: link?.body ?? ""))
    }

    /// Where Compose finds text whose Gmail draft was removed, once no other new message waits there.
    private static let keptSlots = (1...5).map { "kept:\($0)" }

    private func unsent(_ key: String) -> JarvisMailComposer? {
        if let held = heldComposers[key], held.isDirty { return held }
        guard let adapter, let record = storedDraft(key), record.isUnsaved else { return nil }
        return watched(JarvisMailComposer(key: storageKey(key), record: record, adapter: adapter, drafts: drafts))
    }

    private func watched(_ composer: JarvisMailComposer) -> JarvisMailComposer {
        composer.onRemoved = { [weak self] removed, draftId in self?.draftRemoved(removed, draftId) }
        return composer
    }

    /// Gmail no longer has a draft this iPhone had open. Typed text is kept here; nothing puts it back by itself.
    private func draftRemoved(_ removed: JarvisMailComposer, _ draftId: String) {
        heldComposers = heldComposers.filter { $0.value !== removed }
        if !removed.isRemoved {
            if composer === removed { composer = nil }
            show("That draft was removed in Gmail.")
        } else if let slot = Self.keptSlots.first(where: {
            heldComposers[$0]?.isDirty != true && storedDraft($0)?.isUnsaved != true
        }) {
            heldComposers[slot] = removed
            removed.move(to: storageKey(slot))
            if composer !== removed { show("Removed in Gmail. Your text is kept under Compose.", duration: 5) }
        } else {
            heldComposers[heldKey(removed)] = removed
            if composer == nil { composer = removed }
        }
        forgetDraft(draftId)
    }

    /// Reply, Reply all or Forward of one exact message. Reply with Jarvis asks for a suggestion.
    public func reply(_ mode: JarvisMailDraftMode, to message: JarvisMailMessage, suggest: Bool = false) {
        guard let adapter, allowCompose() else { return }
        let key = "\(mode.rawValue):\(message.messageId)"
        let next: JarvisMailComposer
        if let held = heldComposers[key] {
            next = held
        } else if let record = storedDraft(key) {
            next = watched(JarvisMailComposer(key: storageKey(key), record: record, adapter: adapter, drafts: drafts))
        } else {
            let sender = message.from.isUnknown ? "Unknown sender" : (message.from.name ?? message.from.email)
            let recipients = message.replyTo.isEmpty ? message.from.address.map { [$0] } ?? [] : message.replyTo
            let prefix = mode == .forward ? "Fwd: " : "Re: "
            let subject = message.subject.hasPrefix(prefix) ? message.subject : prefix + message.subject
            next = JarvisMailComposer(
                key: storageKey(key), mode: mode, adapter: adapter, drafts: drafts, threadId: message.threadId,
                messageId: message.messageId, sourceRevision: message.revision,
                quote: mode == .forward ? "" : "On \(JarvisMailFormat.messageTime(message.date, now: now())), \(sender) wrote:\n\(message.text)",
                to: mode == .reply ? JarvisMailFormat.addressText(recipients) : "",
                subject: subject
            )
            _ = watched(next)
        }
        heldComposers[key] = next
        composer = next
        next.isClosed = false
        // Reply all and Forward need the server's recipients and copied content before Dan can check them.
        if mode != .reply && next.draftId == nil { Task { await next.save(force: true) } }
        if suggest { Task { await next.suggest() } }
        if next.draftId != nil && next.canReload {
            let run = generation
            Task {
                await next.load()
                // Its draft was discarded in Gmail and nothing unsaved is left: Reply starts afresh.
                if next.draftId == nil && !next.isRemoved && !next.isClosed && run == generation {
                    reply(mode, to: message)
                }
            }
        }
    }

    /// A reply or forward from a row's menu. Reading it here is not opening it, so it stays unread.
    public func reply(_ mode: JarvisMailDraftMode, row: JarvisMailRow) async {
        guard let adapter, allowOnline() else { return }
        let run = generation
        do {
            let detail = try await adapter.detail(threadId: row.threadId, messageId: nil)
            guard run == generation,
                  let message = detail.messages.last(where: { !$0.isDraft }) else { return }
            reply(mode, to: message)
        } catch {
            show(Self.message(error))
        }
    }

    /// A row of the Drafts folder, or a draft inside a conversation.
    public func openDraft(_ draftId: String) {
        guard let adapter, allowCompose() else { return }
        let key = "draft:\(draftId)"
        let next: JarvisMailComposer
        if let held = heldComposers[key] {
            next = held
        } else if let record = storedDraft(key), record.isUnsaved {
            next = watched(JarvisMailComposer(key: storageKey(key), record: record, adapter: adapter, drafts: drafts))
        } else {
            next = watched(JarvisMailComposer(key: storageKey(key), mode: .compose, adapter: adapter, drafts: drafts,
                                              draftId: draftId))
        }
        heldComposers[key] = next
        composer = next
        if next.canReload { Task { await next.load() } }
    }

    /// Only Gmail's drafts list says which saved draft a message is.
    public func openDraft(messageId: String) async {
        guard let adapter, allowCompose() else { return }
        let run = generation
        var cursor: String?
        for _ in 0..<5 {
            let page: JarvisMailPage
            do {
                page = try await adapter.threads(
                    JarvisMailThreadsQuery(place: .folder(.drafts), cursor: cursor, limit: 50))
            } catch {
                if run == generation { show(Self.message(error)) }
                return
            }
            guard run == generation else { return }
            if let draftId = page.items.first(where: { $0.messageId == messageId })?.draftId {
                return openDraft(draftId)
            }
            guard let next = page.nextCursor else { break }
            cursor = next
        }
        show("That draft changed or was sent. Open Drafts to find it.")
        await checkDrafts()
    }

    /// Closing keeps the draft.
    public func closeComposer() {
        guard let current = composer else { return }
        composer = nil
        current.isClosed = true
        guard current.hasContent || current.draftId != nil else {
            current.persist()
            heldComposers = heldComposers.filter { $0.value !== current }
            return
        }
        current.persist()
        heldComposers[heldKey(current)] = current
        let wrote = current.isDirty
        let hadDraft = current.draftId != nil
        Task {
            let saved = await current.save()
            // Removed elsewhere while saving: that already said what happened.
            if hadDraft && current.draftId == nil { return }
            // A saved draft changes Drafts and its conversation.
            if current.draftId != nil { markListsStale() }
            if wrote { show(saved ? "Draft saved" : "Draft kept on this iPhone") }
        }
    }

    /// Saves what is only on this iPhone, after launch and reconnect.
    func flushDrafts() async {
        for held in heldComposers.values where held !== composer && held.isDirty {
            if await held.save() { markListsStale() }
        }
    }

    private func allowCompose() -> Bool {
        guard capabilities?.drafts != false else {
            show("Google has not allowed drafts from Jarvis.")
            return false
        }
        return true
    }

    private func storageKey(_ key: String) -> String {
        "\(accountId ?? "")/\(key)"
    }

    private func heldKey(_ composer: JarvisMailComposer) -> String {
        String(composer.key.drop { $0 != "/" }.dropFirst())
    }

    private func storedDraft(_ key: String) -> JarvisMailDraftRecord? {
        guard let record = drafts?.load(storageKey(key)), record.accountId == accountId else { return nil }
        return record
    }

    // MARK: Sending

    /// Send from the review step: one send per reviewed revision, with the service's cancel window.
    public func send() async {
        guard let current = composer, let sends, allowOnline() else { return }
        guard capabilities?.send != false else {
            current.error = "Google has not allowed sending from Jarvis."
            return
        }
        let run = generation
        do {
            guard let outcome = try await current.send(with: sends), run == generation else { return }
            if composer === current { composer = nil }
            handle(outcome, from: current)
        } catch let failure as JarvisMailError {
            guard run == generation else { return }
            current.keepEditing()
            if failure.reason == "recipient_review" {
                current.error = "Choose who it goes to, then review again."
            } else if JarvisMailComposer.isGone(failure) {
                current.loseDraft()
                if !current.isRemoved { show("Not sent. That draft was removed in Gmail.", duration: 8) }
            } else if failure.code == .conflict {
                await current.load()
                if current.draftId != nil { current.error = "The draft changed. Review it again." }
            } else {
                current.error = failure.message
                handle(failure)
            }
        } catch {
            guard run == generation else { return }
            current.keepEditing()
            current.error = Self.message(error)
        }
    }

    private func handle(_ outcome: JarvisMailSendCoordinator.Outcome, from composer: JarvisMailComposer?) {
        switch outcome {
        case .recorded(let receipt):
            follow(receipt, composer: composer)
        case .notRecorded(let pending):
            // The original request may still arrive; a retry reuses its key, so it cannot send twice.
            if let composer { watchedSends[pending.key] = composer }
            sendNotice = JarvisMailNotice("No send confirmation yet. Your draft is saved.",
                                          action: .sendAgain(pending.key), actionTitle: "Retry", duration: 30)
        case .unconfirmed(let pending):
            if let composer { watchedSends[pending.key] = composer }
            sendNotice = JarvisMailNotice("No send confirmation yet. Check before sending again.",
                                          action: .checkSend, actionTitle: "Check", duration: 30)
        }
    }

    private func follow(_ receipt: JarvisMailReceipt, composer: JarvisMailComposer?) {
        if let composer { watchedSends[receipt.sendId] = composer }
        keepFollowing(receipt.sendId, !receipt.status.isFinal)
        switch receipt.status {
        case .queued, .sending:
            trackedSends.insert(receipt.sendId)
            let remaining = receipt.cancelDeadline.map { max(0, $0.timeIntervalSince(now())) } ?? 0
            if receipt.status == .queued && remaining > 0 {
                sendNotice = JarvisMailNotice("Sending. You can still cancel", action: .cancelSend(receipt.sendId),
                                              actionTitle: "Undo", duration: remaining, countsDown: true)
            } else {
                sendNotice = JarvisMailNotice("Sending")
            }
            let run = generation
            Task { [weak self] in await self?.watch(receipt.sendId, after: remaining + 2, run: run) }
        case .sent:
            finish(receipt.sendId)
        case .failed:
            letGo(receipt.sendId)
            sendNotice = JarvisMailNotice("Not sent. Your draft is saved.", duration: 8)
        case .uncertain:
            letGo(receipt.sendId)
            sendNotice = JarvisMailNotice("Gmail may have accepted it. Check Sent before sending again.", duration: 12)
        case .cancelled:
            reopen(receipt.sendId)
        }
    }

    /// One read after the cancel window, and one more if it is still sending. Never polled.
    private func watch(_ sendId: String, after delay: TimeInterval, run: UUID) async {
        for wait in [delay, 8] {
            guard (try? await sleep(wait)) != nil, run == generation, trackedSends.contains(sendId),
                  let adapter, let receipt = try? await adapter.receipt(sendId: sendId), run == generation else { return }
            switch receipt.status {
            case .queued, .sending: continue
            default:
                guard trackedSends.contains(sendId) else { return }
                return follow(receipt, composer: nil)
            }
        }
    }

    /// Remembers an unfinished send on the phone, so a later launch can still say how it ended.
    private func keepFollowing(_ sendId: String, _ isUnfinished: Bool) {
        var sends = backend.followedSends.load()
        guard isUnfinished || sends[sendId] != nil else { return }
        sends[sendId] = isUnfinished ? accountId : nil
        backend.followedSends.save(sends)
    }

    @discardableResult
    private func letGo(_ sendId: String) -> JarvisMailComposer? {
        trackedSends.remove(sendId)
        keepFollowing(sendId, false)
        return watchedSends.removeValue(forKey: sendId)
    }

    private func finish(_ sendId: String) {
        if let sent = letGo(sendId) {
            sent.discard()
            heldComposers = heldComposers.filter { $0.value !== sent }
        }
        sendNotice = JarvisMailNotice("Message sent")
        markListsStale()
        Task { await reload() }
    }

    private func reopen(_ sendId: String) {
        let cancelled = letGo(sendId)
        sendNotice = JarvisMailNotice("Send cancelled")
        guard let cancelled, composer == nil else { return }
        cancelled.keepEditing()
        composer = cancelled
    }

    public func cancelSend(_ sendId: String) async {
        guard let sends, allowOnline() else { return }
        let run = generation
        do {
            let receipt = try await sends.cancel(sendId: sendId)
            guard run == generation else { return }
            switch receipt.status {
            case .cancelled: reopen(sendId)
            case .sent:
                finish(sendId)
                sendNotice = JarvisMailNotice("Too late to cancel. It was sent.", duration: 5)
            case .sending:
                follow(receipt, composer: nil)
                sendNotice = JarvisMailNotice("Too late to cancel. It is being sent.", duration: 5)
            default: follow(receipt, composer: nil)
            }
        } catch {
            guard run == generation else { return }
            sendNotice = JarvisMailNotice("Cancel not confirmed. Try again.", action: .cancelSend(sendId),
                                          actionTitle: "Undo", duration: 5)
        }
    }

    public func sendAgain(_ key: String) async {
        guard let sends, allowOnline() else { return }
        let run = generation
        do {
            let outcome = try await sends.retry(key: key)
            guard run == generation else { return }
            sendNotice = nil
            handle(outcome, from: nil)
        } catch {
            guard run == generation else { return }
            sendNotice = JarvisMailNotice(Self.message(error), duration: 8)
        }
    }

    /// Launch, foreground and reconnect: settle lost answers, say how unfinished sends ended and show those that can
    /// still be cancelled. Never sends.
    public func recoverSends() async {
        guard let sends, let adapter else { return }
        let run = generation
        let outcomes = await sends.recover()
        guard run == generation else { return }
        for case .recorded(let receipt) in outcomes where !trackedSends.contains(receipt.sendId) {
            follow(receipt, composer: nil)
        }
        for (sendId, account) in backend.followedSends.load()
        where account == accountId && !trackedSends.contains(sendId) {
            do {
                let receipt = try await adapter.receipt(sendId: sendId)
                guard run == generation else { return }
                follow(receipt, composer: nil)
            } catch let error as JarvisMailError where error.code == .notFound {
                guard run == generation else { return }
                keepFollowing(sendId, false)
            } catch {
                guard run == generation else { return }
            }
        }
        if let queued = try? await adapter.queuedSends() {
            guard run == generation else { return }
            for receipt in queued where !trackedSends.contains(receipt.sendId) {
                follow(receipt, composer: nil)
            }
        }
        guard run == generation else { return }
        for outcome in outcomes {
            if case .recorded = outcome { continue }
            handle(outcome, from: nil)
        }
    }

    public func performNoticeAction(_ notice: JarvisMailNotice) async {
        switch notice.action {
        case .undo(let id):
            await undo(id)?.value
        case .cancelSend(let id):
            await cancelSend(id)
        case .sendAgain(let key):
            await sendAgain(key)
        case .checkSend:
            sendNotice = nil
            await recoverSends()
        case nil:
            break
        }
    }

    public func dismissSendNotice(_ id: UUID) {
        if sendNotice?.id == id { sendNotice = nil }
    }
}
