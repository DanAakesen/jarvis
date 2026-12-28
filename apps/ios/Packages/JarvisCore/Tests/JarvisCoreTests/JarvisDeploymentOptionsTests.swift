import Foundation
import XCTest
@testable import JarvisCore

final class JarvisDeploymentOptionsTests: XCTestCase {
    func testDeploymentOptionsQueryParametersAndOmittedFieldsRemainNil() async throws {
        let body: [String: Any] = [
            "schemaVersion": 1,
            "region": "swedencentral",
            "models": [
                [
                    "model": "gpt-5.4",
                    "version": "2026-04-01",
                    "format": "OpenAI",
                    "isDefaultVersion": true,
                    "skus": [
                        [
                            "sku": "GlobalStandard",
                            "regions": ["swedencentral", "eastus2"],
                        ],
                    ],
                ],
            ],
            "deployments": [
                [
                    "name": "gpt-5.4",
                    "model": "gpt-5.4",
                    "version": "2026-04-01",
                    "sku": "GlobalStandard",
                    "capacity": 10,
                    "provisioningState": "Creating",
                    "editableFields": [],
                ],
            ],
        ]
        let transport = DeploymentOptionsFakeTransport([.response(jsonResponse(status: 200, body: body))])
        let api = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: DeploymentOptionsTokenStore(token: "js.fixture")))

        let options = try await api.loadDeploymentOptions(model: "gpt-5.4", version: "2026-04-01")
        XCTAssertEqual(options.schemaVersion, 1)
        XCTAssertEqual(options.region, "swedencentral")
        XCTAssertNil(options.contentFilters)

        let sku = try XCTUnwrap(options.models.first?.skus.first)
        XCTAssertEqual(sku.sku, "GlobalStandard")
        XCTAssertNil(sku.minCapacity)
        XCTAssertNil(sku.maxCapacity)
        XCTAssertNil(sku.capacityStep)
        XCTAssertNil(sku.defaultCapacity)
        XCTAssertNil(sku.availableCapacity)
        XCTAssertNil(sku.quotaRemaining)
        XCTAssertNil(sku.versionUpgradeOptions)
        XCTAssertNil(sku.supportsContentFilter)
        XCTAssertFalse(JarvisDeploymentOptionsLogic.supportsContentFilters(sku: sku, contentFilters: ["Microsoft.DefaultV2"]))
        let supportedSKU = JarvisDeploymentCatalogSKU(sku: "GlobalStandard", supportsContentFilter: true)
        XCTAssertTrue(JarvisDeploymentOptionsLogic.supportsContentFilters(sku: supportedSKU, contentFilters: ["Microsoft.DefaultV2"]))
        XCTAssertFalse(JarvisDeploymentOptionsLogic.supportsContentFilters(sku: supportedSKU, contentFilters: []))

        let deployment = try XCTUnwrap(options.deployments.first)
        XCTAssertFalse(deployment.isSucceeded)
        XCTAssertTrue(deployment.editableFieldSet.isEmpty)

        let requests = await transport.recordedRequests()
        let request = try XCTUnwrap(requests.first)
        XCTAssertEqual(request.url.path, "/api/models/deployment-options")
        let query = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(query.first(where: { $0.name == "model" })?.value, "gpt-5.4")
        XCTAssertEqual(query.first(where: { $0.name == "version" })?.value, "2026-04-01")
    }

    func testQuickAndDetailedPostReturn202AndNeverAutoRetryOnFailure() async throws {
        let accepted = jsonResponse(status: 202, body: ["status": "running", "name": "gpt-5.4"])
        let conflict = jsonResponse(status: 409, body: ["error": "Multiple SKUs match", "code": "ambiguous"])
        let unavailable = jsonResponse(status: 503, body: ["error": "Foundry unavailable", "code": "unavailable"])
        let transport = DeploymentOptionsFakeTransport([
            .response(accepted),
            .response(accepted),
            .response(conflict),
            .response(unavailable),
        ])
        let api = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: DeploymentOptionsTokenStore(token: "js.fixture")))

        let quick = try await api.requestDeployment(model: "gpt-5.4")
        XCTAssertTrue(quick.isPendingApproval)
        XCTAssertEqual(quick.status, "running")
        XCTAssertEqual(quick.name, "gpt-5.4")

        let detailed = try await api.requestDeployment(
            JarvisDeploymentDetailedRequest(
                model: "gpt-5.4",
                version: "2026-04-01",
                sku: "GlobalStandard",
                capacity: 10,
                versionUpgradeOption: "OnceNewDefaultVersionAvailable",
                raiPolicyName: "   "
            )
        )
        XCTAssertTrue(detailed.isPendingApproval)

        do {
            _ = try await api.requestDeployment(model: "gpt-5.4")
            XCTFail("Expected 409 conflict")
        } catch let error as JarvisSettingsClientError {
            XCTAssertTrue(JarvisDeploymentOptionsLogic.isAmbiguousError(error))
            XCTAssertEqual(error.serverMessage, "Multiple SKUs match")
        }

        do {
            _ = try await api.requestDeployment(model: "gpt-5.4")
            XCTFail("Expected 503 unavailable without retry")
        } catch let error as JarvisSettingsClientError {
            XCTAssertEqual(error, .serverError(status: 503, message: "Foundry unavailable", code: "unavailable"))
        }

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 4, "Writes must never auto-retry")
        let quickBody = try JSONSerialization.jsonObject(with: XCTUnwrap(requests[0].body)) as? [String: Any]
        XCTAssertEqual(quickBody?.keys.sorted(), ["model"])
        let detailedBody = try JSONSerialization.jsonObject(with: XCTUnwrap(requests[1].body)) as? [String: Any]
        XCTAssertEqual(detailedBody?["versionUpgradeOption"] as? String, "OnceNewDefaultVersionAvailable")
        XCTAssertNil(detailedBody?["raiPolicyName"])
    }

    func testPatchDeploymentEnforcesAdvertisedEditableFieldsAndNeverAutoRetries() async throws {
        let accepted = jsonResponse(status: 202, body: ["status": "running", "name": "gpt-5.4"])
        let unsupported = jsonResponse(status: 422, body: ["error": "Version change unsupported", "code": "unsupported"])
        let transport = DeploymentOptionsFakeTransport([.response(accepted), .response(unsupported)])
        let api = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: DeploymentOptionsTokenStore(token: "js.fixture")))

        // Empty patch is rejected client-side before sending.
        do {
            _ = try await api.updateDeployment(
                named: "gpt-5.4",
                patch: JarvisDeploymentPatch(),
                editableFields: [.capacity]
            )
            XCTFail("Empty patch must fail")
        } catch JarvisSettingsClientError.invalidRequest {}

        // Unadvertised field is rejected client-side before sending.
        do {
            _ = try await api.updateDeployment(
                named: "gpt-5.4",
                patch: JarvisDeploymentPatch(version: "2026-05-01"),
                editableFields: [.capacity]
            )
            XCTFail("Unadvertised field must fail")
        } catch JarvisSettingsClientError.invalidRequest {}

        let rejectedRequests = await transport.recordedRequests()
        XCTAssertTrue(rejectedRequests.isEmpty)

        let result = try await api.updateDeployment(
            named: "gpt-5.4",
            patch: JarvisDeploymentPatch(capacity: 20, raiPolicyName: "Microsoft.DefaultV2"),
            editableFields: [.capacity, .raiPolicyName]
        )
        XCTAssertTrue(result.isPendingApproval)

        do {
            _ = try await api.updateDeployment(
                named: "gpt-5.4",
                patch: JarvisDeploymentPatch(capacity: 30),
                editableFields: [.capacity]
            )
            XCTFail("Expected 422 unsupported")
        } catch let error as JarvisSettingsClientError {
            XCTAssertEqual(error, .serverError(status: 422, message: "Version change unsupported", code: "unsupported"))
        }

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 2, "PATCH must never auto-retry")
        XCTAssertEqual(requests[0].method, .patch)
        XCTAssertEqual(requests[0].url.path, "/api/models/deployments/gpt-5.4")
        let sent = try JSONSerialization.jsonObject(with: XCTUnwrap(requests[0].body)) as? [String: Any]
        XCTAssertEqual(sent?.keys.sorted(), ["capacity", "raiPolicyName"])
    }

    func testOptionsUnavailableFallbackDetection() throws {
        XCTAssertTrue(JarvisDeploymentOptionsLogic.isOptionsRouteUnavailable(JarvisSettingsClientError.notFound))
        XCTAssertTrue(JarvisDeploymentOptionsLogic.isOptionsRouteUnavailable(JarvisSettingsClientError.httpStatus(501)))
        XCTAssertTrue(JarvisDeploymentOptionsLogic.isOptionsRouteUnavailable(
            JarvisSettingsClientError.serverError(status: 503, message: "Down", code: "unavailable")
        ))
        XCTAssertFalse(JarvisDeploymentOptionsLogic.isOptionsRouteUnavailable(JarvisSettingsClientError.httpStatus(403)))

        // Legacy fallback omits optional upgrade/content-filter fields even if draft text is present.
        let legacyDraft = try XCTUnwrap(JarvisDeploymentOptionsLogic.makeDetailedRequest(
            model: "gpt-6.1-terra",
            version: "2026-04-01",
            sku: "GlobalStandard",
            capacity: 10,
            versionUpgradeOption: "OnceNewDefaultVersionAvailable",
            raiPolicyName: "Microsoft.DefaultV2",
            optionsUnavailable: true
        ))
        XCTAssertNil(legacyDraft.versionUpgradeOption)
        XCTAssertNil(legacyDraft.raiPolicyName)
        let encodedLegacy = try JSONEncoder().encode(legacyDraft)
        let legacyJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: encodedLegacy) as? [String: Any])
        XCTAssertEqual(Set(legacyJSON.keys), Set(["model", "version", "sku", "capacity"]))

        // When options are available, advertised upgrade and content filter values are sent.
        let skuWithOptions = JarvisDeploymentCatalogSKU(
            sku: "GlobalStandard",
            minCapacity: 1,
            maxCapacity: 100,
            capacityStep: 1,
            defaultCapacity: 10,
            availableCapacity: 50,
            quotaRemaining: 50,
            versionUpgradeOptions: ["OnceNewDefaultVersionAvailable"],
            supportsContentFilter: true
        )
        let fullDraft = try XCTUnwrap(JarvisDeploymentOptionsLogic.makeDetailedRequest(
            model: "gpt-6.1-terra",
            version: "2026-04-01",
            sku: "GlobalStandard",
            capacity: 10,
            versionUpgradeOption: "OnceNewDefaultVersionAvailable",
            raiPolicyName: "Microsoft.DefaultV2",
            optionsUnavailable: false,
            catalogSKU: skuWithOptions,
            availableContentFilters: ["Microsoft.DefaultV2"]
        ))
        XCTAssertEqual(fullDraft.versionUpgradeOption, "OnceNewDefaultVersionAvailable")
        XCTAssertEqual(fullDraft.raiPolicyName, "Microsoft.DefaultV2")
    }

    func testSelectableRoleModelsRequireSucceededStateAndPreserveUnsavedEdits() async throws {
        let managed = [
            JarvisManagedDeployment(
                name: "gpt-5.4",
                model: "gpt-5.4",
                version: "2026-04-01",
                sku: "GlobalStandard",
                capacity: 10,
                provisioningState: "Succeeded",
                editableFields: ["capacity"]
            ),
            JarvisManagedDeployment(
                name: "gpt-5.5-preview",
                model: "gpt-5.5-preview",
                version: "2026-06-01",
                sku: "GlobalStandard",
                capacity: 10,
                provisioningState: "Creating",
                editableFields: []
            ),
            JarvisManagedDeployment(
                name: "gpt-5.4-failed",
                model: "gpt-5.4",
                version: "2026-04-01",
                sku: "GlobalStandard",
                capacity: 10,
                provisioningState: "Failed",
                editableFields: []
            ),
            JarvisManagedDeployment(
                name: "gpt-5.4-unlisted",
                model: "gpt-5.4",
                version: "2026-05-01",
                sku: "GlobalStandard",
                capacity: 10,
                provisioningState: "Succeeded",
                editableFields: []
            ),
        ]
        let catalogue = JarvisModelCatalogue(
            source: "arm",
            deployments: [
                JarvisModelDeployment(
                    name: "gpt-5.4",
                    model: "gpt-5.4",
                    version: "2026-04-01",
                    sku: "GlobalStandard",
                    capacity: 10,
                    capabilities: ["chat"],
                    reasoningEfforts: ["low", "medium", "high"]
                ),
            ],
            reason: nil
        )

        let selectable = JarvisDeploymentOptionsLogic.selectableCompatibleNames(
            roleOptions: ["gpt-5.4", "gpt-5.5-preview", "gpt-5.4-failed", "gpt-5.4-unlisted"],
            deployments: managed,
            usableCatalogue: catalogue
        )
        XCTAssertEqual(selectable, ["gpt-5.4"])

        // Legitimate legacy/non-Foundry role options (e.g. coding agents) with no catalogue overlap stay visible.
        let legacyNonFoundry = JarvisDeploymentOptionsLogic.selectableCompatibleNames(
            roleOptions: ["codex-5.4", "copilot-5.4"],
            deployments: managed,
            usableCatalogue: catalogue
        )
        XCTAssertEqual(legacyNonFoundry, ["codex-5.4", "copilot-5.4"])

        // When options are unavailable (empty deployments), overlapping Foundry role options still intersect /models.
        let legacyOverlap = JarvisDeploymentOptionsLogic.selectableCompatibleNames(
            roleOptions: ["gpt-5.4", "gpt-5.5-preview"],
            deployments: [],
            usableCatalogue: catalogue
        )
        XCTAssertEqual(legacyOverlap, ["gpt-5.4"])

        // Role-aware filtering applies deployed catalogue filtering ONLY to Foundry-backed roles.
        // Non-Foundry roles (`codex`, `image`, `copilot`, and other external providers) preserve all
        // server role options including `gpt-6.2-sol` even when other names overlap deployed or pending ones.
        let mixedManaged: [JarvisManagedDeployment] = [
            JarvisManagedDeployment(
                name: "gpt-6.1-terra", model: "gpt-6.1-terra", version: "2026-04-01",
                sku: "GlobalStandard", capacity: 10, provisioningState: "Succeeded",
                editableFields: ["capacity"]
            ),
            JarvisManagedDeployment(
                name: "gpt-6-luna", model: "gpt-6-luna", version: "2026-04-01",
                sku: "GlobalStandard", capacity: 10, provisioningState: "Creating",
                editableFields: []
            ),
        ]
        let mixedCatalogue = JarvisModelCatalogue(
            source: "arm",
            deployments: [
                JarvisModelDeployment(
                    name: "gpt-6.1-terra", model: "gpt-6.1-terra", version: "2026-04-01",
                    sku: "GlobalStandard", capacity: 10, capabilities: ["chat"],
                    reasoningEfforts: ["high"]
                ),
            ],
            reason: nil
        )
        for foundryRole in ["chat", "vision", "voice", "embedding"] {
            XCTAssertEqual(
                JarvisDeploymentOptionsLogic.selectableCompatibleNames(
                    forRole: foundryRole,
                    roleOptions: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"],
                    deployments: mixedManaged,
                    usableCatalogue: mixedCatalogue
                ),
                ["gpt-6.1-terra"]
            )
        }
        let codexOptions = ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]
        for nonFoundryRole in ["codex", "image"] {
            XCTAssertEqual(
                JarvisDeploymentOptionsLogic.selectableCompatibleNames(
                    forRole: nonFoundryRole,
                    roleOptions: codexOptions,
                    deployments: mixedManaged,
                    usableCatalogue: mixedCatalogue
                ),
                codexOptions
            )
        }
        let copilotOptions = ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "claude-sonnet-5.6", "gemini-4-neon"]
        XCTAssertEqual(
            JarvisDeploymentOptionsLogic.selectableCompatibleNames(
                forRole: "copilot",
                roleOptions: copilotOptions,
                deployments: mixedManaged,
                usableCatalogue: mixedCatalogue
            ),
            copilotOptions
        )
        XCTAssertEqual(
            JarvisDeploymentOptionsLogic.selectableCompatibleNames(
                forRole: "custom_provider",
                roleOptions: ["gpt-6.1-terra", "gpt-6-luna", "provider-model-x"],
                deployments: mixedManaged,
                usableCatalogue: mixedCatalogue
            ),
            ["gpt-6.1-terra", "gpt-6-luna", "provider-model-x"]
        )

        // Refreshing /settings after provisioning succeeds must never auto-switch roles or drop unsaved edits.
        let initial = JarvisSettingsResponse(
            settings: .object([
                "roles": .object([
                    "chat": .object(["model": .string("gpt-5.4"), "reasoningEffort": .string("medium")]),
                ]),
                "identity": .object(["description": .string("Original soul")]),
            ]),
            options: .object([
                "roles": .object([
                    "chat": .object(["models": .array([.string("gpt-5.4")])]),
                ]),
            ]),
            credentials: []
        )
        let refreshed = JarvisSettingsResponse(
            settings: initial.settings,
            options: .object([
                "roles": .object([
                    "chat": .object(["models": .array([.string("gpt-5.4"), .string("gpt-5.5-preview")])]),
                ]),
            ]),
            credentials: []
        )
        await MainActor.run {
            let saveModel = JarvisSettingsSaveModel(save: { _ in initial }, sleep: { _ in })
            _ = saveModel.receive(initial)
            saveModel.set("identity.description", .string("Unsaved edit"), timing: .staged)
            let ticket = saveModel.beginRead()
            XCTAssertTrue(saveModel.receive(refreshed, since: ticket))
            XCTAssertEqual(saveModel.string("identity.description"), "Unsaved edit")
            XCTAssertEqual(saveModel.string("roles.chat.model"), "gpt-5.4")
        }
    }

    func testWorkspaceClientDecodesSettingsChangedAndPreservesNowAndUnknownEvents() async throws {
        let frames = [
            "event: settings_changed\ndata: {}\n\n",
            "event: now\ndata: {}\n\n",
            "event: future_model_notice\ndata: {\"v\":1}\n\n",
        ]
        let transport = SettingsChangedSSETransport(frames: frames)
        let client = JarvisWorkspaceClient(
            client: try JarvisClient(
                configuration: JarvisClientConfiguration(
                    baseURL: URL(string: "https://api.example.invalid/api")!,
                    retryPolicy: RetryPolicy()
                ),
                transport: transport,
                tokenStore: DeploymentOptionsTokenStore(token: "js.fixture"),
                accessTokenProvider: DeploymentOptionsTokenProvider(token: "entra.fixture.token")
            )
        )

        var iterator = client.events().makeAsyncIterator()
        let first = try await iterator.next()
        let second = try await iterator.next()
        let third = try await iterator.next()
        let paths = await transport.recordedPaths()
        await transport.finish()

        XCTAssertEqual(first, .settingsChanged)
        XCTAssertEqual(second, .pendingConfirmationsChanged)
        XCTAssertEqual(third, .unknown(name: "future_model_notice", data: "{\"v\":1}"))
        XCTAssertEqual(paths, ["/api/now/events"])
    }

    func testModelsRefreshCoalescerDefersWhileHiddenAndPreservesOverlappingVerifiedCompletion() {
        var coalescer = JarvisModelsRefreshCoalescer()

        // Hidden screen: verified settings_changed defers without starting network work.
        XCTAssertNil(
            coalescer.enqueue(.init(bypassCaches: true, verifiedCompletion: true), isVisible: false)
        )
        XCTAssertFalse(coalescer.isRunning)
        XCTAssertTrue(coalescer.deferredWhileHidden)

        // Becoming visible consumes the deferred verified update once.
        let onAppear = coalescer.consumeDeferredOnAppear()
        XCTAssertEqual(onAppear, .init(bypassCaches: true, verifiedCompletion: true))
        XCTAssertTrue(coalescer.isRunning)
        XCTAssertFalse(coalescer.deferredWhileHidden)
        XCTAssertNil(coalescer.completeCurrentPass(isVisible: true))
        XCTAssertFalse(coalescer.isRunning)

        // Approval/foreground refresh starts; overlapping settings_changed + sheet dismiss coalesce into one trailing pass.
        let approvalStart = coalescer.enqueue(.init(bypassCaches: true, verifiedCompletion: false), isVisible: true)
        XCTAssertEqual(approvalStart, .init(bypassCaches: true, verifiedCompletion: false))
        XCTAssertNil(coalescer.enqueue(.init(bypassCaches: true, verifiedCompletion: true), isVisible: true))
        XCTAssertNil(coalescer.enqueue(.init(bypassCaches: true, verifiedCompletion: false), isVisible: true))

        let trailing = coalescer.completeCurrentPass(isVisible: true)
        XCTAssertEqual(trailing, .init(bypassCaches: true, verifiedCompletion: true))
        XCTAssertTrue(coalescer.isRunning)
        XCTAssertNil(coalescer.completeCurrentPass(isVisible: true))
        XCTAssertFalse(coalescer.isRunning)

        // Disappearing mid-verified pass retains deferredWhileHidden so next entry refreshes.
        _ = coalescer.enqueue(.init(bypassCaches: true, verifiedCompletion: true), isVisible: true)
        coalescer.cancelForDisappear(currentWasVerified: true)
        XCTAssertFalse(coalescer.isRunning)
        XCTAssertNil(coalescer.pending)
        XCTAssertTrue(coalescer.deferredWhileHidden)
    }

    func testDeploymentOptionsDecodeCapabilitiesAndInUseDeleteProtection() throws {
        let json = Data(#"""
        {
          "schemaVersion": 1,
          "region": "swedencentral",
          "models": [
            {
              "model": "gpt-4o-mini-transcribe",
              "version": "2025-03-20",
              "format": "OpenAI",
              "isDefaultVersion": true,
              "capabilities": ["transcription"],
              "skus": []
            }
          ],
          "deployments": [
            {
              "name": "gpt-4o-mini-transcribe",
              "model": "gpt-4o-mini-transcribe",
              "version": "2025-03-20",
              "sku": "GlobalStandard",
              "capacity": 10,
              "provisioningState": "Succeeded",
              "capabilities": ["transcription"],
              "activeRoles": ["transcription"],
              "inUse": true
            },
            {
              "name": "unused-chat",
              "model": "gpt-5.4",
              "version": "2026-04-01",
              "sku": "GlobalStandard",
              "capacity": 10,
              "provisioningState": "Succeeded",
              "capabilities": ["chat", "responses"],
              "activeRoles": [],
              "inUse": false
            },
            {
              "name": "legacy-deployment",
              "model": "gpt-5.4",
              "version": "2026-04-01",
              "sku": "GlobalStandard",
              "capacity": 10,
              "provisioningState": "Succeeded"
            }
          ]
        }
        """#.utf8)
        let decoded = try JSONDecoder().decode(JarvisDeploymentOptionsResponse.self, from: json)
        XCTAssertEqual(decoded.models.first?.capabilities, ["transcription"])
        XCTAssertEqual(decoded.deployments.count, 3)

        let protected = decoded.deployments[0]
        XCTAssertEqual(protected.capabilities, ["transcription"])
        XCTAssertEqual(protected.activeRoles, ["transcription"])
        XCTAssertEqual(protected.inUse, true)
        XCTAssertTrue(protected.isProtectedFromRemoval)

        let unused = decoded.deployments[1]
        XCTAssertEqual(unused.capabilities, ["chat", "responses"])
        XCTAssertEqual(unused.inUse, false)
        XCTAssertFalse(unused.isProtectedFromRemoval)

        let legacy = decoded.deployments[2]
        XCTAssertNil(legacy.capabilities)
        XCTAssertNil(legacy.activeRoles)
        XCTAssertNil(legacy.inUse)
        XCTAssertFalse(legacy.isProtectedFromRemoval)
    }

    private func makeClient(
        transport: DeploymentOptionsFakeTransport,
        tokenStore: DeploymentOptionsTokenStore = DeploymentOptionsTokenStore(),
        baseURL: URL = URL(string: "https://api.example.invalid/api")!
    ) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: baseURL, retryPolicy: RetryPolicy()),
            transport: transport,
            tokenStore: tokenStore,
            accessTokenProvider: DeploymentOptionsTokenProvider(token: "entra.fixture.token")
        )
    }

    private func jsonResponse(status: Int, body: Any) -> HTTPResponse {
        HTTPResponse(
            statusCode: status,
            body: try! JSONSerialization.data(withJSONObject: body, options: [.fragmentsAllowed])
        )
    }
}

private actor DeploymentOptionsFakeTransport: HTTPTransport {
    enum Stub: Sendable {
        case response(HTTPResponse)
        case failure(HTTPTransportFailure)
    }

    private var stubs: [Stub]
    private var requests: [HTTPRequest] = []

    init(_ stubs: [Stub]) {
        self.stubs = stubs
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        guard !stubs.isEmpty else { return HTTPResponse(statusCode: 200, body: Data("[]".utf8)) }
        switch stubs.removeFirst() {
        case .response(let response):
            return response
        case .failure(let failure):
            throw failure
        }
    }

    func recordedRequests() -> [HTTPRequest] {
        requests
    }
}

private actor DeploymentOptionsTokenStore: TokenStore {
    private var token: String?

    init(token: String? = nil) {
        self.token = token
    }

    func read() async throws -> String? { token }
    func write(_ token: String) async throws { self.token = token }
    func delete() async throws { token = nil }
}

private actor DeploymentOptionsTokenProvider: AccessTokenProvider {
    private let token: String

    init(token: String) {
        self.token = token
    }

    func currentToken(for request: HTTPRequest) async throws -> String { token }
    func requestSignIn() async {}
}

private actor SettingsChangedSSETransport: HTTPTransport {
    private let frames: [String]
    private var paths: [String] = []
    private var continuation: AsyncThrowingStream<Data, any Error>.Continuation?

    init(frames: [String]) {
        self.frames = frames
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        paths.append(request.url.path)
        return HTTPResponse(statusCode: 404, body: Data())
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
        paths.append(request.url.path)
        let (body, streamContinuation) = AsyncThrowingStream.makeStream(of: Data.self, throwing: (any Error).self)
        for frame in frames {
            streamContinuation.yield(Data(frame.utf8))
        }
        continuation = streamContinuation
        return HTTPStreamResponse(
            statusCode: 200,
            headers: ["content-type": "text/event-stream"],
            body: body
        )
    }

    func finish() {
        continuation?.finish()
        continuation = nil
    }

    func recordedPaths() -> [String] {
        paths
    }
}
