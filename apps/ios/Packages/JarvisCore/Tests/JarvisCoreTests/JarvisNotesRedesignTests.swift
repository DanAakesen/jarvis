import XCTest
@testable import JarvisCore

final class JarvisNotesRedesignTests: XCTestCase {
    func testNotesDestinationSymbolCannotBeMistakenForCalendar() {
        XCTAssertEqual(JarvisDestination.notes.symbolName, "book.closed")
        XCTAssertNotEqual(JarvisDestination.notes.symbolName, JarvisDestination.calendar.symbolName)
    }

    private func note(_ content: String, sha: String = String(repeating: "a", count: 40)) throws -> VaultNote {
        let json = #"{"path":"Personal/x.md","content":\#(String(data: try JSONEncoder().encode(content), encoding: .utf8)!),"sha":"\#(sha)","url":"https://github.com/o/r"}"#
        return try JSONDecoder().decode(VaultNote.self, from: Data(json.utf8))
    }

    func testListGroupsPinnedFirstThenByChangeAndFiltersByFolder() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let now = try XCTUnwrap(JarvisNotesGrouping.date("2026-03-11T12:00:00Z"))
        func summary(_ path: String, _ stamp: String) -> VaultNoteSummary {
            let directory = path.split(separator: "/").dropLast().joined(separator: "/")
            return VaultNoteSummary(path: path, title: path, folder: directory.split(separator: "/").first.map(String.init) ?? "",
                                    directory: directory, updatedAt: stamp)
        }
        let notes = [
            summary("Work/a.md", "2026-03-11T09:12:00Z"), summary("Work/b.md", "2026-03-09T09:00:00Z"),
            summary("Home/c.md", "2026-02-01T09:00:00Z"), summary("Work/d.md", "2026-03-10T18:40:00Z"),
        ]
        let all = JarvisNotesGrouping.groups(notes: notes, pinned: ["Home/c.md", "Gone.md"], folder: "", now: now, calendar: calendar)
        XCTAssertEqual(all.map(\.kind), [.pinned, .today, .week])
        XCTAssertEqual(all[2].notes.map(\.path), ["Work/d.md", "Work/b.md"])
        let work = JarvisNotesGrouping.groups(notes: notes, pinned: ["Home/c.md"], folder: "Work", now: now, calendar: calendar)
        XCTAssertEqual(work.map(\.kind), [.today, .week])
        XCTAssertEqual(JarvisNotesGrouping.stamp("2026-03-11T09:12:00Z", now: now, calendar: calendar), "Today 09:12")
        XCTAssertEqual(JarvisNotesGrouping.stamp("2026-03-10T18:40:00Z", now: now, calendar: calendar), "Yesterday 18:40")
        XCTAssertEqual(JarvisNotesGrouping.stamp("2026-02-01T09:00:00Z", now: now, calendar: calendar), "1 Feb")
        XCTAssertEqual(JarvisNotesGrouping.folderCounts(notes).map(\.name), ["Work", "Home"])
    }

    func testBrowsingKeepsRootNotesAndOpensTheFolderTreeOneLevelAtATime() {
        // Build 191: folders below Pinned replace the chips; root notes stay on the first level.
        let notes = ["Root.md", "Work/a.md", "Work/Projects/b.md", "Work/Projects/Old/c.md", "Home/d.md"].map {
            VaultNoteSummary(path: $0, title: $0, folder: "", directory: "", updatedAt: "")
        }
        let root = JarvisNotesGrouping.level("", notes: notes, directories: ["Archive", "Work/Projects"])
        XCTAssertEqual(root.notes.map(\.path), ["Root.md"])
        XCTAssertEqual(root.folders.map(\.path), ["Archive", "Home", "Work"])
        XCTAssertEqual(root.folders.map(\.count), [0, 1, 3])
        let work = JarvisNotesGrouping.level("Work", notes: notes, directories: [])
        XCTAssertEqual(work.notes.map(\.path), ["Work/a.md"])
        XCTAssertEqual(work.folders.map(\.name), ["Projects"])
        XCTAssertEqual(work.folders.map(\.count), [2])
        XCTAssertEqual(JarvisNotesGrouping.level("Work/Projects", notes: notes, directories: []).folders.map(\.path),
                       ["Work/Projects/Old"])
    }

    func testKeyboardToolLayoutMovesRemovesRestoresAndIgnoresUnknownStoredNames() {
        var layout = JarvisNoteToolLayout()
        XCTAssertEqual(layout.bar.count, 18)
        XCTAssertEqual(layout.notInBar, [.indent, .outdent, .table])
        layout.move(from: IndexSet(integer: 0), to: 3)
        XCTAssertEqual(Array(layout.bar.prefix(3)), [.redo, .linkNote, .undo])
        layout.remove(.undo)
        layout.add(.table)
        XCTAssertEqual(layout.bar.last, .table)
        XCTAssertFalse(layout.bar.contains(.undo))
        let restored = JarvisNoteToolLayout(stored: layout.stored + ["gone", "table"])
        XCTAssertEqual(restored, layout)
        layout.reset()
        XCTAssertTrue(layout.isDefault)
    }

    func testEditorPartsRoundTripKeepsPropertiesAndLineEndings() {
        let source = "---\ntags: [a]\n---\r\n# Moving plan\r\nKeep decisions.\r\n- [ ] Check the deed\r\n"
        let parts = JarvisNoteParts(source)
        XCTAssertEqual(parts.title, "Moving plan")
        XCTAssertEqual(parts.content, source)
        var edited = parts
        edited.title = "Moving plan 2"
        XCTAssertTrue(edited.content.hasPrefix("---\ntags: [a]\n---\r\n# Moving plan 2\r\n"))
        XCTAssertEqual(JarvisNoteParts("No heading\nText").title, nil)
        XCTAssertEqual(JarvisNoteParts("No heading\nText").content, "No heading\nText")
    }

    func testBodyAddedAfterAnUnterminatedTitleStartsOnItsOwnLine() {
        var parts = JarvisNoteParts("# Title")
        XCTAssertEqual(parts.content, "# Title")
        parts.body = "Body"
        XCTAssertEqual(parts.content, "# Title\nBody")
    }

    func testRenamingAHeadinglessNotePreservesItsFirstLineAndProperties() {
        let path = "Personal/weekend-plan.md"
        let properties = "---\r\ntags: [personal]\r\n---\r\n"
        let body = "The first line belongs to the body.\r\n\r\n# A later section\r\n- [ ] Pack"
        let parts = JarvisNoteParts(properties + body)
        XCTAssertEqual(parts.displayedTitle(path: path), "Weekend plan")
        XCTAssertEqual(parts.content(editedTitle: "Weekend plan", path: path), properties + body)

        let renamed = parts.content(editedTitle: "  Packing list  ", path: path)
        XCTAssertEqual(renamed, properties + "# Packing list\r\n\r\n" + body)
        XCTAssertEqual(JarvisNoteTitle.title(content: renamed, path: path), "Packing list")
        XCTAssertEqual(JarvisNoteParts(renamed).readableBody.trimmingCharacters(in: .newlines), body)
    }

    func testRenamingAnExistingHeadingChangesOnlyTheHeading() {
        let path = "old-name.md"
        let parts = JarvisNoteParts("\n# Original title\n\nBody")
        XCTAssertEqual(parts.displayedTitle(path: path), "Original title")
        XCTAssertEqual(parts.content(editedTitle: "New title", path: path), "\n# New title\n\nBody")
        XCTAssertEqual(parts.content(editedTitle: " ", path: path), parts.content)
    }

    func testRenamingAHeadinglessNoteDoesNotAddAnotherBlankLine() {
        let properties = "---\r\nflag: true\r\n---\r\n"
        for body in ["\r\nOriginal body", " \t\r\nOriginal body", "\r\n\r\nOriginal body"] {
            let source = properties + body
            let renamed = JarvisNoteParts(source).content(editedTitle: "New title", path: "old-name.md")
            XCTAssertEqual(renamed, properties + "# New title\r\n" + body)
            XCTAssertEqual(JarvisNoteParts(renamed).readableBody, body)
        }
    }

    func testEditingOnlyTheBodyDoesNotPromoteTheFallbackTitle() {
        var parts = JarvisNoteParts("Original body")
        parts.body = "New body"
        XCTAssertEqual(parts.content(editedTitle: "Old name", path: "old-name.md"), "New body")
        XCTAssertEqual(
            JarvisNoteParts("---\nflag: true\n---").content(editedTitle: "New title", path: "old-name.md"),
            "---\nflag: true\n---\n# New title"
        )
    }

    func testNewNoteGetsARealTitleHeading() {
        XCTAssertEqual(JarvisNoteParts(newTitle: " Plan ", body: "Body").content, "# Plan\n\nBody")
    }

    func testReaderDoesNotRenderARepeatedLeadingH1BelowItsTitle() {
        let body = "\r\nThe test word is cobalt.\r\n\r\n# Build 122\r\nThis later heading stays."
        let source = "---\r\ntags: [test]\r\n---\r\n# Build 122\r\n\r\n# Build 122  \r\n\r\n# Build 122\r\n" + body
        let parts = JarvisNoteParts(source)
        XCTAssertEqual(parts.displayedTitle(path: "Personal/build.md"), "Build 122")
        XCTAssertEqual(parts.readableBody, body)
        XCTAssertEqual(parts.content, source)
        for firstLine in ["## Build 122", "Build 122", "# Another heading", "```\n# Build 122\n```"] {
            XCTAssertEqual(JarvisNoteParts("# Build 122\n\n\(firstLine)").readableBody, "\n\(firstLine)")
        }
    }

    func testRecoveryNeverOverwritesANewerVersion() throws {
        let draft = "# T\n\nmine"
        let same = try note(draft)
        XCTAssertEqual(JarvisNoteSaveRecovery.decide(draft: draft, baselineSha: "x", latest: same), .alreadySaved)
        let unchanged = try note("# T\n\nold", sha: String(repeating: "b", count: 40))
        XCTAssertEqual(JarvisNoteSaveRecovery.decide(draft: draft, baselineSha: String(repeating: "b", count: 40), latest: unchanged), .writeAgain)
        XCTAssertEqual(JarvisNoteSaveRecovery.decide(draft: draft, baselineSha: String(repeating: "c", count: 40), latest: unchanged), .conflict)
    }

    func testPinReorderingMatchesOnMoveSemantics() {
        let pins = ["a", "b", "c", "d"]
        XCTAssertEqual(JarvisManualOrder.moved(pins, "c", by: -1), ["a", "c", "b", "d"])
        XCTAssertEqual(JarvisManualOrder.moved(pins, "a", by: -1), pins)
        XCTAssertEqual(JarvisManualOrder.moved(pins, from: IndexSet(integer: 0), to: 3), ["b", "c", "a", "d"])
        XCTAssertEqual(JarvisManualOrder.moved(pins, from: IndexSet(integer: 3), to: 0), ["d", "a", "b", "c"])
    }

    func testManualFolderOrderPutsListedFoldersFirstAndNewOnesLast() {
        let folders = JarvisNotesPresentation.childFolders(in: "", paths: ["Archive", "General", "Personal", "Work", "Ideas"])
        var order = JarvisFolderOrder()
        XCTAssertEqual(order.ordered(folders, in: "").map(\.path), ["Archive", "General", "Ideas", "Personal", "Work"])
        // "Gone" was deleted or renamed; "Archive" and "Ideas" are new since the order was saved.
        order.set(["Work", "Personal", "Gone", "General"], in: "")
        XCTAssertEqual(order.ordered(folders, in: "").map(\.path), ["Work", "Personal", "General", "Archive", "Ideas"])
        order.set([], in: "")
        XCTAssertEqual(order.ordered(folders, in: "").map(\.path), ["Archive", "General", "Ideas", "Personal", "Work"])
    }

    func testManualFolderOrderIsPerParent() {
        let nested = JarvisNotesPresentation.childFolders(in: "Work", paths: ["Work/A", "Work/B", "Work/C", "Personal/X"])
        var order = JarvisFolderOrder()
        order.set(["Work/C", "Work/A"], in: "Work")
        XCTAssertEqual(order.ordered(nested, in: "Work").map(\.path), ["Work/C", "Work/A", "Work/B"])
        XCTAssertEqual(order.ordered(nested, in: "Personal").map(\.path), ["Work/A", "Work/B", "Work/C"])
    }

    func testFolderOrderOnlyStoresUniqueDirectChildren() {
        XCTAssertTrue(JarvisFolderOrder.isValid(["Work", "Personal"], in: ""))
        XCTAssertTrue(JarvisFolderOrder.isValid(["Work/A"], in: "Work"))
        XCTAssertFalse(JarvisFolderOrder.isValid(["Work/A"], in: ""))
        XCTAssertFalse(JarvisFolderOrder.isValid(["Personal"], in: "Work"))
        XCTAssertFalse(JarvisFolderOrder.isValid(["Work", "Work"], in: ""))
        XCTAssertFalse(JarvisFolderOrder.isValid([".hidden"], in: ""))
        XCTAssertFalse(JarvisFolderOrder.isValid((0...JarvisFolderOrder.maximumFolders).map { "f\($0)" }, in: ""))
    }

    func testManualSortListsNotesByTitle() {
        let notes = [
            VaultNoteSummary(path: "b.md", title: "B", folder: "", directory: "", updatedAt: "2026-11-02T00:00:00Z"),
            VaultNoteSummary(path: "a.md", title: "A", folder: "", directory: "", updatedAt: "2026-11-01T00:00:00Z"),
        ]
        XCTAssertEqual(JarvisNotesPresentation.sorted(notes, by: .manual).map(\.title), ["A", "B"])
        XCTAssertEqual(JarvisNotesPresentation.sorted(notes, by: .updated).map(\.title), ["B", "A"])
    }

    func testFolderPickerListsNestedFoldersAndSearchesThem() {
        let paths = ["Work", "Personal/Home", "Personal/Projects"]
        let collapsed = JarvisFolderPicker.rows(paths: paths, rootName: "Vault", expanded: [])
        XCTAssertEqual(collapsed.map(\.path), ["", "Personal", "Work"])
        let open = JarvisFolderPicker.rows(paths: paths, rootName: "Vault", expanded: ["Personal"])
        XCTAssertEqual(open.map(\.path), ["", "Personal", "Personal/Home", "Personal/Projects", "Work"])
        XCTAssertEqual(JarvisFolderPicker.rows(paths: paths, rootName: "Vault", expanded: [], query: "home").map(\.path), ["Personal/Home"])
    }

    func testInternalLinksResolveLikeTheVaultAndExternalOnesStayUntouched() throws {
        let paths: Set<String> = ["Personal/Home/Moving plan.md", "Personal/inbox.md"]
        XCTAssertEqual(JarvisNoteLinks.resolve("Moving plan|alias", from: "Personal/Home/a.md", paths: paths), "Personal/Home/Moving plan.md")
        XCTAssertEqual(JarvisNoteLinks.resolve("../inbox", from: "Personal/Home/a.md", paths: paths), "Personal/inbox.md")
        XCTAssertNil(JarvisNoteLinks.resolve("https://example.com", from: "a.md", paths: paths))
        let line = JarvisNoteLinks.rewriteInternalLinks("See [[Moving plan]] and [web](https://example.com)")
        XCTAssertTrue(line.contains("[Moving plan](jarvis-note:///Moving%20plan)"))
        XCTAssertTrue(line.contains("[web](https://example.com)"))
        XCTAssertEqual(JarvisNoteLinks.target(of: try XCTUnwrap(URL(string: "jarvis-note:///Moving%20plan"))), "Moving plan")
    }

    func testGeneratedWikiLabelFollowsRenamedHeadingButAuthoredLinkLabelsStay() {
        let path = "Work/Events/old-title.md"
        let note = "---\r\ntags: [work]\r\n...\r\n\r\n# New > schedule\r\n# Later heading\r\nBody."
        let title = JarvisNoteTitle.title(content: note, path: path)
        XCTAssertEqual(title, "New > schedule")
        let line = JarvisNoteLinks.rewriteInternalLinks("[[old-title]] [[old-title|Agenda]] [Read more](old-title.md)") {
            JarvisNoteLinks.resolve($0, from: "Work/Events/index.md", paths: [path]).map { _ in title }
        }
        XCTAssertTrue(line.contains(#"[New \> schedule](jarvis-note:///old-title)"#))
        XCTAssertTrue(line.contains("[Agenda](jarvis-note:///old-title)"))
        XCTAssertTrue(line.contains("[Read more](jarvis-note:///old-title.md)"))
    }

    func testReaderUsesSameDisplayLimitAsSummariesWithoutCuttingUnicodePair() {
        let prefix = String(repeating: "a", count: 199)
        let title = prefix + "\u{1F4D3}"
        let document = "# " + title
        XCTAssertEqual(JarvisNoteTitle.title(content: document, path: "example.md"), prefix)
        XCTAssertEqual(JarvisNoteParts(document).displayedTitle(path: "example.md"), title)
    }

    func testLineDiffMarksOnlyRealDifferences() throws {
        let rows = try XCTUnwrap(JarvisLineDiff.rows(latest: "a\nb\nc", draft: "a\nx\nc"))
        XCTAssertEqual(rows.map(\.kind), [.same, .removed, .added, .same])
        XCTAssertNil(JarvisLineDiff.rows(latest: "a", draft: "b", maximumLines: 0))
    }

    func testTaskPinsFollowTheTaskNotItsLineNumber() {
        func task(_ text: String, line: Int) -> VaultTask {
            VaultTask(id: String(repeating: "\(line)", count: 64).prefix(64).description, text: text, done: false, dueDate: nil,
                      dueTime: nil, dueAt: nil, priority: .normal, path: "Work/Inbox.md", line: line, heading: nil,
                      version: String(text.utf8.count) + String(repeating: "b", count: 63))
        }
        let pinned = task("Pay rent", line: 5)
        // The task above it was deleted, so the pinned task moved up and another took its old line number.
        let moved = task("Pay rent", line: 4)
        let other = task("Call back", line: 5)
        let sections = JarvisNotesLogic.taskSections(
            [moved, other], today: "2026-11-15", sort: .due, scope: .all, pinned: [pinned.pinKey]
        )
        XCTAssertEqual(sections.first?.kind, .pinned)
        XCTAssertEqual(sections.first?.tasks.map(\.text), ["Pay rent"])
    }

    private func openTask(
        _ id: String, line: Int, due: String? = nil, version: String? = nil, done: Bool = false,
        scope: VaultTaskScope = .personal
    ) -> VaultTask {
        VaultTask(id: id, text: id, done: done, dueDate: due, dueTime: nil, dueAt: nil, priority: .normal,
                  path: "Personal/Tasks.md", line: line, heading: nil, version: version ?? "v-" + id, scope: scope)
    }

    /// Home's list for a complete read: the server's total is every open task it sent.
    private func homeList(
        _ tasks: [VaultTask], scope: VaultTaskScope = .personal, pinned: [String] = [], added: VaultTaskWrite? = nil,
        total: Int? = nil
    ) -> JarvisHomeTaskList {
        JarvisNotesLogic.homeTasks(tasks, scope: scope, total: total ?? tasks.filter { !$0.done }.count,
                                   today: "2026-12-28", pinned: pinned, added: added)
    }

    private func homeIDs(_ tasks: [VaultTask], pinned: [String] = []) -> [String] {
        homeList(tasks, pinned: pinned).tasks.map(\.id)
    }

    /// The rows on the folded card.
    private func foldedIDs(_ tasks: [VaultTask], pinned: [String] = []) -> [String] {
        let list = homeList(tasks, pinned: pinned)
        return list.tasks.prefix(list.folded).map(\.id)
    }

    func testHomeShowsOneScopeAtATimeWithItsOwnDueWorkPinsAndPreview() {
        let tasks = [
            openTask("p-late", line: 1, due: "2026-12-27"), openTask("w-late", line: 2, due: "2026-12-27", scope: .work),
            openTask("p-pin", line: 3), openTask("w-pin", line: 4, scope: .work),
            openTask("p-soon", line: 5, due: "2026-12-30"), openTask("w-soon", line: 6, due: "2026-12-30", scope: .work),
            openTask("p-none", line: 7), openTask("w-done", line: 8, done: true, scope: .work),
        ]
        let pins = [tasks[3].pinKey, tasks[2].pinKey]

        let personal = homeList(tasks, pinned: pins)
        XCTAssertEqual(personal.tasks.map(\.id), ["p-late", "p-pin", "p-soon", "p-none"])
        XCTAssertEqual(personal.folded, 3)
        XCTAssertEqual(personal.unlisted, 0)

        let work = homeList(tasks, scope: .work, pinned: pins)
        XCTAssertEqual(work.tasks.map(\.id), ["w-late", "w-pin", "w-soon"])
        XCTAssertEqual(work.folded, 3)

        // Every open task is in exactly one of the two, so both are reachable through the toggle.
        XCTAssertEqual(Set(personal.tasks.map(\.id) + work.tasks.map(\.id)),
                       Set(tasks.filter { !$0.done }.map(\.id)))
    }

    func testHomeCountsWhatTheServerCutAsUnknownScope() {
        let listed = [openTask("p", line: 1), openTask("w1", line: 2, scope: .work), openTask("w2", line: 3, scope: .work)]
        // Seven open, three listed: four are of either scope, whichever is on show.
        for scope in [VaultTaskScope.personal, .work] {
            XCTAssertEqual(homeList(listed, scope: scope, total: 7).unlisted, 4, "\(scope)")
        }
        let onlyWork = Array(listed.dropFirst())
        let empty = homeList(onlyWork, total: 500)
        XCTAssertTrue(empty.tasks.isEmpty)
        XCTAssertEqual(empty.unlisted, 498, "an empty scope of a cut list is not proven empty")
        XCTAssertEqual(homeList(onlyWork).unlisted, 0, "a complete read can say the scope is empty")
    }

    func testATaskAddedUnderEitherScopeStaysInViewThere() {
        for scope in [VaultTaskScope.personal, .work] {
            let due = (1...3).map { openTask("due\($0)", line: $0, due: "2026-12-28", scope: scope) }
            let added = openTask("new", line: 4, version: "n1", scope: scope)
            let write = VaultTaskWrite(
                scope: scope, id: added.id, path: added.path, line: added.line, done: false, version: added.version)
            let list = homeList(due + [added], scope: scope, added: write)
            XCTAssertEqual(list.tasks.prefix(list.folded).map(\.id), ["due1", "due2", "due3", "new"], "\(scope)")
            let other: VaultTaskScope = scope == .work ? .personal : .work
            XCTAssertTrue(homeList(due + [added], scope: other, added: write).tasks.isEmpty, "\(scope)")
        }
    }

    func testFoldedHomeKeepsEveryDueAndPinnedTaskAndFillsOnlySpareRows() {
        let due = [openTask("overdue", line: 1, due: "2026-12-27"), openTask("today1", line: 2, due: "2026-12-28"),
                   openTask("today2", line: 3, due: "2026-12-28")]
        let other = [openTask("soon", line: 4, due: "2026-12-30"), openTask("undated", line: 5)]
        let fourth = openTask("pinned", line: 6, version: "v1")
        var preferences = JarvisNotesPreferences()
        preferences.apply(.init(.pinTask, id: fourth.pinKey))
        XCTAssertEqual(foldedIDs(due + other + [fourth], pinned: preferences.pinnedTaskIds),
                       ["overdue", "today1", "today2", "pinned"])

        // Moved to today it is still one row, now with the due work.
        let moved = openTask("pinned", line: 6, due: "2026-12-28", version: "v2")
        preferences.apply(.init(.replaceTask, from: fourth.pinKey, to: moved.pinKey))
        XCTAssertEqual(foldedIDs(due + other + [moved], pinned: preferences.pinnedTaskIds),
                       ["overdue", "today1", "today2", "pinned"])
        XCTAssertEqual(homeIDs(due + other + [moved], pinned: preferences.pinnedTaskIds),
                       ["overdue", "today1", "today2", "pinned", "soon", "undated"])

        // Without deadlines the pins lead, and upcoming and undated work fills the rest of the three rows.
        let pins = (1...4).map { openTask("pin\($0)", line: 10 + $0) }
        XCTAssertEqual(foldedIDs(other + pins, pinned: pins.map(\.pinKey)), ["pin1", "pin2", "pin3", "pin4"])
        XCTAssertEqual(foldedIDs(other + [pins[0]], pinned: [pins[0].pinKey]), ["pin1", "soon", "undated"])
        XCTAssertEqual(foldedIDs(other), ["soon", "undated"])
    }

    func testHomeTasksShowDueWorkThenPinsThenUpcomingAndUndatedOnce() {
        let overdue = openTask("overdue", line: 1, due: "2026-12-27")
        let today = openTask("today", line: 2, due: "2026-12-28")
        let soon = openTask("soon", line: 3, due: "2026-12-30")
        let later = openTask("later", line: 4, due: "2027-01-02")
        let undated = openTask("undated", line: 5)
        let pinnedUndated = openTask("pinned-undated", line: 6)
        let done = openTask("done", line: 7, done: true)
        let pinned = [pinnedUndated.pinKey, today.pinKey, "Personal/Tasks.md#gone", later.pinKey, done.pinKey]
        XCTAssertEqual(
            homeIDs([undated, later, done, pinnedUndated, soon, today, overdue], pinned: pinned),
            ["overdue", "today", "pinned-undated", "later", "soon", "undated"])
    }

    func testHomePreviewKeepsItsLastSpareRowForAnUndatedTask() {
        let upcoming = ["2026-12-29", "2026-12-30", "2026-12-31"].enumerated().map {
            openTask("soon\($0.offset + 1)", line: $0.offset + 1, due: $0.element)
        }
        let undated = [openTask("undated1", line: 4), openTask("undated2", line: 5)]
        let today = openTask("today", line: 6, due: "2026-12-28")
        let overdue = openTask("overdue", line: 7, due: "2026-12-27")
        XCTAssertEqual(homeIDs(upcoming + undated), ["soon1", "soon2", "undated1", "soon3", "undated2"])
        XCTAssertEqual(homeIDs(upcoming + undated + [today]), ["today", "soon1", "undated1", "soon2", "soon3", "undated2"])
        // One row left goes to the nearest dated task, and fewer dated tasks than rows leave room anyway.
        XCTAssertEqual(Array(homeIDs(upcoming + undated + [today, overdue]).prefix(3)), ["overdue", "today", "soon1"])
        XCTAssertEqual(homeIDs([upcoming[0]] + undated), ["soon1", "undated1", "undated2"])
    }

    func testPinningOneOfTwoIdenticalLinesHidesNeither() {
        let first = openTask("first", line: 1, version: "same")
        let second = openTask("second", line: 2, version: "same")
        let sections = JarvisNotesLogic.taskSections(
            [first, second], today: "2026-12-28", sort: .due, scope: .all, pinned: [first.pinKey])
        XCTAssertEqual(sections.map(\.kind), [.pinned])
        XCTAssertEqual(sections.first?.tasks.map(\.id), ["first", "second"])
        XCTAssertEqual(homeIDs([first, second], pinned: [first.pinKey]), ["first", "second"])
    }

    func testTaskPinFollowsAnotherDeviceThroughRenameRescheduleUnpinAndCompletion() {
        let other = openTask("soon", line: 1, due: "2026-12-30")
        let undated = openTask("call", line: 2, version: "v1")
        var preferences = JarvisNotesPreferences()
        preferences.apply(.init(.pinTask, id: undated.pinKey))
        XCTAssertEqual(homeIDs([other, undated], pinned: preferences.pinnedTaskIds), ["call", "soon"])

        // Another device renames the task and gives it today's date: the pin gets a key this list does not hold.
        let edited = openTask("call", line: 2, due: "2026-12-28", version: "v2")
        var changes = JarvisTaskPinChanges()
        changes.pinsChanged(to: preferences.pinnedTaskIds, at: Date(timeIntervalSince1970: 0))
        preferences.apply(.init(.replaceTask, from: undated.pinKey, to: edited.pinKey))
        changes.pinsChanged(to: preferences.pinnedTaskIds, at: Date(timeIntervalSince1970: 60), fromServer: true)
        XCTAssertEqual(changes.readNeeded(for: [other, undated]), Date(timeIntervalSince1970: 60))
        XCTAssertEqual(homeIDs([other, edited], pinned: preferences.pinnedTaskIds), ["call", "soon"])

        preferences.apply(.init(.unpinTask, id: edited.pinKey))
        changes.pinsChanged(to: preferences.pinnedTaskIds, at: Date(timeIntervalSince1970: 120))
        XCTAssertNil(changes.readNeeded(for: [other]))
        XCTAssertEqual(preferences.pinnedTaskIds, [])
        XCTAssertEqual(homeIDs([other, edited], pinned: preferences.pinnedTaskIds), ["call", "soon"])
        XCTAssertEqual(homeIDs([other, openTask("call", line: 2, due: "2026-12-28", version: "v3", done: true)]), ["soon"])
    }

    func testAPinAsksForOneReadAfterItArrivedOnlyWhileNoLoadedTaskMatches() {
        let known = openTask("known", line: 1)
        var changes = JarvisTaskPinChanges()
        let first = Date(timeIntervalSince1970: 100), second = Date(timeIntervalSince1970: 200)
        XCTAssertNil(changes.readNeeded(for: [known]))
        XCTAssertNil(changes.readNeeded(for: nil))
        changes.pinsChanged(to: [known.pinKey, "Personal/Tasks.md#gone"], at: first)
        XCTAssertEqual(changes.readNeeded(for: [known]), first)

        // A later arrival asks for a later read; the pins already here keep their own moment.
        changes.pinsChanged(to: ["Personal/Tasks.md#new", "Personal/Tasks.md#gone", known.pinKey], at: second)
        XCTAssertEqual(changes.readNeeded(for: [known]), second)
        changes.pinsChanged(to: ["Personal/Tasks.md#gone", known.pinKey], at: Date(timeIntervalSince1970: 300))
        XCTAssertEqual(changes.readNeeded(for: [known]), first)
        changes.pinsChanged(to: [known.pinKey], at: second)
        XCTAssertNil(changes.readNeeded(for: [known]))
    }

    func testAPinRemovedElsewhereAsksForOneReadWhileTheRowsStillHoldItsTask() {
        let done = openTask("done", line: 1), kept = openTask("kept", line: 2)
        var changes = JarvisTaskPinChanges()
        let pinned = Date(timeIntervalSince1970: 100), removed = Date(timeIntervalSince1970: 200)
        changes.pinsChanged(to: [done.pinKey, kept.pinKey], at: pinned)

        // Unpinned on this phone: the task is still open and nothing needs reading.
        changes.pinsChanged(to: [done.pinKey], at: removed)
        XCTAssertNil(changes.readNeeded(for: [done, kept]))

        // Completed on another device: rows that still hold it, or none loaded yet, need a read from after that.
        changes.pinsChanged(to: [], at: removed, fromServer: true)
        XCTAssertEqual(changes.readNeeded(for: [done, kept]), removed)
        XCTAssertEqual(changes.readNeeded(for: nil), removed)
        XCTAssertNil(changes.readNeeded(for: [kept]))

        // Pinned again, it is no longer a removal.
        changes.pinsChanged(to: [done.pinKey], at: Date(timeIntervalSince1970: 300), fromServer: true)
        XCTAssertNil(changes.readNeeded(for: [done, kept]))
    }

    func testATaskJustAddedOnHomeShowsWithoutExpandingOrReordering() {
        let due = [openTask("overdue", line: 1, due: "2026-12-27"), openTask("today1", line: 2, due: "2026-12-28"),
                   openTask("today2", line: 3, due: "2026-12-28")]
        let soon = ["2026-12-29", "2026-12-30", "2026-12-31"].enumerated().map {
            openTask("soon\($0.offset + 1)", line: $0.offset + 4, due: $0.element)
        }
        let older = openTask("older", line: 7)
        let added = openTask("new", line: 8, version: "n1")
        let write = VaultTaskWrite(
            scope: nil, id: added.id, path: added.path, line: added.line, done: false, version: added.version)
        func folded(_ tasks: [VaultTask], _ write: VaultTaskWrite?, pinned: [String] = []) -> [String] {
            let list = homeList(tasks, pinned: pinned, added: write)
            return list.tasks.prefix(list.folded).map(\.id)
        }

        let all = due + soon + [older, added]
        XCTAssertEqual(folded(all, write), ["overdue", "today1", "today2", "new"])
        XCTAssertEqual(folded(all, nil), ["overdue", "today1", "today2"], "The next visit orders it as usual")
        XCTAssertEqual(folded(soon + [older, added], write), ["soon1", "soon2", "new"])
        XCTAssertEqual(folded([older, added], write), ["older", "new"])
        XCTAssertEqual(folded(all, write, pinned: [older.pinKey]), ["overdue", "today1", "today2", "older", "new"])
        XCTAssertEqual(folded(all, write, pinned: [added.pinKey]), ["overdue", "today1", "today2", "new"])

        // Another line inserted above moves it and takes over its old id; its note and text still find it.
        let moved = openTask("new-moved", line: 9, version: "n1")
        let intruder = openTask("new", line: 8, version: "other")
        XCTAssertEqual(folded(due + soon + [older, moved], write), ["overdue", "today1", "today2", "new-moved"])
        XCTAssertEqual(folded(due + soon + [older, intruder, moved], write), ["overdue", "today1", "today2", "new-moved"])
        XCTAssertEqual(folded(soon + [older, intruder, moved], write), ["soon1", "soon2", "new-moved"])
        // Gone before the read, it promotes nothing, whatever now has its id.
        XCTAssertEqual(folded(due + soon + [older, intruder], write), ["overdue", "today1", "today2"])
        XCTAssertEqual(folded(soon + [older, intruder], write), folded(soon + [older, intruder], nil))
        let list = homeList(all, added: write)
        XCTAssertEqual(list.tasks.count, all.count)
        XCTAssertEqual(list.tasks.map(\.id).filter { $0 == "new" }, ["new"])
    }

    func testSavePolicyNeverWritesAnUnchangedNoteAndNamesAnUntitledOne() throws {
        let withTable = "# Plan\nSome text\n| a | b |\n|---|---|\n| 1 | 2 |\nMore text\n"
        let normalised = JarvisNoteSavePolicy.editorForm(of: withTable)
        XCTAssertEqual(JarvisNoteSavePolicy.editorForm(of: normalised), normalised)
        XCTAssertFalse(JarvisNoteSavePolicy.isOwnerEdit(draft: normalised, baseline: withTable))
        XCTAssertFalse(JarvisNoteSavePolicy.isOwnerEdit(draft: withTable, baseline: withTable))
        XCTAssertTrue(JarvisNoteSavePolicy.isOwnerEdit(draft: withTable + "x", baseline: withTable))

        let stamp = "20260311-120000"
        func naming(_ title: String, _ body: String, leaving: Bool) -> JarvisNoteSavePolicy.Naming? {
            JarvisNoteSavePolicy.naming(folder: "Work", typedTitle: title, body: body, leaving: leaving, stamp: stamp)
        }
        XCTAssertNil(naming("", "- [ ] Call back\n", leaving: false))
        XCTAssertEqual(naming("Plan", "x", leaving: false)?.title, "Plan")
        XCTAssertEqual(naming("", "- [ ] **Call** back\n", leaving: true)?.title, "Call back")
        XCTAssertEqual(naming("", "", leaving: true)?.title, "Untitled")
        XCTAssertTrue(try XCTUnwrap(naming("", "text", leaving: true)).path.hasPrefix("Work/"))

        // A create that may have landed is retried against the same file, whatever the title has become.
        let first = naming("", "Call back\n", leaving: true)
        let edited = naming("", "Call Mette back\n", leaving: true)
        XCTAssertNotEqual(first?.path, edited?.path)
        let retried = JarvisNoteSavePolicy.keepingCreated(edited, unconfirmedPath: first?.path, body: "Call Mette back\n")
        XCTAssertEqual(retried?.path, first?.path)
        XCTAssertEqual(retried?.title, "Call Mette back")
        XCTAssertEqual(JarvisNoteSavePolicy.keepingCreated(naming("", "x", leaving: false), unconfirmedPath: "Work/A.md", body: "x")?.path, "Work/A.md")
        XCTAssertEqual(JarvisNoteSavePolicy.keepingCreated(edited, unconfirmedPath: nil, body: "x"), edited)
    }

    func testMoveTargetsIncludeSubfoldersAndTheirAncestorsIndented() {
        func summary(_ path: String) -> VaultNoteSummary {
            let directory = path.split(separator: "/").dropLast().joined(separator: "/")
            return VaultNoteSummary(path: path, title: path, folder: directory.split(separator: "/").first.map(String.init) ?? "",
                                    directory: directory, updatedAt: "2026-03-11T09:00:00Z")
        }
        let targets = JarvisNotesGrouping.moveTargets(
            notes: [summary("Work/a.md"), summary("Work/Projects/b.md"), summary("Home/c.md")], directories: ["Work/Archive"]
        )
        XCTAssertEqual(targets.map(\.path), ["Work", "Work/Projects", "Work/Archive", "Home"])
        XCTAssertEqual(targets.map(\.depth), [0, 1, 1, 0])
        XCTAssertEqual(targets.first?.count, 2)
    }

    func testEditBlockReasonAndStatusSeparateMissingTitleFromRejectedBody() {
        // Empty and whitespace-only titles both classify as missingTitle and render once in the header (never duplicated in footer).
        for blankTitle in ["", "   ", " \t\n "] {
            let reason = JarvisNoteSavePolicy.editBlockReason(draftTitle: blankTitle, draftContent: "Synthetic body text.")
            XCTAssertEqual(reason, .missingTitle)
            XCTAssertEqual(
                JarvisNoteSavePolicy.editStatus(saving: false, failureRefused: false, hasFailure: false, blockReason: reason, isDirty: true),
                .needsTitle
            )
            XCTAssertFalse(JarvisNoteSavePolicy.showsFooterBlockReason(blockReason: reason, isDirty: true))
        }

        // Rejected body text (NUL scalar or over 256 KB) with a valid title must never blame the title.
        let nulBody = "# Synthetic long handbook\n\nSection 1\u{0000}corrupt"
        let oversizedBody = "# Synthetic long handbook\n\n" + String(repeating: "a", count: JarvisNotesLogic.maximumNoteBytes + 1)
        for badContent in [nulBody, oversizedBody] {
            let reason = JarvisNoteSavePolicy.editBlockReason(draftTitle: "Synthetic long handbook", draftContent: badContent)
            XCTAssertEqual(reason, .invalidContent)
            XCTAssertEqual(
                JarvisNoteSavePolicy.editStatus(saving: false, failureRefused: false, hasFailure: false, blockReason: reason, isDirty: true),
                .invalidContent
            )
            XCTAssertTrue(JarvisNoteSavePolicy.showsFooterBlockReason(blockReason: reason, isDirty: true))
        }

        // Valid edits transition cleanly between saved, unsaved, saving, refused and failed without footer block text.
        let validReason = JarvisNoteSavePolicy.editBlockReason(
            draftTitle: "Synthetic long handbook",
            draftContent: "# Synthetic long handbook\n\nSection 1: Synthetic rollout check\n"
        )
        XCTAssertNil(validReason)
        XCTAssertFalse(JarvisNoteSavePolicy.showsFooterBlockReason(blockReason: validReason, isDirty: true))
        XCTAssertEqual(
            JarvisNoteSavePolicy.editStatus(saving: false, failureRefused: false, hasFailure: false, blockReason: nil, isDirty: false),
            .saved
        )
        XCTAssertEqual(
            JarvisNoteSavePolicy.editStatus(saving: false, failureRefused: false, hasFailure: false, blockReason: nil, isDirty: true),
            .unsaved
        )
        XCTAssertEqual(
            JarvisNoteSavePolicy.editStatus(saving: true, failureRefused: false, hasFailure: false, blockReason: .invalidContent, isDirty: true),
            .saving
        )
        XCTAssertEqual(
            JarvisNoteSavePolicy.editStatus(saving: false, failureRefused: true, hasFailure: true, blockReason: nil, isDirty: true),
            .refused
        )
        XCTAssertEqual(
            JarvisNoteSavePolicy.editStatus(saving: false, failureRefused: false, hasFailure: true, blockReason: nil, isDirty: true),
            .failed
        )

        // Localized strings resolve to real copy rather than raw keys.
        XCTAssertNotEqual(JarvisNotesLocalization.string(.addTitle), JarvisNotesLocalizationKey.addTitle.rawValue)
        XCTAssertNotEqual(JarvisNotesLocalization.string(.notSaved), JarvisNotesLocalizationKey.notSaved.rawValue)
        XCTAssertNotEqual(JarvisNotesLocalization.string(.saveInvalidText), JarvisNotesLocalizationKey.saveInvalidText.rawValue)
    }

    func testRemoveNotePreferenceCleansUnpinnedNoteRecentVisitsAndPinnedTasks() throws {
        let visitDate = try XCTUnwrap(JarvisNotesGrouping.date("2026-11-05T09:00:00Z"))
        let pinnedPath = "Work/Projects/long-handbook.md"
        let unpinnedDeletedPath = "Work/Projects/release.md"
        var preferences = JarvisNotesPreferences()

        preferences.apply(.init(.pinNote, path: pinnedPath))
        preferences.apply(.visit(pinnedPath, at: visitDate))
        preferences.apply(.visit(unpinnedDeletedPath, at: visitDate))
        preferences.apply(.init(.pinTask, id: "\(pinnedPath)#task-keep"))
        preferences.apply(.init(.pinTask, id: "\(unpinnedDeletedPath)#task-a"))
        preferences.apply(.init(.pinTask, id: "\(unpinnedDeletedPath)#task-b"))

        XCTAssertFalse(preferences.pinnedNotePaths.contains(unpinnedDeletedPath))
        XCTAssertTrue(preferences.recentVisits.contains { $0.path == unpinnedDeletedPath })
        XCTAssertEqual(preferences.pinnedTaskIds.filter { $0.hasPrefix(unpinnedDeletedPath + "#") }.count, 2)

        preferences.apply(.init(.removeNote, path: unpinnedDeletedPath))

        XCTAssertFalse(preferences.recentVisits.contains { $0.path == unpinnedDeletedPath })
        XCTAssertTrue(preferences.pinnedTaskIds.filter { $0.hasPrefix(unpinnedDeletedPath + "#") }.isEmpty)
        XCTAssertEqual(preferences.pinnedNotePaths, [pinnedPath])
        XCTAssertEqual(preferences.pinnedTaskIds, ["\(pinnedPath)#task-keep"])
        XCTAssertEqual(preferences.recentVisits.map(\.path), [pinnedPath])
    }
}
