/// The server keeps one Watch credential for the owner: a new one replaces it, and a revocation removes whichever is
/// there. So the two are sent one at a time, in the order asked for.
@MainActor
public final class WatchCredentialOrder {
    private var last: Task<Void, Never>?

    public init() {}

    /// Takes its place before returning; `operation` starts once everything asked earlier has been answered.
    public func enqueue<Value: Sendable>(
        _ operation: @escaping @MainActor @Sendable () async throws -> Value
    ) -> Task<Value, any Error> {
        let previous = last
        let next = Task { @MainActor in
            await previous?.value
            return try await operation()
        }
        last = Task { _ = await next.result }
        return next
    }
}
