import Foundation
import XCTest
@testable import JarvisCore

final class JarvisStatusEvidenceTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_795_053_600)

    func testMissingOrStaleEvidenceStaysUnknownInsteadOfFalseDegraded() {
        XCTAssertEqual(JarvisStatusLogic.smokeStatus(nil, now: now), .unknown)
        let entry = JarvisStatusSmokeEntry(id: "chat_canary", status: .unknown, checkedAt: "2026-11-19T01:59:00Z")
        let unknown = JarvisStatusSmoke(checkedAt: "2026-11-19T01:59:00Z", entries: [entry])
        XCTAssertEqual(JarvisStatusLogic.smokeStatus(unknown, now: now), .unknown)

        let old = JarvisStatusSmokeEntry(id: "research", status: .ok, checkedAt: "2026-11-19T01:00:00Z")
        XCTAssertEqual(
            JarvisStatusLogic.smokeStatus(
                JarvisStatusSmoke(checkedAt: "2026-11-19T01:00:00Z", entries: [old]),
                now: now
            ),
            .unknown
        )
    }

    func testStatusDistinguishesUnconfiguredIdleAndMissingLegacyResults() {
        let missing = JarvisStatusEntry(
            id: "foundry.chat", status: .down, checkedAt: "2026-11-19T02:00:00Z",
            details: ["configured": .bool(false), "reason": .string("active_engine_unconfigured")]
        )
        XCTAssertEqual(JarvisStatusLogic.reason(for: missing), .key(.statusReasonActiveEngineMissing))

        let never = JarvisStatusEntry(
            id: "foundry.voice", status: .unknown, checkedAt: "2026-11-19T02:00:00Z",
            details: ["configured": .bool(true), "runtimeProbe": .string("not_run")]
        )
        XCTAssertEqual(JarvisStatusLogic.displayStatus(for: never), .ok)
        XCTAssertNil(JarvisStatusLogic.reason(for: never))

        let stale = JarvisStatusEntry(
            id: "foundry.embeddings", status: .unknown, checkedAt: "2026-11-19T01:00:00Z",
            details: ["configured": .bool(true), "runtimeProbe": .string("stale")]
        )
        XCTAssertEqual(JarvisStatusLogic.displayStatus(for: stale), .unknown)
    }

    func testRuntimeSuccessRemainsWorkingAcrossInactivity() {
        let entry = JarvisStatusEntry(
            id: "foundry.chat", status: .ok, checkedAt: "2026-11-19T01:44:59Z",
            details: [
                "configured": .bool(true), "runtimeProbe": .string("runtime"),
                "evidence": .string("runtime-turn"), "outcome": .string("ok"),
            ]
        )
        XCTAssertEqual(JarvisStatusLogic.displayStatus(for: entry, now: now), .ok)
        XCTAssertEqual(JarvisStatusLogic.issueCount([entry], now: now), 0)
        XCTAssertEqual(
            JarvisStatusLogic.visible([entry], filter: .issues, now: now),
            []
        )
        XCTAssertNil(JarvisStatusLogic.reason(for: entry, now: now))
    }

    func testRuntimeRefusalAndEmbeddingFailureKeepTheirRealReason() {
        let refused = JarvisStatusEntry(
            id: "foundry.chat", status: .down, checkedAt: "2026-11-19T02:00:00Z",
            details: [
                "configured": .bool(true), "evidence": .string("runtime-turn"),
                "outcome": .string("failed"), "reason": .string("budget_exhausted"),
            ]
        )
        XCTAssertEqual(
            JarvisStatusLogic.reason(for: refused),
            .key(.statusReasonPiBudgetExhausted)
        )
        let embedding = JarvisStatusEntry(
            id: "foundry.embeddings", status: .degraded, checkedAt: "2026-11-19T02:00:00Z",
            details: [
                "configured": .bool(true), "evidence": .string("vault-index"),
                "outcome": .string("fallback"), "reason": .string("embedding_request_failed"),
            ]
        )
        XCTAssertEqual(
            JarvisStatusLogic.reason(for: embedding),
            .key(.statusReasonEmbeddingFailed)
        )
    }

    func testOnlyReportedFailuresSurfaceAcrossIdleAndExpiredChecks() {
        let at = "2026-11-19T01:00:00Z"
        let idle = JarvisStatusEntry(id: "runner", status: .unknown, checkedAt: at,
            details: ["healthProbe": .string("not_run"), "configured": .bool(true)])
        let staleOK = JarvisStatusEntry(id: "foundry.voice", status: .unknown, checkedAt: at,
            details: ["runtimeProbe": .string("stale"), "lastRuntimeStatus": .string("ok")])
        let staleFailure = JarvisStatusEntry(id: "foundry.chat", status: .unknown, checkedAt: at,
            details: ["runtimeProbe": .string("stale"), "lastRuntimeStatus": .string("down")])
        let degraded = JarvisStatusEntry(id: "github_app", status: .degraded, checkedAt: at)
        let locallyAged = JarvisStatusEntry(id: "foundry.chat", status: .down, checkedAt: at,
            details: ["runtimeProbe": .string("runtime")])
        XCTAssertEqual(JarvisStatusLogic.reportedIssue(for: locallyAged, now: now), .down)
        XCTAssertEqual(JarvisStatusLogic.displayStatus(for: idle, now: now), .ok)
        XCTAssertEqual(JarvisStatusLogic.displayStatus(for: staleOK, now: now), .ok)
        XCTAssertEqual(JarvisStatusLogic.displayStatus(for: staleFailure, now: now), .down)
        XCTAssertEqual(JarvisStatusLogic.visible([idle, staleOK, staleFailure, degraded], filter: .issues, now: now),
                       [staleFailure, degraded])
    }

    func testExpandedDetailUsesEvidenceNotTheRepeatedSubtitleReason() {
        let entry = JarvisStatusEntry(
            id: "foundry.chat",
            status: .down,
            checkedAt: "2026-11-19T02:00:00Z",
            details: [
                "configured": .bool(true),
                "evidence": .string("runtime-turn"),
                "outcome": .string("failed"),
                "reason": .string("budget_exhausted"),
            ]
        )
        XCTAssertEqual(JarvisStatusLogic.detailEvidence(for: entry), "Runtime turn")
        XCTAssertNotEqual(
            JarvisStatusLogic.detailEvidence(for: entry),
            String(describing: JarvisStatusLogic.reason(for: entry))
        )
    }

    func testMirrorDecodingRetainsLastRunOutcomeAndReadReason() throws {
        let data = Data("""
        {
          "state":"read-error",
          "lastSuccessAt":null,
          "lastRunAt":"2026-11-19T01:50:00Z",
          "outcome":"failed",
          "readReason":"access-denied",
          "guardReasons":["max-changed-G"],
          "changedOnGitHub":26,
          "changedOnObsidian":11,
          "deferredOnGitHub":1
        }
        """.utf8)
        let mirror = try JSONDecoder().decode(JarvisVaultMirror.self, from: data)
        XCTAssertEqual(mirror.lastRunAt, "2026-11-19T01:50:00Z")
        XCTAssertEqual(mirror.outcome, "failed")
        XCTAssertEqual(mirror.readReason, "access-denied")
        XCTAssertEqual(mirror.guardReasons, ["max-changed-G"])
        XCTAssertEqual(mirror.changedOnGitHub, 26)
        XCTAssertEqual(mirror.changedOnObsidian, 11)
        XCTAssertEqual(mirror.deferredOnGitHub, 1)
    }

    func testStatusFactsRevisionAndSmokeToServiceMapping() {
        let vaultEntry = JarvisStatusEntry(
            id: "vault_index",
            status: .ok,
            checkedAt: "2026-11-19T01:55:00Z",
            details: [
                "notes": .number(120),
                "chunks": .number(480),
                "embeddedChunks": .number(480),
                "embeddingCoveragePercent": .number(100),
            ]
        )
        let facts = JarvisStatusLogic.facts(for: vaultEntry)
        XCTAssertEqual(facts.map(\.id), ["notes", "chunks", "embeddedChunks", "embeddingCoveragePercent"])
        XCTAssertEqual(facts.last?.value, "100%")

        let commitEntry = JarvisStatusEntry(
            id: "deployed_commit",
            status: .ok,
            checkedAt: "2026-11-19T01:55:00Z",
            details: ["commit": .string("0123456789abcdef")]
        )
        let snapshot = JarvisStatusSnapshot(
            checkedAt: "2026-11-19T01:55:00Z",
            entries: [vaultEntry, commitEntry]
        )
        XCTAssertEqual(JarvisStatusLogic.deployedRevision(in: snapshot)?.commit, "0123456789abcdef")
        XCTAssertEqual(JarvisStatusLogic.healthyCount(snapshot.entries, now: now), 2)
        XCTAssertEqual(JarvisStatusLogic.serviceID(forSmokeID: "chat_canary"), "foundry.chat")
        XCTAssertEqual(JarvisStatusLogic.serviceID(forSmokeID: "vault_search"), "vault_index")
        XCTAssertEqual(JarvisStatusLogic.serviceID(forSmokeID: "github_auth"), "github_app")
        XCTAssertNil(JarvisStatusLogic.serviceID(forSmokeID: "unknown_probe"))
    }
}
