import Foundation

// Wire contract v1 of the shared grocery list (#2951). Only the selected list's name, item titles, completion and
// opaque identifiers travel; no EventKit identifier or other reminder field is ever encoded.

public enum JarvisGroceryListStatus: String, Codable, Sendable {
    case linked, needsAccess, missing
}

public struct JarvisGroceryServerLink: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let status: String
    public let syncedAt: String?

    public init(id: String, name: String, status: String, syncedAt: String? = nil) {
        self.id = id
        self.name = name
        self.status = status
        self.syncedAt = syncedAt
    }
}

public struct JarvisGroceryItem: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public let completed: Bool
    public let revision: String

    public init(id: String, title: String, completed: Bool, revision: String) {
        self.id = id
        self.title = title
        self.completed = completed
        self.revision = revision
    }
}

public enum JarvisGroceryChangeKind: String, Codable, Sendable {
    case add, rename, complete, reopen
}

public enum JarvisGroceryReceiptStatus: String, Codable, Sendable {
    case confirmed, conflict, uncertain, failed
}

public struct JarvisGroceryChange: Codable, Equatable, Sendable {
    public let requestId: String
    public let kind: String
    public let itemId: String?
    public let title: String?
    public let expectedRevision: String?
    /// An edit made on top of a pending predecessor the requester saw.
    public let afterRequestId: String?
    public let status: String

    public init(requestId: String, kind: String, itemId: String? = nil, title: String? = nil,
                expectedRevision: String? = nil, afterRequestId: String? = nil, status: String = "pending") {
        self.requestId = requestId
        self.kind = kind
        self.itemId = itemId
        self.title = title
        self.expectedRevision = expectedRevision
        self.afterRequestId = afterRequestId
        self.status = status
    }
}

public struct JarvisGroceryState: Codable, Equatable, Sendable {
    public var link: JarvisGroceryServerLink?
    public var items: [JarvisGroceryItem]
    public var changes: [JarvisGroceryChange]

    public init(link: JarvisGroceryServerLink?, items: [JarvisGroceryItem] = [], changes: [JarvisGroceryChange] = []) {
        self.link = link
        self.items = items
        self.changes = changes
    }
}

public struct JarvisGroceryReceipt: Codable, Equatable, Sendable {
    public let requestId: String
    public let status: JarvisGroceryReceiptStatus

    public init(requestId: String, status: JarvisGroceryReceiptStatus) {
        self.requestId = requestId
        self.status = status
    }
}

public struct JarvisGroceryLinkRequest: Encodable, Equatable, Sendable {
    public let linkId: String
    public let previousLinkId: String?
    public let name: String
    public let items: [JarvisGroceryItem]
    public let apnsToken: String?

    private enum CodingKeys: String, CodingKey {
        case linkId, previousLinkId, name, items, apnsToken
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(linkId, forKey: .linkId)
        // The contract needs an explicit null for a first link.
        try container.encode(previousLinkId, forKey: .previousLinkId)
        try container.encode(name, forKey: .name)
        try container.encode(items, forKey: .items)
        try container.encodeIfPresent(apnsToken, forKey: .apnsToken)
    }
}

public struct JarvisGrocerySyncRequest: Encodable, Equatable, Sendable {
    public let linkId: String
    public let name: String
    public let status: JarvisGroceryListStatus
    public let items: [JarvisGroceryItem]
    public let receipts: [JarvisGroceryReceipt]
    public let apnsToken: String?
}

public enum JarvisGroceryAPIError: Error, Equatable, Sendable {
    /// 409: the link or its key is not the one Jarvis accepts.
    case rejected
    /// 413: Jarvis refused the payload; its last complete copy stays.
    case tooLarge
}

public protocol JarvisGroceryAPI: Sendable {
    func state() async throws -> JarvisGroceryState
    func link(_ request: JarvisGroceryLinkRequest, key: String) async throws -> JarvisGroceryState
    func sync(_ request: JarvisGrocerySyncRequest, key: String) async throws -> JarvisGroceryState
    func unlink(linkId: String, key: String) async throws
}

public struct JarvisGroceryClient: JarvisGroceryAPI {
    private let client: JarvisClient

    public init(client: JarvisClient) {
        self.client = client
    }

    public func state() async throws -> JarvisGroceryState {
        let response = try await client.performAuthenticatedRequest(
            method: .get, path: ["groceries"], headers: ["Cache-Control": "no-store"], idempotent: true
        )
        return try Self.decode(response)
    }

    public func link(_ request: JarvisGroceryLinkRequest, key: String) async throws -> JarvisGroceryState {
        // Not retried: after a lost reply a second compare-and-set would look like a conflict.
        try await post("link", request, key: key, idempotent: false)
    }

    public func sync(_ request: JarvisGrocerySyncRequest, key: String) async throws -> JarvisGroceryState {
        try await post("sync", request, key: key, idempotent: true)
    }

    public func unlink(linkId: String, key: String) async throws {
        _ = try await post("unlink", ["linkId": linkId], key: key, idempotent: true)
    }

    private func post(_ route: String, _ body: some Encodable, key: String, idempotent: Bool) async throws
        -> JarvisGroceryState {
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["groceries", route],
            headers: ["Cache-Control": "no-store", "X-Grocery-Key": key],
            body: try JSONEncoder().encode(body),
            idempotent: idempotent,
            additionalSuccessStatuses: [409, 413]
        )
        return try Self.decode(response)
    }

    private static func decode(_ response: HTTPResponse) throws -> JarvisGroceryState {
        switch response.statusCode {
        case 409: throw JarvisGroceryAPIError.rejected
        case 413: throw JarvisGroceryAPIError.tooLarge
        default:
            do {
                return try JSONDecoder().decode(JarvisGroceryState.self, from: response.body)
            } catch {
                throw JarvisClientError.responseDecodingFailure
            }
        }
    }
}
