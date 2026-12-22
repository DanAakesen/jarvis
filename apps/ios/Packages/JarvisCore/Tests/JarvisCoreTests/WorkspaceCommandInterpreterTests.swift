import Foundation
import XCTest
@testable import JarvisCore

final class WorkspaceCommandInterpreterTests: XCTestCase {
    private func command(_ operation: String, _ fields: [String: JSONValue] = [:]) -> WorkspaceCommand {
        WorkspaceCommand(commandId: "c1", operation: operation, fields: fields)
    }

    private func intent(_ command: WorkspaceCommand) -> WorkspaceCommandIntent? {
        if case .supported(let intent) = WorkspaceCommandInterpreter.interpret(command) { return intent }
        return nil
    }

    func testVoiceWindowInterpretsRelativeActionsWithoutAViewID() {
        for action in [VoiceWindowAction.previous, .next, .close] {
            XCTAssertEqual(intent(command("voice-window", ["action": .string(action.rawValue)])), .voiceWindow(action))
        }
        XCTAssertNil(intent(command("voice-window", ["action": .string("end")])))
    }

    func testGeometryAndPlacementBringTheNamedViewForwardOnAPhone() {
        for operation in ["place", "move", "resize", "show", "focus", "restore"] {
            XCTAssertEqual(intent(command(operation, ["viewId": .string("plan")])), .focus(viewId: "plan"), operation)
        }
        XCTAssertEqual(
            intent(command("arrange", ["viewIds": .array([.string("b"), .string("a")]), "layout": .string("cascade")])),
            .focus(viewId: "b")
        )
    }

    func testAViewThisBuildCannotDrawIsRefusedSoTheServerFallsBackToChat() {
        func create(renderer: String, version: Int) -> WorkspaceCommandInterpretation {
            let view: JSONValue = .object([
                "version": .number(Double(version)), "title": .string("Today"), "renderer": .string(renderer),
                "source": .object(["id": .string("now"), "status": .string("complete")]),
                "data": .object(["items": .array([.object(["title": .string("Entry")])])]),
            ])
            return WorkspaceCommandInterpreter.interpret(command("create", ["viewId": .string("today"), "view": view]))
        }
        let refusal = WorkspaceCommandInterpretation.refused(
            reason: JarvisWorkspaceLocalization.string(.unsupportedViewKind, language: .en))
        XCTAssertEqual(create(renderer: "hologram", version: 1), refusal)
        XCTAssertEqual(create(renderer: "list", version: 99), refusal)
        XCTAssertNotNil(intent(command("create", ["viewId": .string("today"), "view": .object([
            "version": .number(1), "title": .string("Today"), "renderer": .string("list"),
            "source": .object(["id": .string("now"), "status": .string("complete")]),
            "data": .object(["items": .array([.object(["title": .string("Entry")])])]),
        ])])))
    }

    func testPlainProseNeverOpensAWindowButResultsAndProgressStillDo() throws {
        // Dan: plain prose never opens a Voice or Chat window; the refusal tells Jarvis to say it or answer with it.
        // Results the server already sends as text (agenda, free time, Browser task progress) must still be shown:
        // refusing progress would stop the browser task.
        func create(_ renderer: String, _ data: JSONValue, status: String = "complete",
                    actions: JSONValue? = nil) throws -> WorkspaceCommandInterpretation {
            var view: [String: JSONValue] = [
                "version": .number(1), "title": .string("Today"), "renderer": .string(renderer),
                "source": .object(["id": .string("now"), "status": .string(status)]), "data": data,
            ]
            if let actions { view["actions"] = actions }
            let checked = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(JSONValue.object(view)))
            return WorkspaceCommandInterpreter.interpret(command("create", ["viewId": .string("today"), "view": checked]))
        }
        func text(_ lines: [String], markdown: Bool = false) -> JSONValue {
            .object(["format": .string(markdown ? "markdown" : "plain"), "content": .string(lines.joined(separator: "\n"))])
        }
        let refusal = WorkspaceCommandInterpretation.refused(
            reason: JarvisWorkspaceLocalization.string(.plainProse, language: .en))

        let prose = [
            // An ordinary answer over several lines is still a paragraph.
            text(["I checked the forecast for you.", "It stays mild and dry through the evening,",
                  "with a light wind after dark."]),
            text(["No events in this period."]),
            // One generic `label: value` row, under a heading or not, is a sentence, not a result.
            text(["Weather", "Today: mild and dry, with a light wind after dark."]),
            text(["Currently: mild and dry."]),
            text(["**Mild** and dry.", "", "- Light wind."], markdown: true),
        ]
        for data in prose { XCTAssertEqual(try create("text", data), refusal, "\(data)") }

        let shown: [WorkspaceCommandInterpretation] = [
            // The calendar agenda: day headings over time-led and ` · ` rows.
            try create("text", text(["Monday 15 December", "09:00–10:00 · Standup", "12:00–13:00 · Lunch (Cafe)",
                                     "", "Tuesday 16 December", "All day · Holiday"])),
            // One calendar result under its heading: the next event, a single all-day event, one free slot.
            try create("text", text(["Monday 15 December", "09:00–10:00 · Standup"])),
            try create("text", text(["Tuesday 16 December", "All day · Holiday"])),
            try create("text", text(["Free 30-minute slots:", "15 December 2026 at 10:00 to 15 December 2026 at 10:30"])),
            // Free time: a lead-in over date-led rows.
            try create("text", text(["Free 30-minute slots:", "15 December 2026 at 10:00 to 15 December 2026 at 10:30",
                                     "15 December 2026 at 14:00 to 15 December 2026 at 14:30"])),
            // Browser task progress while it runs (a typed partial source), and its final step.
            try create("text", text(["Browser: Internal browser", "Step 1", "Action: open", "Result: Opening the page."]),
                       status: "partial"),
            try create("text", text(["Browser: Internal browser", "Step 3", "Action: click", "Target: Search",
                                     "Result: The results are open."])),
            // An incomplete agenda ends with a sentence, and its partial source says so.
            try create("text", text(["Monday 15 December", "09:00–10:00 · Standup", "",
                                     "More events may exist than are shown."]), status: "partial"),
            try create("text", text(["| Hour | C |", "|---|---|", "| 20 | -2 |"], markdown: true)),
            try create("text", text(["- Milk", "- Eggs"], markdown: true)),
            try create("text", text(["```", "let a = 1", "```"], markdown: true)),
            try create("text", text(["Mild."]),
                       actions: .array([.object(["type": .string("open-route"), "route": .string("/settings")])])),
            try create("list", .object(["items": .array([.object(["title": .string("Passport")])])])),
        ]
        for interpretation in shown {
            guard case .supported(.present) = interpretation else { return XCTFail("\(interpretation)") }
        }
    }

    func testArrangeWithoutAViewIsRefused() {
        guard case .refused = WorkspaceCommandInterpreter.interpret(command("arrange", ["viewIds": .array([])])) else {
            return XCTFail("expected a refusal")
        }
    }

    func testBulkOperationsHideOrForgetWhatIsOnScreen() {
        XCTAssertEqual(intent(command("minimise-all")), .dismissAll(forget: false))
        XCTAssertEqual(intent(command("close-all")), .dismissAll(forget: true))
        XCTAssertEqual(intent(command("restore-all")), .restoreLast)
    }

    func testFactoryNavigationKeepsAValidTaskIdAndDropsAnythingElse() {
        XCTAssertEqual(
            intent(command("navigate", ["page": .string("factory"), "taskId": .string("42")])),
            .navigate(page: "factory", taskId: "42")
        )
        XCTAssertEqual(
            intent(command("navigate", ["page": .string("factory"), "taskId": .string("0042")])),
            .navigate(page: "factory", taskId: nil)
        )
        XCTAssertEqual(
            intent(command("navigate", ["page": .string("notes"), "taskId": .string("42")])),
            .navigate(page: "notes", taskId: nil)
        )
    }

    func testAnOperationThePhoneDoesNotHaveIsStillRefused() {
        guard case .refused = WorkspaceCommandInterpreter.interpret(command("pin", ["viewId": .string("plan")])) else {
            return XCTFail("expected a refusal")
        }
    }

    func testAppleMapsInputAndBufferedArrival() throws {
        var fields: [String: JSONValue] = ["target": .string("phone"), "query": .string("Museum"),
            "origin": .string("Central Station"), "mode": .string("walking"), "arriveBy": .string("2026-11-23T09:00:00.000+01:00"),
            "bufferMinutes": .number(10)]
        let request = try XCTUnwrap(AppleMapsRequest(command: command("apple-maps", fields)))
        XCTAssertEqual(request.mode, "walking")
        XCTAssertEqual(request.arrivalDate, ISO8601DateFormatter().date(from: "2026-11-23T07:50:00Z"))
        fields["arriveBy"] = .string("tomorrow morning")
        XCTAssertNil(AppleMapsRequest(command: command("apple-maps", fields)))
        fields["arriveBy"] = nil
        fields["origin"] = nil
        fields["searchOnly"] = .bool(true)
        XCTAssertEqual(AppleMapsRequest(command: command("apple-maps", fields))?.searchOnly, true)
        fields["target"] = .string("web")
        XCTAssertNil(AppleMapsRequest(command: command("apple-maps", fields)))
    }

    func testAppleMapsNeedsAnOriginExceptForAnExplicitNamedSearch() {
        XCTAssertFalse(AppleMapsRequest(query: "pharmacy nearby").canSearchDestination(hasOrigin: false))
        let route = AppleMapsRequest(query: "museum", origin: "unresolved address")
        XCTAssertFalse(route.canSearchDestination(hasOrigin: false))
        XCTAssertTrue(route.canSearchDestination(hasOrigin: true))
        XCTAssertTrue(AppleMapsRequest(query: "Tivoli Copenhagen", searchOnly: true).canSearchDestination(hasOrigin: false))
    }

    func testAppleMapsSelectionUsesTheOriginalOrderAndEstimate() throws {
        let id = UUID().uuidString.lowercased()
        var fields: [String: JSONValue] = ["target": .string("phone"), "lookupId": .string(id), "ordinal": .number(2)]
        let selection = try XCTUnwrap(AppleMapsSelection(command: command("apple-maps", fields)))
        XCTAssertEqual(selection.lookupId, id)
        let places = ["First", "Second"].map { AppleMapsPlace(name: $0, address: "", latitude: 0, longitude: 0, travelSeconds: 490) }
        let original = AppleMapsResult(places: places, mode: "walking", observedAt: "time", bufferMinutes: 5)
        let chosen = try XCTUnwrap(original.selecting(ordinal: selection.ordinal))
        XCTAssertEqual(chosen.places, [places[1]])
        XCTAssertEqual(chosen.places[0].travelMinutes, 9)
        XCTAssertEqual(chosen.observedAt, original.observedAt)
        XCTAssertNil(original.selecting(ordinal: 3))
        fields["query"] = .string("changed search")
        XCTAssertNil(AppleMapsSelection(command: command("apple-maps", fields)))
        XCTAssertNil(AppleMapsRequest(command: command("apple-maps", fields)))
    }

    func testNearbyShopNeedsTheNameOnThePlaceAndADistanceWithinTheSearchRadius() throws {
        let fields: [String: JSONValue] = ["target": .string("phone"), "query": .string("North Loom"), "nearby": .string("name")]
        let shop = try XCTUnwrap(AppleMapsRequest(command: command("apple-maps", fields)))
        XCTAssertFalse(shop.canSearchDestination(hasOrigin: false))
        XCTAssertTrue(shop.acceptsBusinessPlace(name: "NORTH-LOOM Boutique", distanceMeters: 10_000))
        XCTAssertFalse(shop.acceptsBusinessPlace(name: "Store Road", distanceMeters: 220))
        XCTAssertFalse(shop.acceptsBusinessPlace(name: "North Looming", distanceMeters: 220))
        XCTAssertFalse(shop.acceptsBusinessPlace(name: "North Loom", distanceMeters: 850_000))
        XCTAssertFalse(shop.acceptsBusinessPlace(name: nil, distanceMeters: 100))
        var invalid = fields
        invalid["searchOnly"] = .bool(true)
        XCTAssertNil(AppleMapsRequest(command: command("apple-maps", invalid)))

        let category = AppleMapsRequest(query: "pharmacy", nearby: .category)
        XCTAssertTrue(category.acceptsBusinessPlace(name: "Central Apotek", distanceMeters: 100))
        XCTAssertFalse(category.acceptsBusinessPlace(name: "Central Apotek", distanceMeters: 10_001))
    }

    func testNearestBusinessRanksAllQualifiedMatchesBeyondNearbyRadius() throws {
        let fields: [String: JSONValue] = ["target": .string("phone"), "query": .string("North Loom"), "nearest": .bool(true)]
        let nearest = try XCTUnwrap(AppleMapsRequest(command: command("apple-maps", fields)))
        XCTAssertFalse(nearest.canSearchDestination(hasOrigin: false))
        XCTAssertNil(AppleMapsRequest(command: command("apple-maps", fields.merging(["nearby": .string("name")]) { _, value in value })))
        XCTAssertNil(AppleMapsRequest(command: command("apple-maps", fields.merging(["searchOnly": .bool(true)]) { _, value in value })))

        let candidates: [(name: String?, distanceMeters: Double)] = [
            ("Store Road", 300), ("North Loom", 190_000), ("North Looming", 250),
            ("North-Loom Boutique", 65_000), ("North Loom", .nan)
        ]
        XCTAssertEqual(nearest.rankedBusinessIndices(candidates), [3])
        XCTAssertTrue(AppleMapsRequest(query: "North Loom", nearby: .name).rankedBusinessIndices(candidates).isEmpty)
    }

    @MainActor
    func testNearestSearchFindsTheLocalBranchBeforeWidening() async throws {
        let request = AppleMapsRequest(query: "North Loom", nearest: true)
        var radii: [Int?] = []
        let matches = try await request.searchBusinesses { radius -> [(String, Double)] in
            radii.append(radius)
            return radius == 10_000 ? [("North Loom", 1_200), ("North Loom", 450)] : [("North Loom", 67_000)]
        } measure: { ($0.0, $0.1) }
        XCTAssertEqual(radii, [10_000])
        XCTAssertEqual(matches.map { $0.1 }, [450])
    }

    @MainActor
    func testBusinessSearchWidensOnlyAnExplicitNearestRequestAfterCheckingDistanceAndName() async throws {
        for isNearest in [false, true] {
            let request = AppleMapsRequest(query: "North Loom", nearby: isNearest ? nil : .name, nearest: isNearest)
            var radii: [Int?] = []
            let matches = try await request.searchBusinesses { radius -> [(String, Double)] in
                radii.append(radius)
                // A regional result can leak out of the MapKit search rectangle; neither local
                // pass should accept it. The similarly named local business is unrelated.
                return [("North Looming", 100), ("North Loom", 67_000)]
            } measure: { ($0.0, $0.1) }
            XCTAssertEqual(radii, isNearest ? [10_000, 50_000, nil] : [10_000])
            XCTAssertEqual(matches.map { $0.1 }, isNearest ? [67_000] : [])
        }
    }

    func testPreciseLocationReceiptUsesOriginalMeasurementAndRejectsBadFixes() async throws {
        let now = Date(timeIntervalSince1970: 1_000)
        func fix(age: TimeInterval = 2, accuracy: Double = 10, latitude: Double = 55.12345678) -> WorkspaceLocationReceipt? {
            WorkspaceLocationReceipt(latitude: latitude, longitude: 10.12345678, accuracyMeters: accuracy,
                                     observedAt: now.addingTimeInterval(-age), now: now)
        }
        let receipt = try XCTUnwrap(fix())
        let wire = try JSONDecoder().decode([String: JSONValue].self, from: JSONEncoder().encode(receipt))
        XCTAssertEqual(wire, ["latitude": .number(55.12345678), "longitude": .number(10.12345678),
                              "accuracyMeters": .number(10), "observedAt": .string("1970-01-01T00:16:38.000Z")])
        let withAddress = try await receipt.resolvingStreetAddress(from: AsyncStream { values in
            values.yield("Examplevej 12\n1234 Eksempelby")
            values.finish()
        })
        let addressWire = try JSONDecoder().decode([String: JSONValue].self, from: JSONEncoder().encode(withAddress))
        var expected = wire
        expected["streetAddress"] = .string("Examplevej 12, 1234 Eksempelby")
        XCTAssertEqual(addressWire, expected)
        let (silentGeocoder, continuation) = AsyncStream<String>.makeStream()
        defer { continuation.finish() }
        let fallback = try await receipt.resolvingStreetAddress(from: silentGeocoder, within: .milliseconds(5))
        XCTAssertEqual(fallback, receipt)
        XCTAssertNotNil(fix(age: 10, accuracy: 50))
        XCTAssertNil(fix(age: 11))
        XCTAssertNil(fix(age: -1))
        XCTAssertNil(fix(accuracy: 51))
        XCTAssertNil(fix(accuracy: -1))
        XCTAssertNil(fix(latitude: 91))
    }

    func testCurrentLocationCommandAcceptsOnlyAnExplicitPhoneTarget() {
        XCTAssertTrue(command("current-location", ["target": .string("phone")]).requestsCurrentLocation)
        XCTAssertFalse(command("current-location", [:]).requestsCurrentLocation)
        XCTAssertFalse(command("current-location", ["target": .string("desktop")]).requestsCurrentLocation)
        XCTAssertFalse(command("current-location", ["target": .string("phone"), "origin": .string("London")]).requestsCurrentLocation)
        XCTAssertFalse(command("apple-maps", ["target": .string("phone")]).requestsCurrentLocation)
    }

    func testAppleMapsSamplesOnlyRealIndicesAndCoarsensTheDeviceOrigin() {
        XCTAssertEqual(AppleMapsRequest.sampleIndices(pointCount: 1), [0])
        let samples = AppleMapsRequest.sampleIndices(pointCount: 10_000)
        XCTAssertEqual(Set(samples).count, 64)
        XCTAssertEqual(samples.first, 0)
        XCTAssertEqual(samples.last, 9_999)
        let point = AppleMapsPoint(latitude: 56.12345678, longitude: 10.12345678)
        let coarse = AppleMapsRequest.approximate(point)
        XCTAssertEqual(coarse.latitude, 56.123)
        XCTAssertNotEqual(coarse.longitude, point.longitude)
        XCTAssertEqual(coarse, AppleMapsRequest.approximate(coarse))
    }

    func testAppleMapsReceiptContainsOnlyTheCountSpeechFlagAndReason() throws {
        let receipt = WorkspaceMapReceipt(matches: 2, spoken: true, reason: .needsOrigin)
        let wire = try JSONDecoder().decode([String: JSONValue].self, from: JSONEncoder().encode(receipt))
        XCTAssertEqual(wire, ["matches": .number(2), "spoken": .bool(true), "reason": .string("needs_origin")])
        for (isDevice, expected) in [(true, "precise_iphone"), (false, "provided_address")] {
            let origin = AppleMapsOrigin(name: "Example", latitude: 1, longitude: 2, isCurrentLocation: isDevice)
            let located = WorkspaceMapReceipt(matches: 1, spoken: false, nearest: true, origin: origin)
            let payload = try JSONDecoder().decode([String: JSONValue].self, from: JSONEncoder().encode(located))
            XCTAssertEqual(payload, ["matches": .number(1), "spoken": .bool(false), "nearest": .bool(true), "originSource": .string(expected)])
        }
    }

    func testPhoneCommandCoordinatorRefusesInFlightPhoneCommandsOnBackgroundWithoutDoubleAck() {
        var coordinator = WorkspacePhoneCommandCoordinator()
        let now: Int64 = 10_000
        let expires: Int64 = 40_000

        // Non-phone workspace commands are not foreground device lookups.
        XCTAssertEqual(
            coordinator.begin(command: command("navigate", ["page": .string("home")]),
                              expiresAtMilliseconds: expires, nowMilliseconds: now, isAppActive: true),
            .ignore
        )

        // Foreground phone-dependent commands start lookups and are tracked until settled.
        let locCmd = WorkspaceCommand(commandId: "loc-1", operation: "current-location", fields: ["target": .string("phone")])
        let mapCmd = WorkspaceCommand(commandId: "map-1", operation: "apple-maps", fields: ["target": .string("phone")])
        let expectedLoc = PendingPhoneCommand(commandId: "loc-1", kind: .currentLocation, expiresAtMilliseconds: expires)
        let expectedMap = PendingPhoneCommand(commandId: "map-1", kind: .appleMaps, expiresAtMilliseconds: expires)
        XCTAssertEqual(
            coordinator.begin(command: locCmd, expiresAtMilliseconds: expires, nowMilliseconds: now, isAppActive: true),
            .startLookup(expectedLoc)
        )
        XCTAssertEqual(
            coordinator.begin(command: mapCmd, expiresAtMilliseconds: expires, nowMilliseconds: now, isAppActive: true),
            .startLookup(expectedMap)
        )

        // Entering background drains unexpired phone commands for explicit refusal before /now/events closes.
        let drained = coordinator.suspendForBackground(nowMilliseconds: now + 1_000)
        XCTAssertEqual(drained, [expectedLoc, expectedMap])
        XCTAssertTrue(coordinator.isBackgrounded)
        XCTAssertTrue(coordinator.pendingCommands.isEmpty)
        XCTAssertTrue(coordinator.hasInFlightAcknowledgements)
        XCTAssertEqual(Set(coordinator.inFlightAcknowledgements.keys), ["loc-1", "map-1"])
        // Cancelled local lookups cannot double-acknowledge after background refusal claimed them.
        XCTAssertNil(coordinator.claimForAcknowledgement(commandId: "loc-1"))
        XCTAssertNil(coordinator.claimForAcknowledgement(commandId: "map-1"))
        coordinator.finishAcknowledgement(commandId: "loc-1")
        coordinator.finishAcknowledgement(commandId: "map-1")
        XCTAssertFalse(coordinator.hasInFlightAcknowledgements)

        // Commands arriving while backgrounded are immediately refused and tracked until ack finishes.
        let lateLoc = WorkspaceCommand(commandId: "loc-2", operation: "current-location", fields: ["target": .string("phone")])
        let expectedLate = PendingPhoneCommand(commandId: "loc-2", kind: .currentLocation, expiresAtMilliseconds: expires)
        XCTAssertEqual(
            coordinator.begin(command: lateLoc, expiresAtMilliseconds: expires, nowMilliseconds: now + 2_000, isAppActive: true),
            .refuseImmediately(expectedLate, reason: expectedLate.inactiveRefusalReason)
        )
        XCTAssertEqual(Set(coordinator.inFlightAcknowledgements.keys), ["loc-2"])
        coordinator.finishAcknowledgement(commandId: "loc-2")
        XCTAssertFalse(coordinator.hasInFlightAcknowledgements)

        // Returning to foreground restores phone-command lookups and normal single-ack claiming.
        coordinator.resumeFromBackground()
        XCTAssertFalse(coordinator.isBackgrounded)
        let freshLoc = WorkspaceCommand(commandId: "loc-3", operation: "current-location", fields: ["target": .string("phone")])
        let expectedFresh = PendingPhoneCommand(commandId: "loc-3", kind: .currentLocation, expiresAtMilliseconds: expires)
        XCTAssertEqual(
            coordinator.begin(command: freshLoc, expiresAtMilliseconds: expires, nowMilliseconds: now + 3_000, isAppActive: true),
            .startLookup(expectedFresh)
        )
        XCTAssertEqual(coordinator.claimForAcknowledgement(commandId: "loc-3"), expectedFresh)
        XCTAssertTrue(coordinator.hasInFlightAcknowledgements)
        XCTAssertNil(coordinator.claimForAcknowledgement(commandId: "loc-3"))
        coordinator.finishAcknowledgement(commandId: "loc-3")
        XCTAssertFalse(coordinator.hasInFlightAcknowledgements)
    }

    @MainActor
    func testBackgroundSuspensionDrainsClaimedAndImmediateRefusalAcksBeforeClosingStream() async {
        let gate = AsyncGate()
        let coordinator = WorkspaceBackgroundSuspensionCoordinator(
            drainTimeout: .seconds(5),
            sleep: { _ in try await Task.sleep(for: .seconds(60)) }
        )
        let state = SuspensionTestRecorder()
        let leaseDone = AsyncGate()

        _ = coordinator.trackAcknowledgement {
            await gate.wait()
            state.events.append("claimed-ack-done")
        }
        _ = coordinator.trackAcknowledgement {
            await gate.wait()
            state.events.append("immediate-refusal-done")
        }

        _ = coordinator.beginSuspension(
            endLease: {
                Task { @MainActor in
                    state.events.append("lease-ended")
                    leaseDone.open()
                }
            },
            shouldCloseStream: { true },
            closeStream: { state.events.append("stream-closed") }
        )

        await Task.yield()
        XCTAssertEqual(state.events, [], "Stream must not close while claimed or immediate-refusal acks are still in flight")

        gate.open()
        await leaseDone.wait()
        XCTAssertEqual(Set(state.events.prefix(2)), ["claimed-ack-done", "immediate-refusal-done"])
        XCTAssertEqual(Array(state.events.dropFirst(2)), ["stream-closed", "lease-ended"])
    }

    @MainActor
    func testRapidBackgroundForegroundBackgroundPreservesOlderAcksAndIsolatesLeases() async {
        let ack1Gate = AsyncGate()
        let ack2Gate = AsyncGate()
        let lease1Done = AsyncGate()
        let lease2Done = AsyncGate()
        let coordinator = WorkspaceBackgroundSuspensionCoordinator(
            drainTimeout: .seconds(5),
            sleep: { _ in try await Task.sleep(for: .seconds(60)) }
        )
        let state = SuspensionTestRecorder()
        state.isBackgrounded = true

        _ = coordinator.trackAcknowledgement {
            await ack1Gate.wait()
            state.ack1Cancelled = Task.isCancelled
            state.ack1Completed = true
        }
        _ = coordinator.beginSuspension(
            endLease: {
                Task { @MainActor in
                    state.lease1Ended += 1
                    lease1Done.open()
                }
            },
            shouldCloseStream: { state.isBackgrounded },
            closeStream: { state.streamCloses += 1 }
        )
        await Task.yield()

        // Rapid foreground resume followed by a second background transition (C2) while C1's ack is still in flight.
        state.isBackgrounded = false
        coordinator.markForegroundResumed()

        state.isBackgrounded = true
        _ = coordinator.trackAcknowledgement {
            await ack2Gate.wait()
        }
        _ = coordinator.beginSuspension(
            endLease: {
                Task { @MainActor in
                    state.lease2Ended += 1
                    lease2Done.open()
                }
            },
            shouldCloseStream: { state.isBackgrounded },
            closeStream: { state.streamCloses += 1 }
        )
        await Task.yield()

        // Finishing C1's ack ends only C1's lease and must NOT cancel C1's ack, close C2's stream, or end L2.
        ack1Gate.open()
        await lease1Done.wait()
        XCTAssertTrue(state.ack1Completed)
        XCTAssertFalse(state.ack1Cancelled)
        XCTAssertEqual(state.lease1Ended, 1)
        XCTAssertEqual(state.lease2Ended, 0)
        XCTAssertEqual(state.streamCloses, 0)

        // Finishing C2's ack closes the stream once and ends L2.
        ack2Gate.open()
        await lease2Done.wait()
        XCTAssertEqual(state.lease1Ended, 1)
        XCTAssertEqual(state.lease2Ended, 1)
        XCTAssertEqual(state.streamCloses, 1)
    }

    @MainActor
    func testBackgroundSuspensionBoundsDrainWhenAckHangs() async {
        let timerGate = AsyncGate()
        let hungAckGate = AsyncGate()
        let leaseDone = AsyncGate()
        let coordinator = WorkspaceBackgroundSuspensionCoordinator(
            drainTimeout: .seconds(4),
            sleep: { _ in await timerGate.wait() }
        )
        let state = SuspensionTestRecorder()

        _ = coordinator.trackAcknowledgement {
            await hungAckGate.wait()
        }
        _ = coordinator.beginSuspension(
            endLease: {
                Task { @MainActor in
                    state.leaseEnded = true
                    leaseDone.open()
                }
            },
            shouldCloseStream: { true },
            closeStream: { state.streamClosed = true }
        )

        await Task.yield()
        XCTAssertFalse(state.streamClosed)
        XCTAssertFalse(state.leaseEnded)

        // Firing the injected drain deadline closes the stream and ends the lease without waiting on the hung ack.
        timerGate.open()
        await leaseDone.wait()
        XCTAssertTrue(state.streamClosed)
        XCTAssertTrue(state.leaseEnded)
        hungAckGate.open()
    }

    func testPhoneCommandCoordinatorCapabilitiesTrackBackgroundLockAndActiveState() throws {
        var coordinator = WorkspacePhoneCommandCoordinator()
        let now: Int64 = 1_700_000_000_000
        let expires = now + 20_000

        func encodedKeys(_ device: WorkspaceDevice) throws -> [String: Any] {
            let data = try JSONEncoder().encode(device)
            return try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        // Active, unlocked foreground advertises full phone lookup capabilities as true.
        let activeCaps = coordinator.deviceCapabilities(isAppActive: true)
        XCTAssertEqual(activeCaps.kind, .phone)
        XCTAssertEqual(activeCaps.appleMaps, true)
        XCTAssertEqual(activeCaps.appleMapsNearby, true)
        XCTAssertEqual(activeCaps.appleMapsNearest, true)
        XCTAssertEqual(activeCaps.preciseLocation, true)
        let activeJSON = try encodedKeys(activeCaps)
        XCTAssertEqual(activeJSON["kind"] as? String, "phone")
        XCTAssertEqual(activeJSON["appleMaps"] as? Bool, true)
        XCTAssertEqual(activeJSON["appleMapsNearby"] as? Bool, true)
        XCTAssertEqual(activeJSON["appleMapsNearest"] as? Bool, true)
        XCTAssertEqual(activeJSON["preciseLocation"] as? Bool, true)

        // Inactive app (e.g. cover/transition/Face ID sheet) omits all four lookup flags (nil) while keeping kind == .phone.
        let inactiveCaps = coordinator.deviceCapabilities(isAppActive: false)
        XCTAssertEqual(inactiveCaps.kind, .phone)
        XCTAssertNil(inactiveCaps.appleMaps)
        XCTAssertNil(inactiveCaps.appleMapsNearby)
        XCTAssertNil(inactiveCaps.appleMapsNearest)
        XCTAssertNil(inactiveCaps.preciseLocation)
        let inactiveJSON = try encodedKeys(inactiveCaps)
        XCTAssertEqual(inactiveJSON["kind"] as? String, "phone")
        XCTAssertNil(inactiveJSON["appleMaps"])
        XCTAssertNil(inactiveJSON["appleMapsNearby"])
        XCTAssertNil(inactiveJSON["appleMapsNearest"])
        XCTAssertNil(inactiveJSON["preciseLocation"])

        // Background Voice/CarPlay keeps kind == .phone and omits all four phone lookup flags (never sends false).
        _ = coordinator.suspendForBackground(nowMilliseconds: now)
        let backgroundCaps = coordinator.deviceCapabilities(isAppActive: true)
        XCTAssertEqual(backgroundCaps.kind, .phone)
        XCTAssertNil(backgroundCaps.appleMaps)
        XCTAssertNil(backgroundCaps.appleMapsNearby)
        XCTAssertNil(backgroundCaps.appleMapsNearest)
        XCTAssertNil(backgroundCaps.preciseLocation)
        let backgroundJSON = try encodedKeys(backgroundCaps)
        XCTAssertEqual(backgroundJSON["kind"] as? String, "phone")
        XCTAssertNil(backgroundJSON["appleMaps"])
        XCTAssertNil(backgroundJSON["appleMapsNearby"])
        XCTAssertNil(backgroundJSON["appleMapsNearest"])
        XCTAssertNil(backgroundJSON["preciseLocation"])

        // Locking while backgrounded keeps capabilities omitted; resuming while still locked keeps them omitted.
        _ = coordinator.setLocked(true, nowMilliseconds: now + 100)
        coordinator.resumeFromBackground()
        let lockedForegroundCaps = coordinator.deviceCapabilities(isAppActive: true)
        XCTAssertEqual(lockedForegroundCaps.kind, .phone)
        XCTAssertNil(lockedForegroundCaps.appleMaps)
        XCTAssertNil(lockedForegroundCaps.appleMapsNearby)
        XCTAssertNil(lockedForegroundCaps.appleMapsNearest)
        XCTAssertNil(lockedForegroundCaps.preciseLocation)

        // Phone lookups arriving while locked are refused immediately (never starting CoreLocation/MapKit).
        let lockedCmd = WorkspaceCommand(commandId: "loc-locked", operation: "current-location", fields: ["target": .string("phone")])
        let expectedLocked = PendingPhoneCommand(commandId: "loc-locked", kind: .currentLocation, expiresAtMilliseconds: expires)
        XCTAssertEqual(
            coordinator.begin(command: lockedCmd, expiresAtMilliseconds: expires, nowMilliseconds: now + 200, isAppActive: true),
            .refuseImmediately(expectedLocked, reason: expectedLocked.inactiveRefusalReason)
        )
        coordinator.finishAcknowledgement(commandId: "loc-locked")

        // Unlocking in foreground restores all four lookup flags, and locking again drains any active lookup.
        XCTAssertTrue(coordinator.setLocked(false, nowMilliseconds: now + 300).isEmpty)
        let restoredCaps = coordinator.deviceCapabilities(isAppActive: true)
        XCTAssertEqual(restoredCaps.appleMaps, true)
        XCTAssertEqual(restoredCaps.appleMapsNearby, true)
        XCTAssertEqual(restoredCaps.appleMapsNearest, true)
        XCTAssertEqual(restoredCaps.preciseLocation, true)

        let mapCmd = WorkspaceCommand(commandId: "map-lock-drain", operation: "apple-maps", fields: ["query": .string("coffee")])
        let expectedMap = PendingPhoneCommand(commandId: "map-lock-drain", kind: .appleMaps, expiresAtMilliseconds: expires)
        XCTAssertEqual(
            coordinator.begin(command: mapCmd, expiresAtMilliseconds: expires, nowMilliseconds: now + 400, isAppActive: true),
            .startLookup(expectedMap)
        )
        XCTAssertEqual(coordinator.setLocked(true, nowMilliseconds: now + 500), [expectedMap])
        XCTAssertTrue(coordinator.hasInFlightAcknowledgements)
        coordinator.finishAcknowledgement(commandId: "map-lock-drain")
        XCTAssertFalse(coordinator.hasInFlightAcknowledgements)
    }

    @MainActor
    func testBackgroundSuspensionCurrentCycleStillProtectsEarlierOutstandingAcks() async {
        let ack1Gate = AsyncGate()
        let ack2Gate = AsyncGate()
        let lease1Done = AsyncGate()
        let lease2Done = AsyncGate()
        let coordinator = WorkspaceBackgroundSuspensionCoordinator(
            drainTimeout: .seconds(5),
            sleep: { _ in try await Task.sleep(for: .seconds(60)) }
        )
        let state = SuspensionTestRecorder()
        state.isBackgrounded = true

        _ = coordinator.trackAcknowledgement {
            await ack1Gate.wait()
            state.ack1Completed = true
        }
        _ = coordinator.beginSuspension(
            endLease: {
                Task { @MainActor in
                    state.lease1Ended += 1
                    lease1Done.open()
                }
            },
            shouldCloseStream: { state.isBackgrounded },
            closeStream: { state.streamCloses += 1 }
        )
        await Task.yield()

        // Supersede C1 with foreground -> C2 while ack1 is still in flight.
        state.isBackgrounded = false
        coordinator.markForegroundResumed()
        state.isBackgrounded = true
        _ = coordinator.trackAcknowledgement {
            await ack2Gate.wait()
        }
        _ = coordinator.beginSuspension(
            endLease: {
                Task { @MainActor in
                    state.lease2Ended += 1
                    lease2Done.open()
                }
            },
            shouldCloseStream: { state.isBackgrounded },
            closeStream: { state.streamCloses += 1 }
        )
        await Task.yield()

        // Finishing C2's own ack first must NOT close the stream while earlier ack1 is still in flight.
        ack2Gate.open()
        await Task.yield()
        await Task.yield()
        XCTAssertEqual(state.streamCloses, 0)
        XCTAssertEqual(state.lease1Ended, 0)
        XCTAssertEqual(state.lease2Ended, 0)

        // Finishing ack1 lets C1 end L1 and C2 close the stream once and end L2.
        ack1Gate.open()
        await lease1Done.wait()
        await lease2Done.wait()
        XCTAssertTrue(state.ack1Completed)
        XCTAssertEqual(state.lease1Ended, 1)
        XCTAssertEqual(state.lease2Ended, 1)
        XCTAssertEqual(state.streamCloses, 1)
    }

    @MainActor
    func testBackgroundSuspensionCancelsDrainTimerAndExtraWorkOnExpiryAndCancelAll() async {
        let ack1Started = AsyncGate()
        let ack1WaitGate = CancellableAsyncGate()
        let ack1Gate = AsyncGate()
        let ack1CancelledGate = AsyncGate()
        let extraWorkStarted = AsyncGate()
        let extraWorkGate = CancellableAsyncGate()
        let extraWorkCancelled = AsyncGate()
        let timer1Started = AsyncGate()
        let timer1Cancelled = AsyncGate()
        let timer2Started = AsyncGate()
        let timer2Cancelled = AsyncGate()
        let extraWork2Started = AsyncGate()
        let extraWork2Gate = CancellableAsyncGate()
        let extraWork2Cancelled = AsyncGate()
        let lease1Done = AsyncGate()
        let lease2Done = AsyncGate()
        let state = SuspensionTestRecorder()
        let coordinator = WorkspaceBackgroundSuspensionCoordinator(
            drainTimeout: .seconds(5),
            sleep: { _ in
                let cycle = await MainActor.run {
                    state.timerStarts += 1
                    return state.timerStarts
                }
                let started = cycle == 1 ? timer1Started : timer2Started
                let cancelled = cycle == 1 ? timer1Cancelled : timer2Cancelled
                started.open()
                do {
                    try await CancellableAsyncGate().wait()
                } catch is CancellationError {
                    cancelled.open()
                    throw CancellationError()
                }
            }
        )

        let ack1Task = coordinator.trackAcknowledgement {
            ack1Started.open()
            do {
                try await ack1WaitGate.wait()
            } catch is CancellationError {
                state.ack1Cancelled = true
                ack1CancelledGate.open()
            } catch {
                XCTFail("Unexpected error in ack1: \(error)")
            }
            await ack1Gate.wait()
        }
        await ack1Started.wait()

        let token1 = coordinator.beginSuspension(
            endLease: {
                Task { @MainActor in
                    state.lease1Ended += 1
                    lease1Done.open()
                }
            },
            extraWork: {
                extraWorkStarted.open()
                do {
                    try await extraWorkGate.wait()
                } catch is CancellationError {
                    extraWorkCancelled.open()
                } catch {
                    XCTFail("Unexpected error in extraWork: \(error)")
                }
            },
            shouldCloseStream: { true },
            closeStream: { state.streamCloses += 1 }
        )
        await timer1Started.wait()
        await extraWorkStarted.wait()

        // Expiring token1 cancels its timer and extraWork, ends its lease once, and closes the current stream
        // without cancelling the tracked acknowledgement owned by the runtime.
        coordinator.handleLeaseExpired(
            token: token1,
            shouldCloseStream: { true },
            closeStream: { state.streamCloses += 1 }
        )
        await lease1Done.wait()
        await extraWorkCancelled.wait()
        await timer1Cancelled.wait()
        XCTAssertEqual(state.lease1Ended, 1)
        XCTAssertEqual(state.streamCloses, 1)
        XCTAssertFalse(state.ack1Cancelled)

        // Starting a second cycle and calling cancelAll cancels acks, timer, extraWork, and ends L2 exactly once.
        _ = coordinator.beginSuspension(
            endLease: {
                Task { @MainActor in
                    state.lease2Ended += 1
                    lease2Done.open()
                }
            },
            extraWork: {
                extraWork2Started.open()
                do {
                    try await extraWork2Gate.wait()
                } catch is CancellationError {
                    extraWork2Cancelled.open()
                } catch {
                    XCTFail("Unexpected error in extraWork2: \(error)")
                }
            },
            shouldCloseStream: { true },
            closeStream: { state.streamCloses += 1 }
        )
        await timer2Started.wait()
        await extraWork2Started.wait()

        coordinator.cancelAll()
        ack1Gate.open()
        await ack1CancelledGate.wait()
        await ack1Task.value
        await lease2Done.wait()
        await timer2Cancelled.wait()
        await extraWork2Cancelled.wait()
        XCTAssertTrue(state.ack1Cancelled)
        XCTAssertEqual(state.lease1Ended, 1)
        XCTAssertEqual(state.lease2Ended, 1)
        XCTAssertEqual(state.streamCloses, 1)
        XCTAssertFalse(coordinator.hasInFlightAcknowledgements)
    }

    func testWorkspaceConnectionOriginRejectsStaleGenerationsAndSessions() {
        let originS1 = WorkspaceConnectionOrigin(sessionGeneration: 1, streamGeneration: 1, sessionId: "s1")
        XCTAssertTrue(originS1.matches(sessionGeneration: 1, streamGeneration: 1, sessionID: "s1"))
        // Newer session ID, newer stream generation, or reset session generation all reject late S1 completions/errors.
        XCTAssertFalse(originS1.matches(sessionGeneration: 1, streamGeneration: 1, sessionID: "s2"))
        XCTAssertFalse(originS1.matches(sessionGeneration: 1, streamGeneration: 2, sessionID: "s1"))
        XCTAssertFalse(originS1.matches(sessionGeneration: 2, streamGeneration: 1, sessionID: "s1"))
        XCTAssertFalse(originS1.matches(sessionGeneration: 1, streamGeneration: 1, sessionID: nil))

        // Stream-level origin (before workspace-ready assigns a sessionId) matches while same stream is active.
        let preReadyOrigin = WorkspaceConnectionOrigin(sessionGeneration: 1, streamGeneration: 2, sessionId: nil)
        XCTAssertTrue(preReadyOrigin.matches(sessionGeneration: 1, streamGeneration: 2, sessionID: nil))
        XCTAssertTrue(preReadyOrigin.matches(sessionGeneration: 1, streamGeneration: 2, sessionID: "s2"))
        XCTAssertFalse(preReadyOrigin.matches(sessionGeneration: 1, streamGeneration: 3, sessionID: "s2"))
    }

    func testInactiveWithoutLockAndFaceIDUnlockCapabilityPublishState() {
        var coordinator = WorkspacePhoneCommandCoordinator()
        let now: Int64 = 1_700_000_000_000
        let expires = now + 20_000

        // Active lookup in foreground.
        let cmd = WorkspaceCommand(commandId: "loc-inactive", operation: "current-location", fields: ["target": .string("phone")])
        let expected = PendingPhoneCommand(commandId: "loc-inactive", kind: .currentLocation, expiresAtMilliseconds: expires)
        XCTAssertEqual(
            coordinator.begin(command: cmd, expiresAtMilliseconds: expires, nowMilliseconds: now, isAppActive: true),
            .startLookup(expected)
        )

        // Transitioning to .inactive without locking drains the lookup and omits capability flags.
        XCTAssertEqual(coordinator.setAppActive(false, nowMilliseconds: now + 50), [expected])
        XCTAssertFalse(coordinator.isLocked)
        XCTAssertFalse(coordinator.isAppActive)
        let inactiveCaps = coordinator.deviceCapabilities()
        XCTAssertEqual(inactiveCaps.kind, .phone)
        XCTAssertNil(inactiveCaps.appleMaps)
        XCTAssertNil(inactiveCaps.preciseLocation)
        coordinator.finishAcknowledgement(commandId: "loc-inactive")

        // Returning active restores capabilities.
        XCTAssertTrue(coordinator.setAppActive(true, nowMilliseconds: now + 100).isEmpty)
        XCTAssertEqual(coordinator.deviceCapabilities().preciseLocation, true)

        // Capability publish state handles Face ID unlock race while suppressing duplicate writes/suspensions.
        var publishState = WorkspaceCapabilityPublishState()
        XCTAssertTrue(publishState.shouldPublish(available: true))
        let gen1 = publishState.beginPublish(intendedAvailable: true)
        XCTAssertFalse(publishState.shouldPublish(available: true))
        publishState.recordPublished(generation: gen1, actualAvailable: true)
        XCTAssertFalse(publishState.shouldPublish(available: true))

        // Background or inactive queues unavailable (false). A redundant setLocked(true) sees pending == false -> skip.
        XCTAssertTrue(publishState.shouldPublish(available: false))
        let gen2 = publishState.beginPublish(intendedAvailable: false)
        XCTAssertFalse(publishState.shouldPublish(available: false))
        XCTAssertTrue(publishState.hasPendingPublish(available: false))

        // Rapid Face ID unlock / didBecomeActive while false publish is still in flight MUST queue true!
        XCTAssertTrue(publishState.shouldPublish(available: true))
        let gen3 = publishState.beginPublish(intendedAvailable: true)
        // Even if the earlier false publish finishes and calls recordPublished(gen2, false), pending stays gen3 (true)!
        publishState.recordPublished(generation: gen2, actualAvailable: false)
        XCTAssertEqual(publishState.inFlightLookupsAvailable, true)
        XCTAssertEqual(publishState.pendingPublish?.generation, gen3)
        // If the true publish fails transiently, recordEndedWithoutPublish(gen3) clears pending so next signal retries.
        publishState.recordEndedWithoutPublish(generation: gen3)
        XCTAssertTrue(publishState.shouldPublish(available: true))
        let gen4 = publishState.beginPublish(intendedAvailable: true)
        publishState.recordPublished(generation: gen4, actualAvailable: true)
        XCTAssertFalse(publishState.shouldPublish(available: true))

        // New stream/session resets state cleanly.
        publishState.reset()
        XCTAssertTrue(publishState.shouldPublish(available: true))
    }

    @MainActor
    func testBackgroundSuspensionProtectsExistingPendingDowngradeWithoutDuplicatePostOrStaleStatus() async {
        let origin = WorkspaceConnectionOrigin(sessionGeneration: 1, streamGeneration: 1, sessionId: "voice-s1")
        let publisher = WorkspaceSnapshotPublishCoordinator()
        let suspension = WorkspaceBackgroundSuspensionCoordinator(
            drainTimeout: .seconds(4),
            sleep: { _ in try await CancellableAsyncGate().wait() }
        )
        let harness = SnapshotPublishTestHarness(origin: origin)

        // Scenario A: Active Voice/CarPlay publishes true, goes .inactive (stalled false POST), then .background
        // with keepStreamOpen=true. Background suspension MUST protect the existing pending downgrade under a
        // bounded lease with zero duplicate POST, skip duplicate lock suspension, and keep the Voice stream open.
        harness.available = true
        let initialTask = publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
            },
            onSuccess: { _ in harness.statusSuccesses += 1 },
            onError: { _, _ in harness.statusErrors += 1 }
        )
        await initialTask.value
        XCTAssertEqual(harness.published, [true])
        XCTAssertEqual(harness.statusSuccesses, 1)

        // willResignActive -> setAppActive(false) starts an unavailable publish that stalls on the network.
        let stalledDowngradeEntered = AsyncGate()
        let stalledDowngradeRelease = CancellableAsyncGate()
        harness.available = false
        XCTAssertTrue(publisher.shouldPublish(available: false))
        _ = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
                stalledDowngradeEntered.open()
                try await stalledDowngradeRelease.wait()
            },
            onSuccess: { _ in harness.statusSuccesses += 1 },
            onError: { _, _ in harness.statusErrors += 1 }
        )
        await stalledDowngradeEntered.wait()
        XCTAssertFalse(publisher.shouldPublish(available: false))
        XCTAssertTrue(publisher.hasPendingPublish(origin: origin, available: false))

        // scenePhase == .background -> suspendForBackground(keepStreamOpen: true) MUST get a non-nil plan
        // attached to the existing stalled downgrade without starting a second POST.
        guard let protectedPlan = publisher.planBackgroundDowngradeProtection(
            origin: origin,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
            }
        ) else {
            return XCTFail("Expected background downgrade protection plan for stalled downgrade")
        }

        let cycle1Done = AsyncGate()
        let token1 = UUID()
        _ = suspension.beginSuspension(
            token: token1,
            endLease: {
                Task { @MainActor in
                    harness.leasesEnded += 1
                    cycle1Done.open()
                }
            },
            protectedDowngrade: protectedPlan.identity,
            extraWork: protectedPlan.work,
            onCancelExtraWork: protectedPlan.onCancel,
            shouldCloseStream: { false },
            closeStream: { harness.streamCloses += 1 }
        )
        await Task.yield()
        XCTAssertEqual(harness.leasesEnded, 0, "Background lease must stay open while stalled downgrade is in flight")

        // setLocked(true) while background suspension is already protecting this exact (origin, generation) downgrade
        // MUST return nil from the shared production seam without starting a duplicate suspension cycle or POST.
        let duplicateLockPlan = publisher.planBackgroundDowngradeProtection(
            origin: origin,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
            }
        )
        XCTAssertNil(duplicateLockPlan)

        stalledDowngradeRelease.open()
        await cycle1Done.wait()
        XCTAssertEqual(harness.published, [true, false], "Must coalesce without issuing a duplicate false POST")
        XCTAssertEqual(harness.leasesEnded, 1)
        XCTAssertEqual(harness.streamCloses, 0, "Live Voice stream must remain open")
        XCTAssertEqual(harness.statusSuccesses, 1, "Backgrounded downgrade must not emit stale foreground status")
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, false)
        XCTAssertNil(publisher.state.pendingPublish)

        // Scenario B: Foreground restore -> .inactive stalled downgrade -> background attaches -> late network error.
        // Must suppress stale error status updates, release lease cleanly, keep stream open, and allow foreground restore.
        harness.available = true
        let restoreTask = publisher.enqueue(
            origin: origin,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in harness.published.append(available) },
            onSuccess: { _ in harness.statusSuccesses += 1 },
            onError: { _, _ in harness.statusErrors += 1 }
        )
        await restoreTask.value
        XCTAssertEqual(harness.published, [true, false, true])

        let failingDowngradeEntered = AsyncGate()
        let failingDowngradeRelease = CancellableAsyncGate()
        harness.available = false
        _ = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
                failingDowngradeEntered.open()
                try await failingDowngradeRelease.wait()
                throw URLError(.timedOut)
            },
            onSuccess: { _ in harness.statusSuccesses += 1 },
            onError: { _, _ in harness.statusErrors += 1 }
        )
        await failingDowngradeEntered.wait()

        guard let failingProtectedPlan = publisher.planBackgroundDowngradeProtection(
            origin: origin,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in harness.published.append(available) }
        ) else {
            return XCTFail("Expected background downgrade protection plan for failing downgrade")
        }

        let cycle2Done = AsyncGate()
        _ = suspension.beginSuspension(
            token: UUID(),
            endLease: {
                Task { @MainActor in
                    harness.leasesEnded += 1
                    cycle2Done.open()
                }
            },
            protectedDowngrade: failingProtectedPlan.identity,
            extraWork: failingProtectedPlan.work,
            onCancelExtraWork: failingProtectedPlan.onCancel,
            shouldCloseStream: { false },
            closeStream: { harness.streamCloses += 1 }
        )
        failingDowngradeRelease.open()
        await cycle2Done.wait()
        XCTAssertEqual(harness.statusErrors, 0, "Late failure of background-protected downgrade must not surface stale error status")
        XCTAssertEqual(harness.streamCloses, 0)
        XCTAssertNil(publisher.state.pendingPublish)
        XCTAssertTrue(publisher.shouldPublish(available: true), "Foreground recovery must still republish true after uncertain failure")

        // Scenario C: OS lease expiry while downgrade is stalled cancels the protected downgrade, keeps live Voice
        // stream open, and allows clean foreground recovery.
        harness.available = true
        await publisher.enqueue(
            origin: origin,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in harness.published.append(available) }
        ).value

        let expiringDowngradeEntered = AsyncGate()
        let expiringDowngradeGate = CancellableAsyncGate()
        let expiringDowngradeCancelled = AsyncGate()
        harness.available = false
        let expiringTask = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
                expiringDowngradeEntered.open()
                do {
                    try await expiringDowngradeGate.wait()
                } catch {
                    expiringDowngradeCancelled.open()
                    throw error
                }
            },
            onError: { _, _ in harness.statusErrors += 1 }
        )
        await expiringDowngradeEntered.wait()

        guard let expiringProtectedPlan = publisher.planBackgroundDowngradeProtection(
            origin: origin,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in harness.published.append(available) }
        ) else {
            return XCTFail("Expected background downgrade protection plan for expiring downgrade")
        }

        let cycle3Expired = AsyncGate()
        let extraWork3Entered = AsyncGate()
        let token3 = UUID()
        _ = suspension.beginSuspension(
            token: token3,
            endLease: {
                Task { @MainActor in
                    harness.leasesEnded += 1
                    cycle3Expired.open()
                }
            },
            protectedDowngrade: expiringProtectedPlan.identity,
            extraWork: {
                extraWork3Entered.open()
                await expiringProtectedPlan.work()
            },
            onCancelExtraWork: expiringProtectedPlan.onCancel,
            shouldCloseStream: { false },
            closeStream: { harness.streamCloses += 1 }
        )
        await extraWork3Entered.wait()
        suspension.handleLeaseExpired(
            token: token3,
            shouldCloseStream: { false },
            closeStream: { harness.streamCloses += 1 }
        )
        await cycle3Expired.wait()
        await expiringDowngradeCancelled.wait()
        await expiringTask.value

        XCTAssertEqual(harness.leasesEnded, 3)
        XCTAssertEqual(harness.streamCloses, 0, "Lease expiry must not close live Voice stream")
        XCTAssertEqual(harness.statusErrors, 0)
        XCTAssertNil(publisher.state.pendingPublish)

        // Foreground recovery succeeds immediately after lease expiry.
        suspension.markForegroundResumed()
        harness.available = true
        XCTAssertTrue(publisher.shouldPublish(available: true))
        await publisher.enqueue(
            origin: origin,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in harness.published.append(available) }
        ).value
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, true)
        XCTAssertEqual(harness.published.last, true)

        // Scenario D: Transient foreground permission prompt (.active -> .inactive -> .active) never acquires a
        // background lease or closes the stream and ends with capabilities restored to true.
        let promptBlock = AsyncGate()
        let promptEntered = AsyncGate()
        harness.available = false
        let promptInactiveTask = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
                promptEntered.open()
                await promptBlock.wait()
            }
        )
        await promptEntered.wait()
        harness.available = true
        XCTAssertTrue(publisher.shouldPublish(available: true))
        let promptActiveTask = publisher.enqueue(
            origin: origin,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in harness.published.append(available) }
        )
        promptBlock.open()
        await promptInactiveTask.value
        await promptActiveTask.value
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, true)
        XCTAssertNil(publisher.state.pendingPublish)
        XCTAssertEqual(harness.leasesEnded, 3, "Foreground permission prompt must not trigger background leases")
        XCTAssertEqual(harness.streamCloses, 0)
    }

    @MainActor
    func testSnapshotPublishCoordinatorGenerationTracksValueFlipsCancellationAndSupersession() async {
        let origin = WorkspaceConnectionOrigin(sessionGeneration: 2, streamGeneration: 1, sessionId: "flip-s1")
        let publisher = WorkspaceSnapshotPublishCoordinator()
        let harness = SnapshotPublishTestHarness(origin: origin)

        // 1. Queued forced true executes as false -> pending state MUST clear (not stay stuck at true) so a
        // subsequent foreground true MUST restore.
        let gate1Entered = AsyncGate()
        let gate1Release = AsyncGate()
        harness.available = true
        let blocker1 = publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
                gate1Entered.open()
                await gate1Release.wait()
            }
        )
        await gate1Entered.wait()

        // Enqueue forced true while live availability is true; then flip live availability to false before it runs.
        let forcedTrueExecutesFalse = publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
            }
        )
        harness.available = false
        gate1Release.open()
        await blocker1.value
        await forcedTrueExecutesFalse.value

        XCTAssertEqual(harness.published, [true, false])
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, false)
        XCTAssertNil(publisher.state.pendingPublish, "Pending publish must clear by generation even when value flipped")
        XCTAssertTrue(publisher.shouldPublish(available: true), "Foreground restore to true must not be suppressed")

        harness.available = true
        await publisher.enqueue(
            origin: origin,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in harness.published.append(available) }
        ).value
        XCTAssertEqual(harness.published, [true, false, true])
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, true)

        // 2. Inverse: queued forced false executes as true -> pending state MUST clear so subsequent false downgrades.
        let gate2Entered = AsyncGate()
        let gate2Release = AsyncGate()
        harness.available = false
        let blocker2 = publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
                gate2Entered.open()
                await gate2Release.wait()
            }
        )
        await gate2Entered.wait()

        let forcedFalseExecutesTrue = publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in harness.published.append(available) }
        )
        harness.available = true
        gate2Release.open()
        await blocker2.value
        await forcedFalseExecutesTrue.value

        XCTAssertEqual(harness.published, [true, false, true, false, true])
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, true)
        XCTAssertNil(publisher.state.pendingPublish)
        XCTAssertTrue(publisher.shouldPublish(available: false), "Subsequent downgrade to false must not be suppressed")

        // 3. Supersession: older task completing/failing MUST NOT clear newer pending work or emit stale errors,
        // and superseded intermediate non-forced publishes skip cleanly without clearing newer work.
        let superEntered = AsyncGate()
        let superRelease = AsyncGate()
        harness.available = false
        let taskA = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
                superEntered.open()
                await superRelease.wait()
                throw URLError(.networkConnectionLost)
            },
            onError: { _, _ in harness.statusErrors += 1 }
        )
        await superEntered.wait()

        // Queue B (true), then supersede with C (false).
        harness.available = true
        let taskB = publisher.enqueue(
            origin: origin,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in harness.published.append(available) }
        )
        harness.available = false
        let cEntered = AsyncGate()
        let cRelease = AsyncGate()
        let taskC = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.published.append(available)
                cEntered.open()
                await cRelease.wait()
            }
        )
        let pendingGenC = publisher.state.pendingPublish?.generation
        XCTAssertNotNil(pendingGenC)

        superRelease.open()
        await taskA.value
        await taskB.value
        await cEntered.wait()
        // Neither failing taskA nor superseded taskB cleared taskC's pending generation or emitted stale error status.
        XCTAssertEqual(publisher.state.pendingPublish?.generation, pendingGenC)
        XCTAssertEqual(harness.statusErrors, 0)

        cRelease.open()
        await taskC.value
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, false)
        XCTAssertNil(publisher.state.pendingPublish)
        // taskB was superseded so it did not publish true between A (false) and C (false).
        XCTAssertEqual(harness.published, [true, false, true, false, true, false, false])

        // 4. Cancellation and reset clear pending work and prevent stale tasks from mutating state.
        let cancelGate = CancellableAsyncGate()
        let cancelEntered = AsyncGate()
        harness.available = true
        let cancelledTask = publisher.enqueue(
            origin: origin,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in
                cancelEntered.open()
                try await cancelGate.wait()
            }
        )
        await cancelEntered.wait()
        cancelledTask.cancel()
        await cancelledTask.value
        XCTAssertNil(publisher.state.pendingPublish)
        XCTAssertTrue(publisher.shouldPublish(available: true))

        // Reset cancels in-flight work and resets published state even if a non-cooperative publish finishes late.
        let resetEntered = AsyncGate()
        let resetRelease = AsyncGate()
        let resetTask = publisher.enqueue(
            origin: origin,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in
                resetEntered.open()
                await resetRelease.wait()
            }
        )
        await resetEntered.wait()
        publisher.reset()
        resetRelease.open()
        await resetTask.value
        XCTAssertNil(publisher.state.lastPublishedLookupsAvailable)
        XCTAssertNil(publisher.state.pendingPublish)
        XCTAssertTrue(publisher.shouldPublish(available: true))
    }

    @MainActor
    func testSnapshotPublishRemainsSerializedAcrossCancelledQueueLinksAndReconcilesLatestState() async {
        let origin = WorkspaceConnectionOrigin(sessionGeneration: 3, streamGeneration: 1, sessionId: "serial-s1")
        let publisher = WorkspaceSnapshotPublishCoordinator()
        let suspension = WorkspaceBackgroundSuspensionCoordinator(
            drainTimeout: .seconds(4),
            sleep: { _ in try await CancellableAsyncGate().wait() }
        )
        let harness = SnapshotPublishTestHarness(origin: origin)

        // Seed with an initial published false so we also prove cancelling e2 while e1=true is still blocked
        // does not falsely claim false is already settled on the backend.
        harness.available = false
        await publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                defer { harness.endPost(available) }
            }
        ).value
        XCTAssertEqual(harness.backendFinalAvailable, false)
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, false)

        // Case 1: e1=true blocked in network, e2=false queued + protected, e3=false queued BEFORE e2 is cancelled.
        let e1EnteredA = AsyncGate()
        let e1ReleaseA = AsyncGate()
        harness.available = true
        let e1TaskA = publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                e1EnteredA.open()
                await e1ReleaseA.wait()
                harness.endPost(available)
            },
            onSuccess: { _ in harness.statusSuccesses += 1 }
        )
        await e1EnteredA.wait()

        harness.available = false
        let e2TaskA = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                defer { harness.endPost(available) }
            }
        )
        guard let e2PlanA = publisher.planBackgroundDowngradeProtection(
            origin: origin,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in XCTFail("Must attach to existing e2 without issuing a duplicate POST") }
        ) else {
            return XCTFail("Expected protection plan for e2")
        }
        let leaseADone = AsyncGate()
        let e2WaitEnteredA = AsyncGate()
        let tokenA = UUID()
        _ = suspension.beginSuspension(
            token: tokenA,
            endLease: {
                Task { @MainActor in
                    harness.leasesEnded += 1
                    leaseADone.open()
                }
            },
            protectedDowngrade: e2PlanA.identity,
            extraWork: {
                e2WaitEnteredA.open()
                await e2PlanA.work()
            },
            onCancelExtraWork: e2PlanA.onCancel,
            shouldCloseStream: { false },
            closeStream: { harness.streamCloses += 1 }
        )
        await e2WaitEnteredA.wait()

        let e3StartedA = AsyncGate()
        let e3TaskA = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                e3StartedA.open()
                harness.endPost(available)
            }
        )

        // Expire e2's lease while e1 is still blocked: lease ends immediately, e2 cancels, e3 MUST NOT overtake e1.
        suspension.handleLeaseExpired(token: tokenA, shouldCloseStream: { false }, closeStream: {})
        await leaseADone.wait()
        await e2TaskA.value
        await Task.yield()
        XCTAssertEqual(harness.inFlightPosts, 1, "Only e1 may be executing while e1 is blocked")
        XCTAssertEqual(harness.maxSimultaneousPosts, 1, "e3 queued before e2 cancellation must never overtake e1")

        e1ReleaseA.open()
        await e1TaskA.value
        await e3StartedA.wait()
        await e3TaskA.value
        XCTAssertEqual(harness.maxSimultaneousPosts, 1)
        XCTAssertEqual(harness.published, [false, true, false])
        XCTAssertEqual(harness.backendFinalAvailable, false)
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, false)
        XCTAssertNil(publisher.state.pendingPublish)
        XCTAssertEqual(harness.statusSuccesses, 0, "Superseded foreground e1 must not emit stale success status")

        // Case 2: e1=true blocked, e2=false queued + cancelled, THEN e3=false queued AFTER e2 cancellation.
        let e1EnteredB = AsyncGate()
        let e1ReleaseB = AsyncGate()
        harness.available = true
        let e1TaskB = publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                e1EnteredB.open()
                await e1ReleaseB.wait()
                harness.endPost(available)
            }
        )
        await e1EnteredB.wait()

        harness.available = false
        let e2TaskB = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                defer { harness.endPost(available) }
            }
        )
        guard let e2PlanB = publisher.planBackgroundDowngradeProtection(
            origin: origin,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in XCTFail("Must attach to e2") }
        ) else {
            return XCTFail("Expected protection plan for e2B")
        }
        let leaseBDone = AsyncGate()
        let e2WaitEnteredB = AsyncGate()
        let tokenB = UUID()
        _ = suspension.beginSuspension(
            token: tokenB,
            endLease: {
                Task { @MainActor in
                    harness.leasesEnded += 1
                    leaseBDone.open()
                }
            },
            protectedDowngrade: e2PlanB.identity,
            extraWork: {
                e2WaitEnteredB.open()
                await e2PlanB.work()
            },
            onCancelExtraWork: e2PlanB.onCancel,
            shouldCloseStream: { false },
            closeStream: {}
        )
        await e2WaitEnteredB.wait()

        suspension.handleLeaseExpired(token: tokenB, shouldCloseStream: { false }, closeStream: {})
        await leaseBDone.wait()
        await e2TaskB.value

        // Even though lastPublishedLookupsAvailable was false before e1, e1=true is still executing so
        // shouldPublish(available: false) MUST remain true and enqueueing e3 MUST wait behind e1.
        XCTAssertFalse(publisher.hasPendingPublish(origin: origin, available: false))
        XCTAssertTrue(publisher.shouldPublish(available: false))

        let e3TaskB = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                defer { harness.endPost(available) }
            }
        )
        await Task.yield()
        XCTAssertEqual(harness.inFlightPosts, 1, "Newly enqueued e3 after e2 cancellation must not overtake e1")
        XCTAssertEqual(harness.maxSimultaneousPosts, 1)

        e1ReleaseB.open()
        await e1TaskB.value
        await e3TaskB.value
        XCTAssertEqual(harness.maxSimultaneousPosts, 1)
        XCTAssertEqual(harness.published, [false, true, false, true, false])
        XCTAssertEqual(harness.backendFinalAvailable, false)
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, false)
        XCTAssertNil(publisher.state.pendingPublish)

        // Case 3: No e3 after e2 is cancelled while e1=true is blocked.
        // e2 MUST NOT run under the expired cycle, e1 finishes cleanly with backend == client == true,
        // and next eligible downgrade opportunity is forced to repair.
        let e1EnteredC = AsyncGate()
        let e1ReleaseC = AsyncGate()
        harness.available = true
        let e1TaskC = publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                e1EnteredC.open()
                await e1ReleaseC.wait()
                harness.endPost(available)
            }
        )
        await e1EnteredC.wait()

        harness.available = false
        let e2TaskC = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in
                XCTFail("Cancelled e2 must not start a POST under an expired cycle")
            }
        )
        guard let e2PlanC = publisher.planBackgroundDowngradeProtection(
            origin: origin,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in XCTFail("Must attach to e2C") }
        ) else {
            return XCTFail("Expected protection plan for e2C")
        }
        let leaseCDone = AsyncGate()
        let tokenC = UUID()
        _ = suspension.beginSuspension(
            token: tokenC,
            endLease: {
                Task { @MainActor in
                    harness.leasesEnded += 1
                    leaseCDone.open()
                }
            },
            protectedDowngrade: e2PlanC.identity,
            extraWork: e2PlanC.work,
            onCancelExtraWork: e2PlanC.onCancel,
            shouldCloseStream: { false },
            closeStream: {}
        )
        suspension.handleLeaseExpired(token: tokenC, shouldCloseStream: { false }, closeStream: {})
        await leaseCDone.wait()
        await e2TaskC.value

        e1ReleaseC.open()
        await e1TaskC.value
        XCTAssertEqual(harness.maxSimultaneousPosts, 1)
        XCTAssertEqual(harness.backendFinalAvailable, true)
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, true)
        XCTAssertNil(publisher.state.pendingPublish)
        XCTAssertTrue(publisher.shouldPublish(available: false), "Next eligible opportunity must repair lost downgrade")

        // Next eligible downgrade repairs backend + client to false, then foreground restore returns to true.
        await publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                defer { harness.endPost(available) }
            }
        ).value
        XCTAssertEqual(harness.backendFinalAvailable, false)
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, false)

        // Foreground restore after repair.
        harness.available = true
        XCTAssertTrue(publisher.shouldPublish(available: true))
        await publisher.enqueue(
            origin: origin,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                defer { harness.endPost(available) }
            }
        ).value
        XCTAssertEqual(harness.backendFinalAvailable, true)
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, true)

        // Case 4: Uncertain failure of e1 after e2 cancelled forces repair on next eligible opportunity (both true/false).
        let e1FailEntered = AsyncGate()
        let e1FailRelease = AsyncGate()
        let e1FailTask = publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in
                harness.beginPost()
                e1FailEntered.open()
                await e1FailRelease.wait()
                harness.inFlightPosts -= 1
                throw URLError(.networkConnectionLost)
            }
        )
        await e1FailEntered.wait()
        harness.available = false
        let e2FailTask = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in XCTFail("Cancelled e2 must not run") }
        )
        e2FailTask.cancel()
        await e2FailTask.value
        e1FailRelease.open()
        await e1FailTask.value
        XCTAssertNil(publisher.state.lastPublishedLookupsAvailable)
        XCTAssertTrue(publisher.shouldPublish(available: false))
        XCTAssertTrue(publisher.shouldPublish(available: true))

        // Case 5: Reset unblocks a new stream origin immediately even while an old-origin POST is non-cooperatively stuck.
        let stuckOldEntered = AsyncGate()
        let stuckOldRelease = AsyncGate()
        let stuckOldTask = publisher.enqueue(
            origin: origin,
            force: true,
            intendedAvailable: true,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in
                stuckOldEntered.open()
                await stuckOldRelease.wait()
            }
        )
        await stuckOldEntered.wait()

        let originS2 = WorkspaceConnectionOrigin(sessionGeneration: 3, streamGeneration: 2, sessionId: "serial-s2")
        harness.currentOrigin = originS2
        harness.available = false
        publisher.reset()
        await publisher.enqueue(
            origin: originS2,
            force: true,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                defer { harness.endPost(available) }
            }
        ).value
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, false)

        stuckOldRelease.open()
        await stuckOldTask.value
        XCTAssertEqual(publisher.state.lastPublishedLookupsAvailable, false, "Late old-origin completion must not mutate post-reset state")
        XCTAssertNil(publisher.state.pendingPublish)
    }

    @MainActor
    func testBackgroundDowngradeProtectionAssociatesExactOriginGenerationAndLease() async {
        let publisher = WorkspaceSnapshotPublishCoordinator()
        let suspension = WorkspaceBackgroundSuspensionCoordinator(
            drainTimeout: .seconds(4),
            sleep: { _ in try await CancellableAsyncGate().wait() }
        )

        // Repro 1: Ack-only cycle starts with no active session, workspaceReady(s2) enqueues forced false,
        // setLocked(true) calls the real shared production seam -> MUST protect s2 under a lease (suppressing stale
        // status with zero duplicate POST) so finishing ack1 does NOT end protection while s2 POST is still pending.
        let ack1Gate = AsyncGate()
        _ = suspension.trackAcknowledgement {
            await ack1Gate.wait()
        }
        let leaseRecorder = LeaseCountRecorder()
        let lease1Done = AsyncGate()
        let ackOnlyToken = UUID()
        _ = suspension.beginSuspension(
            token: ackOnlyToken,
            endLease: {
                Task { @MainActor in
                    leaseRecorder.lease1Ended += 1
                    lease1Done.open()
                }
            },
            shouldCloseStream: { false },
            closeStream: {}
        )
        await Task.yield()
        XCTAssertEqual(suspension.activeSuspendToken, ackOnlyToken)

        let originS2 = WorkspaceConnectionOrigin(sessionGeneration: 1, streamGeneration: 2, sessionId: "s2")
        let harness = SnapshotPublishTestHarness(origin: originS2)
        harness.available = false
        let s2PostEntered = AsyncGate()
        let s2PostRelease = AsyncGate()
        publisher.reset()
        let s2Task = publisher.enqueue(
            origin: originS2,
            force: true,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                s2PostEntered.open()
                await s2PostRelease.wait()
                harness.endPost(available)
            },
            onSuccess: { _ in harness.statusSuccesses += 1 },
            onError: { _, _ in harness.statusErrors += 1 }
        )
        await s2PostEntered.wait()
        XCTAssertTrue(publisher.hasPendingPublish(origin: originS2, available: false))

        // Shared production seam MUST see that ackOnlyToken does NOT protect (originS2, s2Gen).
        guard let lockPlanS2 = publisher.planBackgroundDowngradeProtection(
            origin: originS2,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in XCTFail("Must coalesce onto existing s2 publish without duplicate POST") }
        ) else {
            return XCTFail("setLocked(true) must protect s2 forced false even while an ack-only cycle is active")
        }
        let lease2Done = AsyncGate()
        let lockTokenS2 = UUID()
        _ = suspension.beginSuspension(
            token: lockTokenS2,
            endLease: {
                Task { @MainActor in
                    leaseRecorder.lease2Ended += 1
                    lease2Done.open()
                }
            },
            protectedDowngrade: lockPlanS2.identity,
            extraWork: lockPlanS2.work,
            onCancelExtraWork: lockPlanS2.onCancel,
            shouldCloseStream: { false },
            closeStream: {}
        )
        await Task.yield()

        // Calling the shared seam again for the exact same protected (originS2, s2Gen) MUST return nil (no duplicate lease/POST).
        let redundantPlanS2 = publisher.planBackgroundDowngradeProtection(
            origin: originS2,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in XCTFail("Duplicate POST must not occur") }
        )
        XCTAssertNil(redundantPlanS2)

        // Finishing ack1 ends lease1 ONLY; lease2 MUST stay open while s2 POST is still in flight.
        ack1Gate.open()
        await lease1Done.wait()
        await Task.yield()
        XCTAssertEqual(leaseRecorder.lease1Ended, 1)
        XCTAssertEqual(leaseRecorder.lease2Ended, 0, "s2 POST must stay protected after ack-only cycle finishes")

        s2PostRelease.open()
        await s2Task.value
        await lease2Done.wait()
        XCTAssertEqual(leaseRecorder.lease2Ended, 1)
        XCTAssertEqual(harness.published, [false], "Exactly one POST for s2")
        XCTAssertEqual(harness.statusSuccesses, 0, "Stale foreground status update must be suppressed once background-protected")
        XCTAssertEqual(harness.statusErrors, 0)

        // Repro 2: Older downgrade g1 fails while ack2 is still draining; a newly enqueued downgrade g2 (same origin,
        // newer generation) MUST be protected by setLocked(true) rather than skipped because activeSuspendToken != nil.
        let ack2Gate = AsyncGate()
        _ = suspension.trackAcknowledgement {
            await ack2Gate.wait()
        }
        let g1Entered = AsyncGate()
        let g1Release = AsyncGate()
        let g1Task = publisher.enqueue(
            origin: originS2,
            force: true,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in
                g1Entered.open()
                await g1Release.wait()
                throw URLError(.timedOut)
            },
            onError: { _, _ in harness.statusErrors += 1 }
        )
        await g1Entered.wait()
        guard let g1Plan = publisher.planBackgroundDowngradeProtection(
            origin: originS2,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in XCTFail("Must attach to g1") }
        ) else {
            return XCTFail("Expected plan for g1")
        }
        let lease3Done = AsyncGate()
        _ = suspension.beginSuspension(
            token: UUID(),
            endLease: {
                Task { @MainActor in
                    leaseRecorder.lease3Ended += 1
                    lease3Done.open()
                }
            },
            protectedDowngrade: g1Plan.identity,
            extraWork: g1Plan.work,
            onCancelExtraWork: g1Plan.onCancel,
            shouldCloseStream: { false },
            closeStream: {}
        )
        await Task.yield()

        // Fail g1 while ack2 keeps lease3 active.
        g1Release.open()
        await g1Task.value
        await Task.yield()
        XCTAssertEqual(leaseRecorder.lease3Ended, 0, "ack2 still draining keeps lease3 open")
        XCTAssertNotNil(suspension.activeSuspendToken)

        // A newer pending false publish g2 starts while ack2 is still draining.
        let g2Entered = AsyncGate()
        let g2Release = AsyncGate()
        let g2Task = publisher.enqueue(
            origin: originS2,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, available in
                harness.beginPost()
                g2Entered.open()
                await g2Release.wait()
                harness.endPost(available)
            },
            onSuccess: { _ in harness.statusSuccesses += 1 }
        )
        await g2Entered.wait()

        // Shared seam MUST protect g2 (newer generation than failed g1) with zero duplicate POST.
        guard let g2Plan = publisher.planBackgroundDowngradeProtection(
            origin: originS2,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in XCTFail("Must attach to g2 without duplicate POST") }
        ) else {
            return XCTFail("Newer generation g2 after failed g1 must be protected while ack2 still drains")
        }
        XCTAssertNotEqual(g2Plan.identity, g1Plan.identity)

        let lease4Done = AsyncGate()
        _ = suspension.beginSuspension(
            token: UUID(),
            endLease: {
                Task { @MainActor in
                    leaseRecorder.lease4Ended += 1
                    lease4Done.open()
                }
            },
            protectedDowngrade: g2Plan.identity,
            extraWork: g2Plan.work,
            onCancelExtraWork: g2Plan.onCancel,
            shouldCloseStream: { false },
            closeStream: {}
        )
        await Task.yield()

        ack2Gate.open()
        await lease3Done.wait()
        await Task.yield()
        XCTAssertEqual(leaseRecorder.lease3Ended, 1)
        XCTAssertEqual(leaseRecorder.lease4Ended, 0, "g2 must remain protected after ack2 finishes and ends lease3")

        g2Release.open()
        await g2Task.value
        await lease4Done.wait()
        XCTAssertEqual(leaseRecorder.lease4Ended, 1)
        XCTAssertEqual(harness.published, [false, false])
        XCTAssertEqual(harness.statusSuccesses, 0)
        XCTAssertEqual(harness.statusErrors, 0)
    }

    @MainActor
    func testBackgroundSuspensionImmediateExpiryAndCancelAllNeverStartExtraWorkAndPreserveIsolation() async {
        let origin = WorkspaceConnectionOrigin(sessionGeneration: 4, streamGeneration: 1, sessionId: "cancel-before-start")
        let publisher = WorkspaceSnapshotPublishCoordinator()
        let suspension = WorkspaceBackgroundSuspensionCoordinator(
            drainTimeout: .seconds(5),
            sleep: { _ in try await CancellableAsyncGate().wait() }
        )
        let harness = SnapshotPublishTestHarness(origin: origin)
        harness.available = false
        let recorder = ImmediateCancelRecorder()

        // Part 1: Immediate handleLeaseExpired BEFORE suspensionTask starts MUST NOT invoke extraWork,
        // MUST run cancellation cleanup + endLease exactly once, and MUST preserve old-ack / new-cycle isolation.
        let ack1Started = AsyncGate()
        let ack1Release = CancellableAsyncGate()
        _ = suspension.trackAcknowledgement {
            ack1Started.open()
            do {
                try await ack1Release.wait()
            } catch is CancellationError {
                recorder.ack1Cancelled = true
            } catch {
                XCTFail("Unexpected error in ack1: \(error)")
            }
        }
        await ack1Started.wait()

        // Stall a downgrade in network so we verify onCancelExtraWork releases protection and cancels it once.
        let downgrade1Entered = AsyncGate()
        let downgrade1Gate = CancellableAsyncGate()
        let downgrade1Cancelled = AsyncGate()
        let downgrade1Task = publisher.enqueue(
            origin: origin,
            intendedAvailable: false,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in
                downgrade1Entered.open()
                do {
                    try await downgrade1Gate.wait()
                } catch {
                    downgrade1Cancelled.open()
                    throw error
                }
            }
        )
        await downgrade1Entered.wait()

        guard let plan1 = publisher.planBackgroundDowngradeProtection(
            origin: origin,
            suspensionCoordinator: suspension,
            matchesOrigin: { $0 == harness.currentOrigin },
            currentAvailable: { harness.available },
            publish: { _, _ in XCTFail("Must attach to downgrade1") }
        ) else {
            return XCTFail("Expected plan1")
        }

        let token1 = UUID()
        let lease1Done = AsyncGate()
        _ = suspension.beginSuspension(
            token: token1,
            endLease: {
                Task { @MainActor in
                    recorder.lease1Ends += 1
                    lease1Done.open()
                }
            },
            protectedDowngrade: plan1.identity,
            extraWork: {
                recorder.extraWork1Starts += 1
                await plan1.work()
            },
            onCancelExtraWork: {
                recorder.cancelCleanup1Calls += 1
                plan1.onCancel()
            },
            shouldCloseStream: { false },
            closeStream: { recorder.streamCloses += 1 }
        )
        // Expire IMMEDIATELY before yielding so suspensionTask has not even started running yet.
        suspension.handleLeaseExpired(
            token: token1,
            shouldCloseStream: { false },
            closeStream: { recorder.streamCloses += 1 }
        )
        await lease1Done.wait()
        await downgrade1Cancelled.wait()
        await downgrade1Task.value
        await Task.yield()
        await Task.yield()

        XCTAssertEqual(recorder.extraWork1Starts, 0, "Immediate lease expiry before task start must never invoke extraWork")
        XCTAssertEqual(recorder.cancelCleanup1Calls, 1, "Cancellation cleanup must run exactly once")
        XCTAssertEqual(recorder.lease1Ends, 1, "Lease must end exactly once")
        XCTAssertFalse(recorder.ack1Cancelled, "Expiring token1 must not cancel in-flight runtime ack1")
        XCTAssertFalse(suspension.isProtectingDowngrade(plan1.identity))
        XCTAssertEqual(recorder.streamCloses, 0)

        // Start a fresh cycle token2 while earlier ack1 is STILL in flight: token2 MUST run its extraWork2
        // and protect both extraWork2 and earlier ack1 before closing stream and ending lease2 once.
        let extraWork2Entered = AsyncGate()
        let extraWork2Release = AsyncGate()
        let lease2Done = AsyncGate()
        _ = suspension.beginSuspension(
            token: UUID(),
            endLease: {
                Task { @MainActor in
                    recorder.lease2Ends += 1
                    lease2Done.open()
                }
            },
            extraWork: {
                extraWork2Entered.open()
                await extraWork2Release.wait()
            },
            shouldCloseStream: { true },
            closeStream: { recorder.streamCloses += 1 }
        )
        await extraWork2Entered.wait()
        extraWork2Release.open()
        await Task.yield()
        await Task.yield()
        XCTAssertEqual(recorder.lease2Ends, 0, "token2 must still protect earlier ack1 after extraWork2 finishes")
        XCTAssertEqual(recorder.streamCloses, 0)

        ack1Release.open()
        await lease2Done.wait()
        XCTAssertEqual(recorder.lease2Ends, 1)
        XCTAssertEqual(recorder.streamCloses, 1)
        XCTAssertFalse(suspension.hasInFlightAcknowledgements)

        // Part 2: Immediate cancelAll() BEFORE suspensionTask starts MUST NOT invoke extraWork,
        // MUST run cancellation cleanup + endLease once, and MUST cancel tracked acks.
        let ack2Started = AsyncGate()
        let ack2CancelledGate = AsyncGate()
        _ = suspension.trackAcknowledgement {
            ack2Started.open()
            do {
                try await CancellableAsyncGate().wait()
            } catch is CancellationError {
                ack2CancelledGate.open()
            } catch {
                XCTFail("Unexpected error in ack2: \(error)")
            }
        }
        await ack2Started.wait()

        let lease3Done = AsyncGate()
        _ = suspension.beginSuspension(
            token: UUID(),
            endLease: {
                Task { @MainActor in
                    recorder.lease3Ends += 1
                    lease3Done.open()
                }
            },
            extraWork: {
                recorder.extraWork3Starts += 1
            },
            onCancelExtraWork: {
                recorder.cancelCleanup3Calls += 1
            },
            shouldCloseStream: { true },
            closeStream: { recorder.streamCloses += 1 }
        )
        // Cancel IMMEDIATELY before yielding so suspensionTask has not started.
        suspension.cancelAll()
        await lease3Done.wait()
        await ack2CancelledGate.wait()
        await Task.yield()
        await Task.yield()

        XCTAssertEqual(recorder.extraWork3Starts, 0, "Immediate cancelAll before task start must never invoke extraWork")
        XCTAssertEqual(recorder.cancelCleanup3Calls, 1)
        XCTAssertEqual(recorder.lease3Ends, 1)
        XCTAssertEqual(recorder.streamCloses, 1, "cancelAll must not invoke closeStream")
        XCTAssertFalse(suspension.hasInFlightAcknowledgements)
    }
}

@MainActor
private final class LeaseCountRecorder {
    var lease1Ended = 0
    var lease2Ended = 0
    var lease3Ended = 0
    var lease4Ended = 0
}

@MainActor
private final class ImmediateCancelRecorder {
    var ack1Cancelled = false
    var extraWork1Starts = 0
    var cancelCleanup1Calls = 0
    var lease1Ends = 0
    var lease2Ends = 0
    var extraWork3Starts = 0
    var cancelCleanup3Calls = 0
    var lease3Ends = 0
    var streamCloses = 0
}

@MainActor
private final class SnapshotPublishTestHarness {
    var currentOrigin: WorkspaceConnectionOrigin
    var available = true
    var published: [Bool] = []
    var inFlightPosts = 0
    var maxSimultaneousPosts = 0
    var statusSuccesses = 0
    var statusErrors = 0
    var leasesEnded = 0
    var streamCloses = 0

    var backendFinalAvailable: Bool? { published.last }

    init(origin: WorkspaceConnectionOrigin) {
        self.currentOrigin = origin
    }

    func beginPost() {
        inFlightPosts += 1
        maxSimultaneousPosts = max(maxSimultaneousPosts, inFlightPosts)
    }

    func endPost(_ available: Bool) {
        inFlightPosts -= 1
        published.append(available)
    }
}

private final class CancellableAsyncGate: @unchecked Sendable {
    private let lock = NSLock()
    private var opened = false
    private var cancelled = false
    private var waiter: CheckedContinuation<Void, any Error>?

    func wait() async throws {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let action: Int = lock.withLock {
                    if opened { return 1 }
                    if cancelled || Task.isCancelled { return 2 }
                    waiter = continuation
                    return 0
                }
                if action == 1 {
                    continuation.resume()
                } else if action == 2 {
                    continuation.resume(throwing: CancellationError())
                }
            }
        } onCancel: {
            let pending: CheckedContinuation<Void, any Error>? = lock.withLock {
                cancelled = true
                let current = waiter
                waiter = nil
                return current
            }
            pending?.resume(throwing: CancellationError())
        }
    }

    func open() {
        let pending: CheckedContinuation<Void, any Error>? = lock.withLock {
            opened = true
            let current = waiter
            waiter = nil
            return current
        }
        pending?.resume()
    }
}

@MainActor
private final class SuspensionTestRecorder {
    var events: [String] = []
    var isBackgrounded = false
    var ack1Cancelled = false
    var ack1Completed = false
    var lease1Ended = 0
    var lease2Ended = 0
    var timerStarts = 0
    var streamCloses = 0
    var streamClosed = false
    var leaseEnded = false
}

private final class AsyncGate: @unchecked Sendable {
    private let lock = NSLock()
    private var opened = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        await withCheckedContinuation { continuation in
            let resumeNow: Bool = lock.withLock {
                if opened { return true }
                waiters.append(continuation)
                return false
            }
            if resumeNow {
                continuation.resume()
            }
        }
    }

    func open() {
        let pending: [CheckedContinuation<Void, Never>] = lock.withLock {
            opened = true
            let list = waiters
            waiters.removeAll()
            return list
        }
        for waiter in pending {
            waiter.resume()
        }
    }
}

final class GeneratedViewPresentationTests: XCTestCase {
    private func code(_ json: String) throws -> GeneratedCodeData {
        try JSONDecoder().decode(GeneratedCodeData.self, from: Data(json.utf8))
    }

    func testCodeLinesCountFromTheStartLineAndMarkTheHighlightedRange() throws {
        let data = try code(#"{"repo":"o/r","path":"a.swift","content":"one\ntwo\nthree\n","startLine":10,"highlight":[{"from":11,"to":11}]}"#)
        XCTAssertEqual(data.displayLines.map(\.number), [10, 11, 12])
        XCTAssertEqual(data.displayLines.map(\.isHighlighted), [false, true, false])
    }

    func testCodeTurnsTheBackendsEscapesBackIntoCharacters() throws {
        let data = try code(#"{"repo":"o&amp;r","path":"a.ts","content":"if (a &lt; b &amp;&amp; c) { s = &quot;x&quot; + &#39;y&#39; }"}"#)
        XCTAssertEqual(data.displayLines.first?.text, #"if (a < b && c) { s = "x" + 'y' }"#)
        XCTAssertEqual(data.location, "o&r · a.ts")
    }

    func testWindowsAndOldMacLineEndingsEachMakeOneRow() throws {
        let data = try code(#"{"repo":"","path":"a","content":"one\r\ntwo\rthree\n"}"#)
        XCTAssertEqual(data.displayLines.map(\.text), ["one", "two", "three"])
    }

    func testAnEscapedEscapeIsDecodedOnce() throws {
        let data = try code(#"{"repo":"","path":"a","content":"&amp;lt;"}"#)
        XCTAssertEqual(data.displayLines.first?.text, "&lt;")
    }

    func testForecastDataRowsShowAMissingValueAsMissing() throws {
        let json = #"{"place":"Copenhagen","date":"2026-11-20","conditions":"Cloudy","symbol":"cloudy","highC":9}"#
        let forecast = try JSONDecoder().decode(ChatBlockForecast.self, from: Data(json.utf8))
        let labels = ForecastDataLabels(place: "Place", date: "Date", conditions: "Conditions", high: "High", low: "Low", rainChance: "Rain")
        let rows = forecast.dataRows(labels: labels, dateText: "Fri 20 Nov", locale: Locale(identifier: "en_GB"), missing: "missing")
        XCTAssertEqual(rows, [
            ["Place", "Copenhagen"], ["Date", "Fri 20 Nov"], ["Conditions", "Cloudy"],
            ["High", "9°C"], ["Low", "missing"], ["Rain", "missing"],
        ])
    }
}

final class GeneratedViewRouteTests: XCTestCase {
    func testEveryRouteTheContractAllowsIsRecognised() {
        XCTAssertEqual(GeneratedViewRoute(route: "/"), .home)
        XCTAssertEqual(GeneratedViewRoute(route: "/usage"), .usage)
        XCTAssertEqual(GeneratedViewRoute(route: "/settings?section=voice"), .settings)
        XCTAssertEqual(GeneratedViewRoute(route: "/factory/tasks/42"), .factoryTask("42"))
        XCTAssertEqual(GeneratedViewRoute(route: "/factory/projects/7"), .factoryProject)
        XCTAssertEqual(GeneratedViewRoute(route: "/factory/releases/9"), .factoryRelease)
    }

    func testAnythingElseIsNotARoute() {
        for route in ["/notes", "/factory/tasks/0", "/factory/tasks/x", "/factory/tasks", "/factory/boards/1", "factory/tasks/1", ""] {
            XCTAssertNil(GeneratedViewRoute(route: route), route)
        }
    }
}
