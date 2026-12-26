import Foundation
import XCTest
@testable import JarvisCore

final class JarvisPiSettingsTests: XCTestCase {
    func testClientLoadsAndPatchesDedicatedPiSettingsEndpointWithExactContract() async throws {
        let initialBody: [String: Any] = [
            "model": "gpt-6-luna",
            "reasoningEffort": "medium",
            "version": "pi-v1",
            "models": ["gpt-6-luna", "gpt-6.1-terra"],
            "reasoningEffortsByModel": [
                "gpt-6-luna": ["low", "medium", "high"],
                "gpt-6.1-terra": ["medium", "high", "xhigh"],
            ],
        ]
        let updatedBody: [String: Any] = [
            "model": "gpt-6.1-terra",
            "reasoningEffort": "xhigh",
            "version": "pi-v2",
            "models": ["gpt-6-luna", "gpt-6.1-terra"],
            "reasoningEffortsByModel": [
                "gpt-6-luna": ["low", "medium", "high"],
                "gpt-6.1-terra": ["medium", "high", "xhigh"],
            ],
        ]
        let transport = PiSettingsFakeTransport([
            .response(jsonResponse(status: 200, body: initialBody)),
            .response(jsonResponse(status: 200, body: updatedBody)),
        ])
        let api = JarvisSettingsClient(
            client: try makeClient(transport: transport, tokenStore: PiSettingsTokenStore(token: "js.fixture"))
        )

        let loaded = try await api.loadPiSettings()
        XCTAssertEqual(loaded.model, "gpt-6-luna")
        XCTAssertEqual(loaded.reasoningEffort, "medium")
        XCTAssertEqual(loaded.version, "pi-v1")
        XCTAssertEqual(loaded.selectableModels, ["gpt-6-luna", "gpt-6.1-terra"])
        XCTAssertEqual(loaded.reasoningEfforts(for: "gpt-6.1-terra"), ["medium", "high", "xhigh"])

        let saved = try await api.savePiSettings(
            JarvisPiSettingsPatch(
                model: "gpt-6.1-terra",
                reasoningEffort: "xhigh",
                expectedVersion: "pi-v1"
            )
        )
        XCTAssertEqual(saved.model, "gpt-6.1-terra")
        XCTAssertEqual(saved.reasoningEffort, "xhigh")
        XCTAssertEqual(saved.version, "pi-v2")

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0].method, .get)
        XCTAssertEqual(requests[0].url.path, "/api/settings/pi")
        XCTAssertEqual(requests[1].method, .patch)
        XCTAssertEqual(requests[1].url.path, "/api/settings/pi")

        let patchJSON = try XCTUnwrap(
            JSONSerialization.jsonObject(with: try XCTUnwrap(requests[1].body)) as? [String: String]
        )
        XCTAssertEqual(patchJSON, [
            "model": "gpt-6.1-terra",
            "reasoningEffort": "xhigh",
            "expectedVersion": "pi-v1",
        ])
    }

    func testPatchNeverAutoRetriesOnTransientOrTransportFailures() async throws {
        let failures: [PiSettingsFakeTransport.Stub] = [
            .response(jsonResponse(status: 503, body: ["error": "Unavailable", "code": "unavailable"])),
            .response(jsonResponse(status: 500, body: ["error": "Internal error"])),
            .failure(.timedOut),
            .failure(.network),
        ]
        for stub in failures {
            let transport = PiSettingsFakeTransport([stub])
            let api = JarvisSettingsClient(
                client: try makeClient(
                    transport: transport,
                    tokenStore: PiSettingsTokenStore(token: "js.fixture"),
                    retryPolicy: RetryPolicy(maximumRetries: 3, delay: .zero, maximumDelay: .zero)
                )
            )
            do {
                _ = try await api.savePiSettings(
                    JarvisPiSettingsPatch(model: "m1", reasoningEffort: "high", expectedVersion: "v1")
                )
                XCTFail("Expected PATCH failure")
            } catch {
                let requests = await transport.recordedRequests()
                XCTAssertEqual(requests.count, 1, "PATCH must never auto-retry")
                XCTAssertEqual(requests.first?.method, .patch)
            }
        }
    }

    func testValidationRejectsInvalidTokensAndNeverUsesHardcodedLists() throws {
        let valid = JarvisPiSettingsResponse(
            model: "custom-model-a",
            reasoningEffort: "minimal",
            version: "v-custom",
            models: ["custom-model-a", "custom-model-b", "custom-model-a"],
            reasoningEffortsByModel: [
                "custom-model-a": ["minimal", "high", "minimal"],
                "custom-model-b": ["low"],
            ]
        )
        try JarvisPiSettingsLogic.validateResponse(valid)
        XCTAssertEqual(valid.selectableModels, ["custom-model-a", "custom-model-b"])
        XCTAssertEqual(valid.reasoningEfforts(for: "custom-model-a"), ["minimal", "high"])
        XCTAssertEqual(valid.reasoningEfforts(for: "unknown-model"), [])

        let invalidResponses: [JarvisPiSettingsResponse] = [
            JarvisPiSettingsResponse(
                model: " ",
                reasoningEffort: "high",
                version: "v1",
                models: ["m1"],
                reasoningEffortsByModel: ["m1": ["high"]]
            ),
            JarvisPiSettingsResponse(
                model: "m1",
                reasoningEffort: "",
                version: "v1",
                models: ["m1"],
                reasoningEffortsByModel: ["m1": ["high"]]
            ),
            JarvisPiSettingsResponse(
                model: "m1",
                reasoningEffort: "high",
                version: "   ",
                models: ["m1"],
                reasoningEffortsByModel: ["m1": ["high"]]
            ),
            JarvisPiSettingsResponse(
                model: "m1",
                reasoningEffort: "high",
                version: "v1",
                models: ["m1", " "],
                reasoningEffortsByModel: ["m1": ["high"]]
            ),
            JarvisPiSettingsResponse(
                model: "m1",
                reasoningEffort: "high",
                version: "v1",
                models: ["m1"],
                reasoningEffortsByModel: ["m1": ["high\n"]]
            ),
        ]
        for invalid in invalidResponses {
            XCTAssertThrowsError(try JarvisPiSettingsLogic.validateResponse(invalid)) { error in
                XCTAssertEqual(error as? JarvisSettingsClientError, .invalidResponse)
            }
        }

        XCTAssertThrowsError(
            try JarvisPiSettingsLogic.validatePatch(
                JarvisPiSettingsPatch(model: "", reasoningEffort: "high", expectedVersion: "v1")
            )
        ) { error in
            XCTAssertEqual(error as? JarvisSettingsClientError, .invalidRequest)
        }
    }

    @MainActor
    func testModelStagesChoicesRestrictsEffortByModelAndWritesOnlyOnExplicitSave() async {
        let initial = sampleResponse(
            model: "model-alpha",
            effort: "low",
            version: "v1",
            models: ["model-alpha", "model-beta", "model-empty"],
            efforts: [
                "model-alpha": ["low", "medium"],
                "model-beta": ["high", "xhigh"],
                "model-empty": [],
            ]
        )
        let savedAfterPatch = sampleResponse(
            model: "model-beta",
            effort: "xhigh",
            version: "v2",
            models: ["model-alpha", "model-beta", "model-empty"],
            efforts: [
                "model-alpha": ["low", "medium"],
                "model-beta": ["high", "xhigh"],
                "model-empty": [],
            ]
        )
        let fixedDate = Date(timeIntervalSince1970: 1_770_000_000)
        let recorder = PiTestRecorder(loads: [.success(initial)], saves: [.success(savedAfterPatch)])
        var onSavedCount = 0

        let model = JarvisPiSettingsModel(
            loader: { try await recorder.nextLoad() },
            saver: { patch in try await recorder.nextSave(patch) },
            onSaved: { onSavedCount += 1 },
            now: { fixedDate }
        )

        await model.load()
        XCTAssertEqual(model.loadState, .loaded)
        XCTAssertEqual(model.saved, initial)
        XCTAssertEqual(model.stagedModel, "model-alpha")
        XCTAssertEqual(model.stagedReasoningEffort, "low")
        XCTAssertFalse(model.hasStagedChanges)
        XCTAssertFalse(model.canSave)
        let initialPatches = await recorder.recordedPatches()
        XCTAssertTrue(initialPatches.isEmpty)

        // Switching to a model that does not support "low" restricts effort to its allowed list.
        model.selectModel("model-beta")
        XCTAssertEqual(model.stagedModel, "model-beta")
        XCTAssertEqual(model.stagedReasoningEffort, "high")
        XCTAssertEqual(model.availableReasoningEfforts, ["high", "xhigh"])
        XCTAssertEqual(model.saved?.model, "model-alpha")
        XCTAssertEqual(model.saved?.reasoningEffort, "low")
        XCTAssertTrue(model.hasStagedChanges)
        XCTAssertTrue(model.canSave)

        // Disallowed effort for selected model is ignored.
        model.selectReasoningEffort("low")
        XCTAssertEqual(model.stagedReasoningEffort, "high")

        // Model with no advertised efforts cannot be saved.
        model.selectModel("model-empty")
        XCTAssertEqual(model.stagedReasoningEffort, "")
        XCTAssertFalse(model.canSave)

        // Returning to saved model restores saved effort; discard also never writes.
        model.selectModel("model-alpha")
        XCTAssertEqual(model.stagedReasoningEffort, "low")
        XCTAssertFalse(model.hasStagedChanges)

        model.selectModel("model-beta")
        model.selectReasoningEffort("xhigh")
        model.discardStagedChanges()
        XCTAssertEqual(model.stagedModel, "model-alpha")
        XCTAssertEqual(model.stagedReasoningEffort, "low")
        let patchesBeforeSave = await recorder.recordedPatches()
        XCTAssertTrue(patchesBeforeSave.isEmpty)

        // Explicit save sends exactly one PATCH with expectedVersion and updates verified state.
        model.selectModel("model-beta")
        model.selectReasoningEffort("xhigh")
        await model.save()
        let patchesAfterSave = await recorder.recordedPatches()
        XCTAssertEqual(patchesAfterSave, [
            JarvisPiSettingsPatch(model: "model-beta", reasoningEffort: "xhigh", expectedVersion: "v1"),
        ])
        XCTAssertEqual(model.saved, savedAfterPatch)
        XCTAssertEqual(model.stagedModel, "model-beta")
        XCTAssertEqual(model.stagedReasoningEffort, "xhigh")
        XCTAssertFalse(model.hasStagedChanges)
        XCTAssertEqual(model.saveOutcome, .saved(fixedDate))
        XCTAssertEqual(onSavedCount, 1)
    }

    @MainActor
    func testDifferentPairInSaveResponseRequiresReadback() async {
        let initial = sampleResponse(model: "m", effort: "low", version: "v1",
                                     models: ["m"], efforts: ["m": ["low", "high"]])
        let recorder = PiTestRecorder(loads: [.success(initial), .success(initial)], saves: [.success(initial)])
        let model = JarvisPiSettingsModel(loader: { try await recorder.nextLoad() },
                                          saver: { try await recorder.nextSave($0) })
        await model.load()
        model.selectReasoningEffort("high")
        await model.save()
        XCTAssertEqual(model.saveOutcome, .notAppliedAfterUnknownEffect)
        XCTAssertEqual(model.saved, initial)
        XCTAssertTrue(model.hasStagedChanges)
    }

    @MainActor
    func testMissingOrOlderBackendEntersUnsupportedWithoutFalseSuccess() async {
        let unsupportedErrors: [JarvisSettingsClientError] = [
            .notFound,
            .httpStatus(404),
            .httpStatus(405),
            .httpStatus(501),
            .serverError(status: 404, message: "Not found", code: nil),
            .serverError(status: 405, message: "Method not allowed", code: nil),
            .serverError(status: 501, message: "Not implemented", code: nil),
            .webPageResponse,
            .emptyResponse,
            .invalidResponse,
        ]
        for clientError in unsupportedErrors {
            let recorder = PiTestRecorder(
                loads: [.failure(clientError)],
                saves: [.failure(JarvisSettingsClientError.notFound)]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            XCTAssertEqual(model.loadState, .unsupported, "Expected unsupported for \(clientError)")
            XCTAssertNil(model.saved)
            XCTAssertFalse(model.canSave)
            await model.save()
            let patches = await recorder.recordedPatches()
            XCTAssertTrue(patches.isEmpty)
        }
    }

    @MainActor
    func testConflictRefreshesOnceWithoutRetryingPatch() async {
        let v1 = sampleResponse(model: "m1", effort: "low", version: "v1")
        let v2Different = sampleResponse(model: "m1", effort: "medium", version: "v2")
        let v2Matching = sampleResponse(model: "m2", effort: "high", version: "v2")

        // Case 1: Structured 409 refreshes to different server value without retrying PATCH.
        do {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .success(v2Different)],
                saves: [.failure(JarvisSettingsClientError.serverError(status: 409, message: "Stale version", code: "conflict"))]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()
            let patches = await recorder.recordedPatches()
            let loads = await recorder.loadCount()
            XCTAssertEqual(patches.count, 1)
            XCTAssertEqual(loads, 2)
            XCTAssertEqual(model.saved, v2Different)
            XCTAssertEqual(model.stagedModel, "m1")
            XCTAssertEqual(model.stagedReasoningEffort, "medium")
            XCTAssertFalse(model.needsRefresh)
            XCTAssertEqual(model.saveOutcome, .conflictRefreshed(alreadyMatches: false))
        }

        // Case 2: 409 where refreshed server state already matches staged pair.
        do {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .success(v2Matching)],
                saves: [.failure(JarvisSettingsClientError.conflict)]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()
            let patches = await recorder.recordedPatches()
            XCTAssertEqual(patches.count, 1)
            XCTAssertEqual(model.saved, v2Matching)
            XCTAssertEqual(model.saveOutcome, .conflictRefreshed(alreadyMatches: true))
        }

        // Case 3: 409 whose readback fails blocks saving until manual refresh.
        do {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .failure(JarvisSettingsClientError.offline)],
                saves: [.failure(JarvisSettingsClientError.httpStatus(409))]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()
            let patches = await recorder.recordedPatches()
            XCTAssertEqual(patches.count, 1)
            XCTAssertTrue(model.needsRefresh)
            XCTAssertFalse(model.canSave)
            XCTAssertEqual(model.saveOutcome, .conflictRefreshFailed)
        }
    }

    @MainActor
    func testUnknownEffectPatchFailureReadsBackOnceWithoutRetryingPatch() async {
        let v1 = sampleResponse(model: "m1", effort: "low", version: "v1")
        let v2Applied = sampleResponse(model: "m2", effort: "high", version: "v2")
        let v2Other = sampleResponse(model: "m1", effort: "medium", version: "v2")
        let fixedDate = Date(timeIntervalSince1970: 1_770_000_123)

        // Outcome A: Server applied the change before connection dropped -> confirmed by readback.
        do {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .success(v2Applied)],
                saves: [.failure(JarvisSettingsClientError.timedOut)]
            )
            var onSavedCount = 0
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) },
                onSaved: { onSavedCount += 1 },
                now: { fixedDate }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()
            let patches = await recorder.recordedPatches()
            XCTAssertEqual(patches.count, 1)
            XCTAssertEqual(model.saved, v2Applied)
            XCTAssertEqual(model.stagedModel, "m2")
            XCTAssertEqual(model.stagedReasoningEffort, "high")
            XCTAssertFalse(model.needsRefresh)
            XCTAssertEqual(model.saveOutcome, .confirmedByReadback(fixedDate))
            XCTAssertEqual(onSavedCount, 1)
        }

        // Outcome B: Readback shows a newer version with a different pair -> sync to server truth.
        do {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .success(v2Other)],
                saves: [.failure(JarvisSettingsClientError.unavailable)]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()
            let patches = await recorder.recordedPatches()
            XCTAssertEqual(patches.count, 1)
            XCTAssertEqual(model.saved, v2Other)
            XCTAssertEqual(model.stagedModel, "m1")
            XCTAssertEqual(model.stagedReasoningEffort, "medium")
            XCTAssertEqual(model.saveOutcome, .reconciledDifferentAfterUnknownEffect)
        }

        // Outcome C: Readback shows unchanged version -> not applied, keep valid staged draft.
        do {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .success(v1)],
                saves: [.failure(JarvisSettingsClientError.offline)]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()
            let patches = await recorder.recordedPatches()
            XCTAssertEqual(patches.count, 1)
            XCTAssertEqual(model.saved, v1)
            XCTAssertEqual(model.stagedModel, "m2")
            XCTAssertEqual(model.stagedReasoningEffort, "high")
            XCTAssertFalse(model.needsRefresh)
            XCTAssertTrue(model.canSave)
            XCTAssertEqual(model.saveOutcome, .notAppliedAfterUnknownEffect)
        }

        // Outcome D: Readback also fails -> unknown effect unverified, block Save until manual Refresh.
        do {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .failure(JarvisSettingsClientError.offline), .success(v2Applied)],
                saves: [.failure(JarvisSettingsClientError.httpStatus(502))]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()
            let patches = await recorder.recordedPatches()
            XCTAssertEqual(patches.count, 1)
            XCTAssertEqual(model.saved, v1)
            XCTAssertTrue(model.needsRefresh)
            XCTAssertFalse(model.canSave)
            XCTAssertEqual(model.saveOutcome, .unknownEffectUnverified)

            // Manual refresh recovers and clears needsRefresh.
            await model.load(force: true)
            XCTAssertFalse(model.needsRefresh)
            XCTAssertEqual(model.saved, v2Applied)
            XCTAssertEqual(model.stagedModel, "m2")
            XCTAssertEqual(model.stagedReasoningEffort, "high")
            XCTAssertEqual(model.saveOutcome, .none)
        }
    }

    @MainActor
    func testDefiniteRejectionAuthFailureAndForceRefreshDraftPreservation() async {
        let v1 = sampleResponse(model: "m1", effort: "low", version: "v1")
        let v2 = sampleResponse(model: "m2", effort: "high", version: "v2")

        // Definite 422 rejection keeps staged draft and never performs readback or retry.
        do {
            let recorder = PiTestRecorder(
                loads: [.success(v1)],
                saves: [.failure(
                    JarvisSettingsClientError.serverError(
                        status: 422,
                        message: "Effort xhigh is not supported for m2",
                        code: "invalid_reasoning_effort"
                    )
                )]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()
            let loads = await recorder.loadCount()
            let patches = await recorder.recordedPatches()
            XCTAssertEqual(loads, 1)
            XCTAssertEqual(patches.count, 1)
            XCTAssertEqual(model.stagedModel, "m2")
            XCTAssertEqual(model.saveOutcome, .rejected("Effort xhigh is not supported for m2"))
        }

        // 403 notOwner disables saving, reverts staged draft, and invokes onFailure.
        do {
            let recorder = PiTestRecorder(
                loads: [.success(v1)],
                saves: [.failure(JarvisSettingsClientError.notOwner)]
            )
            var failures: [JarvisSettingsClientError] = []
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) },
                onFailure: { error in
                    if let settingsError = error as? JarvisSettingsClientError {
                        failures.append(settingsError)
                    }
                }
            )
            await model.load()
            model.selectModel("m2")
            await model.save()
            XCTAssertTrue(model.readOnly)
            XCTAssertFalse(model.canSave)
            XCTAssertEqual(model.stagedModel, "m1")
            XCTAssertEqual(model.saveOutcome, .readOnly)
            XCTAssertEqual(failures, [.notOwner])
        }

        // Force refresh with unchanged version preserves valid staged draft; new version syncs to server truth.
        do {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .success(v1), .success(v2)],
                saves: []
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")

            await model.load(force: true)
            XCTAssertEqual(model.stagedModel, "m2")
            XCTAssertEqual(model.stagedReasoningEffort, "high")

            await model.load(force: true)
            XCTAssertEqual(model.saved, v2)
            XCTAssertEqual(model.stagedModel, "m2")
            XCTAssertEqual(model.stagedReasoningEffort, "high")
        }
    }

    @MainActor
    func testBackgroundSelectionUsesItsOwnRouteBeforeAnythingIsChosen() async throws {
        let transport = PiSettingsFakeTransport([
            .response(jsonResponse(status: 200, body: backgroundBody(
                model: NSNull(), effort: NSNull(), version: "bg-v1.e1",
                health: ["status": "degraded", "reason": "no_model", "consecutiveFailures": 0]
            ))),
            .response(jsonResponse(status: 200, body: backgroundBody(
                model: "m1", effort: "low", version: "bg-v2.e1",
                health: ["status": "unknown", "consecutiveFailures": 0]
            ))),
        ])
        let api = JarvisSettingsClient(
            client: try makeClient(transport: transport, tokenStore: PiSettingsTokenStore(token: "js.fixture"))
        )
        let model = JarvisPiSettingsModel.background(client: api)

        await model.load()
        XCTAssertEqual(model.saved?.model, "")
        XCTAssertFalse(model.canSave)
        model.selectModel("m1")
        XCTAssertEqual(model.stagedReasoningEffort, "low")
        await model.save()

        XCTAssertEqual(model.saved?.model, "m1")
        XCTAssertEqual(model.saved?.health?.status, "unknown")
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.get, .patch])
        XCTAssertEqual(requests.map(\.url.path), ["/api/settings/pi/background", "/api/settings/pi/background"])
    }

    @MainActor
    func testBackgroundRollbackHidesTheSelectionAndReportsADroppedChange() async throws {
        let available = backgroundBody(
            model: "m1", effort: "low", version: "bg-v1.e1", health: ["status": "ok", "consecutiveFailures": 0]
        )
        let transport = PiSettingsFakeTransport([
            .response(jsonResponse(status: 200, body: available)),
            .response(jsonResponse(status: 200, body: ["available": false])),
            .response(jsonResponse(status: 200, body: available)),
        ])
        let api = JarvisSettingsClient(
            client: try makeClient(transport: transport, tokenStore: PiSettingsTokenStore(token: "js.fixture"))
        )
        let model = JarvisPiSettingsModel.background(client: api)
        await model.load()
        model.selectReasoningEffort("medium")

        await model.load(force: true)
        XCTAssertEqual(model.loadState, .unsupported)
        XCTAssertNil(model.saved)
        XCTAssertTrue(model.droppedStagedChange)
        XCTAssertTrue(model.sharesChatAssignment)

        await model.load(force: true)
        XCTAssertFalse(model.sharesChatAssignment)
        XCTAssertEqual(model.saved?.model, "m1")
        XCTAssertFalse(model.droppedStagedChange)
        XCTAssertFalse(model.hasStagedChanges)
    }

    func testBackgroundHealthSaysWhatIsWrong() {
        func describe(_ health: JarvisPiBackgroundHealth, hasModel: Bool = true) -> String {
            JarvisPiSettingsLogic.healthDescription(health, hasModel: hasModel, time: { _ in "T" })
        }
        let noModel = JarvisPiBackgroundHealth(status: "degraded", reason: "no_model")
        XCTAssertEqual(describe(noModel, hasModel: false), JarvisSettingsLocalization.string(.piHealthNoModel))
        XCTAssertEqual(describe(noModel), JarvisSettingsLocalization.string(.piHealthNotOffered))
        XCTAssertEqual(
            describe(JarvisPiBackgroundHealth(
                status: "degraded", reason: "failures", consecutiveFailures: 2, lastFailureAt: "x"
            )),
            "2 attempts in a row have failed. Waiting changes are kept. Last failure T."
        )
        XCTAssertEqual(
            describe(JarvisPiBackgroundHealth(status: "ok", lastSuccessAt: "x")),
            "Last answer T."
        )
        XCTAssertEqual(JarvisPiSettingsLogic.formattedHealthTime("not a time"), "not a time")
        let timestamp = "2026-12-25T06:00:00.000Z"
        XCTAssertNotEqual(JarvisPiSettingsLogic.formattedHealthTime(timestamp), timestamp)
    }

    func testPiLocalizationKeysResolveAndUnrelatedSettingsRolesRemainIntact() async throws {
        let keys: [JarvisSettingsLocalizationKey] = [
            .minimal,
            .extraHigh,
            .piSectionTitle,
            .piSectionNote,
            .piVerifiedAssignment,
            .piVerifiedNote,
            .piLastKnownAssignment,
            .piLastKnownNote,
            .piModel,
            .piReasoning,
            .piReasoningNote,
            .piSaveAction,
            .piLoading,
            .piUnavailableTitle,
            .piUnavailableNote,
            .piNoModelsAvailable,
            .piNoReasoningAvailable,
            .piStagedHint,
            .piConfirmedByReadback,
            .piConflictRefreshed,
            .piConflictAlreadyMatches,
            .piConflictRefreshFailed,
            .piReconciledDifferent,
            .piNotAppliedAfterInterruption,
            .piUnknownEffectUnverified,
            .piSaveRejected,
            .piRefreshFailed,
            .piChatNote,
            .piBackgroundNote,
            .piNotChosen,
            .piChooseModel,
            .piChooseEffort,
            .piChooseModelFirst,
            .piDroppedChange,
            .piHealthTitle,
            .piHealthStatusOk,
            .piHealthStatusDegraded,
            .piHealthStatusUnknown,
            .piHealthStatusOff,
            .piHealthNoModel,
            .piHealthNotOffered,
            .piHealthNotPriced,
            .piHealthOneFailure,
            .piHealthFailures,
            .piHealthLastFailure,
            .piHealthLastAnswer,
            .piHealthNoProblems,
            .piHealthNoAnswer,
            .piHealthOff,
        ]
        for key in keys {
            let localized = JarvisSettingsLocalization.string(key)
            XCTAssertFalse(localized.isEmpty, "Missing localization for \(key.rawValue)")
            XCTAssertNotEqual(localized, key.rawValue, "Key \(key.rawValue) fell back to raw key")
        }

        // Loading /settings/pi never alters /settings roles (chat, vision, codex, etc.).
        let settingsPayload: [String: Any] = [
            "settings": [
                "roles": [
                    "chat": ["model": "gpt-5.4", "reasoningEffort": "medium"],
                    "vision": ["model": "gpt-5.4"],
                    "codex": ["model": "gpt-5.3-codex", "reasoningEffort": "high"],
                ],
            ],
            "options": [
                "roles": [
                    "chat": ["models": ["gpt-5.4"], "reasoningEfforts": ["low", "medium", "high"]],
                ],
            ],
            "credentials": [],
        ]
        let piPayload: [String: Any] = [
            "model": "gpt-6.1-terra",
            "reasoningEffort": "high",
            "version": "pi-v1",
            "models": ["gpt-6.1-terra"],
            "reasoningEffortsByModel": ["gpt-6.1-terra": ["high"]],
        ]
        let transport = PiSettingsFakeTransport([
            .response(jsonResponse(status: 200, body: settingsPayload)),
            .response(jsonResponse(status: 200, body: piPayload)),
        ])
        let api = JarvisSettingsClient(
            client: try makeClient(transport: transport, tokenStore: PiSettingsTokenStore(token: "js.fixture"))
        )

        let generalSettings = try await api.loadSettings()
        let piSettings = try await api.loadPiSettings()
        XCTAssertEqual(generalSettings.settings["roles"]?["chat"]?["model"]?.stringValue, "gpt-5.4")
        XCTAssertEqual(generalSettings.settings["roles"]?["codex"]?["model"]?.stringValue, "gpt-5.3-codex")
        XCTAssertEqual(piSettings.model, "gpt-6.1-terra")

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.url.path), ["/api/settings", "/api/settings/pi"])
    }

    @MainActor
    func testRateLimitedMapsToHttp429AcrossClientAndLogicWithoutFalseUnsupported() async throws {
        XCTAssertEqual(
            JarvisPiSettingsLogic.normalizeError(JarvisClientError.rateLimited(retryAfter: .seconds(5))),
            .httpStatus(429)
        )
        XCTAssertFalse(JarvisPiSettingsLogic.isUnsupportedOnLoad(.httpStatus(429)))
        XCTAssertFalse(JarvisPiSettingsLogic.isMissingRouteStatus(.httpStatus(429)))

        // Client GET /settings/pi on HTTP 429 throws .httpStatus(429), not .invalidResponse.
        let getTransport = PiSettingsFakeTransport([
            .response(HTTPResponse(statusCode: 429, headers: ["Retry-After": "120"], body: Data())),
        ])
        let getApi = JarvisSettingsClient(
            client: try makeClient(
                transport: getTransport,
                tokenStore: PiSettingsTokenStore(token: "js.fixture"),
                retryPolicy: RetryPolicy(maximumRetries: 0, delay: .zero, maximumDelay: .zero)
            )
        )
        do {
            _ = try await getApi.loadPiSettings()
            XCTFail("Expected HTTP 429 error")
        } catch let error as JarvisSettingsClientError {
            XCTAssertEqual(error, .httpStatus(429))
        }

        // Initial load on 429 enters .failed(.httpStatus(429)), never .unsupported.
        let initialModel = JarvisPiSettingsModel(
            loader: { throw JarvisClientError.rateLimited(retryAfter: .seconds(30)) },
            saver: { _ in XCTFail("Must not save"); throw JarvisSettingsClientError.offline }
        )
        await initialModel.load()
        XCTAssertEqual(initialModel.loadState, .failed(.httpStatus(429)))
        XCTAssertNil(initialModel.saved)

        // Client PATCH /settings/pi on HTTP 429 throws .httpStatus(429) and never retries.
        let patchTransport = PiSettingsFakeTransport([
            .response(HTTPResponse(statusCode: 429, headers: ["Retry-After": "5"], body: Data())),
        ])
        let patchApi = JarvisSettingsClient(
            client: try makeClient(
                transport: patchTransport,
                tokenStore: PiSettingsTokenStore(token: "js.fixture"),
                retryPolicy: RetryPolicy(maximumRetries: 3, delay: .zero, maximumDelay: .zero)
            )
        )
        do {
            _ = try await patchApi.savePiSettings(
                JarvisPiSettingsPatch(model: "m2", reasoningEffort: "high", expectedVersion: "v1")
            )
            XCTFail("Expected HTTP 429 error")
        } catch let error as JarvisSettingsClientError {
            XCTAssertEqual(error, .httpStatus(429))
        }
        let patchRequests = await patchTransport.recordedRequests()
        XCTAssertEqual(patchRequests.count, 1)
        XCTAssertEqual(patchRequests.first?.method, .patch)
    }

    @MainActor
    func testPostVerificationManualRefreshPreservesSavedExceptMissingRouteStatuses() async {
        let v1 = sampleResponse(model: "m1", effort: "low", version: "v1")
        let preservedErrors: [JarvisSettingsClientError] = [
            .httpStatus(429),
            .invalidResponse,
            .emptyResponse,
            .webPageResponse,
            .offline,
            .timedOut,
            .unavailable,
            .httpStatus(502),
        ]
        for clientError in preservedErrors {
            let recorder = PiTestRecorder(loads: [.success(v1), .failure(clientError)], saves: [])
            var reported: [JarvisSettingsClientError] = []
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) },
                onFailure: { error in
                    if let settingsError = error as? JarvisSettingsClientError {
                        reported.append(settingsError)
                    }
                }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")

            await model.load(force: true)
            XCTAssertEqual(model.loadState, .loaded, "Must not mark unsupported on \(clientError)")
            XCTAssertEqual(model.saved, v1)
            XCTAssertEqual(model.stagedModel, "m2")
            XCTAssertEqual(model.stagedReasoningEffort, "high")
            XCTAssertEqual(model.refreshError, clientError)
            XCTAssertTrue(model.isShowingLastKnownAssignment)
            XCTAssertEqual(reported, [clientError])
        }

        // Only verified missing-route statuses (404/405/501) may mark unsupported after a verified load.
        let missingRouteErrors: [JarvisSettingsClientError] = [
            .notFound,
            .httpStatus(404),
            .httpStatus(405),
            .httpStatus(501),
            .serverError(status: 404, message: "Not found", code: nil),
            .serverError(status: 405, message: "Method not allowed", code: nil),
            .serverError(status: 501, message: "Not implemented", code: nil),
        ]
        for missingError in missingRouteErrors {
            let recorder = PiTestRecorder(loads: [.success(v1), .failure(missingError)], saves: [])
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            await model.load(force: true)
            XCTAssertEqual(model.loadState, .unsupported, "Expected unsupported for \(missingError)")
            XCTAssertNil(model.saved)
            XCTAssertEqual(model.saveOutcome, .unsupported)
        }

        // 403 on manual refresh preserves last-known saved assignment and enters read-only mode.
        do {
            let recorder = PiTestRecorder(loads: [.success(v1), .failure(JarvisSettingsClientError.notOwner)], saves: [])
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            await model.load(force: true)
            XCTAssertEqual(model.loadState, .loaded)
            XCTAssertEqual(model.saved, v1)
            XCTAssertTrue(model.readOnly)
            XCTAssertEqual(model.refreshError, .notOwner)
            XCTAssertTrue(model.isShowingLastKnownAssignment)
            XCTAssertFalse(model.canSave)
        }
    }

    @MainActor
    func testConflictAndUnknownEffectReadbackPreserveSavedThroughNonMissingRouteFailuresAndBlockReset() async {
        let v1 = sampleResponse(model: "m1", effort: "low", version: "v1")
        let nonMissingRouteReadbackErrors: [JarvisSettingsClientError] = [
            .httpStatus(429),
            .invalidResponse,
            .emptyResponse,
            .webPageResponse,
            .offline,
            .timedOut,
        ]

        // 409 conflict readback failures preserve saved, surface conflictRefreshFailed, never retry PATCH, and block Reset.
        for readbackError in nonMissingRouteReadbackErrors {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .failure(readbackError)],
                saves: [.failure(JarvisSettingsClientError.conflict)]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()

            let patches = await recorder.recordedPatches()
            XCTAssertEqual(patches.count, 1, "Must never retry PATCH after 409")
            XCTAssertEqual(model.loadState, .loaded, "Must not mark unsupported on conflict readback \(readbackError)")
            XCTAssertEqual(model.saved, v1)
            XCTAssertTrue(model.needsRefresh)
            XCTAssertEqual(model.refreshError, readbackError)
            XCTAssertTrue(model.isShowingLastKnownAssignment)
            XCTAssertEqual(model.saveOutcome, .conflictRefreshFailed)
            XCTAssertFalse(model.canSave)

            // Reset must be blocked while needsRefresh is true so stale saved data cannot appear current.
            model.discardStagedChanges()
            XCTAssertEqual(model.stagedModel, "m2")
            XCTAssertEqual(model.stagedReasoningEffort, "high")
            XCTAssertTrue(model.needsRefresh)
            XCTAssertEqual(model.saveOutcome, .conflictRefreshFailed)
        }

        // Unknown-effect PATCH readback failures preserve saved, surface unknownEffectUnverified, never retry PATCH, and block Reset.
        for readbackError in nonMissingRouteReadbackErrors {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .failure(readbackError)],
                saves: [.failure(JarvisSettingsClientError.httpStatus(429))]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()

            let patches = await recorder.recordedPatches()
            XCTAssertEqual(patches.count, 1, "Must never retry PATCH after unknown effect")
            XCTAssertEqual(model.loadState, .loaded, "Must not mark unsupported on unknown-effect readback \(readbackError)")
            XCTAssertEqual(model.saved, v1)
            XCTAssertTrue(model.needsRefresh)
            XCTAssertEqual(model.refreshError, readbackError)
            XCTAssertTrue(model.isShowingLastKnownAssignment)
            XCTAssertEqual(model.saveOutcome, .unknownEffectUnverified)
            XCTAssertFalse(model.canSave)

            model.discardStagedChanges()
            XCTAssertEqual(model.stagedModel, "m2")
            XCTAssertEqual(model.stagedReasoningEffort, "high")
            XCTAssertTrue(model.needsRefresh)
            XCTAssertEqual(model.saveOutcome, .unknownEffectUnverified)
        }

        // Verified missing-route status (405) on conflict/unknown-effect readback does mark unsupported.
        for saveError in [JarvisSettingsClientError.conflict, JarvisSettingsClientError.timedOut] {
            let recorder = PiTestRecorder(
                loads: [.success(v1), .failure(JarvisSettingsClientError.httpStatus(405))],
                saves: [.failure(saveError)]
            )
            let model = JarvisPiSettingsModel(
                loader: { try await recorder.nextLoad() },
                saver: { patch in try await recorder.nextSave(patch) }
            )
            await model.load()
            model.selectModel("m2")
            model.selectReasoningEffort("high")
            await model.save()
            XCTAssertEqual(model.loadState, .unsupported)
            XCTAssertNil(model.saved)
            XCTAssertEqual(model.saveOutcome, .unsupported)
        }
    }

    @MainActor
    func testCancelledManualRefreshDoesNotReportOfflineOrClearPriorRefreshError() async throws {
        // Client propagates CancellationError instead of mapping it to .offline.
        let cancelTransport = PiSettingsFakeTransport([.cancelled])
        let api = JarvisSettingsClient(
            client: try makeClient(transport: cancelTransport, tokenStore: PiSettingsTokenStore(token: "js.fixture"))
        )
        do {
            _ = try await api.loadPiSettings()
            XCTFail("Expected CancellationError")
        } catch is CancellationError {
            // Expected.
        }

        let v1 = sampleResponse(model: "m1", effort: "low", version: "v1")
        var reported: [Error] = []
        let recorder = PiTestRecorder(
            loads: [
                .success(v1),
                .failure(CancellationError()),
                .failure(JarvisSettingsClientError.httpStatus(429)),
                .failure(URLError(.cancelled)),
            ],
            saves: []
        )
        let model = JarvisPiSettingsModel(
            loader: { try await recorder.nextLoad() },
            saver: { patch in try await recorder.nextSave(patch) },
            onFailure: { error in reported.append(error) }
        )

        await model.load()
        XCTAssertEqual(model.saved, v1)
        XCTAssertNil(model.refreshError)

        // Cancelled manual refresh must not report offline or set refreshError.
        await model.load(force: true)
        XCTAssertEqual(model.loadState, .loaded)
        XCTAssertEqual(model.saved, v1)
        XCTAssertNil(model.refreshError)
        XCTAssertFalse(model.isShowingLastKnownAssignment)
        XCTAssertTrue(reported.isEmpty)

        // A failed manual refresh followed by a cancelled retry preserves the prior refreshError without adding .offline.
        await model.load(force: true)
        XCTAssertEqual(model.refreshError, .httpStatus(429))
        XCTAssertEqual(reported.count, 1)

        await model.load(force: true)
        XCTAssertEqual(model.refreshError, .httpStatus(429))
        XCTAssertTrue(model.isShowingLastKnownAssignment)
        XCTAssertEqual(reported.count, 1)
    }

    private func sampleResponse(
        model: String,
        effort: String,
        version: String,
        models: [String] = ["m1", "m2"],
        efforts: [String: [String]] = [
            "m1": ["low", "medium"],
            "m2": ["medium", "high"],
        ]
    ) -> JarvisPiSettingsResponse {
        JarvisPiSettingsResponse(
            model: model,
            reasoningEffort: effort,
            version: version,
            models: models,
            reasoningEffortsByModel: efforts
        )
    }

    private func backgroundBody(model: Any, effort: Any, version: String, health: [String: Any]) -> [String: Any] {
        [
            "available": true,
            "model": model,
            "reasoningEffort": effort,
            "version": version,
            "models": ["m1"],
            "reasoningEffortsByModel": ["m1": ["low", "medium"]],
            "health": health,
        ]
    }

    private func makeClient(
        transport: PiSettingsFakeTransport,
        tokenStore: PiSettingsTokenStore = PiSettingsTokenStore(),
        retryPolicy: RetryPolicy = RetryPolicy(),
        baseURL: URL = URL(string: "https://api.example.invalid/api")!
    ) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: baseURL, retryPolicy: retryPolicy),
            transport: transport,
            tokenStore: tokenStore,
            accessTokenProvider: PiSettingsTokenProvider(token: "entra.fixture.token")
        )
    }

    private func jsonResponse(status: Int, body: Any) -> HTTPResponse {
        HTTPResponse(
            statusCode: status,
            body: try! JSONSerialization.data(withJSONObject: body, options: [.fragmentsAllowed])
        )
    }
}

private actor PiTestRecorder {
    private var loads: [Result<JarvisPiSettingsResponse, Error>]
    private var saves: [Result<JarvisPiSettingsResponse, Error>]
    private var loadsInvoked = 0
    private var patches: [JarvisPiSettingsPatch] = []

    init(
        loads: [Result<JarvisPiSettingsResponse, Error>],
        saves: [Result<JarvisPiSettingsResponse, Error>]
    ) {
        self.loads = loads
        self.saves = saves
    }

    func nextLoad() throws -> JarvisPiSettingsResponse {
        loadsInvoked += 1
        guard !loads.isEmpty else { throw JarvisSettingsClientError.emptyResponse }
        return try loads.removeFirst().get()
    }

    func nextSave(_ patch: JarvisPiSettingsPatch) throws -> JarvisPiSettingsResponse {
        patches.append(patch)
        guard !saves.isEmpty else { throw JarvisSettingsClientError.emptyResponse }
        return try saves.removeFirst().get()
    }

    func loadCount() -> Int { loadsInvoked }
    func recordedPatches() -> [JarvisPiSettingsPatch] { patches }
}

private actor PiSettingsFakeTransport: HTTPTransport {
    enum Stub: Sendable {
        case response(HTTPResponse)
        case failure(HTTPTransportFailure)
        case cancelled
    }

    private var stubs: [Stub]
    private var requests: [HTTPRequest] = []

    init(_ stubs: [Stub]) {
        self.stubs = stubs
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        guard !stubs.isEmpty else { return HTTPResponse(statusCode: 200, body: Data("{}".utf8)) }
        switch stubs.removeFirst() {
        case .response(let response):
            return response
        case .failure(let failure):
            throw failure
        case .cancelled:
            throw CancellationError()
        }
    }

    func recordedRequests() -> [HTTPRequest] {
        requests
    }
}

private actor PiSettingsTokenStore: TokenStore {
    private var token: String?

    init(token: String? = nil) {
        self.token = token
    }

    func read() async throws -> String? { token }
    func write(_ token: String) async throws { self.token = token }
    func delete() async throws { token = nil }
}

private actor PiSettingsTokenProvider: AccessTokenProvider {
    private let token: String

    init(token: String) {
        self.token = token
    }

    func currentToken(for request: HTTPRequest) async throws -> String { token }
    func requestSignIn() async {}
}
