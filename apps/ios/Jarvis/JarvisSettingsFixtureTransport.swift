import Foundation
import JarvisCore

/// In-memory settings only. Native field editing checks never write owner settings.
actor JarvisSettingsFixtureTransport: HTTPTransport {
    private var settings: Data
    private var piModel = "gpt-5.4"
    private var piReasoningEffort = "medium"
    private var piVersion = 1
    private let piModels = ["gpt-5.4", "gpt-5.4-mini"]
    private let piReasoningEffortsByModel: [String: [String]] = [
        "gpt-5.4": ["low", "medium", "high"],
        "gpt-5.4-mini": ["none", "low", "medium"],
    ]
    private var training = ["gymSessionsPerWeek": 4, "runSessionsPerWeek": 1, "dailySteps": 6000]
    private var nutrition = ["restingKcal": 2200, "deficitKcal": 300, "proteinGrams": 160]
    private var reads: [String: Int] = [:]

    init(scenario: Data) throws {
        let root = try JSONSerialization.jsonObject(with: scenario) as! [String: Any]
        let interactions = root["interactions"] as! [[String: Any]]
        let response = interactions[0]["response"] as! [String: Any]
        settings = try JSONSerialization.data(withJSONObject: response["body"]!)
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let arguments = ProcessInfo.processInfo.arguments
        if request.method == .get {
            let path = request.url.path
            reads[path, default: 0] += 1
            let attempt = reads[path, default: 0]
            if arguments.contains("--settings-fixture-slow") {
                try await Task.sleep(for: .seconds(5))
            }
            if (arguments.contains("--settings-fixture-first-read-fails") && attempt == 1) ||
                (arguments.contains("--settings-fixture-refresh-fails") && attempt > 1) {
                return HTTPResponse(statusCode: 500)
            }
        }
        if request.url.path == "/api/memory", arguments.contains("--settings-fixture-memory") {
            let query = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems?
                .first(where: { $0.name == "query" })?.value ?? ""
            let items: [[String: Any]] = query.isEmpty ? [
                ["id": "1", "type": "memory", "title": "Fixture memory", "content": "Fixture content", "folder": "General"],
            ] : []
            return HTTPResponse(statusCode: 200, body: try JSONSerialization.data(withJSONObject: [
                "items": items, "count": items.count, "limit": 50, "offset": 0, "hasMore": false,
            ]))
        }
        if request.url.path == "/api/settings/pi/background", request.method == .get {
            return HTTPResponse(statusCode: 200, body: try JSONSerialization.data(withJSONObject: ["available": false]))
        }
        if request.url.path == "/api/settings/pi" {
            if request.method == .patch {
                guard let data = request.body,
                      let patch = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let model = patch["model"] as? String,
                      let effort = patch["reasoningEffort"] as? String,
                      let expectedVersion = patch["expectedVersion"] as? String else {
                    return HTTPResponse(statusCode: 400, body: try JSONSerialization.data(withJSONObject: [
                        "error": "Invalid PI settings payload.",
                    ]))
                }
                guard expectedVersion == "v\(piVersion)" else {
                    return HTTPResponse(statusCode: 409, body: try JSONSerialization.data(withJSONObject: [
                        "error": "PI settings changed on the server.",
                        "code": "version_conflict",
                    ]))
                }
                guard piModels.contains(model),
                      piReasoningEffortsByModel[model]?.contains(effort) == true else {
                    return HTTPResponse(statusCode: 422, body: try JSONSerialization.data(withJSONObject: [
                        "error": "Unsupported PI model or reasoning effort.",
                    ]))
                }
                piModel = model
                piReasoningEffort = effort
                piVersion += 1
            }
            let body: [String: Any] = [
                "model": piModel,
                "reasoningEffort": piReasoningEffort,
                "version": "v\(piVersion)",
                "models": piModels,
                "reasoningEffortsByModel": piReasoningEffortsByModel,
            ]
            return HTTPResponse(statusCode: 200, body: try JSONSerialization.data(withJSONObject: body))
        }
        if request.url.path == "/api/settings/appearance" {
            let root = try JSONSerialization.jsonObject(with: settings) as! [String: Any]
            let values = root["settings"] as! [String: Any]
            let appearance = values["appearance"] as? [String: Any] ?? [:]
            return HTTPResponse(statusCode: 200, body: try JSONSerialization.data(withJSONObject: [
                "appearance": appearance, "effective": appearance, "options": [:] as [String: Any]
            ]))
        }
        if request.method == .get, request.url.path == "/api/settings/x-usage" {
            let entry: [String: Any] = ["id": "sample-person", "postReads": 3, "estimatedUsd": 0.015]
            return HTTPResponse(statusCode: 200, body: try JSONSerialization.data(withJSONObject: [
                "month": "2026-12", "watches": [entry],
            ] as [String: Any]))
        }
        if request.url.path == "/api/models/deployment-options", request.method == .get {
            let queryItems = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let modelFilter = queryItems.first(where: { $0.name == "model" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let versionFilter = queryItems.first(where: { $0.name == "version" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let allModels: [[String: Any]] = [
                [
                    "model": "gpt-5.4",
                    "version": "2026-04-01",
                    "format": "OpenAI",
                    "isDefaultVersion": true,
                    "skus": [
                        [
                            "sku": "GlobalStandard",
                            "minCapacity": 1,
                            "maxCapacity": 100,
                            "capacityStep": 1,
                            "defaultCapacity": 10,
                            "availableCapacity": 50,
                            "quotaRemaining": 80,
                            "regions": ["swedencentral", "eastus2"],
                            "versionUpgradeOptions": ["OnceNewDefaultVersionAvailable", "NoAutoUpgrade"],
                            "supportsContentFilter": true,
                        ],
                    ],
                ],
            ]
            let filtered = allModels.filter { item in
                let matchesModel = modelFilter.isEmpty
                    || (item["model"] as? String)?.caseInsensitiveCompare(modelFilter) == .orderedSame
                let matchesVersion = versionFilter.isEmpty
                    || (item["version"] as? String) == versionFilter
                return matchesModel && matchesVersion
            }
            let body: [String: Any] = [
                "schemaVersion": 1,
                "region": "swedencentral",
                "models": filtered,
                "contentFilters": ["Microsoft.DefaultV2"],
                "deployments": [
                    [
                        "name": "gpt-5.4",
                        "model": "gpt-5.4",
                        "version": "2026-04-01",
                        "sku": "GlobalStandard",
                        "capacity": 10,
                        "provisioningState": "Succeeded",
                        "versionUpgradeOption": "OnceNewDefaultVersionAvailable",
                        "raiPolicyName": "Microsoft.DefaultV2",
                        "editableFields": ["capacity", "versionUpgradeOption", "raiPolicyName"],
                    ],
                ],
            ]
            return HTTPResponse(statusCode: 200, body: try JSONSerialization.data(withJSONObject: body))
        }
        if request.url.path == "/api/models", request.method == .get {
            let body: [String: Any] = [
                "source": "arm",
                "deployments": [
                    [
                        "name": "gpt-5.4",
                        "model": "gpt-5.4",
                        "version": "2026-04-01",
                        "sku": "GlobalStandard",
                        "capacity": 10,
                        "capabilities": ["chat"],
                        "reasoningEfforts": ["low", "medium", "high"],
                    ],
                ],
            ]
            return HTTPResponse(statusCode: 200, body: try JSONSerialization.data(withJSONObject: body))
        }
        if request.url.path == "/api/models/deployments", request.method == .post {
            let payload = request.body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            let name = (payload["model"] as? String) ?? "deployment"
            return HTTPResponse(statusCode: 202, body: try JSONSerialization.data(withJSONObject: [
                "status": "running", "name": name,
            ]))
        }
        if request.url.path.hasPrefix("/api/models/deployments/"),
           request.method == .patch || request.method == .delete {
            let name = String(request.url.path.dropFirst("/api/models/deployments/".count))
            return HTTPResponse(statusCode: 202, body: try JSONSerialization.data(withJSONObject: [
                "status": "running", "name": name,
            ]))
        }
        if request.url.path == "/api/settings" {
            if request.method == .patch, let data = request.body,
               let patch = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                var root = try JSONSerialization.jsonObject(with: settings) as! [String: Any]
                var values = root["settings"] as! [String: Any]
                func merged(_ before: [String: Any], _ after: [String: Any]) -> [String: Any] {
                    var result = before
                    for (key, value) in after {
                        if let nested = value as? [String: Any] {
                            result[key] = merged(result[key] as? [String: Any] ?? [:], nested)
                        } else { result[key] = value }
                    }
                    return result
                }
                if let initial = patch["initializeAppearance"] as? [String: Any] {
                    let appearance = values["appearance"] as? [String: Any] ?? [:]
                    values["appearance"] = initial.merging(appearance) { _, existing in existing }
                }
                if let areas = patch["settings"] as? [String: Any] {
                    values = merged(values, areas)
                } else if let area = patch["area"] as? String, let key = patch["key"] as? String {
                    values = merged(values, [area: [key: patch["value"] ?? NSNull()]])
                }
                root["settings"] = values
                settings = try JSONSerialization.data(withJSONObject: root)
            }
            return HTTPResponse(statusCode: 200, body: settings)
        }
        let isTraining = request.url.path == "/api/health/training-targets"
        guard isTraining || request.url.path == "/api/health/nutrition-targets" else {
            return HTTPResponse(statusCode: 404)
        }
        if request.method == .patch, let data = request.body,
           let values = try JSONSerialization.jsonObject(with: data) as? [String: Int] {
            if isTraining { training.merge(values) { _, new in new } }
            else { nutrition.merge(values) { _, new in new } }
        }
        let targets = isTraining ? training : nutrition
        let bounds = targets.mapValues { _ in [String: Any]() }.reduce(into: [String: Any]()) { result, item in
            result[item.key] = ["label": item.key, "unit": item.key == "dailySteps" ? "steps/day" : "sessions/week",
                                "min": 0, "max": item.key == "dailySteps" ? 100000 : (isTraining ? 21 : 10000)]
        }
        return HTTPResponse(statusCode: 200, body: try JSONSerialization.data(withJSONObject: [
            "targets": targets, "bounds": bounds, "missing": [], "updatedAt": "2026-11-07T12:00:00Z",
        ]))
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse { throw HTTPTransportFailure.network }
}
