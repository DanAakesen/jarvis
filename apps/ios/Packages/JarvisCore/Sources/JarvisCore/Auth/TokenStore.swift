public protocol TokenStore: Sendable {
    func read() async throws -> String?
    func write(_ token: String) async throws
    func delete() async throws
    /// Removes the stored token only while it is `token`, compared and removed in one step so a replacement survives.
    /// False when another token is stored and stays. Removes nothing and throws when the stored token cannot be read;
    /// throws `TokenStoreRemovalError` when it is `token` but cannot be removed.
    func delete(matching token: String) async throws -> Bool
}

public struct TokenStoreRemovalError: Error, Equatable, Sendable {
    public init() {}
}

public protocol AccessTokenProvider: Sendable {
    /// Asking for a token puts a sign-in on screen, so only an explicit sign-in may ask.
    var isInteractive: Bool { get }
    func currentToken(for request: HTTPRequest) async throws -> String
    func requestSignIn() async
}

public extension AccessTokenProvider {
    var isInteractive: Bool { false }
}
