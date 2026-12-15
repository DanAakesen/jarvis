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
        let transport = FakeHTTPTransport([.response(jsonResponse(status: 200, body: body))])
        let api = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))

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

        let deployment = try XCTUnwrap(options.deployments.first)
        XCTAssertFalse(deployment.isSucceeded)
        XCTAssertTrue(deployment.editableFieldSet.isEmpty)

        let request = try XCTUnwrap(await transport.recordedRequests().first)
        XCTAssertEqual(request.url.path, "/api/models/deployment-options")
        let query = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(query.first(where: { $0.name == "model" })?.value, "gpt-5.4")
        XCTAssertEqual(query.first(where: { $0.name == "version" })?.value, "2026-04-01")
    }

    func testQuickAndDetailedPostReturn202AndNeverAutoRetryOnFailure() async throws {
        let accepted = jsonResponse(status: 202, body: ["status": "running", "name": "gpt-5.4"])
        let conflict = jsonResponse(status: 409, body: ["error": "Multiple SKUs match", "code": "ambiguous"])
        let unavailable = jsonResponse(status: 503, body: ["error": "Foundry unavailable", "code": "unavailable"])
        let transport = FakeHTTPTransport([
            .response(accepted),
            .response(accepted),
            .response(conflict),
            .response(unavailable),
        ])
        let api = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))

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
        let transport = FakeHTTPTransport([.response(accepted), .response(unsupported)])
        let api = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))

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

        XCTAssertEqual(await transport.recordedRequests().count, 0)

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

    func testOptionsUnavailableFallbackDetection() {
        XCTAssertTrue(JarvisDeploymentOptionsLogic.isOptionsRouteUnavailable(JarvisSettingsClientError.notFound))
        XCTAssertTrue(JarvisDeploymentOptionsLogic.isOptionsRouteUnavailable(JarvisSettingsClientError.httpStatus(501)))
        XCTAssertTrue(JarvisDeploymentOptionsLogic.isOptionsRouteUnavailable(
            JarvisSettingsClientError.serverError(status: 503, message: "Down", code: "unavailable")
        ))
        XCTAssertFalse(JarvisDeploymentOptionsLogic.isOptionsRouteUnavailable(JarvisSettingsClientError.httpStatus(403)))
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
            roleOptions: ["gpt-5.4", "gpt-5.5-preview"],
            deployments: managed,
            usableCatalogue: catalogue
        )
        XCTAssertEqual(selectable, ["gpt-5.4"])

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
            let saveModel = JarvisSettingsSaveModel(client: nil)
            _ = saveModel.receive(initial)
            saveModel.set("identity.description", .string("Unsaved edit"), timing: .staged)
            let ticket = saveModel.beginRead()
            XCTAssertTrue(saveModel.receive(refreshed, since: ticket))
            XCTAssertEqual(saveModel.string("identity.description"), "Unsaved edit")
            XCTAssertEqual(saveModel.string("roles.chat.model"), "gpt-5.4")
        }
    }
}
