import Foundation
import XCTest
@testable import JarvisCore

final class JarvisOwnerControlsTests: XCTestCase {
    // MARK: Decoding is lenient and never turns "unknown" into zero or "uncovered"

    func testWatchesKeepUnknownCoverageAndLastToldHonest() throws {
        let json = """
        {"asOf":"2026-05-02T10:00:00Z","priorityCoverageStatus":"partial","derived":[
          {"id":"w1","title":"Dell XPS price","coverage":{"url":"https://example.test/x","verified":"2026-05-02T09:30:00Z"},
           "lastTold":{"at":"2026-05-01T08:00:00Z","kind":"push"},"looksToday":3},
          {"id":"w2","title":"No data","coverage":"web"},
          {"id":"w3","title":"Gap wins","coverage":{"url":"https://example.test/y","verified":"2026-05-02T09:30:00Z","gap":"page blocked"}},
          {"id":"w4","title":"Old flag","coverage":{"url":"https://example.test/z","verified":true}},
          {"id":"bad"}],
         "priorities":[
          {"section":"Now","text":"Covered","coverageStatus":"covered"},
          {"section":"Now","text":"Gap","coverageStatus":"uncovered"},
          {"section":"Now","text":"Mystery","coverageStatus":"unknown"},
          {"section":"Now","text":"Odd","coverageStatus":"???"},
          {"section":"Now","text":"Missing"}],
         "totals":{"activeCount":2}}
        """
        let snapshot = try JSONDecoder().decode(JarvisWatchesSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snapshot.derived.map(\.id), ["w1", "w2", "w3", "w4"], "a malformed row is dropped, not fatal")
        XCTAssertEqual(snapshot.derived.first?.lastTold?.at, "2026-05-01T08:00:00Z")
        XCTAssertEqual(snapshot.derived.first?.coverage?.verifiedAt, "2026-05-02T09:30:00Z")
        XCTAssertEqual(snapshot.derived.first?.coverage?.isConfirmed, true)
        XCTAssertEqual(snapshot.derived[2].coverage?.isConfirmed, false, "a recorded gap wins over a verified time")
        XCTAssertNil(snapshot.derived[3].coverage?.verifiedAt, "a bare true is not a timestamp")
        XCTAssertEqual(snapshot.derived[1].coverage?.text, "web")
        XCTAssertNil(snapshot.derived[1].lastTold)
        XCTAssertNil(snapshot.derived[1].looksToday, "missing counts stay nil, not 0")
        XCTAssertEqual(snapshot.uncoveredCount, 1)
        XCTAssertEqual(snapshot.unknownCount, 3, "unknown, unrecognised and missing coverage never count as a gap")
        XCTAssertNil(snapshot.totals?.looksToday)
    }

    func testSpendingKeepsUnreadSurfacesUnknown() throws {
        let json = """
        {"spending":{"period":"2026-05","effectiveCapDkk":200,"surfaces":{
          "pi":{"spentDkk":12.5,"turns":4,"unverifiedTurns":1},
          "realtime":{"verified":false,"note":"ledger unreadable"},
          "mai":{"spentDkk":0.0}}}}
        """
        struct Envelope: Decodable { let spending: JarvisSpendingBreakdown }
        let spending = try JSONDecoder().decode(Envelope.self, from: Data(json.utf8)).spending
        XCTAssertEqual(spending.orderedSurfaces.map(\.key), ["pi", "realtime", "mai"], "fixed order, absent surfaces omitted")
        XCTAssertNil(spending.surfaces["realtime"]?.spentDkk, "unreadable spend is nil, never 0")
        XCTAssertEqual(spending.surfaces["pi"]?.unverifiedCount, 1)
        XCTAssertEqual(spending.surfaces["mai"]?.spentDkk, 0.0, "a real zero stays a zero")
        XCTAssertTrue(spending.periods.isEmpty, "an older server without periods still decodes")
        XCTAssertEqual(spending.commonPeriodKey, "2026-05")
        XCTAssertEqual(spending.period(forSurface: "proactive"), JarvisSpendPeriod(key: "2026-05", timeZone: nil))
    }

    func testSpendingNamesEachLedgersOwnMonthWhenTheBoundaryHasPassedInCopenhagenOnly() throws {
        // The shape the backend returns at 2026-11-30T23:30Z (status-spending.test.ts).
        let json = """
        {"spending":{"period":"2026-11","periods":{
          "pi":{"key":"2026-11","timeZone":"UTC"},
          "usage":{"key":"2026-11","timeZone":"UTC"},
          "proactive":{"key":"2026-12","timeZone":"Europe/Copenhagen"}},
         "surfaces":{"pi":{"spentDkk":1},"proactive":{"spentDkk":3},"realtime":{"spentDkk":2},"mai":{"spentDkk":0.5}}}}
        """
        struct Envelope: Decodable { let spending: JarvisSpendingBreakdown }
        let spending = try JSONDecoder().decode(Envelope.self, from: Data(json.utf8)).spending
        XCTAssertNil(spending.commonPeriodKey, "no single month may be claimed for the panel")
        XCTAssertEqual(spending.period(forSurface: "pi")?.key, "2026-11")
        XCTAssertEqual(spending.period(forSurface: "realtime")?.key, "2026-11", "Voice follows the usage ledger")
        XCTAssertEqual(spending.period(forSurface: "mai")?.zoneName, "UTC")
        XCTAssertEqual(spending.period(forSurface: "proactive")?.key, "2026-12")
        XCTAssertEqual(spending.period(forSurface: "proactive")?.zoneName, "Copenhagen")
    }

    func testSpendingWithOneSharedMonthKeepsASingleLabel() throws {
        let json = """
        {"spending":{"period":"2026-11","periods":{"pi":{"key":"2026-11","timeZone":"UTC"},
          "usage":{"key":"2026-11","timeZone":"UTC"},"proactive":{"key":"2026-11","timeZone":"Europe/Copenhagen"}},
         "surfaces":{"pi":{"spentDkk":1},"proactive":{"spentDkk":3}}}}
        """
        struct Envelope: Decodable { let spending: JarvisSpendingBreakdown }
        let spending = try JSONDecoder().decode(Envelope.self, from: Data(json.utf8)).spending
        XCTAssertEqual(spending.commonPeriodKey, "2026-11")
    }

    func testConversationSummaryUnknownStateIsUnverified() throws {
        let known = try JSONDecoder().decode(
            JarvisConversationSummaryStatus.self,
            from: Data(#"{"state":"outdated","updatedAt":"2026-05-01T00:00:00Z","hasSummary":true}"#.utf8)
        )
        XCTAssertEqual(known.state, .outdated)
        let unknown = try JSONDecoder().decode(JarvisConversationSummaryStatus.self, from: Data(#"{"state":"weird"}"#.utf8))
        XCTAssertEqual(unknown.state, .unverified)
        let missing = try JSONDecoder().decode(JarvisConversationSummaryStatus.self, from: Data("{}".utf8))
        XCTAssertEqual(missing.state, .unverified)
    }

    func testReminderWithoutCancelGuardCannotBeCancelled() throws {
        let json = """
        {"available":true,"reminders":[
          {"id":"r1","revision":"a","title":"Call","state":"scheduled","schedule":{"cadence":"weekly","recurring":true},
           "cancelGuard":{"canCancel":true,"requiresSeriesConfirmation":true,"supportedScopes":["single","series"]}},
          {"id":"r2","revision":"b","title":"Old format","state":"scheduled"}]}
        """
        let list = try JSONDecoder().decode(JarvisReminderList.self, from: Data(json.utf8))
        XCTAssertTrue(list.reminders[0].canCancel)
        XCTAssertTrue(list.reminders[0].requiresSeriesConfirmation)
        XCTAssertFalse(list.reminders[1].canCancel, "no guard from the backend means no cancel button")
    }

    // MARK: Voice patch sends only what changed, scoped to this iPhone

    func testVoicePatchDropsUnchangedFieldsAndIsEmptyWhenNothingChanged() throws {
        let saved = try voiceSettings()
        var patch = JarvisVoiceSettingsPatch()
        patch.voice = saved.voice
        patch.speed = saved.speed
        patch.voiceModel = saved.voiceModel
        XCTAssertTrue(patch.normalized(against: saved).isEmpty, "editing back to the saved value is not a change")
        patch.startupGreetingEnabled = !saved.startupGreetingEnabled
        let normalized = patch.normalized(against: saved)
        XCTAssertNil(normalized.voice)
        XCTAssertNil(normalized.speed)
        XCTAssertNil(normalized.voiceModel)
        XCTAssertEqual(normalized.startupGreetingEnabled, !saved.startupGreetingEnabled)
    }

    // MARK: Client wire

    func testVoiceReadAndWriteAreScopedToIphoneVersion3AndOnlySendChangedFields() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r1, greeting: true)),
            ("PATCH", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r2, greeting: false, model: "live")),
        ])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        let saved = try await client.voiceSettings(fresh: true)
        XCTAssertEqual(saved.voiceModel, .realtime)
        XCTAssertTrue(saved.liveIsAvailable)
        var patch = JarvisVoiceSettingsPatch()
        patch.startupGreetingEnabled = false
        patch.voiceModel = .live
        let write = try await client.updateVoiceSettings(patch, expectedRevision: saved.revision)
        guard case .saved(let next) = write else { return XCTFail("expected saved") }
        XCTAssertEqual(next.revision, VoiceSettingsWire.r2)
        XCTAssertEqual(next.voiceModel, .live)
        let requests = await transport.requests
        XCTAssertEqual(requests[0].url.query, "scope=iphone&version=3")
        XCTAssertEqual(requests[0].headers["Cache-Control"], "no-cache", "a read made at Voice start is never cached")
        XCTAssertEqual(requests[1].url.query, "scope=iphone&version=3")
        let body = try XCTUnwrap(requests[1].body)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["scope", "expectedRevision", "startupGreetingEnabled", "voiceModel"])
        XCTAssertEqual(object["scope"] as? String, "iphone")
        XCTAssertEqual(object["expectedRevision"] as? String, VoiceSettingsWire.r1)
        XCTAssertEqual(object["voiceModel"] as? String, "live")
    }

    func testAServerWithoutAVoiceModelIsAFailureAndNothingIsReadOrSavedTheOldWay() async throws {
        let legacy = Data(#"{"error":"version must be 1 or 2, and version 2 requires scope=windows"}"#.utf8)
        let old = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 400, legacy),
            ("PATCH", "/api/settings/voice", 400, legacy),
        ])
        let client = JarvisOwnerControlsClient(client: try makeClient(old))
        do {
            _ = try await client.voiceSettings(fresh: true)
            XCTFail("an old server has no shared model, so nothing is read in its place")
        } catch {}
        var patch = JarvisVoiceSettingsPatch()
        patch.startupGreetingEnabled = false
        patch.voiceModel = .live
        do {
            _ = try await client.updateVoiceSettings(patch, expectedRevision: VoiceSettingsWire.r1)
            XCTFail("a change must not be saved without its model and reported as saved")
        } catch {}
        let requests = await old.requests
        XCTAssertEqual(requests.map { $0.url.query }, ["scope=iphone&version=3", "scope=iphone&version=3"])

        let other = Data(#"{"error":"version must be 1, 2 or 3; version 2 requires scope=windows and version 3 requires scope=windows or iphone"}"#.utf8)
        for refusal in [(400, other), (400, Data("{}".utf8)), (404, Data()), (500, Data())] {
            let transport = OwnerFakeTransport([("GET", "/api/settings/voice", refusal.0, refusal.1)])
            do {
                _ = try await JarvisOwnerControlsClient(client: try makeClient(transport)).voiceSettings(fresh: true)
                XCTFail("status \(refusal.0) is a failure")
            } catch {}
            let sent = await transport.requests
            XCTAssertEqual(sent.count, 1, "nothing else is read after a failure")
        }
        let valid = voiceJSON(revision: VoiceSettingsWire.r1, greeting: true, model: "realtime")
        let validText = String(decoding: valid, as: UTF8.self)
        let malformed: [(String, Data)] = [
            ("no model and no list", voiceJSON(revision: VoiceSettingsWire.r1, greeting: true, model: nil)),
            ("an unknown model", Data(validText.replacingOccurrences(of: #""voiceModel":"realtime""#, with: #""voiceModel":"live-2""#).utf8)),
            ("a model without the list", Data(validText.replacingOccurrences(
                of: #","voiceModels":[{"id":"realtime","available":true},{"id":"live","available":true}]"#, with: "").utf8)),
            ("a list without the model", Data(validText.replacingOccurrences(of: #","voiceModel":"realtime""#, with: "").utf8)),
        ]
        XCTAssertEqual(malformed.filter { $0.1 == valid }.count, 0, "every malformed answer really differs from a valid one")
        for (name, body) in malformed {
            let silent = OwnerFakeTransport([("GET", "/api/settings/voice", 200, body)])
            do {
                _ = try await JarvisOwnerControlsClient(client: try makeClient(silent)).voiceSettings(fresh: true)
                XCTFail("a version 3 answer with \(name) is not a version 3 answer, so Voice must refuse, not start Realtime")
            } catch {}
            let sent = await silent.requests
            XCTAssertEqual(sent.count, 1, "\(name): nothing else is read in place of a malformed answer")
        }
    }

    func testPiBudgetResetSendsExplicitNullAndNeverRetries() async throws {
        let transport = OwnerFakeTransport([("PATCH", "/api/settings/pi-budget", 429, Data("{}".utf8))])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        do {
            _ = try await client.updatePiBudget(monthlyCapDkk: nil, expectedRevision: "rev")
            XCTFail("expected a failure")
        } catch {}
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 1, "a write is never retried")
        let body = try XCTUnwrap(requests.first?.body)
        let text = String(decoding: body, as: UTF8.self)
        XCTAssertTrue(text.contains(#""monthlyCapDkk":null"#), text)
    }

    func testReminderCancelNeedsGuardAndSeriesConfirmation() async throws {
        let list = try JSONDecoder().decode(JarvisReminderList.self, from: Data(reminderListJSON.utf8))
        let transport = OwnerFakeTransport([
            ("POST", "/api/proactive/reminders/r1/cancel", 409, Data(#"{"error":"recurring_series_confirmation_required"}"#.utf8)),
            ("POST", "/api/proactive/reminders/r1/cancel", 200, Data(#"{"ok":true}"#.utf8)),
        ])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        let recurring = list.reminders[0]
        let blocked = try await client.cancelReminder(recurring, scope: .single)
        XCTAssertEqual(blocked, .rejected(code: "recurring_series_confirmation_required", current: nil))
        _ = try await client.cancelReminder(recurring, scope: .series)
        let requests = await transport.requests
        let single = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests[0].body)) as? [String: Any])
        XCTAssertNil(single["confirmSeries"])
        let series = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests[1].body)) as? [String: Any])
        XCTAssertEqual(series["confirmSeries"] as? Bool, true)
        XCTAssertEqual(series["expectedRevision"] as? String, "a")

        do {
            _ = try await client.cancelReminder(list.reminders[1], scope: .single)
            XCTFail("a reminder without a guard must not send a request")
        } catch {}
        let after = await transport.requests
        XCTAssertEqual(after.count, 2)
    }

    func testMissingRoutesReadAsUnavailableButA503StaysRetryable() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/proactive/reminders", 404, Data(#"{"error":"not_found"}"#.utf8)),
            ("GET", "/api/proactive/outreach", 503, Data(#"{"error":"outreach_unavailable"}"#.utf8)),
        ])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        do {
            _ = try await client.reminders()
            XCTFail("expected unavailable")
        } catch {
            XCTAssertEqual(JarvisInsightsFailure(error), JarvisInsightsFailure.unavailable)
        }
        do {
            _ = try await client.outreach()
            XCTFail("expected a failure")
        } catch {
            XCTAssertEqual(JarvisInsightsFailure(error), JarvisInsightsFailure.offline, "a 503 is retryable, never a missing route")
        }
    }

    // MARK: Store keeps the owner's edit on conflict and failure, and the last good value on a failed read

    @MainActor
    func testBudgetSavesInPlaceOnlyWhenCommittedAndLoadingNeverWrites() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/pi-budget", 200, budgetJSON(cap: 100, revision: "r1")),
            ("PATCH", "/api/settings/pi-budget", 200, budgetJSON(cap: 120, revision: "r2")),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadPiBudget()
        await model.budgetField.settle()
        var requests = await transport.requests
        XCTAssertEqual(requests.count, 1, "reading the budget sends no write")

        XCTAssertTrue(model.editBudget(.custom(12)))
        XCTAssertTrue(model.editBudget(.custom(120)))
        await model.budgetField.settle()
        requests = await transport.requests
        XCTAssertEqual(requests.count, 1, "typing is staged until the field is left")
        XCTAssertEqual(model.displayedBudget, 120)

        model.budgetField.commit()
        await model.budgetField.settle()
        requests = await transport.requests
        XCTAssertEqual(requests.count, 2)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests[1].body)) as? [String: Any])
        XCTAssertEqual(object["monthlyCapDkk"] as? Int, 120, "only the last value is sent")
        XCTAssertEqual(object["expectedRevision"] as? String, "r1")
        XCTAssertEqual(model.budgetField.status, .saved)
        XCTAssertEqual(model.piBudget.value?.effectiveCapDkk, 120)
    }

    @MainActor
    func testBudgetConflictKeepsMyValueUntilKeepMineAndNeverOverwritesOnItsOwn() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/pi-budget", 200, budgetJSON(cap: 100, revision: "r1")),
            ("PATCH", "/api/settings/pi-budget", 409, conflictBody(error: "changed", current: budgetJSON(cap: 150, revision: "r2"))),
            ("PATCH", "/api/settings/pi-budget", 200, budgetJSON(cap: 120, revision: "r3")),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadPiBudget()
        model.editBudget(.custom(120), timing: .now)
        await model.budgetField.settle()
        XCTAssertEqual(model.budgetField.status, .conflict)
        XCTAssertEqual(model.displayedBudget, 120, "my edit survives the conflict")
        XCTAssertEqual(model.piBudget.value?.effectiveCapDkk, 150, "the newer saved value is known")
        model.editBudget(.custom(130), timing: .now)
        await model.budgetField.settle()
        var requests = await transport.requests
        XCTAssertEqual(requests.count, 2, "no write until I choose Keep mine")

        model.budgetField.keepMine()
        await model.budgetField.settle()
        requests = await transport.requests
        XCTAssertEqual(requests.count, 3)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests[2].body)) as? [String: Any])
        XCTAssertEqual(object["expectedRevision"] as? String, "r2", "Keep mine writes over the newer revision, on purpose")
        XCTAssertEqual(object["monthlyCapDkk"] as? Int, 130)
    }

    @MainActor
    func testBudgetUseLatestDropsMyValue() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/pi-budget", 200, budgetJSON(cap: 100, revision: "r1")),
            ("PATCH", "/api/settings/pi-budget", 409, conflictBody(error: "changed", current: budgetJSON(cap: 150, revision: "r2"))),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadPiBudget()
        model.editBudget(.custom(120), timing: .now)
        await model.budgetField.settle()
        model.budgetField.discard()
        XCTAssertEqual(model.displayedBudget, 150)
        XCTAssertFalse(model.budgetField.isUnsaved)
    }

    @MainActor
    func testFractionalBudgetCapDecodesEditsAndPatchesWithoutTruncation() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/pi-budget", 200, budgetJSON(cap: 125.5, revision: "r1")),
            ("PATCH", "/api/settings/pi-budget", 200, budgetJSON(cap: 130.25, revision: "r2")),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadPiBudget()
        XCTAssertEqual(model.piBudget.value?.effectiveCapDkk, 125.5, "decoded, not truncated to 125")
        XCTAssertEqual(model.displayedBudget, 125.5)
        XCTAssertEqual(JarvisPiBudget.display(125.5), "125.50")
        XCTAssertEqual(JarvisPiBudget.display(120), "120")

        XCTAssertFalse(model.editBudget(.custom(130.255)), "three decimals are refused")
        XCTAssertFalse(model.editBudget(.custom(1000.01)))
        XCTAssertFalse(model.editBudget(.custom(.nan)))
        XCTAssertNil(model.budgetField.draft)

        XCTAssertTrue(model.editBudget(.custom(130.25), timing: .now))
        await model.budgetField.settle()
        let requests = await transport.requests
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests[1].body)) as? [String: Any])
        XCTAssertEqual(object["monthlyCapDkk"] as? Double, 130.25)
        XCTAssertEqual(model.piBudget.value?.effectiveCapDkk, 130.25)
    }

    @MainActor
    func testBudgetOutOfRangeIsRefusedAndNeverStaged() async throws {
        let transport = OwnerFakeTransport([("GET", "/api/settings/pi-budget", 200, budgetJSON(cap: 100, revision: "r1"))])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadPiBudget()
        XCTAssertFalse(model.editBudget(.custom(5000)))
        XCTAssertFalse(model.editBudget(.custom(5)))
        XCTAssertNil(model.budgetField.draft)
        XCTAssertEqual(model.displayedBudget, 100)
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 1)
    }

    @MainActor
    func testBudgetResetToStandardSendsExplicitNull() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/pi-budget", 200, budgetJSON(cap: 150, revision: "r1")),
            ("PATCH", "/api/settings/pi-budget", 200, budgetJSON(cap: 100, revision: "r2")),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadPiBudget()
        model.editBudget(.standard, timing: .now)
        await model.budgetField.settle()
        let requests = await transport.requests
        let text = String(decoding: try XCTUnwrap(requests.last?.body), as: UTF8.self)
        XCTAssertTrue(text.contains(#""monthlyCapDkk":null"#), text)
        XCTAssertEqual(model.budgetField.status, .saved)
    }

    @MainActor
    func testFailedRefreshKeepsLastGoodWatchesAndMarksThemStale() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/pi/watches", 200, Data(#"{"derived":[{"id":"w1","title":"One"}]}"#.utf8)),
            ("GET", "/api/pi/watches", 500, Data()),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadWatches()
        XCTAssertEqual(model.watches.value?.derived.count, 1)
        XCTAssertFalse(model.watches.isStale)
        await model.loadWatches()
        XCTAssertEqual(model.watches.value?.derived.count, 1, "the last good list stays")
        XCTAssertTrue(model.watches.isStale)
        XCTAssertNotNil(model.watches.loadedAt)
    }

    @MainActor
    func testAStaleSaveSendsOnlyWhatTheOtherDeviceHasNotAlreadySet() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r1, greeting: true)),
            ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(current: voiceJSON(revision: VoiceSettingsWire.r2, greeting: false))),
            ("PATCH", "/api/settings/voice", 200, VoiceSettingsWire.settings(revision: VoiceSettingsWire.r3, greeting: false, speed: 0.9)),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        await model.voiceField.settle()
        model.editVoice { $0.startupGreetingEnabled = false }
        model.editVoice { $0.speed = 0.9 }
        await model.voiceField.settle()
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 3, "one read, one write for both quick changes, then what is left of it")
        let keys = try requests.dropFirst().map { Set(try sentBody($0).keys).subtracting(["scope", "expectedRevision"]) }
        XCTAssertEqual(keys, [["startupGreetingEnabled", "speed"], ["speed"]])
        XCTAssertEqual(model.voiceField.status, .saved)
        XCTAssertNil(model.voiceNotice, "Windows chose the same value, so nothing was lost")
        XCTAssertEqual(model.voiceField.displayed?.speed, 0.9)
        XCTAssertEqual(model.voiceField.displayed?.startupGreetingEnabled, false)
    }

    @MainActor
    func testAStaleVoiceModelEditSendsOnlyItselfAgainAndKeepsTheSettingChangedElsewhere() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r1, greeting: true)),
            ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(current: voiceJSON(revision: VoiceSettingsWire.r2, greeting: false))),
            ("PATCH", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r3, greeting: false, model: "live")),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        model.editVoice { $0.voiceModel = .live }
        await model.voiceField.settle()
        XCTAssertEqual(model.voiceField.status, .saved)
        let requests = await transport.requests
        let retried = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests.last?.body)) as? [String: Any])
        XCTAssertEqual(Set(retried.keys), ["scope", "expectedRevision", "voiceModel"], "only the intended edit is sent again")
        XCTAssertEqual(retried["expectedRevision"] as? String, VoiceSettingsWire.r2)
        XCTAssertEqual(model.voiceField.displayed?.voiceModel, .live)
        XCTAssertEqual(model.voiceField.displayed?.startupGreetingEnabled, false)
    }

    @MainActor
    func testAnotherDevicesEditToItsOwnVoiceSettingsDoesNotStopThisIphonesChoice() async throws {
        // One revision covers every device and scope: Windows saving its own model makes this phone's revision stale
        // while the values this phone reads back are the same.
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r1, greeting: true)),
            ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(current: voiceJSON(revision: VoiceSettingsWire.r2, greeting: true))),
            ("PATCH", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r3, greeting: true, model: "live")),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        model.editVoice { $0.voiceModel = .live }
        await model.voiceField.settle()
        XCTAssertEqual(model.voiceField.status, .saved, "nothing of this phone's own settings moved, so there is nothing to decide")
        XCTAssertNil(model.voiceField.draft)
        XCTAssertEqual(model.voiceField.displayed?.voiceModel, .live)
        XCTAssertEqual(model.voiceField.saved?.revision, VoiceSettingsWire.r3)
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 3, "one read, the refused write and the write again")
        let again = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests[2].body)) as? [String: Any])
        XCTAssertEqual(Set(again.keys), ["scope", "expectedRevision", "voiceModel"], "only this edit is sent again")
        XCTAssertEqual(again["expectedRevision"] as? String, VoiceSettingsWire.r2)
        XCTAssertEqual(again["scope"] as? String, "iphone")
    }

    @MainActor
    func testTheResendAfterAStaleVoiceSaveIsBoundedAndKeepsTheChoiceToRetry() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r1, greeting: true)),
            ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(current: voiceJSON(revision: VoiceSettingsWire.r2, greeting: true))),
            ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(current: voiceJSON(revision: VoiceSettingsWire.r3, greeting: true))),
            ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(current: voiceJSON(revision: VoiceSettingsWire.r4, greeting: true))),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        model.editVoice { $0.voiceModel = .live }
        await model.voiceField.settle()
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 4, "one read and three writes, then it stops")
        guard case .notSaved = model.voiceField.status else { return XCTFail("the choice stays unsaved, in view") }
        XCTAssertEqual(model.voiceField.draft?.voiceModel, .live, "my choice is kept to retry")
    }

    func testAnAnswerForAnotherScopeIsNeverShownOrSavedAsThisIphones() async throws {
        let windows = voiceJSON(revision: VoiceSettingsWire.r1, greeting: true, scope: "windows")
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, windows),
            ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(current: windows)),
        ])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        do {
            _ = try await client.voiceSettings(fresh: true)
            XCTFail("Windows' settings are not this iPhone's")
        } catch {}
        var patch = JarvisVoiceSettingsPatch()
        patch.voiceModel = .live
        guard case .conflict(let current) = try await client.updateVoiceSettings(patch, expectedRevision: VoiceSettingsWire.r1) else {
            return XCTFail("a stale revision is a conflict")
        }
        XCTAssertNil(current, "the answer for another scope is dropped and the phone reads its own settings again")
    }

    @MainActor
    func testAnUnavailableLiveChoiceSavesNothingAndTheFormShowsWhatCallsWillUse() async throws {
        let message = VoiceSettingsWire.liveRefusal
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r1, greeting: true, liveAvailable: false)),
            ("PATCH", "/api/settings/voice", 422, VoiceSettingsWire.refusal(
                current: voiceJSON(revision: VoiceSettingsWire.r1, greeting: true, liveAvailable: false)
            )),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        model.editVoice { $0.voiceModel = .live }
        do {
            try await model.finishVoiceSave()
            XCTFail("a call waiting for this change does not start on the old model")
        } catch is JarvisVoiceChangeNotSaved {}
        XCTAssertEqual(model.voiceNotice, message)
        XCTAssertEqual(model.voiceField.displayed?.voiceModel, .realtime, "the form shows the model the next call will use")
        XCTAssertNil(model.voiceField.draft)
        XCTAssertEqual(model.voice.value?.liveIsAvailable, false)
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 2, "the refusal carried the current settings, so nothing is read again")
        try await model.finishVoiceSave()  // Dan has been shown the refusal: his next tap uses what is shown.

        model.editVoice { $0.speed = 0.9 }
        XCTAssertNil(model.voiceNotice, "the next change clears the refusal")
    }

    @MainActor
    func testSwitchingVoiceModelBothWaysWritesOnlyTheModelAndReopeningAndVoiceAgree() async throws {
        func stored(_ revision: String, _ model: String) -> Data {
            VoiceSettingsWire.settings(revision: revision, greeting: false, model: model, voice: "marin", speed: 1.2)
        }
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, stored(VoiceSettingsWire.r1, "realtime")),
            ("PATCH", "/api/settings/voice", 200, stored(VoiceSettingsWire.r2, "live")),
            ("GET", "/api/settings/voice", 200, stored(VoiceSettingsWire.r2, "live")),
            ("GET", "/api/settings/voice", 200, stored(VoiceSettingsWire.r2, "live")),
            ("PATCH", "/api/settings/voice", 200, stored(VoiceSettingsWire.r3, "realtime")),
            ("GET", "/api/settings/voice", 200, stored(VoiceSettingsWire.r3, "realtime")),
        ])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        var revision = VoiceSettingsWire.r1
        for (choice, route) in [(VoiceModelChoice.live, VoiceStartRoute.live), (.realtime, .realtime)] {
            // A new model each round is Settings opened again: it shows what the server holds, not what was on screen.
            let model = JarvisOwnerControlsModel(client: client)
            await model.loadVoice()
            model.editVoice { $0.voiceModel = choice }
            XCTAssertEqual(model.voiceField.displayed?.voiceModel?.usesRealtimeOptions, choice == .realtime)
            try await model.finishVoiceSave()
            XCTAssertEqual(model.voiceField.status, .saved)
            XCTAssertEqual(model.voiceField.displayed?.voice, "marin", "the Realtime options are kept")
            XCTAssertEqual(model.voiceField.displayed?.speed, 1.2)
            XCTAssertEqual(model.voiceField.displayed?.startupGreetingEnabled, false)
            let requests = await transport.requests
            let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests.last?.body)) as? [String: Any])
            XCTAssertEqual(Set(body.keys), ["scope", "expectedRevision", "voiceModel"])
            XCTAssertEqual(body["expectedRevision"] as? String, revision)
            revision = try XCTUnwrap(model.voiceField.saved?.revision)
            let settings = try await client.voiceSettings(fresh: true)
            XCTAssertEqual(VoiceStartRouting.route(for: settings), route)
        }
        let requests = await transport.requests
        XCTAssertEqual(requests.filter { $0.method.rawValue.uppercased() == "PATCH" }.count, 2, "reading never writes")
    }

    @MainActor
    func testAFailedVoiceModelSaveKeepsTheChoiceAndNoCallStartsUntilItIsSaved() async throws {
        let realtime = voiceJSON(revision: VoiceSettingsWire.r1, greeting: true)
        let live = voiceJSON(revision: VoiceSettingsWire.r2, greeting: true, model: "live")
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, realtime),
            ("PATCH", "/api/settings/voice", 500, Data()),
            ("GET", "/api/settings/voice", 200, realtime),
            ("PATCH", "/api/settings/voice", 200, live),
            ("GET", "/api/settings/voice", 200, live),
        ])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        let model = JarvisOwnerControlsModel(client: client)
        let resolver = VoiceStartResolver()
        func start() async -> VoiceStartRoute? {
            await resolver.resolve {
                try await model.finishVoiceSave()
                return try await client.voiceSettings(fresh: true)
            }
        }
        await model.loadVoice()
        model.editVoice { $0.voiceModel = .live }
        await model.voiceField.settle()
        await model.loadVoice()
        guard case .notSaved = model.voiceField.status else { return XCTFail("the failure stays visible") }
        XCTAssertEqual(model.voiceField.displayed?.voiceModel, .live)
        let refused = await start()
        XCTAssertEqual(refused, .refused(.changeNotSaved), "Realtime does not stand in for the unsaved choice")
        var requests = await transport.requests
        XCTAssertEqual(requests.count, 3, "the refused start reads and writes nothing")
        model.voiceField.retry()
        let started = await start()
        XCTAssertEqual(started, .live)
        XCTAssertEqual(model.voiceField.status, .saved)
        requests = await transport.requests
        XCTAssertEqual(requests.count, 5)
    }

    @MainActor
    func testAVoiceStartRightAfterAChoiceWaitsForItsSave() async throws {
        let server = SlowVoiceSaveServer()
        let client = JarvisOwnerControlsClient(client: try makeClient(server))
        let model = JarvisOwnerControlsModel(client: client)
        await model.loadVoice()
        model.editVoice { $0.voiceModel = .live }
        await waitUntil { await server.isSaving }
        do {
            try await model.finishVoiceSave(within: .milliseconds(10))
            XCTFail("A stalled save must not let the start read the old model")
        } catch is JarvisVoiceSaveStillPending {}
        let start = Task { @MainActor in
            try await model.finishVoiceSave()
            return VoiceStartRouting.route(for: try await client.voiceSettings(fresh: true))
        }
        // Gives a start that did not wait the time to read the old model.
        for _ in 0..<1_000 { await Task.yield() }
        await server.finishSave()
        let route = try await start.value
        XCTAssertEqual(route, .live)
    }

    // MARK: Voice model and preferences shared by iPhone and Windows (simulated server)

    @MainActor
    func testTheVoiceModelChosenOnEitherDeviceIsTheOtherOnesNextCallBothWays() async throws {
        let server = SharedVoiceModelServer()
        let client = JarvisOwnerControlsClient(client: try makeClient(server))
        let model = JarvisOwnerControlsModel(client: client)
        await model.loadVoice()
        XCTAssertEqual(model.voice.value?.voiceModelShared, true)
        model.editVoice { $0.voice = "ash" }
        try await model.finishVoiceSave()

        for (choice, route) in [("live", VoiceStartRoute.live), ("realtime", .realtime)] {
            await server.desktopChooses(choice)
            let start = VoiceStartRouting.route(for: try await client.voiceSettings(fresh: true))
            XCTAssertEqual(start, route, "the next call follows Windows without opening Settings")
            await model.loadVoice()  // Settings opened again, or the app back in front.
            XCTAssertEqual(model.voiceField.displayed?.voiceModel?.rawValue, choice)
            XCTAssertEqual(model.voiceField.displayed?.voice, "ash", "the Realtime voice is kept")
        }
        for choice in [VoiceModelChoice.live, .realtime] {
            model.editVoice { $0.voiceModel = choice }
            try await model.finishVoiceSave()
            let windowsReads = await server.model
            XCTAssertEqual(windowsReads, choice.rawValue)
            XCTAssertEqual(model.voiceField.status, .saved)
        }
    }

    @MainActor
    func testAStaleScreenSavesItsOwnSettingWithoutReplacingTheNewerModel() async throws {
        let server = SharedVoiceModelServer()
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadVoice()
        await server.desktopChooses("live")
        model.editVoice { $0.voice = "ash" }  // The Realtime rows are still on screen.
        try await model.finishVoiceSave()
        XCTAssertEqual(model.voiceField.status, .saved, "a model chosen elsewhere does not stop this setting")
        XCTAssertEqual(model.voiceField.displayed?.voiceModel, .live)
        XCTAssertEqual(model.voiceField.displayed?.voice, "ash")
        let selected = await server.model
        XCTAssertEqual(selected, "live", "the newer model is not overwritten")
        let written = await server.written
        XCTAssertEqual(written, [["voice"], ["voice"]], "the refused write and the write again, never the model")
    }

    @MainActor
    func testAnOfflineChoiceIsNeverReplayedOverANewerSharedValueAndTheOtherEditsStay() async throws {
        let server = SharedVoiceModelServer()
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadVoice()
        await server.setWritesFail(true)  // The iPhone is offline.
        model.editVoice { $0.voice = "ash" }
        model.editVoice { $0.speed = 1.2 }
        await model.voiceField.settle()
        do {
            try await model.finishVoiceSave()
            XCTFail("no call starts while the choice is unsaved")
        } catch is JarvisVoiceChangeNotSaved {}
        await server.setWritesFail(false)
        await server.desktopSaves(.init(voice: "coral"))

        await model.loadVoice()
        await model.voiceField.settle()
        XCTAssertEqual(model.voiceField.displayed?.voice, "coral", "the newer value is shown")
        XCTAssertEqual(model.voiceNotice, VoiceModelCopy.changedElsewhere)
        XCTAssertEqual(model.voiceField.draft?.speed, 1.2, "the unrelated choice is kept")
        var written = await server.written
        XCTAssertEqual(written, [], "reading writes nothing")

        model.voiceField.retry()
        try await model.finishVoiceSave()
        written = await server.written
        XCTAssertEqual(written, [["speed"]], "the replaced voice is never sent")
        let windows = await server.desktop
        XCTAssertEqual(windows.voice, "coral")
        XCTAssertEqual(windows.speed, 1.2)
    }

    @MainActor
    func testPreferencesSavedOnEitherDeviceShowOnTheOtherWithRealtimeAndLiveApart() async throws {
        let server = SharedVoiceModelServer()
        await server.offersLiveSettings()
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadVoice()
        await server.desktopSaves(.init(voice: "ash", speed: 1.2, liveVoice: "vesper", liveReasoning: "high"))
        await model.loadVoice()  // Settings opened again, or the app back in front.
        XCTAssertEqual(model.voiceField.displayed?.voice, "ash")
        XCTAssertEqual(model.voiceField.displayed?.speed, 1.2)
        XCTAssertEqual(model.voiceField.displayed?.live?.voice, "vesper")
        XCTAssertEqual(model.voiceField.displayed?.live?.reasoningEffort, "high")

        model.editVoice { $0.voice = "coral" }
        try await model.finishVoiceSave()
        model.editVoice { $0.live?.reasoningEffort = "low" }
        try await model.finishVoiceSave()
        model.editVoice { $0.noiseReduction = "off" }
        try await model.finishVoiceSave()
        let windows = await server.desktop
        XCTAssertEqual(windows.voice, "coral")
        XCTAssertEqual(windows.speed, 1.2)
        XCTAssertEqual(windows.liveVoice, "vesper", "the Realtime voice never replaces the Live one")
        XCTAssertEqual(windows.liveReasoning, "low")
        XCTAssertEqual(windows.noise, "near_field", "noise reduction stays on each device")
        let written = await server.written
        XCTAssertEqual(written, [["voice"], ["live"], ["noiseReduction"]])
    }

    @MainActor
    func testAStaleScreenKeepsWhatWindowsChangedAndShowsItForTheSameSetting() async throws {
        let server = SharedVoiceModelServer()
        await server.offersLiveSettings()
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadVoice()
        await server.desktopSaves(.init(speed: 1.3, liveVoice: "vesper"))
        model.editVoice { $0.voice = "ash" }  // The screen still shows the old speed.
        try await model.finishVoiceSave()
        XCTAssertEqual(model.voiceField.status, .saved)
        XCTAssertEqual(model.voiceField.displayed?.speed, 1.3)
        XCTAssertEqual(model.voiceField.displayed?.live?.voice, "vesper")

        await server.desktopSaves(.init(liveReasoning: "high"))
        model.editVoice { $0.live?.reasoningEffort = "low" }
        await model.voiceField.settle()
        XCTAssertEqual(model.voiceField.status, .idle, "nothing is asked")
        XCTAssertEqual(model.voiceNotice, VoiceModelCopy.changedElsewhere)
        XCTAssertEqual(model.voiceField.displayed?.live?.reasoningEffort, "high")
        var windows = await server.desktop
        XCTAssertEqual(windows.liveReasoning, "high", "the newer choice is not replaced")

        model.editVoice { $0.live?.reasoningEffort = "low" }  // Chosen again, with the newer value in view.
        try await model.finishVoiceSave()
        windows = await server.desktop
        XCTAssertEqual(windows.liveReasoning, "low")
        XCTAssertEqual(windows.speed, 1.3)
    }

    // MARK: One Voice setting for both devices, answered by the backend route

    /// Requests and answers recorded offline from the route at f981acc5e. Before each one the iPhone had saved marin, and
    /// Windows cedar and speed 1.2. The iPhone was on Realtime and Windows on Live, except in `reselectLive`, where it
    /// is the other way round. `windows` is what Windows read afterwards.
    private struct VoiceExchange {
        let steps: [[String: Any]]
        let windows: [String: Any]
        let transport: OwnerFakeTransport
    }

    private func recordedExchange(_ name: String) throws -> VoiceExchange {
        let url = try XCTUnwrap(Bundle.module.url(
            forResource: "voice-shared-settings-backend-f981acc5e", withExtension: "json", subdirectory: "Resources"
        ))
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let one = try XCTUnwrap(all[name] as? [String: Any])
        let steps = try XCTUnwrap(one["steps"] as? [[String: Any]])
        let routes = try steps.map { step in
            (
                try XCTUnwrap(step["method"] as? String), "/api" + (try XCTUnwrap(step["path"] as? String)),
                try XCTUnwrap(step["status"] as? Int),
                try JSONSerialization.data(withJSONObject: try XCTUnwrap(step["body"]))
            )
        }
        return VoiceExchange(
            steps: steps, windows: try XCTUnwrap(one["windows"] as? [String: Any]), transport: OwnerFakeTransport(routes)
        )
    }

    @MainActor
    private func assertSentAsRecorded(
        _ exchange: VoiceExchange, file: StaticString = #filePath, line: UInt = #line
    ) async throws {
        let requests = await exchange.transport.requests
        XCTAssertEqual(requests.count, exchange.steps.count, file: file, line: line)
        for (sent, step) in zip(requests, exchange.steps) {
            XCTAssertEqual(sent.method.rawValue.uppercased(), step["method"] as? String, file: file, line: line)
            XCTAssertEqual(sent.url.query, "scope=iphone&version=4", file: file, line: line)
            let body = try sent.body.map { try XCTUnwrap(try JSONSerialization.jsonObject(with: $0) as? NSDictionary) }
            XCTAssertEqual(body, step["request"] as? NSDictionary, file: file, line: line)
        }
    }

    @MainActor
    func testPickingTheShownVoiceAndModelSharesEachWithWindowsAndNothingElse() async throws {
        let exchange = try recordedExchange("reselect")
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(exchange.transport)))
        await model.loadVoice()
        XCTAssertEqual(model.voiceField.displayed?.voice, "marin")
        model.editVoice(choosing: .voice) { $0.voice = "marin" }
        try await model.finishVoiceSave()
        model.editVoice(choosing: .voiceModel) { $0.voiceModel = .realtime }
        try await model.finishVoiceSave()
        XCTAssertEqual(model.voiceField.status, .saved)
        try await assertSentAsRecorded(exchange)  // Nothing is written before a pick.
        XCTAssertEqual(exchange.windows["voice"] as? String, "marin")
        XCTAssertEqual(exchange.windows["voiceModel"] as? String, "realtime")
        XCTAssertEqual(exchange.windows["speed"] as? Double, 1.2, "speed was not picked")
    }

    @MainActor
    func testAnUnrelatedWindowsSaveIsKeptAndThePickIsSentAgain() async throws {
        let exchange = try recordedExchange("unrelatedEdit")  // Windows saves speed 0.8 after the iPhone read.
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(exchange.transport)))
        await model.loadVoice()
        model.editVoice(choosing: .voice) { $0.voice = "marin" }
        try await model.finishVoiceSave()
        XCTAssertNil(model.voiceNotice)
        XCTAssertEqual(model.voiceField.displayed?.speed, 0.8)
        try await assertSentAsRecorded(exchange)
        XCTAssertEqual(exchange.windows["voice"] as? String, "marin")
        XCTAssertEqual(exchange.windows["speed"] as? Double, 0.8)
    }

    @MainActor
    func testAStalePickNeverReplacesTheVoiceWindowsJustSaved() async throws {
        let exchange = try recordedExchange("sameFieldEdit")  // Windows saves coral after the iPhone read.
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(exchange.transport)))
        await model.loadVoice()
        model.editVoice(choosing: .voice) { $0.voice = "marin" }
        do {
            try await model.finishVoiceSave()
            XCTFail("a call waiting for this pick does not start on another voice unannounced")
        } catch is JarvisVoiceChangeNotSaved {}
        XCTAssertEqual(model.voiceNotice, VoiceModelCopy.changedElsewhere)
        XCTAssertEqual(model.voiceField.displayed?.voice, "coral")
        XCTAssertNil(model.voiceField.draft)
        try await assertSentAsRecorded(exchange)  // The read and the refused save: nothing is written over coral.
        XCTAssertEqual(exchange.windows["voice"] as? String, "coral")
    }

    @MainActor
    func testPickingTheShownLiveModelSharesItAloneAndReadingWritesNothing() async throws {
        let exchange = try recordedExchange("reselectLive")
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(exchange.transport)))
        await model.loadVoice()
        await model.loadVoice()
        XCTAssertEqual(model.voiceField.displayed?.voiceModel, .live)
        model.editVoice(choosing: .voiceModel) { $0.voiceModel = .live }
        try await model.finishVoiceSave()
        XCTAssertEqual(model.voiceField.status, .saved)
        try await assertSentAsRecorded(exchange)  // Two reads, then the pick with the model and nothing else.
        XCTAssertEqual(exchange.windows["voiceModel"] as? String, "live")
        XCTAssertEqual(exchange.windows["voice"] as? String, "cedar", "the Windows voice is not replaced")
        XCTAssertEqual(exchange.windows["speed"] as? Double, 1.2)
    }

    // MARK: A choice Windows newly shares at the value this iPhone already reads

    /// `apart` is the answer's `unsharedSettings`: what iPhone and Windows still read differently.
    private func voiceAnswer(
        _ revision: String, voice: String = "marin", speed: Double = 1.0, apart: [String] = [], modelShared: Bool = true,
        eagerness: String = "auto", greeting: Bool = true
    ) throws -> Data {
        let plain = VoiceSettingsWire.settings(
            revision: revision, greeting: greeting, voice: voice, speed: speed, shared: modelShared,
            eagerness: eagerness
        )
        var body = try XCTUnwrap(JSONSerialization.jsonObject(with: plain) as? [String: Any])
        if !apart.isEmpty { body["unsharedSettings"] = apart }
        return try JSONSerialization.data(withJSONObject: body)
    }

    @MainActor
    func testAStaleSaveNeverReplacesAChoiceWindowsNewlySharedAtTheValueThisIphoneReads() async throws {
        // The value this phone reads does not move, so only the server's "read differently" marks show Windows chose.
        let scenarios: [(before: Data, after: Data, field: JarvisVoiceField, pick: (inout JarvisVoiceValues) -> Void)] = [
            (try voiceAnswer(VoiceSettingsWire.r1, apart: ["voice"]), try voiceAnswer(VoiceSettingsWire.r2),
             .voice, { $0.voice = "cedar" }),
            (try voiceAnswer(VoiceSettingsWire.r1, modelShared: false), try voiceAnswer(VoiceSettingsWire.r2),
             .voiceModel, { $0.voiceModel = .live }),
        ]
        for scenario in scenarios {
            let transport = OwnerFakeTransport([
                ("GET", "/api/settings/voice", 200, scenario.before),
                ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(current: scenario.after)),
                ("PATCH", "/api/settings/voice", 200, scenario.after),
            ])
            let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
            await model.loadVoice()
            model.editVoice(choosing: scenario.field, scenario.pick)
            await model.voiceField.settle()
            let requests = await transport.requests
            XCTAssertEqual(requests.count, 2, "\(scenario.field): the newly shared choice is not written over")
            XCTAssertNil(model.voiceField.draft, "\(scenario.field)")
            XCTAssertEqual(model.voiceField.status, .idle, "\(scenario.field)")
            XCTAssertEqual(model.voiceNotice, VoiceModelCopy.changedElsewhere, "\(scenario.field)")
        }
    }

    /// Makes the `later` edits while the save of the `first` ones is in flight, then lets the saves run to their end.
    @MainActor
    private func editBehindAHeldSave(
        _ transport: OwnerFakeTransport,
        first: (JarvisOwnerControlsModel) -> Void = { $0.editVoice(choosing: .speed) { $0.speed = 1.2 } },
        later: (JarvisOwnerControlsModel) -> Void
    ) async throws -> JarvisOwnerControlsModel {
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        await transport.holdNextPatch()
        first(model)
        await waitUntil { await transport.isHolding }
        later(model)
        await transport.release()
        await model.voiceField.settle()
        return model
    }

    @MainActor
    func testAPickQueuedBehindAResentSaveNeverReplacesAChoiceWindowsNewlyShared() async throws {
        let apartVoice = try voiceAnswer(VoiceSettingsWire.r1, apart: ["voice"])
        let apartModel = try voiceAnswer(VoiceSettingsWire.r1, modelShared: false)
        let shared = try voiceAnswer(VoiceSettingsWire.r2)
        // Windows also moved the speed, so nothing of the first save is left to send.
        let sharedAndFaster = try voiceAnswer(VoiceSettingsWire.r2, speed: 0.8)
        let scenarios: [(before: Data, after: Data, field: JarvisVoiceField, resent: Bool, pick: (inout JarvisVoiceValues) -> Void)] = [
            (apartVoice, shared, .voice, true, { $0.voice = "coral" }),
            (apartModel, shared, .voiceModel, true, { $0.voiceModel = .live }),
            (apartVoice, sharedAndFaster, .voice, false, { $0.voice = "coral" }),
        ]
        for scenario in scenarios {
            var routes = [
                ("GET", "/api/settings/voice", 200, scenario.before),
                ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(current: scenario.after)),
            ]
            if scenario.resent {
                routes.append(("PATCH", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r3, speed: 1.2)))
            }
            // Only reached if the queued pick is wrongly sent.
            routes.append(("PATCH", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r4, voice: "coral")))
            let transport = OwnerFakeTransport(routes)
            let model = try await editBehindAHeldSave(transport) { $0.editVoice(choosing: scenario.field, scenario.pick) }
            let requests = await transport.requests
            XCTAssertEqual(requests.count, scenario.resent ? 3 : 2, "\(scenario.field)")
            XCTAssertNil(model.voiceField.draft, "\(scenario.field)")
            XCTAssertEqual(model.voiceField.displayed?.voice, "marin", "\(scenario.field)")
            XCTAssertEqual(model.voiceField.displayed?.voiceModel, .realtime, "\(scenario.field)")
            XCTAssertEqual(model.voiceField.displayed?.speed, scenario.resent ? 1.2 : 0.8, "\(scenario.field)")
            XCTAssertEqual(model.voiceNotice, VoiceModelCopy.changedElsewhere, "\(scenario.field)")
        }
    }

    @MainActor
    func testAPickQueuedBehindAResentSaveIsStillSentWhenWindowsChangedSomethingElse() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200,
             try voiceAnswer(VoiceSettingsWire.r1, apart: ["voice", "turnDetectionEagerness"])),
            ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(
                current: try voiceAnswer(VoiceSettingsWire.r2, apart: ["voice"], eagerness: "low"))),
            ("PATCH", "/api/settings/voice", 200,
             try voiceAnswer(VoiceSettingsWire.r3, speed: 1.2, apart: ["voice"], eagerness: "low")),
            ("PATCH", "/api/settings/voice", 200,
             try voiceAnswer(VoiceSettingsWire.r4, voice: "coral", speed: 1.2, eagerness: "low")),
        ])
        let model = try await editBehindAHeldSave(transport) { $0.editVoice(choosing: .voice) { $0.voice = "coral" } }
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 4)
        XCTAssertEqual(try sentBody(requests[3])["voice"] as? String, "coral")
        XCTAssertEqual(try sentBody(requests[3])["expectedRevision"] as? String, VoiceSettingsWire.r3)
        XCTAssertEqual(model.voiceField.displayed?.voice, "coral")
        XCTAssertEqual(model.voiceField.displayed?.turnDetectionEagerness, "low")
        XCTAssertNil(model.voiceNotice)
    }

    @MainActor
    func testAPickBehindARefusedReselectionNeverReplacesTheSameValueWindowsShared() async throws {
        // This iPhone picks the value it already shows, to share it, but Windows shares that value first: the server
        // never accepts this iPhone's pick of it.
        let apartVoice = try voiceAnswer(VoiceSettingsWire.r1, apart: ["voice"])
        let apartModel = try voiceAnswer(VoiceSettingsWire.r1, modelShared: false)
        let fields: [(before: Data, field: JarvisVoiceField, reselect: (inout JarvisVoiceValues) -> Void, later: (inout JarvisVoiceValues) -> Void)] = [
            (apartVoice, .voice, { $0.voice = "marin" }, { $0.voice = "coral" }),
            (apartModel, .voiceModel, { $0.voiceModel = .realtime }, { $0.voiceModel = .live }),
        ]
        // A speed picked with it is sent again; a greeting picked with the later choice is still saved.
        let extras = [(speed: false, greeting: false), (speed: true, greeting: false), (speed: false, greeting: true)]
        for scenario in fields {
            for extra in extras {
                let label = "\(scenario.field) speed \(extra.speed) greeting \(extra.greeting)"
                var routes = [
                    ("GET", "/api/settings/voice", 200, scenario.before),
                    ("PATCH", "/api/settings/voice", 409,
                     VoiceSettingsWire.conflict(current: try voiceAnswer(VoiceSettingsWire.r2))),
                ]
                if extra.speed {
                    routes.append(("PATCH", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r3, speed: 1.2)))
                }
                // Reached by the greeting, or by a later pick that is wrongly sent.
                routes.append(("PATCH", "/api/settings/voice", 200,
                               try voiceAnswer(VoiceSettingsWire.r4, speed: extra.speed ? 1.2 : 1.0, greeting: !extra.greeting)))
                let transport = OwnerFakeTransport(routes)
                let model = try await editBehindAHeldSave(transport, first: {
                    $0.editVoice(choosing: scenario.field, scenario.reselect)
                    if extra.speed { $0.editVoice(choosing: .speed) { $0.speed = 1.2 } }
                }, later: {
                    $0.editVoice(choosing: scenario.field, scenario.later)
                    if extra.greeting { $0.editVoice(choosing: .startupGreetingEnabled) { $0.startupGreetingEnabled = false } }
                })
                let requests = await transport.requests
                XCTAssertEqual(requests.count, extra.speed || extra.greeting ? 3 : 2, label)
                if extra.greeting {
                    let sent = Set(try sentBody(try XCTUnwrap(requests.last)).keys)
                    XCTAssertEqual(sent.subtracting(["scope", "expectedRevision"]), ["startupGreetingEnabled"], label)
                }
                XCTAssertNil(model.voiceField.draft, label)
                XCTAssertEqual(model.voiceField.displayed?.voice, "marin", label)
                XCTAssertEqual(model.voiceField.displayed?.voiceModel, .realtime, label)
                XCTAssertEqual(model.voiceNotice, VoiceModelCopy.changedElsewhere, label)
                if !extra.speed, !extra.greeting {
                    XCTAssertEqual(model.voiceField.status, .idle, "\(label): nothing was written, so nothing says Saved")
                }
            }
        }
    }

    @MainActor
    func testAPickBehindAResentReselectionIsSentOnceTheServerAcceptedThatReselection() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r1, apart: ["voice"])),
            ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(
                current: try voiceAnswer(VoiceSettingsWire.r2, apart: ["voice"], eagerness: "low"))),
            ("PATCH", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r3, eagerness: "low")),
            ("PATCH", "/api/settings/voice", 200,
             try voiceAnswer(VoiceSettingsWire.r4, voice: "coral", eagerness: "low")),
        ])
        let model = try await editBehindAHeldSave(
            transport, first: { $0.editVoice(choosing: .voice) { $0.voice = "marin" } },
            later: { $0.editVoice(choosing: .voice) { $0.voice = "coral" } }
        )
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 4)
        XCTAssertEqual(try sentBody(requests[3])["voice"] as? String, "coral")
        XCTAssertEqual(model.voiceField.displayed?.voice, "coral")
        XCTAssertNil(model.voiceNotice)
    }

    @MainActor
    func testAFailedPickStaysUnsavedAfterAnUnrelatedSaveAndYieldsWhenWindowsSharesThatSetting() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r1, apart: ["voice"])),
            ("PATCH", "/api/settings/voice", 500, Data()),
            ("GET", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r2, speed: 0.8, apart: ["voice"])),
            ("PATCH", "/api/settings/voice", 500, Data()),
            ("GET", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r3, speed: 0.8)),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        model.editVoice(choosing: .voice) { $0.voice = "marin" }  // The shown voice, to share it.
        await model.voiceField.settle()
        await model.loadVoice()  // Only Windows' speed moved: the values match, but nothing was shared.
        guard case .notSaved = model.voiceField.status else { return XCTFail("a failed pick is never shown as saved") }
        XCTAssertEqual(model.voiceField.draft?.chosen, [.voice])

        model.editVoice(choosing: .voice) { $0.voice = "cedar" }
        await model.voiceField.settle()
        await model.loadVoice()  // Windows has since picked marin, which this phone already read.
        XCTAssertNil(model.voiceField.draft, "Retry is not left holding a voice that would replace it")
        XCTAssertEqual(model.voiceField.status, .idle)
        XCTAssertEqual(model.voiceNotice, VoiceModelCopy.changedElsewhere)
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 5)
        XCTAssertEqual(try sentBody(requests[3])["voice"] as? String, "cedar")
        XCTAssertEqual(try sentBody(requests[3])["expectedRevision"] as? String, VoiceSettingsWire.r2)
    }

    @MainActor
    func testThisIphonesOwnSharingSaveNeverDropsAPickMadeWhileItWasInFlight() async throws {
        for readBeforeSending in [false, true] {
            let before = try voiceAnswer(VoiceSettingsWire.r1, apart: ["voice"])
            var routes = [("GET", "/api/settings/voice", 200, before)]
            if readBeforeSending {
                routes.append(("PATCH", "/api/settings/voice", 500, Data()))
                routes.append(("GET", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r2, apart: ["voice"])))
            }
            routes.append(("PATCH", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r3, voice: "cedar")))
            routes.append(("PATCH", "/api/settings/voice", 200, try voiceAnswer(VoiceSettingsWire.r4, voice: "coral")))
            let transport = OwnerFakeTransport(routes)
            let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
            await model.loadVoice()
            if readBeforeSending {
                model.editVoice(choosing: .voice) { $0.voice = "cedar" }
                await model.voiceField.settle()
                await model.loadVoice()
                await transport.holdNextPatch()
                model.voiceField.retry()
            } else {
                await transport.holdNextPatch()
                model.editVoice(choosing: .voice) { $0.voice = "cedar" }
            }
            await waitUntil { await transport.isHolding }
            model.editVoice(choosing: .voice) { $0.voice = "coral" }
            await transport.release()
            await model.voiceField.settle()
            let requests = await transport.requests
            XCTAssertEqual(try sentBody(try XCTUnwrap(requests.last))["voice"] as? String, "coral", "\(readBeforeSending)")
            XCTAssertEqual(model.voiceField.displayed?.voice, "coral", "\(readBeforeSending)")
            XCTAssertNil(model.voiceNotice, "\(readBeforeSending)")
        }
    }

    // MARK: Live 1.2 settings (contract v4)

    private func sentBody(_ request: HTTPRequest) throws -> [String: Any] {
        try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(request.body)) as? [String: Any])
    }

    @MainActor
    func testLiveChoicesAreReadAndOnlyTheChangedOnesAreSentAsVersion4() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, VoiceSettingsWire.live(revision: VoiceSettingsWire.r1, reasoning: "high")),
            ("PATCH", "/api/settings/voice", 200, VoiceSettingsWire.live(revision: VoiceSettingsWire.r2, voice: "vesper")),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        let live = try XCTUnwrap(model.voice.value?.live)
        XCTAssertEqual(live.voices.map(\.label), ["Marin", "Vesper"])
        XCTAssertEqual(live.voices.map(\.detail), [nil, "English · British · masculine"])
        XCTAssertEqual(live.reasoningEfforts.count, 5)
        XCTAssertTrue(live.offersStartupGreeting)
        XCTAssertEqual(live.values, .init(voice: "marin", startupGreetingEnabled: false, reasoningEffort: "high"))
        model.editVoice {
            $0.live?.voice = "vesper"
            $0.live?.reasoningEffort = nil
        }
        try await model.finishVoiceSave()
        XCTAssertEqual(model.voiceField.status, .saved)
        XCTAssertEqual(model.voiceField.displayed?.live?.voice, "vesper")
        let requests = await transport.requests
        XCTAssertEqual(requests.map { $0.url.query }, ["scope=iphone&version=4", "scope=iphone&version=4"])
        let body = try sentBody(requests[1])
        XCTAssertEqual(Set(body.keys), ["scope", "expectedRevision", "live"], "no Realtime setting is touched")
        let sent = try XCTUnwrap(body["live"] as? [String: Any])
        XCTAssertEqual(Set(sent.keys), ["voice", "reasoningEffort"])
        XCTAssertEqual(sent["voice"] as? String, "vesper")
        XCTAssertTrue(sent["reasoningEffort"] is NSNull, "null returns the field to the service default")
    }

    @MainActor
    func testSwitchingModelsKeepsEachModelsOwnChoicesAndReopeningShowsThem() async throws {
        func stored(_ revision: String, _ model: String, voice: String) -> Data {
            VoiceSettingsWire.live(revision: revision, model: model, voice: voice, greeting: true, verbosity: "low")
        }
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, stored(VoiceSettingsWire.r1, "realtime", voice: "marin")),
            ("PATCH", "/api/settings/voice", 200, stored(VoiceSettingsWire.r2, "live", voice: "marin")),
            ("PATCH", "/api/settings/voice", 200, stored(VoiceSettingsWire.r3, "live", voice: "vesper")),
            ("PATCH", "/api/settings/voice", 200, stored(VoiceSettingsWire.r4, "realtime", voice: "vesper")),
            ("GET", "/api/settings/voice", 200, stored(VoiceSettingsWire.r4, "realtime", voice: "vesper")),
        ])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        let model = JarvisOwnerControlsModel(client: client)
        await model.loadVoice()
        let realtimeVoice = model.voiceField.displayed?.voice
        model.editVoice { $0.voiceModel = .live }
        try await model.finishVoiceSave()
        model.editVoice { $0.live?.voice = "vesper" }
        try await model.finishVoiceSave()
        model.editVoice { $0.voiceModel = .realtime }
        try await model.finishVoiceSave()
        XCTAssertEqual(model.voiceField.status, .saved)

        let reopened = JarvisOwnerControlsModel(client: client)
        await reopened.loadVoice()
        XCTAssertEqual(reopened.voiceField.displayed?.voiceModel, .realtime)
        XCTAssertEqual(reopened.voiceField.displayed?.voice, realtimeVoice)
        XCTAssertEqual(reopened.voiceField.displayed?.live?.voice, "vesper")
        XCTAssertEqual(reopened.voiceField.displayed?.live?.verbosity, "low")

        let writes = await transport.requests.filter { $0.body != nil }
        XCTAssertEqual(writes.count, 3, "reading never writes")
        XCTAssertEqual(writes.map { $0.url.query }, Array(repeating: "scope=iphone&version=4", count: 3))
        let keys = try writes.map { Set(try sentBody($0).keys).subtracting(["scope", "expectedRevision"]) }
        XCTAssertEqual(keys, [["voiceModel"], ["live"], ["voiceModel"]], "a switch sends only the model")
    }

    @MainActor
    func testAServerWithoutVersion4KeepsTheOtherSettingsAndNeverReportsALiveChoiceAsSaved() async throws {
        let refusal = Data(#"{"error":"version must be 1, 2 or 3; version 2 requires scope=windows and version 3 requires scope=windows or iphone"}"#.utf8)
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 400, refusal),
            ("GET", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r1, greeting: true)),
            ("PATCH", "/api/settings/voice", 400, refusal),
            ("PATCH", "/api/settings/voice", 400, refusal),
            ("PATCH", "/api/settings/voice", 200, voiceJSON(revision: VoiceSettingsWire.r2, greeting: false)),
        ])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        let read = try await client.voiceSettings()
        XCTAssertNil(read.live)
        XCTAssertTrue(read.choosesVoiceModel, "the model and Realtime settings still work")

        var patch = JarvisVoiceSettingsPatch()
        patch.startupGreetingEnabled = false
        var live = JarvisLiveVoicePatch()
        live.voice = "vesper"
        patch.live = live
        do {
            _ = try await client.updateVoiceSettings(patch, expectedRevision: VoiceSettingsWire.r1)
            XCTFail("a Live choice this server cannot save must not be reported as saved")
        } catch {}
        var sent = await transport.requests
        XCTAssertEqual(sent.count, 3, "nothing is sent again without the Live choice")

        // A server rolled back after a v4 read still takes the other edits.
        patch.live = nil
        guard case .saved = try await client.updateVoiceSettings(patch, expectedRevision: VoiceSettingsWire.r1, version4: true) else {
            return XCTFail("expected saved")
        }
        sent = await transport.requests
        XCTAssertEqual(sent.map { $0.url.query }, [
            "scope=iphone&version=4", "scope=iphone&version=3", "scope=iphone&version=4",
            "scope=iphone&version=4", "scope=iphone&version=3",
        ])
    }

    @MainActor
    func testALiveChoiceMadeAgainstAStaleRevisionSendsOnlyItselfAndTakesTheOtherChanges() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, VoiceSettingsWire.live(revision: VoiceSettingsWire.r1)),
            ("PATCH", "/api/settings/voice", 409, VoiceSettingsWire.conflict(
                current: VoiceSettingsWire.live(revision: VoiceSettingsWire.r2, verbosity: "high"))),
            ("PATCH", "/api/settings/voice", 200, VoiceSettingsWire.live(revision: VoiceSettingsWire.r3, voice: "vesper", verbosity: "high")),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        model.editVoice { $0.live?.voice = "vesper" }
        await model.voiceField.settle()
        XCTAssertEqual(model.voiceField.status, .saved)
        XCTAssertEqual(model.voiceField.displayed?.live?.voice, "vesper")
        XCTAssertEqual(model.voiceField.displayed?.live?.verbosity, "high")
        let requests = await transport.requests
        let body = try sentBody(try XCTUnwrap(requests.last))
        XCTAssertEqual(body["expectedRevision"] as? String, VoiceSettingsWire.r2)
        let sent = try XCTUnwrap(body["live"] as? [String: Any])
        XCTAssertEqual(Array(sent.keys), ["voice"], "the other change is not overwritten")
    }

    @MainActor
    func testARefusedLiveSettingShowsTheServersReasonAndWhatIsReallySaved() async throws {
        let current = VoiceSettingsWire.live(revision: VoiceSettingsWire.r1)
        var refusal = Data(#"{"error":"voice_setting_unavailable","setting":"live.reasoningEffort","message":"Extra high is not offered.","current":"#.utf8)
        refusal.append(current)
        refusal.append(Data("}".utf8))
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, current),
            ("PATCH", "/api/settings/voice", 422, refusal),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        model.editVoice { $0.live?.reasoningEffort = "xhigh" }
        await model.voiceField.settle()
        XCTAssertEqual(model.voiceNotice, "Extra high is not offered.")
        XCTAssertNil(model.voiceField.draft)
        XCTAssertNil(model.voiceField.displayed?.live?.reasoningEffort)
    }

    // MARK: Outreach ratings: one server truth for the phone and Windows

    private var outreachRowsJSON: String {
        """
        [{"id":"m1","title":"Dell XPS price dropped","body":"Now 9,999 kr.","why":"You watch this laptop","tier":"push",
          "createdAt":"2026-12-12T08:00:00Z","pushedAt":"2026-12-12T08:00:05Z","rating":"up","ratingNote":"from windows",
          "ratedAt":"2026-12-12T09:00:00Z","itemId":"i1","delivery":[{"channel":"push","status":"sent"}]},
         {"id":"m2","title":"Flight moved","body":"Departs 07:10.","tier":"push","createdAt":"2026-12-13T07:00:00Z","delivery":[]}]
        """
    }

    private func unrated(_ id: String, revision: String? = nil) -> JarvisOutreachRecord {
        JarvisOutreachRecord(id: id, title: "Flight moved", createdAt: "2026-12-13T07:00:00Z", revision: revision)
    }

    @MainActor
    private func waitUntil(_ condition: @MainActor () async -> Bool) async {
        for _ in 0..<10_000 {
            if await condition() { return }
            await Task.yield()
        }
        XCTFail("the condition never became true")
    }

    @MainActor
    func testRatingGivenOnWindowsReadsAsReviewedAndAnIphoneChangeReachesTheNextWindowsRead() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let client = JarvisOwnerControlsClient(client: try makeClient(server))
        let model = JarvisOwnerControlsModel(client: client)
        await model.loadOutreach()
        let first = try XCTUnwrap(model.outreach.value)
        let counts = JarvisOutreachFilter.counts(first)
        XCTAssertEqual(counts.toReview, 1)
        XCTAssertEqual(counts.reviewed, 1)
        let fromWindows = try XCTUnwrap(first.first { $0.id == "m1" })
        XCTAssertTrue(JarvisOutreachFilter.reviewed.matches(fromWindows))
        XCTAssertEqual(fromWindows.ratingNote, "from windows")

        let outcome = await model.rateOutreach(fromWindows, up: false, note: "  changed my mind  ")
        XCTAssertEqual(outcome, .saved)
        let onPhone = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        XCTAssertEqual(onPhone.rating, "down")
        XCTAssertEqual(onPhone.ratingNote, "changed my mind")
        XCTAssertEqual(model.linkedItemRatingVersion, 1, "the finding behind the message must read again")

        let windowsReload = try await client.outreach()
        XCTAssertEqual(windowsReload.first { $0.id == "m1" }?.rating, "down")
        XCTAssertEqual(windowsReload.first { $0.id == "m1" }?.ratingNote, "changed my mind")
        let findingRating = await server.findingRatings["i1"]
        XCTAssertEqual(findingRating, "wrong")
    }

    @MainActor
    func testRatingsOnMessagesWithoutAFindingAreReadDirectlyAndCounted() async throws {
        let json = """
        [{"id":"c1","title":"Chat only","createdAt":"2026-12-14T08:00:00Z","rating":"down","ratingNote":"too late",
          "ratedAt":"2026-12-14T09:00:00Z","itemId":null,"delivery":[]},
         {"id":"c2","title":"Chat only too","createdAt":"2026-12-14T10:00:00Z","rating":"up","itemId":null,"delivery":[]},
         {"id":"c3","title":"Not rated","createdAt":"2026-12-14T11:00:00Z","itemId":null,"delivery":[]}]
        """
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(OutreachServerDouble(rowsJSON: json))))
        await model.loadOutreach()
        let rows = try XCTUnwrap(model.outreach.value)
        XCTAssertTrue(rows.allSatisfy { $0.itemId == nil })
        let counts = JarvisOutreachFilter.counts(rows)
        XCTAssertEqual(counts.reviewed, 2)
        XCTAssertEqual(counts.toReview, 1)
        let outcome = await model.rateOutreach(try XCTUnwrap(rows.first { $0.id == "c3" }), up: true, note: nil)
        XCTAssertEqual(outcome, .saved)
        XCTAssertEqual(model.linkedItemRatingVersion, 0, "no finding exists to read again")
        XCTAssertEqual(model.outreach.value?.first { $0.id == "c3" }?.rating, "up")
    }

    @MainActor
    func testAReadThatStartedBeforeASaveNeverUndoesItAndTheListReadsAgain() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await server.holdNextList()
        let reading = Task { @MainActor in await model.loadOutreach() }
        await waitUntil { await server.listIsHeld }
        let outcome = await model.rateOutreach(unrated("m2", revision: await server.revision(of: "m2")), up: true, note: nil)
        XCTAssertEqual(outcome, .saved)
        await server.releaseList()
        await reading.value
        XCTAssertEqual(model.outreach.value?.first { $0.id == "m2" }?.rating, "up", "the older read must not show it unrated")
        let reads = await server.requests.filter { $0.method.rawValue.uppercased() == "GET" }.count
        XCTAssertEqual(reads, 2, "the call made during the read runs once more afterwards")
    }

    @MainActor
    func testAFailedOrMismatchedSaveChangesNothingAndKeepsTheRowForARetry() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let before = model.outreach.value

        await server.setFailRatings(true)
        let failed = await model.rateOutreach(try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" }), up: true, note: "keep me")
        guard case .failed = failed else { return XCTFail("expected a failure, got \(failed)") }
        XCTAssertEqual(model.ratingFailure, "m2")
        XCTAssertEqual(model.outreach.value, before)
        XCTAssertTrue(model.ratingInFlight.isEmpty)

        await server.setFailRatings(false)
        await server.setEchoRating("down")
        let mismatched = await model.rateOutreach(try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" }), up: true, note: nil)
        guard case .failed = mismatched else { return XCTFail("a different rating in the answer is not a save") }
        XCTAssertEqual(model.outreach.value, before)
        XCTAssertEqual(model.linkedItemRatingVersion, 0)
    }

    @MainActor
    func testAThumbSavedButNotMirroredIsRetryableKeepsNoteAndIntentAndIsNeverReplayedBlindly() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.seedFinding(Self.findingID, feedback: nil)
        let owner = try makeClient(server, retries: 2)
        let model = JarvisOwnerControlsModel(
            client: JarvisOwnerControlsClient(client: owner), proactive: JarvisProactiveClient(client: owner)
        )
        await model.loadOutreach()
        let original = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })

        await server.setLinkedFailure(true)
        let first = await model.rateOutreach(original, up: false, note: "  too late  ")
        XCTAssertEqual(first, .partiallySaved)
        XCTAssertNil(model.ratingFailure, "this is a partial save, not a failed one")
        XCTAssertTrue(model.hasUnconfirmedRating(try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })))
        let saved = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        XCTAssertEqual(saved.rating, "down", "the message's own side is saved and shown")
        XCTAssertEqual(saved.ratingNote, "too late")
        XCTAssertEqual(
            model.unconfirmedRatings["m1"], .init(up: false, note: "too late", findingBase: .held(nil)),
            "what the finding held when the mirror failed is kept for the retry"
        )
        var posts = await server.requests.filter { $0.method.rawValue.uppercased() == "POST" }
        XCTAssertEqual(posts.count, 1, "the transport must not replay the thumb on its own")

        // The retry sends the same rating and note, and clears the state once the server confirms.
        await server.setLinkedFailure(false)
        let retried = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(retried, .saved)
        XCTAssertNil(model.unconfirmedRatings["m1"])
        posts = await server.requests.filter { $0.method.rawValue.uppercased() == "POST" }
        XCTAssertEqual(posts.count, 2)
        // JSON object key order may differ between encodes. Check both complete payloads.
        for post in posts {
            var payload = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(post.body))
            XCTAssertEqual(payload.removeValue(forKey: "expectedRevision")?.count, 64, "a retry is guarded like the first write")
            XCTAssertEqual(payload, ["rating": "down", "note": "too late"])
        }
        let findingRating = await server.findingRatings[Self.findingID]
        XCTAssertEqual(findingRating, "wrong")
    }

    @MainActor
    func testARetryNeverOverwritesAChangeMadeOnAnotherDeviceInTheMeantime() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        await server.setLinkedFailure(true)
        let first = await model.rateOutreach(try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }), up: false, note: "mine")
        XCTAssertEqual(first, .partiallySaved)

        await server.rateElsewhere("m1", rating: "up", note: "windows changed it")
        await server.setLinkedFailure(false)
        let retried = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(retried, .superseded)
        XCTAssertTrue(model.unconfirmedRatings.isEmpty)
        let posts = await server.requests.filter { $0.method.rawValue.uppercased() == "POST" }
        XCTAssertEqual(posts.count, 1, "nothing was sent over the newer rating")
        let shown = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        XCTAssertEqual(shown.rating, "up")
        XCTAssertEqual(shown.ratingNote, "windows changed it")
    }

    @MainActor
    func testAnEmptyNoteIsLeftOutOfTheRequestNeverSentAsNull() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        let outcome = await model.rateOutreach(unrated("m2", revision: await server.revision(of: "m2")), up: true, note: "   ")
        XCTAssertEqual(outcome, .saved)
        let posts = await server.requests.filter { $0.method.rawValue.uppercased() == "POST" }
        let post = try XCTUnwrap(posts.first)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(post.body)) as? [String: Any])
        XCTAssertEqual(object["rating"] as? String, "up")
        XCTAssertNil(object["note"], "the backend refuses a null note")
    }

    func testAFindingThumbSaysWhenOnlyTheLinkedRatingFailedAndIsRepeatedOnlyWhileTheThumbStands() async throws {
        let linked = OwnerFakeTransport([("POST", "/api/proactive/items/i1/feedback", 503, Data(#"{"error":"linked_feedback_unavailable"}"#.utf8))])
        let client = JarvisProactiveClient(client: try makeClient(linked, retries: 2))
        do {
            _ = try await client.apply(.useful, to: "i1")
            XCTFail("a 503 is not a save")
        } catch let error as JarvisInsightsError {
            XCTAssertEqual(error, .linkedFeedbackUnavailable)
        }
        let sent = await linked.requests.count
        XCTAssertEqual(sent, 1, "the transport must not replay the thumb on its own")

        let outage = OwnerFakeTransport([("POST", "/api/proactive/items/i1/feedback", 503, Data())])
        do {
            _ = try await JarvisProactiveClient(client: try makeClient(outage)).apply(.wrong, to: "i1")
            XCTFail("a 503 is not a save")
        } catch let error as JarvisClientError {
            XCTAssertEqual(error, .serviceUnavailable)
        }
    }

    // MARK: Finding thumb retry: never replayed over a newer change on another device

    private static let findingID = "3f2a9c1e-5b7d-4e8a-9c4f-1a2b3c4d5e6f"

    private var linkedRowsJSON: String {
        """
        [{"id":"m1","title":"Dell XPS price dropped","body":"Now 9,999 kr.","tier":"push","createdAt":"2026-12-12T08:00:00Z",
          "itemId":"\(Self.findingID)","delivery":[]},
         {"id":"m2","title":"Flight moved","tier":"push","createdAt":"2026-12-13T07:00:00Z","delivery":[]}]
        """
    }


    /// A finding thumb whose mirror onto the message failed (503), held for its retry. Returns what the test needs.
    /// `loadFirst: false` leaves the phone's list missing; `afterLoad` changes the server after the phone's list was read
    /// (a stale list, which `beginFindingThumb` then refuses unless the vote is unchanged).
    @MainActor
    private func pendingFindingThumb(
        rowsJSON: String? = nil, retries: Int = 0, loadFirst: Bool = true,
        revisions: Bool = true, afterLoad: (@Sendable (OutreachServerDouble) async -> Void)? = nil
    ) async throws -> (OutreachServerDouble, JarvisOwnerControlsModel, JarvisProactiveClient) {
        let server = OutreachServerDouble(rowsJSON: rowsJSON ?? linkedRowsJSON)
        await server.seedFinding(Self.findingID, feedback: nil)
        await server.setEmitsRevisions(revisions)
        let owner = try makeClient(server, retries: retries)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        let proactive = JarvisProactiveClient(client: owner)
        if loadFirst { await model.loadOutreach() }
        await afterLoad?(server)
        let prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        guard case .ready(let linkedVote) = prepared else {
            XCTFail("expected a ready thumb, got \(prepared)")
            throw CancellationError()
        }
        await server.setFindingMirrorFailure(true)
        do {
            _ = try await proactive.apply(.useful, to: Self.findingID, linkedVote: linkedVote)
            XCTFail("a 503 is not a save")
        } catch JarvisInsightsError.linkedFeedbackUnavailable {
            model.holdUnconfirmedFindingThumb(itemID: Self.findingID)
        }
        XCTAssertTrue(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true))
        XCTAssertFalse(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: false))
        return (server, model, proactive)
    }

    @MainActor
    func testAFindingThumbRetryAfterARemoteOppositeVoteWithAFailedMirrorSendsNothing() async throws {
        let (server, model, proactive) = try await pendingFindingThumb()
        // Windows then rates the message the opposite way with a note; its own mirror onto the finding failed.
        await server.rateElsewhere("m1", rating: "down", note: "wrong on Windows")
        await server.setFindingMirrorFailure(false)

        let result = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(result, .superseded)
        let finding = await server.postCount(containing: "/proactive/items/")
        let message = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(finding, 1, "only the first thumb was ever sent")
        XCTAssertEqual(message, 0)
        let row = await server.outreachRow("m1")
        XCTAssertEqual(row?["rating"] as? String, "down")
        XCTAssertEqual(row?["ratingNote"] as? String, "wrong on Windows")
        XCTAssertFalse(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true), "the retry is gone, not offered again")
        XCTAssertEqual(model.outreach.value?.first { $0.id == "m1" }?.ratingNote, "wrong on Windows", "the list shows the newer vote")
    }

    @MainActor
    func testALegitimateFindingThumbRetryReadsFirstThenReplaysOnceAndSyncsTheMessage() async throws {
        let (server, model, proactive) = try await pendingFindingThumb()
        let version = model.linkedItemRatingVersion
        await server.setFindingMirrorFailure(false)

        let result = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        guard case .saved(let item) = result else { return XCTFail("expected a saved retry, got \(result)") }
        XCTAssertEqual(item.feedback, "useful")
        let row = await server.outreachRow("m1")
        XCTAssertEqual(row?["rating"] as? String, "up")
        let finding = await server.postCount(containing: "/proactive/items/")
        XCTAssertEqual(finding, 2, "one retry, no more")
        XCTAssertFalse(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true))
        XCTAssertGreaterThan(model.linkedItemRatingVersion, version)
        let again = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(again, .notPending)
    }

    @MainActor
    func testAFindingThumbRetryStaysPendingOnASecondFailureAndOnAFailedReadAndSendsNothingUnread() async throws {
        let (server, model, proactive) = try await pendingFindingThumb()
        await server.setFailList(true)
        let unread = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        guard case .failed = unread else { return XCTFail("expected a failed read, got \(unread)") }
        var finding = await server.postCount(containing: "/proactive/items/")
        XCTAssertEqual(finding, 1, "a read that failed sends nothing")
        XCTAssertTrue(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true))

        await server.setFailList(false)
        let second = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(second, .partiallySaved, "the mirror failed again: still waiting for one more tap")
        finding = await server.postCount(containing: "/proactive/items/")
        XCTAssertEqual(finding, 2)
        XCTAssertTrue(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true))
    }

    @MainActor
    func testAFindingThumbRetryForAnAlreadySyncedMissingOrSupersededFindingSendsNothing() async throws {
        // The message already carries the thumb (Windows rated it the same way).
        var (server, model, proactive) = try await pendingFindingThumb()
        await server.rateElsewhere("m1", rating: "up", note: "same on Windows")
        var result = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(result, .alreadySynced)
        var sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)

        // The finding is gone.
        (server, model, proactive) = try await pendingFindingThumb()
        await server.removeFinding(Self.findingID)
        result = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(result, .missing)
        sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)

        // Its message is gone.
        (server, model, proactive) = try await pendingFindingThumb()
        await server.removeOutreach("m1")
        result = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(result, .missing)
        sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)
    }

    @MainActor
    func testAFindingThumbRetryIsDroppedWhenTheFindingChangedOnAnotherDeviceAndOnAnAccountChange() async throws {
        var (server, model, proactive) = try await pendingFindingThumb()
        await server.seedFinding(Self.findingID, feedback: "wrong")
        let result = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(result, .superseded)
        let sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)

        (server, model, proactive) = try await pendingFindingThumb()
        model.setOutreachNote("typed", for: unrated("m2"))
        model.resetSession()
        XCTAssertFalse(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true))
        let after = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(after, .notPending)
        XCTAssertFalse(model.hasOutreachDraft("m2"), "drafts go with the account too")
    }

    @MainActor
    func testAFindingThumbRetryJudgesTheMessageAsItWasBeforeTheThumbNotAsAMissingOrStaleListShowedIt() async throws {
        // Nothing was loaded on the phone: the baseline still comes from the server, and a legitimate retry sends once.
        var (server, model, proactive) = try await pendingFindingThumb(loadFirst: false)
        await server.setFindingMirrorFailure(false)
        var result = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        guard case .saved = result else { return XCTFail("expected a saved retry, got \(result)") }
        var row = await server.outreachRow("m1")
        XCTAssertEqual(row?["rating"] as? String, "up")

        // A change after the failure is still caught, also after a retry whose mirror failed again.
        (server, model, proactive) = try await pendingFindingThumb()
        let again = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(again, .partiallySaved)
        await server.rateElsewhere("m1", rating: "down", note: "wrong on Windows")
        await server.setFindingMirrorFailure(false)
        result = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(result, .superseded)
        let sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 2, "the first thumb and the second try only")
        row = await server.outreachRow("m1")
        XCTAssertEqual(row?["ratingNote"] as? String, "wrong on Windows")
    }

    @MainActor
    func testAFindingThumbIsGuardedByTheVoteTheOwnerSawSoAStaleTapAndANewerLaterVoteChangeNothing() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        let owner = try makeClient(server)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        let proactive = JarvisProactiveClient(client: owner)
        await model.loadOutreach()
        let shownRead = await server.revision(of: "m1")
        let shown = try XCTUnwrap(shownRead)

        // Normal flow: the displayed revision authorizes the write and goes out with it.
        var prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.revision(shown)))
        _ = try await proactive.apply(.useful, to: Self.findingID, linkedVote: .revision(shown))
        model.endFindingThumb(itemID: Self.findingID)
        let sent = await server.expectedRevisions(containing: "/proactive/items/")
        XCTAssertEqual(sent, [shown])

        // Windows then votes the other way with no note on the message; the tap still shows the older vote.
        await server.rateElsewhere("m1", rating: "down", note: nil)
        let posts = await server.postCount(containing: "/proactive/")
        prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .changed)
        let after = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(after, posts, "a stale tap writes nothing")
        XCTAssertEqual(model.outreach.value?.first { $0.id == "m1" }?.rating, "down", "the list now shows the newer vote")
        XCTAssertFalse(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true))

        // After the refresh the same tap is a deliberate choice: it now carries the revision that is shown.
        let currentRead = await server.revision(of: "m1")
        let current = try XCTUnwrap(currentRead)
        prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.revision(current)))

        // A vote made elsewhere that already is the rating asked for is accepted by the server, so it is not refused.
        await server.rateElsewhere("m1", rating: "up", note: "same on Windows")
        prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.revision(current)), "authorized by what was shown, never by the later revision")
    }

    @MainActor
    func testAFindingThumbIsNeverReadAsALegacyServerFromAnOmissionOrAListWithoutRevisions() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.seedFinding(Self.findingID, feedback: nil)
        await server.setLookupMode("omitted")
        let owner = try makeClient(server)
        let proactive = JarvisProactiveClient(client: owner)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        await model.loadOutreach()
        // The lookup does not say and no message of the list carries a revision: still no guess, nothing is sent.
        let prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .unverified)
        XCTAssertNil(model.expectedRevision(forFindingThumb: Self.findingID))
        let posts = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(posts, 0)
    }
    @MainActor
    func testAFindingThumbIsNeverSentWhenTheLinkedVoteIsNotKnownAndALaterTapWorks() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        let owner = try makeClient(server)
        let proactive = JarvisProactiveClient(client: owner)
        let model = JarvisOwnerControlsModel()
        var failures = 0
        model.bind(client: JarvisOwnerControlsClient(client: owner), onFailure: { _ in failures += 1 })
        await model.loadOutreach()

        // A failed lookup: nothing is prepared, the failure is shown and the tap can simply be repeated.
        await server.setFailFindingReads(true)
        var prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .unverified)
        XCTAssertEqual(failures, 1)
        XCTAssertNil(model.expectedRevision(forFindingThumb: Self.findingID))
        await server.setFailFindingReads(false)

        // An answer that does not say whether a message is linked is never read as unlinked, even though this server
        // emits revisions on its list (so it is not an older server).
        for mode in ["omitted", "unavailable", "malformed"] {
            await server.setLookupMode(mode)
            prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
            XCTAssertEqual(prepared, .unverified, mode)
        }
        let posts = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(posts, 0, "no write after a failed or ambiguous lookup")

        await server.setLookupMode("normal")
        let revisionRead = await server.revision(of: "m1")
        let revision = try XCTUnwrap(revisionRead)
        prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.revision(revision)))

        // An unknown lookup with a list that shows no messages proves nothing either: no linked message is not "unlinked".
        let empty = OutreachServerDouble(rowsJSON: "[]")
        await empty.setLookupMode("omitted")
        await empty.seedFinding(Self.findingID, feedback: nil)
        let emptyOwner = try makeClient(empty)
        let emptyModel = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: emptyOwner))
        prepared = await emptyModel.beginFindingThumb(
            itemID: Self.findingID, up: true, using: JarvisProactiveClient(client: emptyOwner)
        )
        XCTAssertEqual(prepared, .unverified)

        // A failed list read on an unknown lookup is unverified too; so is a server with no outreach route: a missing route is not proof of a legacy server.
        let failing = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await failing.setLookupMode("omitted")
        await failing.seedFinding(Self.findingID, feedback: nil)
        await failing.setFailList(true)
        let failingOwner = try makeClient(failing)
        let failingModel = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: failingOwner))
        prepared = await failingModel.beginFindingThumb(
            itemID: Self.findingID, up: true, using: JarvisProactiveClient(client: failingOwner)
        )
        XCTAssertEqual(prepared, .unverified)
        let bare = OutreachServerDouble(rowsJSON: "[]")
        await bare.setLookupMode("omitted")
        await bare.seedFinding(Self.findingID, feedback: nil)
        await bare.setNoOutreachRoute(true)
        let bareOwner = try makeClient(bare)
        let bareModel = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: bareOwner))
        prepared = await bareModel.beginFindingThumb(
            itemID: Self.findingID, up: true, using: JarvisProactiveClient(client: bareOwner)
        )
        XCTAssertEqual(prepared, .unverified)
    }

    @MainActor
    func testAFindingThumbOnAMessageOutsideTheRecentListStaysGuardedByTheExactLookup() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        await server.hideFromList("m1")
        let owner = try makeClient(server)
        let proactive = JarvisProactiveClient(client: owner)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        await model.loadOutreach()
        XCTAssertNil(model.outreach.value?.first { $0.id == "m1" }, "older than the list reaches")
        let revisionRead = await server.revision(of: "m1")
        let revision = try XCTUnwrap(revisionRead)

        // Absence from the list is not "unlinked": the lookup says linked, and its revision is sent.
        var prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.revision(revision)))
        _ = try await proactive.apply(.useful, to: Self.findingID, linkedVote: .revision(revision))
        model.endFindingThumb(itemID: Self.findingID)

        // A vote made elsewhere in between is refused by the server, with nothing saved.
        prepared = await model.beginFindingThumb(itemID: Self.findingID, up: false, using: proactive)
        await server.rateElsewhere("m1", rating: "up", note: "newer on Windows")
        do {
            _ = try await proactive.apply(.wrong, to: Self.findingID, linkedVote: .revision(revision))
            XCTFail("a newer vote must not be overwritten")
        } catch JarvisInsightsError.outreachRatingChanged {}
        let row = await server.outreachRow("m1")
        XCTAssertEqual(row?["ratingNote"] as? String, "newer on Windows")

        // A message that was shown and has since left the list is judged by the lookup, not by its absence.
        let shownThenGone = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await shownThenGone.setEmitsRevisions(true)
        await shownThenGone.seedFinding(Self.findingID, feedback: nil)
        let goneOwner = try makeClient(shownThenGone)
        let goneModel = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: goneOwner))
        let goneProactive = JarvisProactiveClient(client: goneOwner)
        await goneModel.loadOutreach()
        let shownRead = await shownThenGone.revision(of: "m1")
        let shown = try XCTUnwrap(shownRead)
        await shownThenGone.hideFromList("m1")
        prepared = await goneModel.beginFindingThumb(itemID: Self.findingID, up: true, using: goneProactive)
        XCTAssertEqual(prepared, .ready(.revision(shown)), "unchanged, only out of the window now")
        await shownThenGone.rateElsewhere("m1", rating: "down", note: nil)
        prepared = await goneModel.beginFindingThumb(itemID: Self.findingID, up: true, using: goneProactive)
        XCTAssertEqual(prepared, .changed, "changed elsewhere while out of the list")
    }

    @MainActor
    func testAFindingConfirmedUnlinkedIsSentWithNullAndALinkThatAppearedMeanwhileIsRefusedWithNothingSaved() async throws {
        let server = OutreachServerDouble(rowsJSON: "[]")
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        let owner = try makeClient(server)
        let proactive = JarvisProactiveClient(client: owner)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        await model.loadOutreach()

        var prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.absent))
        _ = try await proactive.apply(.useful, to: Self.findingID, linkedVote: .absent)
        let sentGuard = await server.lastExpectedRevision(containing: "/proactive/items/")
        XCTAssertTrue(sentGuard.sent, "the guard is sent")
        XCTAssertTrue(sentGuard.isNull, "as a literal null")
        model.endFindingThumb(itemID: Self.findingID)

        // The message is sent and rated on another device after the lookup that said "unlinked".
        prepared = await model.beginFindingThumb(itemID: Self.findingID, up: false, using: proactive)
        XCTAssertEqual(prepared, .ready(.absent))
        for omitsCurrent in [false, true] {
            await server.setConflictOmitsCurrent(omitsCurrent)
            await server.removeOutreach("m1")
            await server.addRow([
                "id": "m1", "title": "Linked now", "tier": "push", "createdAt": "2026-12-12T08:00:00Z",
                "itemId": Self.findingID, "delivery": [Any](), "rating": "up", "ratingNote": "kept",
            ])
            do {
                _ = try await proactive.apply(.wrong, to: Self.findingID, linkedVote: .absent)
                XCTFail("a link that appeared must refuse the write")
            } catch JarvisInsightsError.outreachRatingChanged(let current) {
                XCTAssertEqual(current == nil, omitsCurrent)
            }
        }
        let row = await server.outreachRow("m1")
        XCTAssertEqual(row?["rating"] as? String, "up")
        XCTAssertEqual(row?["ratingNote"] as? String, "kept")

        // After a refusal the next tap is a new decision, made against the message that is shown now.
        await model.findingThumbRefused(itemID: Self.findingID)
        let linkedNowRead = await server.revision(of: "m1")
        let linkedNow = try XCTUnwrap(linkedNowRead)
        prepared = await model.beginFindingThumb(itemID: Self.findingID, up: false, using: proactive)
        XCTAssertEqual(prepared, .ready(.revision(linkedNow)))
    }

    @MainActor
    func testAMessageThatWasShownAndIsNoLongerLinkedIsAChangeAndTheFindingIsNotWrittenAsUnlinked() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        let owner = try makeClient(server)
        let proactive = JarvisProactiveClient(client: owner)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        await model.loadOutreach()
        await server.removeOutreach("m1")
        let prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .changed)
        let posts = await server.postCount(containing: "/proactive/items/")
        XCTAssertEqual(posts, 0)
        XCTAssertNil(model.outreach.value?.first { $0.id == "m1" }, "the lists read again")

        // The link disappears after the thumb was prepared: the server refuses it, possibly with no message to show.
        let second = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await second.setEmitsRevisions(true)
        await second.seedFinding(Self.findingID, feedback: nil)
        await second.setConflictOmitsCurrent(true)
        let secondOwner = try makeClient(second)
        let secondProactive = JarvisProactiveClient(client: secondOwner)
        let secondModel = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: secondOwner))
        await secondModel.loadOutreach()
        let ready = await secondModel.beginFindingThumb(itemID: Self.findingID, up: true, using: secondProactive)
        guard case .ready(.revision(let revision)) = ready else { return XCTFail("expected a revision, got \(ready)") }
        await second.removeOutreach("m1")
        do {
            _ = try await secondProactive.apply(.useful, to: Self.findingID, linkedVote: .revision(revision))
            XCTFail("a vote that is gone must refuse the write")
        } catch JarvisInsightsError.outreachRatingChanged(let current) {
            XCTAssertNil(current)
        }
        let saved = await second.findingRatings[Self.findingID]
        XCTAssertNil(saved, "nothing saved")
    }

    @MainActor
    func testALinkThatVanishesMidSaveGets409WithoutCurrentKeepsTheDraftAndOnlyTheNextTapLooksItUpAgain() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        await server.setConflictOmitsCurrent(true)
        let owner = try makeClient(server)
        let proactive = JarvisProactiveClient(client: owner)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        model.setOutreachNote("typed on the phone", for: record)
        let lookupPath = "/proactive/items/\(Self.findingID)"
        func lookups() async -> Int {
            await server.requests.filter { $0.method.rawValue.uppercased() == "GET" && $0.url.path.lowercased().hasSuffix(lookupPath.lowercased()) }.count
        }

        var prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        guard case .ready(.revision(let revision)) = prepared else { return XCTFail("expected a revision, got \(prepared)") }
        let lookupsBefore = await lookups()
        await server.removeOutreach("m1")
        do {
            _ = try await proactive.apply(.useful, to: Self.findingID, linkedVote: .revision(revision))
            XCTFail("a vanished link must refuse the protected write")
        } catch JarvisInsightsError.outreachRatingChanged(let current) {
            XCTAssertNil(current)
            await model.findingThumbRefused(itemID: Self.findingID)
        }
        XCTAssertTrue(model.hasOutreachDraft("m1"), "the typed note stays")
        XCTAssertNil(model.outreach.value?.first { $0.id == "m1" }, "the list is read again")
        var sent = await server.postCount(containing: "/proactive/items/")
        XCTAssertEqual(sent, 1, "nothing replays by itself")
        let saved = await server.findingRatings[Self.findingID]
        XCTAssertNil(saved)
        let lookupsAfterRefusal = await lookups()
        XCTAssertEqual(lookupsAfterRefusal, lookupsBefore, "the lookup is repeated by the next tap, not assumed")

        // The next tap is a new decision: the lookup says unlinked, and only now is the finding written, with a literal null.
        prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.absent))
        let lookupsAfterTap = await lookups()
        XCTAssertEqual(lookupsAfterTap, lookupsAfterRefusal + 1)
        _ = try await proactive.apply(.useful, to: Self.findingID, linkedVote: .absent)
        let guardSent = await server.lastExpectedRevision(containing: "/proactive/items/")
        XCTAssertTrue(guardSent.isNull)
        sent = await server.postCount(containing: "/proactive/items/")
        XCTAssertEqual(sent, 2)
        XCTAssertTrue(model.hasOutreachDraft("m1"), "still the owner's to keep or discard")
    }

    @MainActor
    func testASavedLinkedWriteWhoseReadBackFailedStaysSavedIsNeverReplayedAndTheNextVoteLooksTheItemUpAgain() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        await server.setReadBackFailure(true)
        let owner = try makeClient(server)
        let proactive = JarvisProactiveClient(client: owner)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        model.setOutreachNote("typed on the phone", for: record)
        let lookupPath = "/proactive/items/\(Self.findingID)".lowercased()
        func lookups() async -> Int {
            await server.requests.filter { $0.method.rawValue.uppercased() == "GET" && $0.url.path.lowercased().hasSuffix(lookupPath) }.count
        }

        var prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        guard case .ready(.revision(let shown)) = prepared else { return XCTFail("expected a revision, got \(prepared)") }
        let saved = try await proactive.apply(.useful, to: Self.findingID, linkedVote: .revision(shown))
        XCTAssertEqual(saved.id, Self.findingID, "a 200 without a revision is a saved vote, not a failure")
        model.endFindingThumb(itemID: Self.findingID)
        await model.loadOutreach()
        XCTAssertFalse(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true), "no retry is offered")
        let kept = await server.findingRatings[Self.findingID]
        XCTAssertEqual(kept, "useful")
        var posts = await server.postCount(containing: "/proactive/items/")
        XCTAssertEqual(posts, 1, "never reposted")
        XCTAssertTrue(model.hasOutreachDraft("m1"), "the typed note stays")
        let retry = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(retry, .notPending)

        // The next vote is a new decision: the exact item is read again and the write carries what that read said.
        let before = await lookups()
        prepared = await model.beginFindingThumb(itemID: Self.findingID, up: false, using: proactive)
        let after = await lookups()
        XCTAssertEqual(after, before + 1)
        guard case .ready(.revision(let fresh)) = prepared else { return XCTFail("expected a revision, got \(prepared)") }
        XCTAssertNotEqual(fresh, shown, "the revision of the vote that was just saved, not the one read before it")
        _ = try await proactive.apply(.wrong, to: Self.findingID, linkedVote: .revision(fresh))
        posts = await server.postCount(containing: "/proactive/items/")
        XCTAssertEqual(posts, 2)
        let sent = await server.expectedRevisions(containing: "/proactive/items/")
        XCTAssertEqual(sent, [shown, fresh])
    }

    @MainActor
    func testTheSameFindingThumbAfterANotSavedWriteKeepsItsNullGuardSoALinkAppearingMeanwhileStillRefuses() async throws {
        let server = OutreachServerDouble(rowsJSON: "[]")
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        let owner = try makeClient(server)
        let proactive = JarvisProactiveClient(client: owner)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        var prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.absent))
        await server.setFeedbackWriteFailure(true)
        do {
            _ = try await proactive.apply(.useful, to: Self.findingID, linkedVote: .absent)
            XCTFail("nothing was written")
        } catch JarvisInsightsError.feedbackNotSaved {
            model.failFindingThumb(itemID: Self.findingID)
        }
        await server.setFeedbackWriteFailure(false)
        await server.addRow([
            "id": "m9", "title": "Linked", "tier": "push", "createdAt": "2026-12-12T08:00:00Z",
            "itemId": Self.findingID, "delivery": [Any](), "rating": "down", "ratingNote": "mine elsewhere",
        ])
        prepared = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.absent), "the same decision, not a fresh lookup that adopts the new vote")
        do {
            _ = try await proactive.apply(.useful, to: Self.findingID, linkedVote: .absent)
            XCTFail("the new link must refuse the write")
        } catch JarvisInsightsError.outreachRatingChanged {}
        let row = await server.outreachRow("m9")
        XCTAssertEqual(row?["rating"] as? String, "down")
    }

    @MainActor
    func testAFindingThumbPreparationThatLosesItsAccountIsCancelledAndSendsNothing() async throws {
        // A message shown with a different revision needs the list to be compared; losing the account there cancels.
        let guarded = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await guarded.setEmitsRevisions(true)
        await guarded.seedFinding(Self.findingID, feedback: nil)
        let guardedOwner = try makeClient(guarded)
        let guardedProactive = JarvisProactiveClient(client: guardedOwner)
        let guardedModel = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: guardedOwner))
        await guardedModel.loadOutreach()
        await guarded.rateElsewhere("m1", rating: "up", note: "elsewhere")
        await guarded.holdNextList()
        let comparing = Task { @MainActor in
            await guardedModel.beginFindingThumb(itemID: Self.findingID, up: true, using: guardedProactive)
        }
        while await !guarded.listIsHeld { await Task.yield() }
        guardedModel.resetSession()
        await guarded.releaseList()
        let comparedResult = await comparing.value
        XCTAssertEqual(comparedResult, .cancelled)
        let guardedPosts = await guarded.postCount(containing: "/proactive/")
        XCTAssertEqual(guardedPosts, 0)
    }

    @MainActor
    func testSavingANoteReadsTheServersNoteFirstSoAStaleListNeverDecidesAndAnUnreadMessageSendsNothing() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let started = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        model.setOutreachNote("mine", for: started)

        // Windows edits the note; the phone's list is not reloaded, yet the save still sees it and shows it.
        await server.rateElsewhere("m1", rating: "up", note: "edited on Windows")
        let blocked = await model.rateOutreachWithDraft(started, up: true)
        XCTAssertEqual(blocked, .noteChanged)
        var sent = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(sent, 0)
        XCTAssertEqual(model.outreach.value?.first { $0.id == "m1" }?.ratingNote, "edited on Windows")
        XCTAssertEqual(model.outreachNote(for: started), "mine")

        // Seen now, a tap with no draft sends the server's note back, not the older one the phone first showed.
        model.discardOutreachNote(for: "m1")
        let refreshed = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        let same = await model.rateOutreachWithDraft(refreshed, up: true)
        XCTAssertEqual(same, .saved)
        let row = await server.outreachRow("m1")
        XCTAssertEqual(row?["ratingNote"] as? String, "edited on Windows")

        // A read that fails or a message that is gone sends nothing and keeps the draft.
        model.setOutreachNote("later", for: started)
        await server.setFailList(true)
        let failed = await model.rateOutreachWithDraft(started, up: true)
        guard case .failed = failed else { return XCTFail("expected a failed read, got \(failed)") }
        await server.setFailList(false)
        await server.removeOutreach("m1")
        let gone = await model.rateOutreachWithDraft(started, up: true)
        XCTAssertEqual(gone, .missing)
        sent = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(sent, 1, "only the tap with a known state")
        XCTAssertEqual(model.outreachNote(for: started), "later")
    }

    @MainActor
    func testAnAccountChangeWhileTheServersNoteIsBeingReadSendsNothing() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let started = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        model.setOutreachNote("mine", for: started)
        await server.holdNextList()
        let saving = Task { @MainActor in await model.rateOutreachWithDraft(started, up: true, replacingChangedNote: true) }
        await waitUntil { await server.listIsHeld }
        model.resetSession()
        await server.releaseList()
        let outcome = await saving.value
        XCTAssertEqual(outcome, .unavailable)
        let sent = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(sent, 0)
        XCTAssertFalse(model.hasOutreachDraft("m1"))
    }

    @MainActor
    func testAPlainTapFromAStaleUnratedListNeverClearsANoteAnotherDeviceWrote() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let stale = try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" })
        XCTAssertNil(stale.rating)
        await server.rateElsewhere("m2", rating: "up", note: "kept from Windows")

        // A tap on the vote the phone showed never lands on the newer one, even the same rating: it is shown first.
        var result = await model.rateOutreachWithDraft(stale, up: true)
        XCTAssertEqual(result, .noteChanged)
        XCTAssertEqual(model.outreach.value?.first { $0.id == "m2" }?.ratingNote, "kept from Windows")
        // Seen now, the same rating again sends the server's note back unchanged.
        result = await model.rateOutreachWithDraft(try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" }), up: true)
        XCTAssertEqual(result, .saved)
        var row = await server.outreachRow("m2")
        XCTAssertEqual(row?.rating, "up")
        XCTAssertEqual(row?.ratingNote, "kept from Windows")

        // The opposite rating would drop a note the phone never showed: nothing is sent and the list shows the newer state.
        await server.rateElsewhere("m2", rating: "up", note: "second note")
        let posts = await server.postCount(containing: "/proactive/outreach/")
        result = await model.rateOutreachWithDraft(try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" }), up: false)
        XCTAssertEqual(result, .noteChanged)
        let after = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(after, posts)
        row = await server.outreachRow("m2")
        XCTAssertEqual(row?.rating, "up")
        XCTAssertEqual(row?.ratingNote, "second note")
        XCTAssertEqual(model.outreach.value?.first { $0.id == "m2" }?.ratingNote, "second note")

        // Now the owner has seen it: the next tap is a decision and is sent.
        result = await model.rateOutreachWithDraft(try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" }), up: false)
        XCTAssertEqual(result, .saved)
        row = await server.outreachRow("m2")
        XCTAssertEqual(row?.rating, "down")
    }

    @MainActor
    func testAPlainTapOverANoteChangedElsewhereWhileRatedSendsNothing() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let rated = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        let sentBefore = await server.postCount(containing: "/proactive/outreach/")
        await server.rateElsewhere("m1", rating: rated.rating ?? "up", note: "rewritten on Windows")

        let result = await model.rateOutreachWithDraft(rated, up: rated.rating != "up")
        XCTAssertEqual(result, .noteChanged)
        let sent = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(sent, sentBefore)
        XCTAssertEqual(model.outreach.value?.first { $0.id == "m1" }?.ratingNote, "rewritten on Windows")
    }

    // MARK: Revision contract (a vote is only ever sent under a revision the server gave)

    @MainActor
    func testATapAppliesToTheVoteThatWasShownSoANewerVoteWithNoNoteIsNeverOverwritten() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        await server.setEmitsRevisions(true)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let shown = try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" })
        let displayed = shown.revision
        XCTAssertNotNil(displayed)
        model.setOutreachNote("typed here", for: shown)
        // Windows votes down with no note: the revision now read differs from the one the phone displayed.
        await server.rateElsewhere("m2", rating: "down", note: nil)

        var result = await model.rateOutreachWithDraft(shown, up: true)
        XCTAssertEqual(result, .noteChanged)
        var posts = await server.expectedRevisions(containing: "/proactive/outreach/")
        XCTAssertEqual(posts, [], "nothing was sent")
        XCTAssertTrue(model.hasOutreachDraft("m2"), "the draft is kept")
        let refreshed = try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" })
        XCTAssertEqual(refreshed.rating, "down", "the list shows the newer vote")
        XCTAssertNotEqual(refreshed.revision, displayed)

        // Seen now: the next tap is a deliberate choice, authorized by the revision the list displays.
        result = await model.rateOutreachWithDraft(refreshed, up: true)
        XCTAssertEqual(result, .saved)
        posts = await server.expectedRevisions(containing: "/proactive/outreach/")
        XCTAssertEqual(posts, [refreshed.revision])
        let row = await server.outreachRow("m2")
        XCTAssertEqual(row?.rating, "up")
        XCTAssertEqual(row?.ratingNote, "typed here")
    }

    @MainActor
    func testAMessageWithNoRevisionIsNeverTakenForAnOlderServerSoNothingIsSentAndTheDraftStays() async throws {
        // No revision anywhere (an older server), and one stripped from an otherwise revisioned list: neither proves the
        // server accepts an unguarded write, so neither vote path sends anything.
        let older = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        await older.setEmitsRevisions(false)
        let olderModel = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(older)))
        await olderModel.loadOutreach()
        let olderRow = try XCTUnwrap(olderModel.outreach.value?.first { $0.id == "m2" })
        olderModel.setOutreachNote("typed", for: olderRow)
        let tapped = await olderModel.rateOutreachWithDraft(olderRow, up: true)
        XCTAssertEqual(tapped, .unverified)
        let direct = await olderModel.rateOutreach(olderRow, up: true, note: "typed")
        XCTAssertEqual(direct, .unverified)
        let olderPosts = await older.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(olderPosts, 0, "zero blind writes")
        XCTAssertTrue(olderModel.hasOutreachDraft("m2"))
        XCTAssertNil(olderModel.ratingFailure, "the row shows Not sent, not a failure to retry")

        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        await server.stripRevision("m2")
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let others = try XCTUnwrap(model.outreach.value?.filter { $0.id != "m2" })
        XCTAssertFalse(others.isEmpty)
        XCTAssertTrue(others.allSatisfy { $0.revision != nil }, "the list is not without revisions, one row is")
        let stripped = try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" })
        XCTAssertNil(stripped.revision)
        model.setOutreachNote("typed", for: stripped)
        let strippedTap = await model.rateOutreachWithDraft(stripped, up: true)
        XCTAssertEqual(strippedTap, .unverified)
        let strippedPosts = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(strippedPosts, 0, "revisions elsewhere in the list prove nothing about this message")
        XCTAssertTrue(model.hasOutreachDraft("m2"))

        // The server gives the revision again: the same tap now carries it, sent exactly once.
        await server.stripRevision("m2", false)
        let again = await model.rateOutreachWithDraft(stripped, up: true)
        XCTAssertEqual(again, .saved)
        let sent = await server.expectedRevisions(containing: "/proactive/outreach/")
        XCTAssertEqual(sent.count, 1)
        XCTAssertEqual(sent.first?.count, 64)
        XCTAssertFalse(model.hasOutreachDraft("m2"), "the saved draft is done")
    }

    @MainActor
    func testARowShownWithoutARevisionIsOnlyAuthorizedByTheRevisionOfTheSameVoteRead() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        await server.stripRevision("m2")
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let shown = try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" })
        XCTAssertNil(shown.revision)
        model.setOutreachNote("typed", for: shown)
        // Another device voted, and the server now gives revisions: the vote read differs from the one shown.
        await server.rateElsewhere("m2", rating: "down", note: "elsewhere")
        await server.stripRevision("m2", false)
        let result = await model.rateOutreachWithDraft(shown, up: true)
        XCTAssertEqual(result, .noteChanged)
        let posts = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(posts, 0)
        XCTAssertTrue(model.hasOutreachDraft("m2"))
    }
    @MainActor
    func testAVoteMadeElsewhereBeforeTheWriteGets409KeepsTheDraftReadsBothAndAnExplicitReplaceIsSentWithTheNewRevision() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        let owner = try makeClient(server)
        let model = JarvisOwnerControlsModel(
            client: JarvisOwnerControlsClient(client: owner), proactive: JarvisProactiveClient(client: owner)
        )
        await model.loadOutreach()
        let shown = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        model.setOutreachNote("mine", for: shown)
        let read = await server.revision(of: "m1")
        let version = model.linkedItemRatingVersion
        // Windows rates the message right after the phone read it and before the phone writes.
        await server.rateAfterNextList("m1", rating: "down", note: "from Windows")

        let outcome = await model.rateOutreachWithDraft(shown, up: true)
        XCTAssertEqual(outcome, .noteChanged)
        var sent = await server.expectedRevisions(containing: "/proactive/outreach/")
        XCTAssertEqual(sent, [read], "the write carried the revision read, not the changed one")
        var row = await server.outreachRow("m1")
        XCTAssertEqual(row?.rating, "down")
        XCTAssertEqual(row?.ratingNote, "from Windows")
        XCTAssertTrue(model.hasOutreachDraft("m1"), "the draft is kept")
        XCTAssertNil(model.ratingFailure)
        XCTAssertFalse(model.hasUnconfirmedRating(shown))
        XCTAssertGreaterThan(model.linkedItemRatingVersion, version, "the findings list reads again")
        let latest = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        XCTAssertEqual(latest.ratingNote, "from Windows", "the list shows the newer vote")

        // The owner chooses to replace it: that write is checked against the revision just read.
        let replaced = await model.rateOutreachWithDraft(latest, up: true, replacingChangedNote: true)
        XCTAssertEqual(replaced, .saved)
        sent = await server.expectedRevisions(containing: "/proactive/outreach/")
        let current = await server.revision(of: "m1")
        XCTAssertEqual(sent.count, 2)
        XCTAssertEqual(sent.last, latest.revision)
        XCTAssertNotEqual(sent.last, read)
        XCTAssertNotNil(current)
        row = await server.outreachRow("m1")
        XCTAssertEqual(row?.ratingNote, "mine")
        XCTAssertFalse(model.hasOutreachDraft("m1"))
    }

    @MainActor
    func testFeedbackWriteUnavailableIsNotASaveAndKeepsTheDraftWhileTheLegacyCodeStaysPartial() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        await server.setFeedbackWriteFailure(true)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let shown = unrated("m2")
        model.setOutreachNote("my note", for: shown)
        let outcome = await model.rateOutreachWithDraft(shown, up: true)
        guard case .failed = outcome else { return XCTFail("expected a failure, got \(outcome)") }
        XCTAssertEqual(model.ratingFailure, "m2", "the row says it was not sent")
        XCTAssertTrue(model.hasOutreachDraft("m2"))
        XCTAssertFalse(model.hasUnconfirmedRating(shown), "no partial save to retry")
        let row = await server.outreachRow("m2")
        XCTAssertNil(row?.rating)

        let legacy = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await legacy.seedFinding(Self.findingID, feedback: nil)
        await legacy.setLinkedFailure(true)
        let owner = try makeClient(legacy)
        let partial = JarvisOwnerControlsModel(
            client: JarvisOwnerControlsClient(client: owner), proactive: JarvisProactiveClient(client: owner)
        )
        await partial.loadOutreach()
        let linked = try XCTUnwrap(partial.outreach.value?.first { $0.id == "m1" })
        let result = await partial.rateOutreachWithDraft(linked, up: true)
        XCTAssertEqual(result, .partiallySaved)
        XCTAssertTrue(partial.hasUnconfirmedRating(try XCTUnwrap(partial.outreach.value?.first { $0.id == "m1" })))
    }

    @MainActor
    func testAFindingThumbCarriesTheMessagesRevisionAndAVoteElsewhereGets409WithNothingSaved() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        let owner = try makeClient(server)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        let proactive = JarvisProactiveClient(client: owner)
        await model.loadOutreach()
        _ = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        let expected = model.expectedRevision(forFindingThumb: Self.findingID)
        let read = await server.revision(of: "m1")
        XCTAssertEqual(expected, read)
        await server.rateElsewhere("m1", rating: "down", note: "from Windows")

        do {
            _ = try await proactive.apply(.useful, to: Self.findingID, expectedRevision: expected)
            XCTFail("a changed vote is a 409")
        } catch JarvisInsightsError.outreachRatingChanged(let current) {
            XCTAssertEqual(current?.ratingNote, "from Windows")
            XCTAssertNotNil(current?.revision)
        }
        let held = await server.findingRatings[Self.findingID] ?? nil
        XCTAssertNil(held, "nothing was saved on the finding")
        await model.findingThumbRefused(itemID: Self.findingID)
        XCTAssertNil(model.expectedRevision(forFindingThumb: Self.findingID))
        XCTAssertFalse(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true))
        XCTAssertEqual(model.outreach.value?.first { $0.id == "m1" }?.ratingNote, "from Windows")
    }

    @MainActor
    func testAFindingThumbRetryCarriesTheSameIntentWithTheRevisionJustReadAndA409StopsIt() async throws {
        let (server, model, proactive) = try await pendingFindingThumb(revisions: true)
        await server.setFindingMirrorFailure(false)
        let revision = await server.revision(of: "m1")
        let result = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        guard case .saved = result else { return XCTFail("expected a saved retry, got \(result)") }
        let sent = await server.expectedRevisions(containing: "/proactive/items/")
        XCTAssertEqual(sent, [revision, revision], "the retry is the same thumb with the revision it just read")

        let (stopped, stoppedModel, stoppedProactive) = try await pendingFindingThumb(revisions: true)
        await stopped.setFindingMirrorFailure(false)
        // Windows rates the message right after the retry read it and before the retry writes.
        await stopped.rateAfterNextList("m1", rating: "down", note: "from Windows")
        let refused = await stoppedModel.retryFindingThumb(itemID: Self.findingID, using: stoppedProactive)
        XCTAssertEqual(refused, .superseded)
        let row = await stopped.outreachRow("m1")
        XCTAssertEqual(row?.rating, "down")
        XCTAssertEqual(row?.ratingNote, "from Windows")
        XCTAssertFalse(stoppedModel.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true))
        XCTAssertEqual(stoppedModel.outreach.value?.first { $0.id == "m1" }?.ratingNote, "from Windows")
    }

    @MainActor
    func testARetryThatBeganUnderARevisionIsNeverSentWithoutOneWhenTheServerLosesIt() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        await server.setLinkedFailure(true)
        let owner = try makeClient(server)
        let model = JarvisOwnerControlsModel(
            client: JarvisOwnerControlsClient(client: owner), proactive: JarvisProactiveClient(client: owner)
        )
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        model.setOutreachNote("typed", for: record)
        let first = await model.rateOutreachWithDraft(record, up: true)
        XCTAssertEqual(first, .partiallySaved)
        let shown = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        XCTAssertTrue(model.hasUnconfirmedRating(shown))

        // The server now answers without revisions (an older build, or the field is lost): the retry must not go out bare.
        await server.setLinkedFailure(false)
        await server.setEmitsRevisions(false)
        let posts = await server.postCount(containing: "/proactive/outreach/")
        let retry = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(retry, .noteChanged)
        let after = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(after, posts, "nothing is written without the revision it began with")
        XCTAssertFalse(model.hasUnconfirmedRating(shown))
        XCTAssertEqual(model.outreachNote(for: shown), "typed", "the draft stays")

    }

    @MainActor
    func testAFindingThumbRetryThatBeganUnderARevisionSendsNothingWhenTheRevisionIsLost() async throws {
        let (server, model, proactive) = try await pendingFindingThumb(revisions: true)
        await server.setFindingMirrorFailure(false)
        await server.setEmitsRevisions(false)
        let posts = await server.postCount(containing: "/proactive/items/")
        let result = await model.retryFindingThumb(itemID: Self.findingID, using: proactive)
        XCTAssertEqual(result, .superseded)
        let after = await server.postCount(containing: "/proactive/items/")
        XCTAssertEqual(after, posts, "no unconditional write")
        XCTAssertFalse(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true))
    }

    @MainActor
    func testTheSameFindingThumbAfterARolledBackSaveKeepsItsRevisionSoANewerVoteIsNeverWrittenOver() async throws {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.setEmitsRevisions(true)
        await server.seedFinding(Self.findingID, feedback: nil)
        let owner = try makeClient(server)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: owner))
        let proactive = JarvisProactiveClient(client: owner)
        await model.loadOutreach()
        _ = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        let original = model.expectedRevision(forFindingThumb: Self.findingID)
        XCTAssertNotNil(original)
        await server.setFeedbackWriteFailure(true)
        do {
            _ = try await proactive.apply(.useful, to: Self.findingID, expectedRevision: original)
            XCTFail("a rolled back write is not a save")
        } catch JarvisInsightsError.feedbackNotSaved {
            model.failFindingThumb(itemID: Self.findingID)
        }
        XCTAssertFalse(model.hasUnconfirmedFindingThumb(itemID: Self.findingID, up: true), "nothing was saved to retry")

        // Windows votes the other way before the same tap is repeated.
        await server.setFeedbackWriteFailure(false)
        await server.rateElsewhere("m1", rating: "down", note: "from Windows")
        _ = await model.beginFindingThumb(itemID: Self.findingID, up: true, using: proactive)
        XCTAssertEqual(model.expectedRevision(forFindingThumb: Self.findingID), original, "the same decision, not a fresh baseline")
        do {
            _ = try await proactive.apply(
                .useful, to: Self.findingID, expectedRevision: model.expectedRevision(forFindingThumb: Self.findingID)
            )
            XCTFail("the newer vote must be refused")
        } catch JarvisInsightsError.outreachRatingChanged {}
        let held = await server.findingRatings[Self.findingID] ?? nil
        XCTAssertNotEqual(held, "useful")
        let row = await server.outreachRow("m1")
        XCTAssertEqual(row?.ratingNote, "from Windows")
    }

    @MainActor
    func testAFailedFreshReadOnAnInitialSendSaysNotSentKeepsTheDraftAndHonoursAnAccountChange() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" })
        model.setOutreachNote("typed", for: record)

        // An earlier failed save left its mark; a failed read is not that failure and must not look like it.
        await server.setFailRatings(true)
        _ = await model.rateOutreach(record, up: true, note: "typed")
        XCTAssertEqual(model.ratingFailure, "m2")
        await server.setFailRatings(false)

        await server.setFailList(true)
        let posts = await server.postCount(containing: "/proactive/outreach/")
        let outcome = await model.rateOutreachWithDraft(record, up: true)
        guard case .failed = outcome else { return XCTFail("a read that fails sends nothing: \(outcome)") }
        XCTAssertNil(model.ratingFailure, "the row says Not sent, not that a save could not be confirmed")
        XCTAssertEqual(model.outreachNote(for: record), "typed")
        let after = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(after, posts)

        // A read that finishes after the account changed neither marks a failure nor touches the new account's draft.
        await server.setFailList(false)
        await server.holdNextList()
        let late = Task { @MainActor in await model.rateOutreachWithDraft(record, up: true) }
        await waitUntil { await server.listIsHeld }
        model.resetSession()
        await server.setFailList(true)
        await server.releaseList()
        let lateOutcome = await late.value
        XCTAssertEqual(lateOutcome, .unavailable)
        XCTAssertNil(model.ratingFailure)
    }

    @MainActor
    func testAFailedFindingReadBeforeSavingOverAnUnconfirmedThumbSaysNotSentAndKeepsTheDraft() async throws {
        let (server, model) = try await unconfirmedOutreachThumb()
        let record = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        model.setOutreachNote("a better note", for: record)
        await server.setLinkedFailure(false)
        await server.setFailFindingReads(true)
        let posts = await server.postCount(containing: "/proactive/outreach/")
        let outcome = await model.rateOutreachWithDraft(record, up: true)
        guard case .failed = outcome else { return XCTFail("a finding that cannot be read sends nothing: \(outcome)") }
        XCTAssertNil(model.ratingFailure)
        XCTAssertEqual(model.outreachNote(for: record), "a better note")
        XCTAssertNotNil(model.unconfirmedRatings["m1"], "the retry stays on offer")
        let after = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(after, posts)
    }

    // MARK: Outreach thumb retry: never written over a newer finding thumb from another device

    /// A thumb on message m1 whose mirror onto its finding failed (503), with the finding holding `findingBefore`.
    @MainActor
    private func unconfirmedOutreachThumb(
        findingBefore: String? = nil, up: Bool = true, note: String? = "mine", retries: Int = 0,
        votedBeforeTheFailure: String? = nil
    ) async throws -> (OutreachServerDouble, JarvisOwnerControlsModel) {
        let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await server.seedFinding(Self.findingID, feedback: findingBefore)
        let owner = try makeClient(server, retries: retries)
        let model = JarvisOwnerControlsModel(
            client: JarvisOwnerControlsClient(client: owner), proactive: JarvisProactiveClient(client: owner)
        )
        await model.loadOutreach()
        await server.setLinkedFailure(true)
        await server.setVoteAfterFindingRead(votedBeforeTheFailure)
        let first = await model.rateOutreach(try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }), up: up, note: note)
        XCTAssertEqual(first, .partiallySaved)
        XCTAssertEqual(model.unconfirmedRatings["m1"]?.findingBase, .held(findingBefore), "the finding as read before the write")
        return (server, model)
    }

    @MainActor
    func testAnOutreachRetryNeverOverwritesAFindingThumbGivenOnAnotherDeviceBetweenTheReadAndTheFailedWrite() async throws {
        // Windows thumbs the finding down after the phone read it and before the phone's write failed to mirror: a read
        // after the failure would take that thumb as the starting point and the retry would write over it.
        let (server, model) = try await unconfirmedOutreachThumb(votedBeforeTheFailure: "wrong")
        await server.setLinkedFailure(false)
        let result = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(result, .superseded)
        let sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)
        let finding = await server.findingRatings[Self.findingID]
        XCTAssertEqual(finding, "wrong")
        XCTAssertNil(model.unconfirmedRatings["m1"])
    }

    @MainActor
    func testAnOutreachRetryNeverOverwritesAFindingThumbGivenOnAnotherDeviceAfterTheFirstFailure() async throws {
        let (server, model) = try await unconfirmedOutreachThumb()
        model.setOutreachNote("my later words", for: try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }))
        // Windows thumbs the finding down; its own write onto the message failed, so the message still says up.
        await server.seedFinding(Self.findingID, feedback: "wrong")
        await server.setLinkedFailure(false)

        let result = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(result, .superseded)
        let sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1, "only the first thumb was ever sent")
        let finding = await server.findingRatings[Self.findingID]
        XCTAssertEqual(finding, "wrong", "the newer finding thumb stands")
        XCTAssertNil(model.unconfirmedRatings["m1"], "the retry is gone, not offered again")
        XCTAssertEqual(model.outreachDrafts["m1"]?.text, "my later words", "a note typed since is kept")
        let again = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(again, .unchanged)
    }

    @MainActor
    func testALegitimateOutreachRetryReadsTheFindingThenSendsOnceAndSyncsBoth() async throws {
        let (server, model) = try await unconfirmedOutreachThumb(findingBefore: "wrong")
        model.setOutreachNote("mine", for: try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }))
        await server.setLinkedFailure(false)
        let version = model.linkedItemRatingVersion

        let result = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(result, .saved, "a finding still holding what it held is written, as before")
        let sent = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(sent, 2, "one retry, no more")
        let finding = await server.findingRatings[Self.findingID]
        XCTAssertEqual(finding, "useful")
        XCTAssertNil(model.unconfirmedRatings["m1"])
        XCTAssertNil(model.outreachDrafts["m1"], "a draft that says what was saved is done")
        XCTAssertGreaterThan(model.linkedItemRatingVersion, version)
    }

    @MainActor
    func testASecondFailedMirrorKeepsTheCheckedFindingAsTheBaseSoALaterChangeStillWins() async throws {
        let (server, model) = try await unconfirmedOutreachThumb()
        let second = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(second, .partiallySaved, "the mirror failed again: still waiting")
        XCTAssertEqual(model.unconfirmedRatings["m1"]?.findingBase, .held(nil))

        await server.seedFinding(Self.findingID, feedback: "wrong")
        await server.setLinkedFailure(false)
        let third = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(third, .superseded)
        let sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 2)
        let finding = await server.findingRatings[Self.findingID]
        XCTAssertEqual(finding, "wrong")
    }

    @MainActor
    func testAnOutreachRetryWithAFindingThatCannotBeReadOrIsSyncedOrGoneSendsNothing() async throws {
        // Not readable: nothing is sent and the retry stays on offer.
        var (server, model) = try await unconfirmedOutreachThumb()
        await server.setFailFindingReads(true)
        var result = await model.retryUnconfirmedRating(id: "m1")
        guard case .failed = result else { return XCTFail("expected a failed read, got \(result)") }
        XCTAssertNotNil(model.unconfirmedRatings["m1"])
        var sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)
        await server.setFailFindingReads(false)
        await server.setLinkedFailure(false)
        result = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(result, .saved, "once it can be read the retry goes through")

        // Already carries the thumb: nothing to send, and the typed note stays when it says more.
        (server, model) = try await unconfirmedOutreachThumb()
        model.setOutreachNote("more words", for: try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }))
        await server.seedFinding(Self.findingID, feedback: "useful")
        result = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(result, .alreadySynced)
        sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)
        XCTAssertEqual(model.outreachDrafts["m1"]?.text, "more words")
        XCTAssertNil(model.unconfirmedRatings["m1"])

        // Gone.
        (server, model) = try await unconfirmedOutreachThumb()
        await server.removeFinding(Self.findingID)
        result = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(result, .missing)
        sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)
        XCTAssertNil(model.unconfirmedRatings["m1"])
    }

    @MainActor
    func testWhenTheFindingCouldNotBeReadAtFailureTimeOnlyAFindingWithNoThumbIsWritten() async throws {
        for (held, writes) in [(nil, true), ("wrong", false)] as [(String?, Bool)] {
            let server = OutreachServerDouble(rowsJSON: linkedRowsJSON)
            await server.seedFinding(Self.findingID, feedback: nil)
            let owner = try makeClient(server)
            let model = JarvisOwnerControlsModel(
                client: JarvisOwnerControlsClient(client: owner), proactive: JarvisProactiveClient(client: owner)
            )
            await model.loadOutreach()
            await server.setFailFindingReads(true)
            await server.setLinkedFailure(true)
            let first = await model.rateOutreach(try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }), up: true, note: nil)
            XCTAssertEqual(first, .partiallySaved)
            XCTAssertEqual(model.unconfirmedRatings["m1"]?.findingBase, .unread)
            await server.setFailFindingReads(false)
            await server.setLinkedFailure(false)
            await server.seedFinding(Self.findingID, feedback: held)
            let result = await model.retryUnconfirmedRating(id: "m1")
            XCTAssertEqual(result, writes ? .saved : .superseded)
            let sent = await server.postCount(containing: "/proactive/")
            XCTAssertEqual(sent, writes ? 2 : 1)
        }
    }

    @MainActor
    func testSavingANoteOverAThumbWhoseMirrorFailedIsJudgedLikeItsRetryAndAnOrdinaryThumbReadsTheFindingOnlyBeforeTheWrite() async throws {
        // A note saved for the thumb the message already has writes the finding again, so a newer finding thumb stops it.
        var (server, model) = try await unconfirmedOutreachThumb()
        model.setOutreachNote("a better note", for: try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }))
        await server.seedFinding(Self.findingID, feedback: "wrong")
        await server.setLinkedFailure(false)
        var result = await model.rateOutreachWithDraft(try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }), up: true)
        XCTAssertEqual(result, .superseded)
        var sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)
        XCTAssertEqual(model.outreachDrafts["m1"]?.text, "a better note", "the typed note is not lost")

        // A finding that already has the thumb has nothing to protect, so the note is saved.
        (server, model) = try await unconfirmedOutreachThumb()
        model.setOutreachNote("a better note", for: try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }))
        await server.seedFinding(Self.findingID, feedback: "useful")
        await server.setLinkedFailure(false)
        result = await model.rateOutreachWithDraft(try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }), up: true)
        XCTAssertEqual(result, .saved)
        let savedNote = await server.outreachRow("m1")?.ratingNote
        XCTAssertEqual(savedNote, "a better note")

        // One tap, one read of the finding taken before the write so a later failure has a trustworthy baseline.
        let fresh = OutreachServerDouble(rowsJSON: linkedRowsJSON)
        await fresh.seedFinding(Self.findingID, feedback: nil)
        let owner = try makeClient(fresh)
        let plain = JarvisOwnerControlsModel(
            client: JarvisOwnerControlsClient(client: owner), proactive: JarvisProactiveClient(client: owner)
        )
        await plain.loadOutreach()
        result = await plain.rateOutreachWithDraft(try XCTUnwrap(plain.outreach.value?.first { $0.id == "m1" }), up: false)
        XCTAssertEqual(result, .saved)
        sent = await fresh.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)
        let reads = await fresh.requests.filter { $0.url.path.contains("/proactive/items/") }.count
        XCTAssertEqual(reads, 1)
    }

    @MainActor
    func testAnOutreachRetryIsDroppedOnAnAccountChange() async throws {
        let (server, model) = try await unconfirmedOutreachThumb()
        model.resetSession()
        XCTAssertTrue(model.unconfirmedRatings.isEmpty)
        let result = await model.retryUnconfirmedRating(id: "m1")
        XCTAssertEqual(result, .unchanged)
        let sent = await server.postCount(containing: "/proactive/")
        XCTAssertEqual(sent, 1)
    }

    @MainActor
    func testASecondRatingForTheSameMessageWaitsAndAnAccountChangeDropsTheOldResult() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()

        await server.holdNextRate()
        let row = try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" })
        let first = Task { @MainActor in await model.rateOutreach(row, up: true, note: nil) }
        await waitUntil { await server.rateIsHeld }
        XCTAssertEqual(model.ratingInFlight, ["m2"])
        let second = await model.rateOutreach(row, up: false, note: nil)
        XCTAssertEqual(second, .conflict)
        await server.releaseRate()
        let firstOutcome = await first.value
        XCTAssertEqual(firstOutcome, .saved)
        XCTAssertTrue(model.ratingInFlight.isEmpty)
        let posts = await server.requests.filter { $0.method.rawValue.uppercased() == "POST" }.count
        XCTAssertEqual(posts, 1)

        // A new account must not see this rating laid over its own list.
        model.resetSession()
        await server.clearRating("m2")
        await model.loadOutreach()
        XCTAssertNil(model.outreach.value?.first { $0.id == "m2" }?.rating)
        XCTAssertEqual(model.linkedItemRatingVersion, 0)

        // A save that finishes after the account changed is dropped.
        await server.holdNextRate()
        let lateRow = try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" })
        let late = Task { @MainActor in await model.rateOutreach(lateRow, up: true, note: nil) }
        await waitUntil { await server.rateIsHeld }
        model.resetSession()
        await server.releaseRate()
        let lateOutcome = await late.value
        XCTAssertEqual(lateOutcome, .unavailable)
        XCTAssertNil(model.outreach.value)
        XCTAssertTrue(model.ratingInFlight.isEmpty)
    }

    @MainActor
    func testANoteTheServerWouldRefuseIsStoppedBeforeAnyRequest() async throws {
        XCTAssertNil(JarvisOutreachRecord.noteProblem(String(repeating: "😀", count: 400)))
        XCTAssertEqual(JarvisOutreachRecord.noteProblem(String(repeating: "a", count: 401)), .tooLong)
        XCTAssertEqual(JarvisOutreachRecord.noteProblem("a\u{200B}b"), .hiddenCharacter)
        XCTAssertEqual(JarvisOutreachRecord.noteProblem("a\u{0007}"), .hiddenCharacter)

        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        let outcome = await model.rateOutreach(unrated("m2", revision: String(repeating: "a", count: 64)), up: true, note: "a\u{200B}b")
        XCTAssertEqual(outcome, .invalid)
        let requests = await server.requests
        XCTAssertTrue(requests.isEmpty)
    }

    func testOutreachGroupsByDayNewestFirstWithUndatedLastAndNoCap() {
        let now = JarvisInsightsDates.parse("2026-12-13T12:00:00Z")!
        func record(_ id: String, _ at: String) -> JarvisOutreachRecord { JarvisOutreachRecord(id: id, title: id, createdAt: at) }
        var records = (0..<7).map { record("today\($0)", "2026-12-13T0\($0):00:00Z") }
        records += [record("old", "2026-12-01T09:00:00Z"), record("yesterday", "2026-12-12T09:00:00Z"), record("bad", "not a time")]
        let groups = JarvisOutreachFilter.dayGroups(records, now: now, language: .en, calendar: JarvisInsightsDates.calendar)
        XCTAssertEqual(groups.map(\.id), ["2026-12-13", "2026-12-12", "2026-12-01", "undated"])
        XCTAssertEqual(groups[0].records.map(\.id), (0..<7).reversed().map { "today\($0)" }, "newest first, none hidden")
        XCTAssertEqual(groups[3].title, "Undated")
        XCTAssertEqual(groups[3].records.map(\.id), ["bad"])
    }

    func testDayGroupsFollowThePhonesDayNotCopenhagens() throws {
        var phone = Calendar(identifier: .gregorian)
        phone.timeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let now = JarvisInsightsDates.parse("2026-12-13T12:00:00Z")!
        // 02:00 UTC is 03:00 in Copenhagen (the 13th) but 21:00 on the 12th on this phone.
        let record = JarvisOutreachRecord(id: "late", title: "late", createdAt: "2026-12-13T02:00:00Z")
        let item = JarvisProactiveItem(
            id: "late", kind: "finding", title: "late", body: "b", category: .todo, urgency: .fyi, evidence: [],
            state: .new, createdAt: "2026-12-13T02:00:00Z"
        )
        XCTAssertEqual(
            JarvisOutreachFilter.dayGroups([record], now: now, language: .en, calendar: phone).map(\.title), ["Yesterday"]
        )
        XCTAssertEqual(
            JarvisOutreachFilter.dayGroups([record], now: now, language: .en, calendar: JarvisInsightsDates.calendar).map(\.title),
            ["Today"]
        )
        XCTAssertEqual(
            JarvisProactiveLogic.dayGroups([item], now: now, language: .en, calendar: phone).map(\.id), ["2026-12-12"]
        )
        XCTAssertEqual(JarvisProactiveLogic.todayCount([item], now: now, calendar: phone), 0)
    }

    func testEventTimesFollowTheDeviceAcrossMidnightWhileScheduledOnesStayInCopenhagen() throws {
        var newYork = Calendar(identifier: .gregorian)
        newYork.timeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let copenhagen = JarvisInsightsDates.calendar
        // 23:30 UTC on the 13th is 18:30 in New York and already 00:30 on the 14th in Copenhagen.
        let created = "2026-12-13T23:30:00Z"
        let record = JarvisOutreachRecord(
            id: "m", title: "m", pushedAt: "2026-12-14T06:00:00Z", createdAt: created, ratedAt: "2026-12-14T07:30:00Z"
        )

        let nextDay = try XCTUnwrap(record.pushedMoment(language: .en, calendar: newYork))
        XCTAssertTrue(nextDay.contains("Dec") && (nextDay.contains("1:00") || nextDay.contains("01:00")), nextDay)
        let sameDay = try XCTUnwrap(record.pushedMoment(language: .en, calendar: copenhagen))
        XCTAssertTrue(sameDay.contains("7:00") || sameDay.contains("07:00"), sameDay)
        XCTAssertFalse(sameDay.contains("Dec"), "pushed on the day it was created in Copenhagen: a clock time only")
        XCTAssertEqual(record.rowMoment(language: .en, calendar: newYork), record.pushedMoment(language: .en, calendar: newYork))
        XCTAssertTrue(try XCTUnwrap(record.ratedMoment(language: .en, calendar: newYork)).contains("Dec"))
        XCTAssertFalse(try XCTUnwrap(record.ratedMoment(language: .en, calendar: copenhagen)).contains("Dec"))
        let now = try XCTUnwrap(JarvisInsightsDates.parse(created))
        XCTAssertEqual(JarvisOutreachFilter.dayGroups([record], now: now, language: .en, calendar: newYork).map(\.id), ["2026-12-13"])
        XCTAssertEqual(JarvisOutreachFilter.dayGroups([record], now: now, language: .en, calendar: copenhagen).map(\.id), ["2026-12-14"])

        let instant = try XCTUnwrap(JarvisInsightsDates.parse(created))
        let local = JarvisInsightsDates.format(instant, language: .en, dateStyle: .none, timeStyle: .short, in: newYork)
        XCTAssertTrue(local.contains("6:30") || local.contains("18:30"), local)
        let scheduled = JarvisInsightsDates.format(instant, language: .en, dateStyle: .none, timeStyle: .short)
        XCTAssertTrue(scheduled.contains("12:30") || scheduled.contains("00:30"), scheduled)
        XCTAssertEqual(
            JarvisInsightsDates.moment(instant, language: .en, calendar: newYork, now: instant),
            local, "the same day as the reference reads as a clock time"
        )
        XCTAssertNotEqual(
            JarvisInsightsDates.moment(instant, language: .en, calendar: newYork, now: instant.addingTimeInterval(86_400)), local
        )

        // The next check is an instant (`nextSlotAt`), shown on the phone's clock. The 07:00 Copenhagen slot of the 14th
        // is 01:00 on the 14th in New York, where "now" is still the evening of the 13th, so it carries its date there.
        let slot = try XCTUnwrap(JarvisInsightsDates.parse("2026-12-14T06:00:00Z"))
        let eveningInNewYork = try XCTUnwrap(JarvisInsightsDates.parse("2026-12-13T23:00:00Z"))
        var tokyo = Calendar(identifier: .gregorian)
        tokyo.timeZone = try XCTUnwrap(TimeZone(identifier: "Asia/Tokyo"))
        let newYorkText = JarvisProactiveLogic.nextCheckText(slot, language: .en, calendar: newYork, now: eveningInNewYork)
        XCTAssertTrue(newYorkText.contains("1:00") || newYorkText.contains("01:00"), newYorkText)
        XCTAssertTrue(newYorkText.contains("14"), "a different day on that phone is dated: \(newYorkText)")
        let copenhagenText = JarvisProactiveLogic.nextCheckText(slot, language: .en, calendar: copenhagen, now: eveningInNewYork)
        XCTAssertTrue(copenhagenText.contains("7:00") || copenhagenText.contains("07:00"), copenhagenText)
        XCTAssertFalse(copenhagenText.contains("14"), "the same day on that phone is a clock time: \(copenhagenText)")
        let tokyoText = JarvisProactiveLogic.nextCheckText(slot, language: .en, calendar: tokyo, now: slot)
        XCTAssertTrue(tokyoText.contains("3:00") || tokyoText.contains("15:00"), tokyoText)
    }

    func testOutreachRowShowsOnlyWhatAddsInformationAndSaysWhatHappenedToThePush() throws {
        let json = #"""
        {"id":"m9","title":"T","body":"Body with the reason inside","why":"reason inside","createdAt":"2026-12-13T07:00:00Z",
         "itemId":"i9","delivery":[{"channel":"push","status":"failed","reason":"expired token"},{"bad":1},
         {"channel":"email","status":"skipped"}]}
        """#
        let record = try JSONDecoder().decode(JarvisOutreachRecord.self, from: Data(json.utf8))
        XCTAssertNil(record.reasonToShow, "a reason the body already says is not repeated")
        XCTAssertEqual(
            record.deliverySummary(pushedTime: nil),
            .init(state: .failed, text: "Push failed: expired token · Email skipped")
        )
        XCTAssertEqual(unrated("x").deliverySummary(pushedTime: nil), .init(state: .none, text: "No delivery was recorded."))
        XCTAssertEqual(unrated("x").deliverySummary(pushedTime: "08:00"), .init(state: .sent, text: "Sent at 08:00"))
        let sent = JarvisOutreachRecord(
            id: "s", title: "T", createdAt: "2026-12-13T07:00:00Z", delivery: [.init(channel: "push", status: "sent")]
        )
        XCTAssertEqual(sent.deliverySummary(pushedTime: "08:00"), .init(state: .sent, text: "Push sent at 08:00"))
        let email = JarvisOutreachRecord(
            id: "e", title: "T", createdAt: "2026-12-13T07:00:00Z", delivery: [.init(channel: "email", status: "sent")]
        )
        XCTAssertEqual(
            email.deliverySummary(pushedTime: "08:00").text, "Email sent · Pushed at 08:00",
            "the time the server recorded is not lost when no push channel reports it"
        )
        XCTAssertEqual(JarvisOutreachRecord.label("price_drop.alert"), "Price drop alert")
    }

    @MainActor
    func testOneTapSavesWithoutCarryingTheOppositeNoteAndAKeptDraftSurvivesUntilConfirmed() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let rated = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        XCTAssertEqual(rated.rating, "up")
        XCTAssertEqual(rated.ratingNote, "from windows")

        // Switching without editing the note sends none: the old note belonged to the opposite rating.
        let switched = await model.rateOutreachWithDraft(rated, up: false)
        XCTAssertEqual(switched, .saved)
        var posts = await server.requests.filter { $0.method.rawValue.uppercased() == "POST" }
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(posts.last?.body)) as? [String: Any])
        XCTAssertEqual(object["rating"] as? String, "down")
        XCTAssertNil(object["note"])
        XCTAssertNil(model.outreach.value?.first { $0.id == "m1" }?.ratingNote)

        // A note the owner typed is sent and the draft goes once the server confirms it.
        model.setOutreachNote("  slow  ", for: unrated("m2"))
        XCTAssertTrue(model.hasOutreachDraft("m2"))
        XCTAssertEqual(model.outreachNote(for: unrated("m2")), "  slow  ")
        let rated2 = await model.rateOutreachWithDraft(unrated("m2"), up: true)
        XCTAssertEqual(rated2, .saved)
        posts = await server.requests.filter { $0.method.rawValue.uppercased() == "POST" }
        object = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(posts.last?.body)) as? [String: Any])
        XCTAssertEqual(object["note"] as? String, "slow")
        XCTAssertFalse(model.hasOutreachDraft("m2"))

        // A failed save keeps the draft.
        let afterSave = try XCTUnwrap(model.outreach.value?.first { $0.id == "m2" })
        model.setOutreachNote("later", for: afterSave)
        await server.setFailRatings(true)
        let failed = await model.rateOutreachWithDraft(afterSave, up: false)
        guard case .failed = failed else { return XCTFail("expected a failure, got \(failed)") }
        XCTAssertEqual(model.outreachNote(for: afterSave), "later")
    }

    @MainActor
    func testAPartialSaveShowsReviewedWithoutATimeKeepsTheRetryAndDropsTheMatchingDraft() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let original = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        model.setOutreachNote("too late", for: original)

        await server.setLinkedFailure(true)
        await server.setFailListAfter(1)
        let outcome = await model.rateOutreachWithDraft(original, up: false)
        XCTAssertEqual(outcome, .partiallySaved)
        let shown = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        XCTAssertTrue(model.hasUnconfirmedRating(shown), "the failed re-read must not hide the retry")
        XCTAssertEqual(shown.rating, "down")
        XCTAssertEqual(shown.ratingNote, "too late")
        XCTAssertNil(shown.ratedAt, "no time is made up while the server has not confirmed one")
        XCTAssertFalse(model.hasOutreachDraft("m1"), "the saved note is on the message now, so the draft is not kept twice")
        let posts = await server.requests.filter { $0.method.rawValue.uppercased() == "POST" }
        XCTAssertEqual(posts.count, 1, "nothing is replayed")

        await server.setFailListAfter(nil)
        await server.rateElsewhere("m1", rating: "up", note: "windows")
        await model.loadOutreach()
        let later = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        XCTAssertFalse(model.hasUnconfirmedRating(later), "a later read that differs says the saved state changed")
        XCTAssertEqual(later.rating, "up")
        XCTAssertTrue(model.unconfirmedRatings.isEmpty, "the pending marker does not come back")
    }

    @MainActor
    func testADraftTypedWhileASaveRunsSurvivesAndADraftEqualToTheServersNoteGoesOnRead() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        model.setOutreachNote("first", for: unrated("m2"))
        await server.holdNextRate()
        let saving = Task { @MainActor in await model.rateOutreachWithDraft(self.unrated("m2"), up: true) }
        await waitUntil { await server.rateIsHeld }
        model.setOutreachNote("first, and more", for: unrated("m2"))
        await server.releaseRate()
        let outcome = await saving.value
        XCTAssertEqual(outcome, .saved)
        XCTAssertEqual(model.outreachNote(for: unrated("m2")), "first, and more", "an edit made during the save is kept")

        model.setOutreachNote("from windows", for: try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" }))
        XCTAssertTrue(model.hasOutreachDraft("m1"))
        await model.loadOutreach()
        XCTAssertFalse(model.hasOutreachDraft("m1"), "the draft matches the server's note, so it is dropped")
    }

    @MainActor
    func testAStaleNoteDraftNeverReplacesANoteChangedOnWindowsAndKeepsEveryChoiceOpen() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let started = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        model.setOutreachNote("mine", for: started)
        XCTAssertFalse(model.outreachNoteChangedElsewhere(started))

        // Windows edits the note after the phone's draft began.
        await server.rateElsewhere("m1", rating: "up", note: "edited on Windows")
        await model.loadOutreach()
        let latest = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        XCTAssertTrue(model.outreachNoteChangedElsewhere(latest))

        // The same thumb, the opposite thumb and a plain note save all wait; nothing is sent and nothing is lost.
        for up in [true, false] {
            let outcome = await model.rateOutreachWithDraft(started, up: up)
            XCTAssertEqual(outcome, .noteChanged)
        }
        var sent = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(sent, 0)
        XCTAssertEqual(model.outreachNote(for: latest), "mine", "the typed note is kept")
        var row = await server.outreachRow("m1")
        XCTAssertEqual(row?["ratingNote"] as? String, "edited on Windows")

        // "Replace with mine" sends the typed note on purpose and the draft goes.
        let replaced = await model.rateOutreachWithDraft(latest, up: true, replacingChangedNote: true)
        XCTAssertEqual(replaced, .saved)
        sent = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(sent, 1)
        row = await server.outreachRow("m1")
        XCTAssertEqual(row?["ratingNote"] as? String, "mine")
        XCTAssertFalse(model.hasOutreachDraft("m1"))
    }

    @MainActor
    func testANoteClearedOnWindowsIsNotBroughtBackByAStaleDraftAndTheLatestNoteCanBeChosen() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let started = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        model.setOutreachNote("from windows, plus more", for: started)
        await server.rateElsewhere("m1", rating: "up", note: nil)
        await model.loadOutreach()
        let latest = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })

        let blocked = await model.rateOutreachWithDraft(latest, up: true)
        XCTAssertEqual(blocked, .noteChanged)
        var sent = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(sent, 0)

        // "Use latest note": the draft goes, and the same thumb then sends the server's own (empty) note, once.
        model.discardOutreachNote(for: "m1")
        XCTAssertFalse(model.outreachNoteChangedElsewhere(latest))
        let saved = await model.rateOutreachWithDraft(latest, up: true)
        XCTAssertEqual(saved, .saved)
        sent = await server.postCount(containing: "/proactive/outreach/")
        XCTAssertEqual(sent, 1)
        let row = await server.outreachRow("m1")
        XCTAssertTrue(row?["ratingNote"] is NSNull, "the cleared note stays cleared")
    }

    @MainActor
    func testATapWithNoTypedNoteSendsTheServersCurrentNoteForTheSameThumbAndNoneForTheOpposite() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let stale = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        await server.rateElsewhere("m1", rating: "up", note: "edited on Windows")

        // The row on screen still shows the old note, but the model's list does not need to: no draft, so nothing
        // typed on the phone can override what the server holds.
        await model.loadOutreach()
        let same = await model.rateOutreachWithDraft(stale, up: true)
        XCTAssertEqual(same, .saved)
        var row = await server.outreachRow("m1")
        XCTAssertEqual(row?["ratingNote"] as? String, "edited on Windows", "the newer note survives a same-thumb tap")

        let opposite = await model.rateOutreachWithDraft(stale, up: false)
        XCTAssertEqual(opposite, .saved)
        row = await server.outreachRow("m1")
        XCTAssertEqual(row?["rating"] as? String, "down")
        XCTAssertTrue(row?["ratingNote"] is NSNull, "a note is never carried over a switch")
    }

    @MainActor
    func testAFailedNextTapKeepsTheRetryAndADiscardNeedsNoRating() async throws {
        let server = OutreachServerDouble(rowsJSON: outreachRowsJSON)
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(server)))
        await model.loadOutreach()
        let original = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        await server.setLinkedFailure(true)
        let first = await model.rateOutreach(original, up: false, note: "mine")
        XCTAssertEqual(first, .partiallySaved)

        await server.setLinkedFailure(false)
        await server.setFailRatings(true)
        let shown = try XCTUnwrap(model.outreach.value?.first { $0.id == "m1" })
        let second = await model.rateOutreach(shown, up: true, note: nil)
        guard case .failed = second else { return XCTFail("expected a failure, got \(second)") }
        XCTAssertEqual(model.unconfirmedRatings["m1"], .init(up: false, note: "mine"), "the first save is still waiting for its retry")

        model.setOutreachNote("never rated", for: unrated("m2"))
        XCTAssertTrue(model.hasOutreachDraft("m2"))
        model.discardOutreachNote(for: "m2")
        XCTAssertFalse(model.hasOutreachDraft("m2"), "a discard works on a message that was never rated")
    }

    func testAnIdenticalFindingThumbIsSkippedOnlyWhenTheLastSaveDidNotFail() {
        XCTAssertTrue(JarvisProactiveLogic.isRedundantThumb(.useful, current: "useful", lastSaveFailed: false))
        XCTAssertFalse(JarvisProactiveLogic.isRedundantThumb(.useful, current: "useful", lastSaveFailed: true))
        XCTAssertFalse(JarvisProactiveLogic.isRedundantThumb(.wrong, current: "useful", lastSaveFailed: false))
        XCTAssertEqual(JarvisProactiveLogic.thumb(.useful), true)
        XCTAssertEqual(JarvisProactiveLogic.thumb(.wrong), false)
    }

    // MARK: Quiet diagnostics, schedule helpers and Factory defaults

    func testQuietDiagnosticIsDeliveredOnlyWhenTheServerConfirmedIt() throws {
        func decode(_ json: String) throws -> PiBrainStatus.QuietDiagnostic {
            try JSONDecoder().decode(PiBrainStatus.QuietDiagnostic.self, from: Data(json.utf8))
        }
        XCTAssertTrue(try decode(#"{"status":"delivered","deliveryConfirmed":true}"#).isDelivered)
        XCTAssertFalse(try decode(#"{"status":"delivered"}"#).isDelivered, "a missing confirmation is not a delivery")
        XCTAssertFalse(try decode(#"{"status":"delivered","deliveryConfirmed":"yes"}"#).isDelivered)
        let odd = try decode(#"{"status":7,"sourceHealth":{"failed":["mail"],"stale":"x"}}"#)
        XCTAssertEqual(odd.status, "unknown")
        XCTAssertFalse(odd.isDelivered)
        XCTAssertEqual(odd.sourceHealth?.failed, ["mail"])
        XCTAssertEqual(odd.sourceHealth?.stale, [], "a malformed list is empty, not fatal")
    }

    func testBriefingScheduleHelpersStayInsideTheDay() {
        XCTAssertEqual(JarvisProactiveSchedule.minutes("07:30"), 450)
        XCTAssertNil(JarvisProactiveSchedule.minutes("24:00"))
        XCTAssertEqual(JarvisProactiveSchedule.time(minutes: 450), "07:30")
        XCTAssertEqual(JarvisProactiveSchedule.time(minutes: 5_000), "23:59", "clamped to the last minute")
        XCTAssertEqual(JarvisProactiveSchedule.nextDigestTime(after: ["09:00", "12:15"]), "13:15")
        XCTAssertEqual(JarvisProactiveSchedule.nextDigestTime(after: ["23:30"]), "23:59")
        XCTAssertNil(JarvisProactiveSchedule.nextDigestTime(after: ["23:59"]), "no slot is left after 23:59")
        XCTAssertNil(JarvisProactiveSchedule.nextDigestTime(after: ["08:00", "09:00", "10:00", "11:00", "12:00", "13:00"]))
    }

    func testFactoryProjectDefaultsPatchSendsOnlyChangedKeysAndExplicitNullClears() async throws {
        let project = #"""
        {"id":"7","name":"Jarvis","repo":"a/b","default_branch":"main","default_agent":"codex","policy":"deliver_pr"}
        """#
        let transport = OwnerFakeTransport([
            ("PATCH", "/api/factory/projects/7", 200, Data(project.utf8)),
            ("PATCH", "/api/factory/projects/7", 200, Data(project.utf8)),
        ])
        let factory = JarvisFactoryClient(client: try makeClient(transport))
        let saved = try await factory.updateProjectDefaults(projectId: "7", sandboxSize: "2x4")
        XCTAssertNil(saved.mergeRules, "an older backend that sends no defaults decodes with nil, not a made-up value")
        XCTAssertNil(saved.sandboxSize)
        _ = try await factory.updateProjectDefaults(projectId: "7", mergeRules: .some(nil))
        let requests = await transport.requests
        let first = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(requests[0].body)) as? [String: Any])
        XCTAssertEqual(Set(first.keys), ["sandbox_size"], "merge rules are left alone when not edited")
        let second = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(requests[1].body)) as? [String: Any])
        XCTAssertEqual(Set(second.keys), ["merge_rules"])
        XCTAssertTrue(second["merge_rules"] is NSNull, "clearing sends an explicit null")
        do {
            _ = try await factory.updateProjectDefaults(projectId: "7", sandboxSize: "9x9")
            XCTFail("an unknown size must be rejected before any request")
        } catch {}
        let after = await transport.requests
        XCTAssertEqual(after.count, 2)
    }

    // MARK: Factory project defaults save in place

    @MainActor
    func testFactoryDefaultsSandboxSavesAtOnceAndRulesWaitForCommit() async throws {
        let server = FactoryServerDouble()
        let model = JarvisFactoryProjectDefaultsModel(saver: { id, sandbox, rules, _ in try await server.patch(id, sandbox, rules) })
        model.adopt([try factoryProject(id: "7", name: "Jarvis", sandbox: "1x2", rules: nil)])
        await settleAll(model)
        var calls = await server.calls
        XCTAssertTrue(calls.isEmpty, "adopting a list never writes")

        model.editSandbox("7", "2x4")
        await settleAll(model)
        calls = await server.calls
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(calls[0].sandbox, "2x4")
        XCTAssertNil(calls[0].rules, "merge rules are left alone when only the size changed")

        model.editRules("7", "Squash only")
        await settleAll(model)
        calls = await server.calls
        XCTAssertEqual(calls.count, 1, "typed rules are staged until the field is left")
        model.commitRules("7")
        await settleAll(model)
        calls = await server.calls
        XCTAssertEqual(calls.count, 2)
        XCTAssertNil(calls[1].sandbox)
        XCTAssertEqual(calls[1].rules, .some("Squash only"))
        XCTAssertEqual(model.field(for: "7")?.status, .saved)
    }

    @MainActor
    func testFactoryDefaultsClearingRulesSendsNullAndTooLongRulesAreNeverSent() async throws {
        let server = FactoryServerDouble()
        let model = JarvisFactoryProjectDefaultsModel(maximumRulesLength: 10, saver: { id, sandbox, rules, _ in try await server.patch(id, sandbox, rules) })
        model.adopt([try factoryProject(id: "7", name: "Jarvis", sandbox: "1x2", rules: "Old rule")])
        model.editRules("7", "This is far too long")
        XCTAssertTrue(model.rulesTooLong("7"))
        model.commitRules("7")
        await settleAll(model)
        var calls = await server.calls
        XCTAssertTrue(calls.isEmpty)
        XCTAssertEqual(model.displayed(for: "7")?.rules, "This is far too long", "the draft stays on screen")

        model.editRules("7", "   ")
        model.commitRules("7")
        await settleAll(model)
        calls = await server.calls
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(calls[0].rules, .some(nil), "blank rules clear with an explicit null")
    }

    @MainActor
    func testFactoryDefaultsChangedElsewhereKeepsMyEditUntilIChoose() async throws {
        let server = FactoryServerDouble()
        let model = JarvisFactoryProjectDefaultsModel(saver: { id, sandbox, rules, _ in try await server.patch(id, sandbox, rules) })
        model.adopt([try factoryProject(id: "7", name: "Jarvis", sandbox: "1x2", rules: nil)])
        model.editRules("7", "Mine")
        model.adopt([try factoryProject(id: "7", name: "Jarvis", sandbox: "2x4", rules: "Theirs")])
        let field = try XCTUnwrap(model.field(for: "7"))
        XCTAssertEqual(field.status, .conflict)
        XCTAssertEqual(model.displayed(for: "7")?.rules, "Mine", "the field I changed keeps my text")
        XCTAssertEqual(model.displayed(for: "7")?.sandbox, "2x4", "the field I did not change follows the newer value")
        model.commitRules("7")
        await settleAll(model)
        var calls = await server.calls
        XCTAssertTrue(calls.isEmpty, "a conflict is never written over automatically")

        field.keepMine()
        await settleAll(model)
        calls = await server.calls
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(calls[0].rules, .some("Mine"))
        XCTAssertNil(calls[0].sandbox, "only my change is sent")
    }

    @MainActor
    func testFactorySandboxReversedWhileSavingIsSentAfterItAndAProjectReadFromBeforeTheWriteIsDropped() async throws {
        let server = FactoryServerDouble()
        let model = JarvisFactoryProjectDefaultsModel(saver: { id, sandbox, rules, _ in try await server.patch(id, sandbox, rules) })
        let original = try factoryProject(id: "7", name: "Jarvis", sandbox: "1x2", rules: nil)
        model.adopt([original])
        let staleTicket = model.beginRead()

        await server.holdNextPatch()
        model.editSandbox("7", "2x4")
        for _ in 0..<2_000 {
            if await server.isHolding { break }
            await Task.yield()
        }
        let holding = await server.isHolding
        XCTAssertTrue(holding, "the first write never reached the server")
        model.editSandbox("7", "1x2")
        XCTAssertEqual(model.displayed(for: "7")?.sandbox, "1x2")
        await server.release()
        await settleAll(model)

        var calls = await server.calls
        XCTAssertEqual(calls.map(\.sandbox), ["2x4", "1x2"], "the reversal is sent after the save in flight")
        XCTAssertNil(calls[1].rules, "only what changed since the sent snapshot goes out")
        XCTAssertEqual(model.displayed(for: "7")?.sandbox, "1x2", "the last choice wins")

        XCTAssertFalse(model.adopt([original], since: staleTicket), "a list read before a finished write is older than it")
        XCTAssertEqual(model.displayed(for: "7")?.sandbox, "1x2")
        XCTAssertTrue(model.adopt([original], since: model.beginRead()))
        calls = await server.calls
        XCTAssertEqual(calls.count, 2, "adopting a read never writes")
    }

    @MainActor
    private func settleAll(_ model: JarvisFactoryProjectDefaultsModel) async {
        for field in model.fields.values { await field.settle() }
    }

    private func factoryProject(id: String, name: String, sandbox: String?, rules: String?) throws -> FactoryProject {
        try JSONDecoder().decode(FactoryProject.self, from: factoryProjectJSON(id: id, name: name, sandbox: sandbox, rules: rules))
    }

    // MARK: Home briefing (free reads, one owner-initiated paid request, separate ceiling)

    private func homeStatusJSON(run: String = "idle", generatedAt: String? = "2027-01-15T08:00:00Z", revision: String = "h1", ceiling: Double? = nil) -> Data {
        let at = generatedAt.map { "\"\($0)\"" } ?? "null"
        return Data("""
        {"assessment":"ready","run":"\(run)","generatedAt":\(at),"retryAfterSeconds":null,"revision":"\(revision)",
         "monthlyCeilingDkk":\(ceiling.map { String($0) } ?? "null"),"spentDkk":12.5,"reservedDkk":null}
        """.utf8)
    }

    private func homeBriefingJSON(count: Int, generatedAt: String? = "2027-01-15T08:00:00Z", expired: Int = 0) -> Data {
        let live = (0..<count).map { #"{"id":"i\#($0)","revision":"r","headline":"Today","body":"Nothing else","highlights":["Today"],"expiresAt":"2027-01-16T08:00:00Z","feedback":null}"# }
        let past = (0..<expired).map { #"{"id":"x\#($0)","revision":"r","headline":"Earlier","body":"Over","highlights":["Earlier"],"expiresAt":"2027-01-15T07:00:00Z","feedback":null}"# }
        let items = live + past
        let at = generatedAt.map { "\"\($0)\"" } ?? "null"
        return Data(#"{"state":"\#(count == 0 ? "empty" : "ready")","generatedAt":\#(at),"items":[\#(items.joined(separator: ","))]}"#.utf8)
    }

    private func homeRefreshJSON(outcome: String, count: Int = 1, generatedAt: String? = "2027-01-15T08:00:00Z") -> Data {
        var body = Data(#"{"outcome":"\#(outcome)","retryAfterSeconds":null,"current":"#.utf8)
        body.append(homeBriefingJSON(count: count, generatedAt: generatedAt))
        body.append(Data("}".utf8))
        return body
    }

    @MainActor
    private func homeModel(
        _ transport: OwnerFakeTransport,
        polls: ActorCounter = ActorCounter(),
        store: JarvisHomeBriefingStore? = nil
    ) throws -> JarvisHomeBriefingModel {
        JarvisHomeBriefingModel(
            client: JarvisHomeBriefingClient(client: try makeClient(transport)),
            briefing: store,
            now: { Date(timeIntervalSince1970: 1_800_000_000) },
            sleeper: { _ in await polls.add() }
        )
    }

    @MainActor
    private func sharedBriefingStore() -> JarvisHomeBriefingStore {
        JarvisHomeBriefingStore(now: { Date(timeIntervalSince1970: 1_800_000_000) }, sleep: { _ in try await Task.sleep(for: .seconds(3600)) })
    }

    @MainActor
    private func briefingReads(_ transport: OwnerFakeTransport) async -> Int {
        await transport.requests.filter { $0.url.path == "/api/home/briefing" }.count
    }

    @MainActor
    func testHomeProactiveReadsTheBriefingThroughTheSharedStoreSoEverySurfaceAgrees() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/home/briefing", 200, homeBriefingJSON(count: 3, expired: 2)),
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON()),
            ("POST", "/api/home/briefing/i0/feedback", 200, homeBriefingJSON(count: 3, generatedAt: "2027-01-15T08:30:00Z")),
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON()),
        ])
        let store = sharedBriefingStore()
        let model = try homeModel(transport, store: store)
        await model.reload()
        XCTAssertEqual(model.messageCount, 3, "only messages that are still true are counted")
        XCTAssertEqual(store.items.count, 3, "Proactive and Home hold the same messages")

        await model.reload(force: false)
        let reads = await briefingReads(transport)
        XCTAssertEqual(reads, 1, "opening the page after a fresh read sends no second briefing read")

        await store.act(.dismiss, on: "i0")
        XCTAssertEqual(model.messageCount, 2, "a dismissal made on Home is seen here at once")
        XCTAssertEqual(model.briefingGeneratedAt, store.generatedAt)
        let after = await briefingReads(transport)
        XCTAssertEqual(after, 1, "no read is sent to learn what the store already knows")

        model.reset()
        XCTAssertTrue(store.isConnected, "the shared store belongs to the app, not to this page")
        XCTAssertEqual(model.messageCount, 2)
        store.disconnect()
        XCTAssertNil(model.messageCount, "another account never sees the last account's messages")
        XCTAssertNil(model.serverState)
        XCTAssertNil(model.briefingGeneratedAt)
    }

    @MainActor
    func testHomeAskAgainAnswerNeverReplacesANewerBriefingAndCompletionReadsOnceWithoutAPaidRequest() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/home/briefing", 200, homeBriefingJSON(count: 2, generatedAt: "2027-01-15T08:30:00Z")),
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON(generatedAt: "2027-01-15T08:30:00Z")),
            ("POST", "/api/home/briefing/refresh", 200, homeRefreshJSON(outcome: "queued", count: 3, generatedAt: "2027-01-15T08:00:00Z")),
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON(generatedAt: "2027-01-15T09:00:00Z")),
            ("GET", "/api/home/briefing", 200, homeBriefingJSON(count: 1, generatedAt: "2027-01-15T09:00:00Z")),
        ])
        let store = sharedBriefingStore()
        var changes = 0
        store.onChange = { changes += 1 }
        let model = try homeModel(transport, store: store)
        await model.reload()
        XCTAssertEqual(model.messageCount, 2)

        await model.askAgain()
        XCTAssertEqual(model.messageCount, 2, "an older answer never replaces the newer briefing")
        await model.settleWatch()
        XCTAssertEqual(model.watchEnd, .completed)
        XCTAssertEqual(model.messageCount, 1)
        XCTAssertEqual(store.items.count, 1, "Home and the Lock Screen widget hold the new briefing too")
        XCTAssertGreaterThan(changes, 0, "the widget copy is refreshed through the store")
        let requests = await transport.requests
        XCTAssertEqual(requests.filter { $0.url.path == "/api/home/briefing" }.count, 2, "the opening read and one read after the look")
        XCTAssertEqual(requests.filter { $0.method.rawValue.uppercased() == "POST" }.count, 1, "completion never asks for a new briefing")
    }

    @MainActor
    func testHomeAcceptedBriefingIsAdoptedOnlyWhileAnAccountIsConnected() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/home/briefing", 200, homeBriefingJSON(count: 2)),
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON()),
        ])
        let store = sharedBriefingStore()
        let model = try homeModel(transport, store: store)
        await model.reload()
        XCTAssertEqual(model.messageCount, 2)
        store.accept(try XCTUnwrap(JarvisHomeBriefing.decode(homeBriefingJSON(count: 1, generatedAt: "2027-01-15T09:00:00Z"))))
        XCTAssertEqual(model.messageCount, 1, "a newer answer is adopted")
        store.disconnect()
        store.accept(try XCTUnwrap(JarvisHomeBriefing.decode(homeBriefingJSON(count: 3, generatedAt: "2027-01-15T10:00:00Z"))))
        XCTAssertNil(model.messageCount, "a store that serves no account adopts nothing")
    }

    @MainActor
    func testHomeReloadIsReadOnlyAndAskAgainIsOneUnretriedPostWithACooldown() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/home/briefing", 200, homeBriefingJSON(count: 3)),
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON()),
            ("POST", "/api/home/briefing/refresh", 503, Data()),
        ])
        let model = try homeModel(transport)
        await model.reload()
        var requests = await transport.requests
        XCTAssertEqual(requests.map { $0.method.rawValue.uppercased() }, ["GET", "GET"], "Reload never sends a request that could start a look")
        XCTAssertEqual(model.messageCount, 3)

        await model.askAgain()
        requests = await transport.requests
        XCTAssertEqual(requests.filter { $0.method.rawValue.uppercased() == "POST" }.count, 1)
        XCTAssertEqual(String(decoding: try XCTUnwrap(requests.last?.body), as: UTF8.self), "{}")
        XCTAssertEqual(model.lastRefresh?.kind, .refused)
        XCTAssertFalse(model.canAsk(at: Date(timeIntervalSince1970: 1_800_000_010)), "a failed request is not offered again at once")

        await model.askAgain()
        requests = await transport.requests
        XCTAssertEqual(requests.filter { $0.method.rawValue.uppercased() == "POST" }.count, 1, "during the pause nothing is sent")
        XCTAssertTrue(model.canAsk(at: Date(timeIntervalSince1970: 1_800_000_031)))
    }

    @MainActor
    func testHomeWatchReadsAtMostFiveTimesAndOnlyANewerLookCountsAsDone() async throws {
        let unchanged = homeStatusJSON(run: "queued")
        let transport = OwnerFakeTransport([
            ("POST", "/api/home/briefing/refresh", 200, homeRefreshJSON(outcome: "queued")),
        ] + (0..<8).map { _ in ("GET", "/api/home/briefing/status", 200, unchanged) })
        let sleeps = ActorCounter()
        let model = try homeModel(transport, polls: sleeps)
        await model.askAgain()
        await model.settleWatch()
        let statusReads = await transport.requests.filter { $0.url.path.hasSuffix("/status") }.count
        XCTAssertEqual(statusReads, 5, "a look that never reports back is read five times, then left")
        XCTAssertEqual(model.watchEnd, .unconfirmed)
        XCTAssertFalse(model.watching)

        let finished = OwnerFakeTransport([
            ("POST", "/api/home/briefing/refresh", 200, homeRefreshJSON(outcome: "queued")),
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON(run: "running")),
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON(generatedAt: "2027-01-15T09:00:00Z")),
            ("GET", "/api/home/briefing", 200, homeBriefingJSON(count: 2, generatedAt: "2027-01-15T09:00:00Z")),
        ])
        let second = try homeModel(finished)
        await second.askAgain()
        await second.settleWatch()
        XCTAssertEqual(second.watchEnd, .completed)
        XCTAssertEqual(second.messageCount, 2)

        let settled = OwnerFakeTransport([
            ("POST", "/api/home/briefing/refresh", 200, homeRefreshJSON(outcome: "coalesced")),
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON(run: "budget")),
        ])
        let third = try homeModel(settled)
        await third.askAgain()
        await third.settleWatch()
        XCTAssertEqual(third.watchEnd, .budget, "a run that stopped without a newer look is reported as stopped")
    }

    @MainActor
    func testHomeAskAgainKeepsTheOutcomeWhenTheReturnedBriefingFailsTheSharedDecode() async throws {
        let odd = Data(#"{"outcome":"queued","retryAfterSeconds":null,"current":{"state":"ready","generatedAt":null,"items":[]}}"#.utf8)
        let transport = OwnerFakeTransport([
            ("POST", "/api/home/briefing/refresh", 200, odd),
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON(run: "budget", generatedAt: nil)),
        ])
        let model = try homeModel(transport)
        await model.askAgain()
        await model.settleWatch()
        XCTAssertEqual(model.lastRefresh?.kind, .queued, "a request that was sent is reported as sent")
        XCTAssertNil(model.messageCount, "a briefing that fails the shared decode is not adopted")
        XCTAssertEqual(model.watchEnd, .budget)

        let invalid = OwnerFakeTransport([("GET", "/api/home/briefing", 200, Data(#"{"state":"ready","generatedAt":null,"items":[]}"#.utf8)),
                                          ("GET", "/api/home/briefing/status", 200, homeStatusJSON())])
        let reading = try homeModel(invalid)
        await reading.reload()
        XCTAssertEqual(reading.failure, .error)
        XCTAssertNotNil(reading.status, "the status still shows")
    }

    @MainActor
    func testHomeCeilingSavesInPlaceInheritSendsNullAndAConflictKeepsMyEntry() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/home/briefing/status", 200, homeStatusJSON(revision: "h1", ceiling: 20)),
            ("PATCH", "/api/home/briefing/settings", 200, homeStatusJSON(revision: "h2", ceiling: nil)),
            ("PATCH", "/api/home/briefing/settings", 409, conflictBody(error: "stale_settings", current: homeStatusJSON(revision: "h3", ceiling: 40))),
        ])
        let model = try homeModel(transport)
        await model.reload()
        XCTAssertFalse(model.editCeiling(.amount(1000.5)), "more than 1000 DKK is refused")
        XCTAssertFalse(model.editCeiling(.amount(1.23456)), "more than four decimals is refused")
        XCTAssertTrue(model.editCeiling(.inherit, timing: .now))
        await model.ceilingField.settle()
        let requests = await transport.requests
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests.last?.body)) as? [String: Any])
        XCTAssertTrue(object["monthlyCeilingDkk"] is NSNull, "inherit is an explicit null")
        XCTAssertEqual(object["expectedRevision"] as? String, "h1")
        XCTAssertEqual(model.status?.revision, "h2")

        XCTAssertTrue(model.editCeiling(.amount(0), timing: .now))
        await model.ceilingField.settle()
        XCTAssertTrue(model.ceilingField.isConflict)
        XCTAssertEqual(model.ceilingField.displayed, .amount(0), "my entry stays until I choose")
        XCTAssertEqual(model.status?.monthlyCeilingDkk, 40, "the values shown are the current ones")
    }

    @MainActor
    func testHomeRateLimitWithANamedWaitHoldsReloadAndTheCeilingSave() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/home/briefing", 200, homeBriefingJSON(count: 1)),
            ("GET", "/api/home/briefing/status", 429, Data()),
        ], headers: ["GET /api/home/briefing/status": ["Retry-After": "120"]])
        let model = try homeModel(transport)
        await model.reload()
        XCTAssertFalse(model.canReload, "Jarvis asked the app to wait")
        await model.reload()
        let reads = await transport.requests.count
        XCTAssertEqual(reads, 2, "a held reload sends nothing")
        XCTAssertFalse(model.canEditCeiling, "no status is known, so the ceiling cannot be edited")
    }

    func testHomeWordsNeverTurnAnUnknownAmountIntoZero() {
        XCTAssertEqual(JarvisHomeBriefingWords.dkk(nil), "not known")
        XCTAssertEqual(JarvisHomeBriefingWords.dkk(0), "0 DKK")
        XCTAssertEqual(JarvisHomeBriefingWords.dkk(12.5), "12.5 DKK")
        XCTAssertEqual(JarvisHomeBriefingWords.ceilingLine(nil), "No separate Home ceiling. Home looks stay within Jarvis's existing limits.")
        XCTAssertEqual(JarvisHomeBriefingWords.ceilingLine(0), "Off. Home makes no paid looks of its own.")
        XCTAssertEqual(JarvisHomeCeiling.validAmount(0.0001), 0.0001)
        XCTAssertNil(JarvisHomeCeiling.validAmount(.nan))
    }

    // MARK: Helpers

    private func voiceSettings() throws -> JarvisVoiceSettings {
        try JSONDecoder().decode(JarvisVoiceSettings.self, from: voiceJSON(revision: VoiceSettingsWire.r1, greeting: true))
    }

    /// The backend's own wire shape (`VoiceSettingsWire`). `model` nil is an older server's answer.
    private func voiceJSON(
        revision: String, greeting: Bool, model: String? = "realtime", liveAvailable: Bool = true, scope: String = "iphone"
    ) -> Data {
        VoiceSettingsWire.settings(revision: revision, greeting: greeting, model: model, liveAvailable: liveAvailable, scope: scope)
    }

    func testSharedSleepGoalIsReadAndSavedThroughTheSettingsClient() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/health/sleep-target", 200, sleepJSON("6.75")),
            ("PATCH", "/api/health/sleep-target", 200, sleepJSON("7.5")),
            ("GET", "/api/health/sleep-target", 200, sleepJSON("null")),
            ("PATCH", "/api/health/sleep-target", 200, sleepJSON("8")),
            ("PATCH", "/api/health/sleep-target", 503, Data(#"{"error":"down"}"#.utf8)),
            ("GET", "/api/health/sleep-target", 200, sleepJSON("8")),
            ("PATCH", "/api/health/sleep-target", 503, Data(#"{"error":"down"}"#.utf8)),
            ("GET", "/api/health/sleep-target", 200, sleepJSON("8.5")),
            ("PATCH", "/api/health/sleep-target", 503, Data(#"{"error":"down"}"#.utf8)),
            ("GET", "/api/health/sleep-target", 503, Data(#"{"error":"down"}"#.utf8)),
        ])
        let client = JarvisSettingsClient(client: try makeClient(transport))
        let loaded = try await client.loadSleepTarget()
        XCTAssertEqual(loaded.targets.sleepHours, 6.75)
        let saved = try await client.saveSleepTarget(7.5)
        XCTAssertEqual(saved.targets.sleepHours, 7.5)
        let unset = try await client.loadSleepTarget()
        XCTAssertNil(unset.targets.sleepHours, "no goal set is an answer, not a missing route")
        var refusals: [JarvisSettingsClientError?] = []
        for hours in [6.5, 6.5] {
            do {
                try await client.saveSleepTarget(hours)
                XCTFail("a different or refused answer is not a save")
            } catch {
                refusals.append(error as? JarvisSettingsClientError)
            }
        }
        XCTAssertEqual(refusals, [.invalidResponse, .unavailable], "neither reads as a missing route")
        let written = try await client.saveSleepTarget(8.5)
        XCTAssertEqual(written.targets.sleepHours, 8.5, "a 503 after the write is read back, not written again")
        do {
            try await client.saveSleepTarget(9)
            XCTFail("an unreadable goal is not a save")
        } catch {
            XCTAssertEqual(error as? JarvisSettingsClientError, .unavailable)
        }
        for invalid in [-1, 24.5, Double.nan] {
            do {
                try await client.saveSleepTarget(invalid)
                XCTFail("out of bounds is never sent")
            } catch {}
        }
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 10)
        let body = try XCTUnwrap(requests[1].body)
        XCTAssertEqual(try JSONDecoder().decode([String: Double].self, from: body), ["sleepHours": 7.5])

        let older = JarvisSettingsClient(client: try makeClient(OwnerFakeTransport([])))
        do {
            _ = try await older.loadSleepTarget()
            XCTFail("a server without the route has no shared goal")
        } catch {
            XCTAssertEqual(error as? JarvisSettingsClientError, .notFound)
        }
    }

    func testSharedSleepGoalFollowsAnotherDeviceAndNeverFallsBack() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/health/sleep-target", 200, sleepJSON("6.75")),
            ("GET", "/api/health/sleep-target", 200, sleepJSON("7.5")),
            ("GET", "/api/health/sleep-target", 200, sleepJSON("0")),
            ("GET", "/api/health/sleep-target", 503, Data(#"{"error":"down"}"#.utf8)),
            ("GET", "/api/health/sleep-target", 200, sleepJSON("null")),
        ])
        let client = JarvisHealthClient(client: try makeClient(transport))
        func read(_ cache: JarvisCache) async throws -> JarvisSharedSleepGoal {
            let repository = JarvisRepository<JarvisSleepTarget>(cache: cache, kind: .settings, scope: "sleepTarget") {
                try await client.fetchSleepTarget(validator: $0)
            }
            let goal = await JarvisSharedSleepGoal.read(repository)
            return try XCTUnwrap(goal)
        }
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "fixture-owner")
        var goals: [Double?] = []
        for _ in 0..<5 {
            let goal = try await read(cache)
            XCTAssertFalse(goal.isUnavailable)
            goals.append(goal.hours)
        }
        XCTAssertEqual(goals, [6.75, 7.5, 0, 0, nil],
                       "another device's change and zero are read; a failed read keeps the server's last; null is unset")

        let empty = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await empty.bind(account: "fixture-owner")
        let failed = try await read(empty)
        XCTAssertNil(failed.hours)
        XCTAssertTrue(failed.isUnavailable, "never read is unavailable, not unset and not zero")
    }

    func testSleepGoalReadWithoutAnAnswerClaimsNothing() async {
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "fixture-owner")
        let (started, start) = AsyncStream<Void>.makeStream()
        let hanging = sleepRepository(cache) {
            start.yield()
            try await Task.sleep(for: .seconds(60))
            return 8
        }
        let beforeAnyRead = await JarvisSharedSleepGoal.read(hanging, cacheOnly: true)
        XCTAssertNil(beforeAnyRead, "an empty cache is not 'no goal set'")

        let leaving = Task { await JarvisSharedSleepGoal.read(hanging) }
        for await _ in started { break }
        leaving.cancel()
        let cancelled = await leaving.value
        XCTAssertNil(cancelled, "leaving the page mid-read is not 'no goal set'")

        let goal = JarvisSharedSleepGoal(hours: 7.5)
        let failure = JarvisSharedSleepGoal(hours: nil, isUnavailable: true)
        let unset = JarvisSharedSleepGoal(hours: nil)
        let zero = JarvisSharedSleepGoal(hours: 0)
        XCTAssertEqual(JarvisSharedSleepGoal.updated(goal, with: nil), goal)
        XCTAssertEqual(JarvisSharedSleepGoal.updated(goal, with: failure), goal)
        XCTAssertEqual(JarvisSharedSleepGoal.updated(nil, with: failure), failure)
        XCTAssertEqual(JarvisSharedSleepGoal.updated(goal, with: unset), unset, "a later null clears the goal")
        XCTAssertEqual(JarvisSharedSleepGoal.updated(unset, with: zero), zero)
    }

    func testSleepGoalReadsOvertakenByASaveShowAndKeepTheSavedGoal() async {
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "fixture-owner")
        let (started, start) = AsyncStream<Void>.makeStream()
        let (released, release) = AsyncStream<Void>.makeStream()
        let server = SleepServer()
        let reader = sleepRepository(cache) {
            let answer = await server.hours
            if answer == 7 {
                start.yield()
                for await _ in released { break }
            }
            return answer
        }
        let pending = Task { await JarvisSharedSleepGoal.read(reader) }
        for await _ in started { break }

        await server.save(8)
        await JarvisSharedSleepGoal.keepSaved(sleepRepository(cache) { 8 })
        release.yield()

        let shown = await pending.value
        XCTAssertEqual(shown, JarvisSharedSleepGoal(hours: 8), "the overtaken read is asked again")
        let cached = await reader.cachedValue()
        XCTAssertEqual(cached?.targets.sleepHours, 8, "the old answer does not overwrite the saved goal")
    }

    private actor SleepServer {
        var hours = 7.0
        func save(_ value: Double) { hours = value }
    }

    private func sleepRepository(
        _ cache: JarvisCache, _ hours: @escaping @Sendable () async throws -> Double
    ) -> JarvisRepository<JarvisSleepTarget> {
        JarvisRepository(cache: cache, kind: .settings, scope: "sleepTarget") { _ in
            .modified(JarvisSleepTarget(targets: .init(sleepHours: try await hours())), validator: nil)
        }
    }

    func testReopeningHealthWithinFiveMinutesReadsSharedGoalsAgain() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/health/sleep-target", 200, sleepJSON("6.75")),
            ("GET", "/api/health/sleep-target", 200, sleepJSON("7.5")),
            ("GET", "/api/health/sleep-target", 503, Data(#"{"error":"down"}"#.utf8)),
        ])
        let client = JarvisHealthClient(client: try makeClient(transport))
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "fixture-owner")
        // Any Health repository: its values stay fresh for 300 seconds.
        let repository = JarvisRepository<JarvisSleepTarget>(cache: cache, kind: .health, scope: "goal") {
            try await client.fetchSleepTarget(validator: $0)
        }
        let reopen = JarvisHealthLoadMode()
        _ = await repository.resolve(force: reopen.forSharedGoals.force)

        let history = await repository.resolve(force: reopen.force)
        XCTAssertEqual(history.value?.targets.sleepHours, 6.75, "a history read reuses the fresh value")
        let changed = await repository.resolve(force: reopen.forSharedGoals.force)
        XCTAssertEqual(changed.value?.targets.sleepHours, 7.5, "a goal changed on another device shows on reopen")
        let failed = await repository.resolve(force: reopen.forSharedGoals.force)
        XCTAssertEqual(failed.value?.targets.sleepHours, 7.5)
        XCTAssertNotNil(failed.error)
        XCTAssertEqual(JarvisHealthLoadMode(cacheOnly: true).forSharedGoals, JarvisHealthLoadMode(cacheOnly: true),
                       "the first paint stays cache-only")
    }

    private func sleepJSON(_ hours: String) -> Data {
        let missing = hours == "null" ? #"["sleepHours"]"# : "[]"
        return Data("""
        {"targets":{"sleepHours":\(hours)},"missing":\(missing),"updatedAt":null,
         "bounds":{"sleepHours":{"label":"Sleep per night","unit":"h","min":0,"max":24}}}
        """.utf8)
    }

    private func budgetJSON(cap: Double, revision: String) -> Data {
        Data("""
        {"effectiveCapDkk":\(cap),"defaultCapDkk":100,"overrideCapDkk":\(cap == 100 ? "null" : String(cap)),"overridden":\(cap != 100),
         "revision":"\(revision)","bounds":{"minimumDkk":10,"maximumDkk":1000}}
        """.utf8)
    }

    private var reminderListJSON: String {
        """
        {"available":true,"reminders":[
          {"id":"r1","revision":"a","title":"Weekly","state":"scheduled","schedule":{"cadence":"weekly","recurring":true},
           "cancelGuard":{"canCancel":true,"requiresSeriesConfirmation":true,"supportedScopes":["single","series"]}},
          {"id":"r2","revision":"b","title":"No guard","state":"scheduled"}]}
        """
    }

    private func makeClient(_ transport: any HTTPTransport, retries: Int = 0) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://api.example.invalid/api")!,
                retryPolicy: RetryPolicy(maximumRetries: retries, delay: .zero, maximumDelay: .zero)
            ),
            transport: transport,
            tokenStore: OwnerTokenStore(),
            accessTokenProvider: OwnerTokenProvider()
        )
    }
}

/// A 409 body: `{"error":…,"current":<current>}`. Built with `append` because `String.UTF8View + Data` needs a
/// RangeReplaceableCollection, which the Linux toolchain does not infer.
private func conflictBody(error: String, current: Data) -> Data {
    var body = Data(#"{"error":"\#(error)","current":"#.utf8)
    body.append(current)
    body.append(Data("}".utf8))
    return body
}

private func factoryProjectJSON(id: String, name: String, sandbox: String?, rules: String?) -> Data {
    var object: [String: Any] = [
        "id": id, "name": name, "repo": "a/b", "default_branch": "main", "default_agent": "codex", "policy": "deliver_pr",
    ]
    if let sandbox { object["sandbox_size"] = sandbox }
    if let rules { object["merge_rules"] = rules }
    return (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
}

/// Stands in for the Factory PATCH: remembers what each call sent and answers with the project as the server now has it.
private actor FactoryServerDouble {
    struct Call: Equatable { let id: String; let sandbox: String?; let rules: String?? }
    private(set) var calls: [Call] = []
    private var sandbox: String? = "1x2"
    private var rules: String?
    private var holdsNext = false
    private var held: CheckedContinuation<Void, Never>?
    private(set) var isHolding = false

    /// The next patch waits (after it is recorded) until `release()`.
    func holdNextPatch() { holdsNext = true }

    func release() {
        isHolding = false
        held?.resume()
        held = nil
    }

    func patch(_ id: String, _ newSandbox: String?, _ newRules: String??) async throws -> FactoryProject {
        calls.append(Call(id: id, sandbox: newSandbox, rules: newRules))
        if holdsNext {
            holdsNext = false
            isHolding = true
            await withCheckedContinuation { held = $0 }
        }
        if let newSandbox { sandbox = newSandbox }
        if let newRules { rules = newRules }
        return try JSONDecoder().decode(
            FactoryProject.self, from: factoryProjectJSON(id: id, name: "Jarvis", sandbox: sandbox, rules: rules)
        )
    }
}

/// Stands in for the outreach routes: one list that every device reads, and a rating write that also moves the rating
/// of the linked finding, as the backend does. Reads and writes can be held to prove ordering.
private actor OutreachServerDouble: HTTPTransport {
    private var rows: [[String: Any]]
    private(set) var requests: [HTTPRequest] = []
    private(set) var findingRatings: [String: String] = [:]
    private var failRatings = false
    private var failList = false
    /// The server has no outreach routes at all (the backend registers them only with an outreach store).
    private var noOutreachRoute = false
    /// The list reads fine this many more times, then fails.
    private var listsBeforeFailing: Int?
    private var linkedFailure = false
    /// The finding's thumb is saved, then the mirror onto its messages fails (503).
    private var findingMirrorFailure = false
    /// The finding's thumb and its linked message are saved, then the backend cannot read the vote back: a 200 with no `outreachRevision`.
    private var readBackFailure = false
    private var knownFindings: Set<String> = []
    private var failFindingReads = false
    /// Another device thumbs the finding right after the next read of it.
    private var voteAfterFindingRead: String?
    private var echoRating: String?
    /// The backend that supplies a revision per message and checks `expectedRevision`; off, no field reaches the phone
    /// (an older server, or a proxy that strips it), which says nothing about what the server would accept.
    private var emitsRevisions = true
    /// Messages whose `revision` is missing from the list although the rest of it carries one.
    private var strippedRevisions: Set<String> = []
    /// The backend refuses the write with nothing saved (503 `feedback_write_unavailable`).
    private var feedbackWriteFailure = false
    /// Another device rates a message right after the next list read.
    private var rateAfterList: (id: String, rating: String, note: String?)?
    /// What the exact single-item read says about the linked vote (`outreachRevision`), when a revision-keeping backend answers:
    /// normal (a revision, or null), omitted, flagged unavailable, or malformed.
    private var lookupMode = "normal"
    /// Messages the 50-row, 90-day list no longer returns although they are still linked.
    private var hiddenFromList: Set<String> = []
    /// The 409 carries no `current` (the link appeared or disappeared, so there is no single message to show).
    private var conflictOmitsCurrent = false
    private var holdsList = false
    private var heldList: CheckedContinuation<Void, Never>?
    private(set) var listIsHeld = false
    private var holdsRate = false
    private var heldRate: CheckedContinuation<Void, Never>?
    private(set) var rateIsHeld = false

    init(rowsJSON: String) {
        rows = (try? JSONSerialization.jsonObject(with: Data(rowsJSON.utf8)) as? [[String: Any]]) ?? []
    }

    func setFailRatings(_ value: Bool) { failRatings = value }
    func setFailList(_ value: Bool) { failList = value }
    func setNoOutreachRoute(_ value: Bool) { noOutreachRoute = value }
    func setFailListAfter(_ reads: Int?) { listsBeforeFailing = reads }
    /// The backend saves the message's own rating, then fails to mirror it onto the finding.
    func setLinkedFailure(_ value: Bool) { linkedFailure = value }
    func setFindingMirrorFailure(_ value: Bool) { findingMirrorFailure = value }
    func setReadBackFailure(_ value: Bool) { readBackFailure = value }
    /// A finding the items routes know, with the thumb it holds.
    func seedFinding(_ id: String, feedback: String?) {
        knownFindings.insert(id)
        findingRatings[id] = feedback
    }
    func removeFinding(_ id: String) { knownFindings.remove(id) }
    func setFailFindingReads(_ value: Bool) { failFindingReads = value }
    func setVoteAfterFindingRead(_ feedback: String?) { voteAfterFindingRead = feedback }
    func removeOutreach(_ id: String) { rows.removeAll { ($0["id"] as? String) == id } }
    /// Another device rated the message in the meantime.
    func rateElsewhere(_ id: String, rating: String, note: String?) {
        guard let index = rows.firstIndex(where: { ($0["id"] as? String) == id }) else { return }
        rows[index]["rating"] = rating
        rows[index]["ratingNote"] = note ?? NSNull()
    }
    func setEchoRating(_ value: String?) { echoRating = value }
    func setEmitsRevisions(_ value: Bool) { emitsRevisions = value }
    func stripRevision(_ id: String, _ value: Bool = true) {
        if value { strippedRevisions.insert(id) } else { strippedRevisions.remove(id) }
    }
    func setLookupMode(_ value: String) { lookupMode = value }
    func hideFromList(_ id: String) { hiddenFromList.insert(id) }
    func setConflictOmitsCurrent(_ value: Bool) { conflictOmitsCurrent = value }
    /// Another device links a message to the finding (or removes the link) after the owner read it.
    func addRow(_ row: [String: Any]) { rows.append(row) }
    /// Whether the last feedback POST whose path contains the fragment carried `expectedRevision`, and whether it was a JSON null.
    func lastExpectedRevision(containing fragment: String) -> (sent: Bool, isNull: Bool) {
        let object = requests.last { $0.method.rawValue.uppercased() == "POST" && $0.url.path.contains(fragment) }
            .flatMap { $0.body }.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        return (object?.keys.contains("expectedRevision") == true, object?["expectedRevision"] is NSNull)
    }
    func setFeedbackWriteFailure(_ value: Bool) { feedbackWriteFailure = value }
    func rateAfterNextList(_ id: String, rating: String, note: String?) { rateAfterList = (id, rating, note) }
    func revision(of id: String) -> String? {
        rows.first { ($0["id"] as? String) == id }.map(Self.revision)
    }
    /// The `expectedRevision` of every feedback POST whose path contains ragment, - where the body carried none.
    func expectedRevisions(containing fragment: String) -> [String] {
        requests.filter { $0.method.rawValue.uppercased() == "POST" && $0.url.path.contains(fragment) }.map {
            ($0.body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["expectedRevision"] as? String) ?? "-"
        }
    }
    func holdNextList() { holdsList = true }
    func holdNextRate() { holdsRate = true }

    func releaseList() {
        listIsHeld = false
        heldList?.resume()
        heldList = nil
    }

    func releaseRate() {
        rateIsHeld = false
        heldRate?.resume()
        heldRate = nil
    }

    /// The row as if nobody had rated it, standing in for a different account's data.
    func clearRating(_ id: String) {
        guard let index = rows.firstIndex(where: { ($0["id"] as? String) == id }) else { return }
        rows[index]["rating"] = NSNull()
        rows[index]["ratingNote"] = NSNull()
        rows[index]["ratedAt"] = NSNull()
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        let method = request.method.rawValue.uppercased()
        let path = request.url.path
        let base = "/api/proactive/outreach"
        if method == "GET", path == base {
            if noOutreachRoute { return HTTPResponse(statusCode: 404, body: Data()) }
            if failList { return HTTPResponse(statusCode: 500, body: Data()) }
            if let left = listsBeforeFailing {
                if left == 0 { return HTTPResponse(statusCode: 500, body: Data()) }
                listsBeforeFailing = left - 1
            }
            let snapshot = rows.filter { !hiddenFromList.contains($0["id"] as? String ?? "") }.map(output)
            if let vote = rateAfterList {
                rateAfterList = nil
                rateElsewhere(vote.id, rating: vote.rating, note: vote.note)
            }
            if holdsList {
                holdsList = false
                listIsHeld = true
                await withCheckedContinuation { heldList = $0 }
            }
            return Self.json(["outreach": snapshot])
        }
        if method == "POST", path.hasPrefix(base + "/"), path.hasSuffix("/feedback") {
            let id = String(path.dropFirst(base.count + 1).dropLast("/feedback".count))
            if holdsRate {
                holdsRate = false
                rateIsHeld = true
                await withCheckedContinuation { heldRate = $0 }
            }
            if failRatings { return HTTPResponse(statusCode: 500, body: Data()) }
            if feedbackWriteFailure { return Self.writeUnavailable }
            guard let body = request.body,
                  let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                  let rating = object["rating"] as? String,
                  let index = rows.firstIndex(where: { ($0["id"] as? String) == id }) else {
                return HTTPResponse(statusCode: 404, body: Data())
            }
            let asked = object["note"] as? String
            let expected = object["expectedRevision"] as? String
            let held = rows[index]
            if let expected, expected != Self.revision(held),
               !((held["rating"] as? String) == rating && (held["ratingNote"] as? String) == asked) {
                return conflict(held)
            }
            rows[index]["rating"] = rating
            rows[index]["ratingNote"] = object["note"] ?? NSNull()
            rows[index]["ratedAt"] = "2026-12-13T10:00:00Z"
            if linkedFailure, rows[index]["itemId"] is String {
                return HTTPResponse(statusCode: 503, body: Data(#"{"error":"linked_feedback_unavailable"}"#.utf8))
            }
            if let item = rows[index]["itemId"] as? String { findingRatings[item] = rating == "up" ? "useful" : "wrong" }
            var echoed = output(rows[index])
            if let echoRating { echoed["rating"] = echoRating }
            return Self.json(echoed)
        }
        let itemBase = "/api/proactive/items/"
        if path.hasPrefix(itemBase) {
            let rest = String(path.dropFirst(itemBase.count))
            if method == "GET", failFindingReads { return HTTPResponse(statusCode: 500, body: Data()) }
            if method == "GET", knownFindings.contains(rest) {
                let answer = Self.json(itemJSON(rest, lookup: true))
                if let vote = voteAfterFindingRead { voteAfterFindingRead = nil; findingRatings[rest] = vote }
                return answer
            }
            if method == "POST", rest.hasSuffix("/feedback") {
                let id = String(rest.dropLast("/feedback".count))
                guard knownFindings.contains(id), let body = request.body,
                      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                      let action = object["action"] as? String, action == "useful" || action == "wrong" else {
                    return HTTPResponse(statusCode: 404, body: Data())
                }
                if feedbackWriteFailure { return Self.writeUnavailable }
                let linked = rows.filter { ($0["itemId"] as? String) == id }
                // As the backend: the newest linked message decides, and a vote that changed is refused unless it already holds
                // the rating asked for.
                let asked = action == "useful" ? "up" : "down"
                let newest = linked.max { ($0["createdAt"] as? String ?? "") < ($1["createdAt"] as? String ?? "") }
                if object.keys.contains("expectedRevision") {
                    // As the backend: a string is held to the newest linked vote, `null` to there being none.
                    if let newest {
                        let expected = object["expectedRevision"] as? String
                        if (newest["rating"] as? String) != asked, expected == nil || expected != Self.revision(newest) {
                            return conflict(newest)
                        }
                    } else if object["expectedRevision"] is String {
                        return conflict(nil)
                    }
                }
                findingRatings[id] = action
                if findingMirrorFailure {
                    return HTTPResponse(statusCode: 503, body: Data(#"{"error":"linked_feedback_unavailable"}"#.utf8))
                }
                let rating = action == "useful" ? "up" : "down"
                for index in rows.indices where (rows[index]["itemId"] as? String) == id {
                    if (rows[index]["rating"] as? String) != rating { rows[index]["ratingNote"] = NSNull() }
                    rows[index]["rating"] = rating
                    rows[index]["ratedAt"] = "2026-12-13T10:00:00Z"
                }
                var saved = itemJSON(id)
                if emitsRevisions, linked.isEmpty { saved["outreachRevision"] = NSNull() }
                // As the backend: a linked write answers with the new vote's revision, unless the read-back failed.
                if emitsRevisions, !readBackFailure,
                   let rated = rows.filter({ ($0["itemId"] as? String) == id })
                       .max(by: { ($0["createdAt"] as? String ?? "") < ($1["createdAt"] as? String ?? "") }) {
                    saved["outreachRevision"] = Self.revision(rated)
                }
                return Self.json(saved)
            }
        }
        return HTTPResponse(statusCode: 404, body: Data())
    }

    private func output(_ row: [String: Any]) -> [String: Any] {
        guard emitsRevisions, !strippedRevisions.contains(row["id"] as? String ?? "") else { return row }
        var row = row
        row["revision"] = Self.revision(row)
        return row
    }

    private func conflict(_ row: [String: Any]?) -> HTTPResponse {
        var body: [String: Any] = ["error": "outreach_rating_changed"]
        if let row, !conflictOmitsCurrent { body["current"] = output(row) }
        return Self.json(body, status: 409)
    }

    private static let writeUnavailable = HTTPResponse(
        statusCode: 503, body: Data(#"{"error":"feedback_write_unavailable"}"#.utf8)
    )

    /// Any 64 hex characters that change with the rating and the note, as the backend's hash does.
    private static func revision(_ row: [String: Any]) -> String {
        let text = "\(row["rating"] as? String ?? "-")|\(row["ratingNote"] as? String ?? "-")"
        return (0..<4).map { seed -> String in
            var hash: UInt64 = 0xcbf29ce484222325 &+ UInt64(seed)
            for byte in text.utf8 { hash = (hash ^ UInt64(byte)) &* 0x100000001b3 }
            return String(format: "%016llx", hash)
        }.joined()
    }

    private func itemJSON(_ id: String, lookup: Bool = false) -> [String: Any] {
        var item: [String: Any] = [
            "id": id, "kind": "finding", "title": "T", "body": "B", "category": "todo", "urgency": "normal",
            "evidence": [Any](), "state": "new", "createdAt": "2026-11-16T09:15:00Z",
        ]
        if let feedback = findingRatings[id] { item["feedback"] = feedback }
        guard lookup, emitsRevisions else { return item }
        switch lookupMode {
        case "omitted": break
        case "unavailable": item["outreachRevisionUnavailable"] = true
        case "malformed": item["outreachRevision"] = "not-a-revision"
        default:
            let newest = rows.filter { ($0["itemId"] as? String) == id }
                .max { ($0["createdAt"] as? String ?? "") < ($1["createdAt"] as? String ?? "") }
            item["outreachRevision"] = newest.map(Self.revision) ?? NSNull()
        }
        return item
    }

    func outreachRow(_ id: String) -> OutreachRowSnapshot? {
        guard let row = rows.first(where: { ($0["id"] as? String) == id }) else { return nil }
        return OutreachRowSnapshot(rating: row["rating"] as? String, ratingNote: row["ratingNote"] as? String)
    }

    func postCount(containing fragment: String) -> Int {
        requests.filter { $0.method.rawValue.uppercased() == "POST" && $0.url.path.contains(fragment) }.count
    }

    private static func json(_ object: Any, status: Int = 200) -> HTTPResponse {
        HTTPResponse(statusCode: status, body: (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
    }
}

private struct OutreachRowSnapshot: Sendable {
    let rating: String?
    let ratingNote: String?
    subscript(key: String) -> Any? {
        switch key {
        case "rating": return rating
        case "ratingNote": return ratingNote.map { $0 as Any } ?? NSNull()
        default: return nil
        }
    }
}

private actor ActorCounter {
    private(set) var count = 0
    func add() { count += 1 }
}

private actor OwnerFakeTransport: HTTPTransport {
    private var routes: [(method: String, path: String, status: Int, body: Data)]
    private let headers: [String: [String: String]]
    private(set) var requests: [HTTPRequest] = []

    /// `headers` is keyed by "METHOD /path" and added to every answer for that route.
    init(_ routes: [(String, String, Int, Data)], headers: [String: [String: String]] = [:]) {
        self.routes = routes.map { (method: $0.0, path: $0.1, status: $0.2, body: $0.3) }
        self.headers = headers
    }

    private var holdsPatch = false
    private var held: CheckedContinuation<Void, Never>?
    var isHolding: Bool { held != nil }

    /// The next PATCH is recorded but not answered until `release()`.
    func holdNextPatch() { holdsPatch = true }

    func release() {
        held?.resume()
        held = nil
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        let method = request.method.rawValue.uppercased()
        guard let index = routes.firstIndex(where: { $0.method == method && $0.path == request.url.path }) else {
            return HTTPResponse(statusCode: 404, body: Data())
        }
        let route = routes.remove(at: index)
        if holdsPatch, method == "PATCH" {
            holdsPatch = false
            await withCheckedContinuation { held = $0 }
        }
        return HTTPResponse(statusCode: route.status, headers: headers["\(method) \(request.url.path)"] ?? [:], body: route.body)
    }
}

/// A voice settings store whose save does not answer, or apply, until the test lets it.
private actor SlowVoiceSaveServer: HTTPTransport {
    private var model = "realtime"
    private var waiting: CheckedContinuation<Void, Never>?
    private var released = false
    var isSaving: Bool { waiting != nil }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        if request.method.rawValue.uppercased() == "PATCH" {
            // A save that arrives after the release must not wait, or a failing test would hang.
            if !released { await withCheckedContinuation { waiting = $0 } }
            model = "live"
        }
        let revision = model == "live" ? VoiceSettingsWire.r2 : VoiceSettingsWire.r1
        return HTTPResponse(statusCode: 200, body: VoiceSettingsWire.settings(revision: revision, model: model))
    }

    func finishSave() {
        released = true
        waiting?.resume()
        waiting = nil
    }
}

/// The voice preferences one profile holds. Nil is not chosen there.
private struct SimulatedVoicePreferences: Sendable {
    var model: String?
    var voice: String?
    var speed: Double?
    var noise: String?
    var liveVoice: String?
    var liveReasoning: String?
}

/// A SIMULATED server with one profile of voice preferences for iPhone and Windows; noise reduction stays with each
/// device. A write from a stale revision is refused as the real one refuses it. `desktopSaves` and `desktopChooses`
/// are Windows saving.
private actor SharedVoiceModelServer: HTTPTransport {
    /// The model a Windows call would use.
    var model: String { desktop.model ?? "" }
    /// The fields of every write the iPhone sent, refused ones included.
    private(set) var written: [Set<String>] = []
    private var turnDetectionEagerness = "auto"
    private var common = SimulatedVoicePreferences()
    private var phoneNoise = "near_field"
    private var windowsNoise = "near_field"
    private var version = 1
    private var writesFail = false
    private var answersLive = false

    private var revision: String { String(format: "%064d", version) }

    /// What a Windows call would use.
    var desktop: SimulatedVoicePreferences { resolved(noise: windowsNoise) }

    private func resolved(noise: String) -> SimulatedVoicePreferences {
        SimulatedVoicePreferences(
            model: common.model ?? "realtime", voice: common.voice ?? "marin", speed: common.speed ?? 1,
            noise: noise, liveVoice: common.liveVoice ?? "marin", liveReasoning: common.liveReasoning
        )
    }

    func desktopChooses(_ choice: String) {
        desktopSaves(.init(model: choice))
    }

    func desktopSaves(_ change: SimulatedVoicePreferences) {
        apply(change, fromPhone: false)
        version += 1
    }

    /// Answers contract v4, with the Live 1.2 block.
    func offersLiveSettings() { answersLive = true }

    func setWritesFail(_ fails: Bool) { writesFail = fails }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        if request.method.rawValue.uppercased() == "PATCH" {
            if writesFail { return HTTPResponse(statusCode: 500, body: Data()) }
            let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any] ?? [:]
            written.append(Set(body.keys).subtracting(["scope", "expectedRevision"]))
            guard body["expectedRevision"] as? String == revision else {
                return HTTPResponse(statusCode: 409, body: VoiceSettingsWire.conflict(current: answer()))
            }
            turnDetectionEagerness = body["turnDetectionEagerness"] as? String ?? turnDetectionEagerness
            let live = body["live"] as? [String: Any]
            apply(
                SimulatedVoicePreferences(
                    model: body["voiceModel"] as? String,
                    voice: body["voice"] as? String, speed: body["speed"] as? Double,
                    noise: body["noiseReduction"] as? String, liveVoice: live?["voice"] as? String,
                    liveReasoning: live?["reasoningEffort"] as? String
                ),
                fromPhone: true
            )
            version += 1
        }
        return HTTPResponse(statusCode: 200, body: answer())
    }

    private func apply(_ change: SimulatedVoicePreferences, fromPhone: Bool) {
        if let model = change.model { common.model = model }
        if let voice = change.voice { common.voice = voice }
        if let speed = change.speed { common.speed = speed }
        if let voice = change.liveVoice { common.liveVoice = voice }
        if let effort = change.liveReasoning { common.liveReasoning = effort }
        if let noise = change.noise {
            if fromPhone { phoneNoise = noise } else { windowsNoise = noise }
        }
    }

    private func answer() -> Data {
        let phone = resolved(noise: phoneNoise)
        let realtime = VoiceSettingsWire.settings(
            revision: revision, model: phone.model, voice: phone.voice ?? "", speed: phone.speed ?? 1,
            shared: true, noise: phoneNoise, eagerness: turnDetectionEagerness
        )
        guard answersLive else { return realtime }
        return VoiceSettingsWire.live(
            revision: revision, voice: phone.liveVoice ?? "", reasoning: phone.liveReasoning, base: realtime
        )
    }
}

private actor OwnerTokenStore: TokenStore {
    func read() async throws -> String? { "token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private actor OwnerTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "token" }
    func requestSignIn() async {}
}
