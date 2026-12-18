import Foundation
import XCTest
@testable import JarvisCore

final class JarvisOwnerControlsTests: XCTestCase {
    // MARK: Decoding is lenient and never turns "unknown" into zero or "uncovered"

    func testWatchesKeepUnknownCoverageAndLastToldHonest() throws {
        let json = """
        {"asOf":"2026-05-02T10:00:00Z","priorityCoverageStatus":"partial","derived":[
          {"id":"w1","title":"Dell XPS price","coverage":{"url":"https://example.test/x","verified":true},
           "lastTold":{"at":"2026-05-01T08:00:00Z","kind":"push"},"looksToday":3},
          {"id":"w2","title":"No data","coverage":"web"},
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
        XCTAssertEqual(snapshot.derived.map(\.id), ["w1", "w2"], "a malformed row is dropped, not fatal")
        XCTAssertEqual(snapshot.derived.first?.lastTold?.at, "2026-05-01T08:00:00Z")
        XCTAssertEqual(snapshot.derived.first?.coverage?.verified, true)
        XCTAssertEqual(snapshot.derived.last?.coverage?.text, "web")
        XCTAssertNil(snapshot.derived.last?.lastTold)
        XCTAssertNil(snapshot.derived.last?.looksToday, "missing counts stay nil, not 0")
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
        XCTAssertTrue(patch.normalized(against: saved).isEmpty, "editing back to the saved value is not a change")
        patch.startupGreetingEnabled = !saved.startupGreetingEnabled
        let normalized = patch.normalized(against: saved)
        XCTAssertNil(normalized.voice)
        XCTAssertNil(normalized.speed)
        XCTAssertEqual(normalized.startupGreetingEnabled, !saved.startupGreetingEnabled)
    }

    // MARK: Client wire

    func testVoiceWriteIsScopedToIphoneAndOnlySendsChangedFields() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, voiceJSON(revision: "r1", greeting: true)),
            ("PATCH", "/api/settings/voice", 200, voiceJSON(revision: "r2", greeting: false)),
        ])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        let saved = try await client.voiceSettings()
        var patch = JarvisVoiceSettingsPatch()
        patch.startupGreetingEnabled = false
        let write = try await client.updateVoiceSettings(patch, expectedRevision: saved.revision)
        guard case .saved(let next) = write else { return XCTFail("expected saved") }
        XCTAssertEqual(next.revision, "r2")
        let requests = await transport.requests
        XCTAssertEqual(requests[0].url.query, "scope=iphone")
        XCTAssertEqual(requests[1].url.query, "scope=iphone")
        let body = try XCTUnwrap(requests[1].body)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["scope", "expectedRevision", "startupGreetingEnabled"])
        XCTAssertEqual(object["scope"] as? String, "iphone")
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

    func testMissingRoutesReadAsUnavailableNotEmpty() async throws {
        let transport = OwnerFakeTransport([("GET", "/api/proactive/reminders", 503, Data(#"{"error":"reminders_unavailable"}"#.utf8))])
        let client = JarvisOwnerControlsClient(client: try makeClient(transport))
        do {
            _ = try await client.reminders()
            XCTFail("expected unavailable")
        } catch {
            XCTAssertEqual(JarvisInsightsFailure(error), JarvisInsightsFailure.unavailable)
        }
    }

    // MARK: Store keeps the owner's edit on conflict and failure, and the last good value on a failed read

    @MainActor
    func testBudgetConflictKeepsMyValueAndFlagsStale() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/pi-budget", 200, budgetJSON(cap: 100, revision: "r1")),
            ("PATCH", "/api/settings/pi-budget", 409, Data(#"{"error":"changed","current":"#.utf8 + budgetJSON(cap: 150, revision: "r2") + Data("}".utf8))),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadPiBudget()
        model.stageBudget(.set(120))
        let outcome = await model.commitBudget()
        XCTAssertEqual(outcome, .conflict)
        XCTAssertEqual(model.displayedBudget, 120, "my edit survives the conflict")
        XCTAssertTrue(model.isBudgetStale, "the saved value changed under me")
        XCTAssertEqual(model.piBudget.value?.effectiveCapDkk, 150)
        let blocked = await model.commitBudget()
        XCTAssertEqual(blocked, .conflict, "no write until I confirm against the new value")
        model.keepMyBudget()
        XCTAssertFalse(model.isBudgetStale)
    }

    @MainActor
    func testBudgetOutOfRangeIsRejectedWithoutARequest() async throws {
        let transport = OwnerFakeTransport([("GET", "/api/settings/pi-budget", 200, budgetJSON(cap: 100, revision: "r1"))])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadPiBudget()
        model.stageBudget(.set(5000))
        let outcome = await model.commitBudget()
        XCTAssertEqual(outcome, .invalid)
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(model.displayedBudget, 5000)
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
    func testVoiceConflictKeepsOnlyEditsStillDifferentFromNewSaved() async throws {
        let transport = OwnerFakeTransport([
            ("GET", "/api/settings/voice", 200, voiceJSON(revision: "r1", greeting: true)),
            ("PATCH", "/api/settings/voice", 409, Data(#"{"error":"voice_settings_changed","current":"#.utf8 + voiceJSON(revision: "r2", greeting: false) + Data("}".utf8))),
        ])
        let model = JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: try makeClient(transport)))
        await model.loadVoice()
        model.editVoice { $0.startupGreetingEnabled = false }
        model.editVoice { $0.speed = 0.9 }
        let outcome = await model.commitVoice()
        XCTAssertEqual(outcome, .conflict)
        XCTAssertNil(model.voiceEdit.startupGreetingEnabled, "the other device already saved the same value")
        XCTAssertEqual(model.voiceEdit.speed, 0.9)
        XCTAssertTrue(model.isVoiceStale)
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

    // MARK: Helpers

    private func voiceSettings() throws -> JarvisVoiceSettings {
        try JSONDecoder().decode(JarvisVoiceSettings.self, from: voiceJSON(revision: "r1", greeting: true))
    }

    private func voiceJSON(revision: String, greeting: Bool) -> Data {
        Data("""
        {"revision":"\(revision)","voice":"cedar","turnDetectionEagerness":"auto","startupGreetingEnabled":\(greeting),
         "noiseReduction":"near_field","interruptResponse":true,"speed":1.0}
        """.utf8)
    }

    private func budgetJSON(cap: Int, revision: String) -> Data {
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

    private func makeClient(_ transport: OwnerFakeTransport) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://api.example.invalid/api")!,
                retryPolicy: RetryPolicy(maximumRetries: 0, delay: .zero, maximumDelay: .zero)
            ),
            transport: transport,
            tokenStore: OwnerTokenStore(),
            accessTokenProvider: OwnerTokenProvider()
        )
    }
}

private actor OwnerFakeTransport: HTTPTransport {
    private var routes: [(method: String, path: String, status: Int, body: Data)]
    private(set) var requests: [HTTPRequest] = []

    init(_ routes: [(String, String, Int, Data)]) {
        self.routes = routes.map { (method: $0.0, path: $0.1, status: $0.2, body: $0.3) }
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        let method = request.method.rawValue.uppercased()
        guard let index = routes.firstIndex(where: { $0.method == method && $0.path == request.url.path }) else {
            return HTTPResponse(statusCode: 404, body: Data())
        }
        let route = routes.remove(at: index)
        return HTTPResponse(statusCode: route.status, body: route.body)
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
