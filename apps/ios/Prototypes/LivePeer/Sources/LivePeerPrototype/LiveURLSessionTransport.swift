import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import JarvisCore

/// The host closes with this reason when the service stops. It can reach the phone without the `ended` frame sent just before
/// it: swift-corelibs `URLSession` drops a frame it reads together with the close. The close still says what happened.
struct LiveHostStopping: Error {
    static let closeReason = Data("Service restarting; reconnect".utf8)
}

/// The real `URLSession` WebSocket adapter for the Live entry. It follows the app's own transport
/// (apps/ios/Jarvis/URLSessionWebSocketTransport.swift), which a package cannot import, except in how the open is proven: a
/// pong or the host's first frame, whichever comes first (`LiveOpenProof`), because the Live host speaks first. At the
/// production join the app's transport is used instead and this file is not. It carries no policy: it opens the socket with
/// the two subprotocols it is given, hands over text frames, refuses binary ones, and closes. It never logs, and nothing it
/// throws names a header, a subprotocol or a frame.
public actor LiveURLSessionTransport: WebSocketTransport {
    /// How long the opening handshake may take before the connection is reported as failed instead of waiting for ever.
    public static let connectTimeout: Duration = .seconds(15)

    private let session: URLSession
    private var socket: URLSessionWebSocketTask?
    private var firstMessage: Task<URLSessionWebSocketTask.Message, any Error>?

    /// An ephemeral session by default: no cookies, cache or credential storage outlives the call.
    public init(session: URLSession = URLSession(configuration: .ephemeral)) {
        self.session = session
    }

    public func connect(url: URL, subprotocols: [String]) async throws {
        socket?.cancel(with: .normalClosure, reason: nil)
        let socket = session.webSocketTask(with: url, protocols: subprotocols)
        self.socket = socket
        socket.resume()
        // A pong is only handed over while a receive is outstanding, so reading starts with the handshake. The first
        // message it returns is the first one `receive()` yields.
        let first = Task { try await socket.receive() }
        firstMessage = first
        #if canImport(FoundationNetworking)
        // swift-corelibs-foundation fails a ping sent before the upgrade completes (libcurl error 55), so the open is
        // proven by the first frame alone.
        let ping: LiveOpenProof.Ping? = nil
        #else
        let ping: LiveOpenProof.Ping? = { pong in socket.sendPing { pong($0) } }
        #endif
        do {
            try await LiveOpenProof.wait(firstFrame: first, ping: ping, timeout: Self.connectTimeout)
        } catch {
            let meaning = Self.meaning(of: error, on: socket)
            // Closing the socket also ends the pending ping and receive.
            socket.cancel(with: .goingAway, reason: nil)
            first.cancel()
            firstMessage = nil
            self.socket = nil
            throw meaning
        }
    }

    public func send(text: String) async throws {
        guard let socket else { throw VoiceProtocolError.invalidState }
        do { try await socket.send(.string(text)) } catch { throw Self.meaning(of: error, on: socket) }
    }

    /// What a failure of this socket means: the host's close reason says more than the error it arrives as.
    private static func meaning(of error: any Error, on socket: URLSessionWebSocketTask) -> any Error {
        socket.closeReason == LiveHostStopping.closeReason ? LiveHostStopping() : error
    }

    public func receive() async -> AsyncThrowingStream<String, any Error> {
        guard let socket else {
            return AsyncThrowingStream { $0.finish(throwing: VoiceProtocolError.invalidState) }
        }
        let first = firstMessage
        firstMessage = nil
        return AsyncThrowingStream { continuation in
            let reader = Task {
                do {
                    var pending = first
                    while !Task.isCancelled {
                        let message: URLSessionWebSocketTask.Message
                        if let early = pending {
                            pending = nil
                            message = try await early.value
                        } else {
                            message = try await socket.receive()
                        }
                        switch message {
                        case .string(let text):
                            if case .terminated = continuation.yield(text) { return }
                        case .data:
                            throw VoiceProtocolError.invalidJSON
                        @unknown default:
                            throw VoiceProtocolError.invalidJSON
                        }
                    }
                    continuation.finish()
                } catch is CancellationError {
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Self.meaning(of: error, on: socket))
                }
            }
            continuation.onTermination = { _ in reader.cancel() }
        }
    }

    public func close(code: UInt16) async {
        socket?.cancel(
            with: URLSessionWebSocketTask.CloseCode(rawValue: Int(code)) ?? .normalClosure,
            reason: nil
        )
        socket = nil
    }
}

/// Decides when a WebSocket counts as open. The open is proven by whichever comes first: the pong to a ping sent with the
/// handshake, or the first frame the host sends. The Live host sends its entry frame the moment the upgrade completes, so it
/// can arrive before the pong, and a pong is only delivered while a receive is outstanding: the first receive is spent on
/// that frame, so a ping alone can wait until the timeout (15 s, then "could not reach Live") on a connection that is open.
/// A socket that fails, or does not open in time, throws. `firstFrame` is only observed, never consumed: `receive()` still
/// yields it.
enum LiveOpenProof {
    typealias Ping = @Sendable (_ pong: @escaping @Sendable ((any Error)?) -> Void) -> Void

    static func wait<Frame: Sendable>(
        firstFrame: Task<Frame, any Error>, ping: Ping?, timeout: Duration
    ) async throws {
        let gate = LiveOpenGate()
        ping? { error in
            if let error { gate.settle(.failure(error)) } else { gate.settle(.success(())) }
        }
        Task {
            do {
                _ = try await firstFrame.value
                gate.settle(.success(()))
            } catch {
                gate.settle(.failure(error))
            }
        }
        let timer = Task {
            guard (try? await Task.sleep(for: timeout)) != nil else { return }
            gate.settle(.failure(URLError(.timedOut)))
        }
        defer { timer.cancel() }
        try await withTaskCancellationHandler {
            try await gate.wait()
        } onCancel: {
            gate.settle(.failure(CancellationError()))
        }
    }
}

/// Settles once: the first result wins and a later one (a pong after the socket closed, a timer after the frame) is ignored,
/// because resuming a continuation twice traps. A result that arrives before `wait()` is kept for it.
private final class LiveOpenGate: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<Void, any Error>?
    private var waiter: CheckedContinuation<Void, any Error>?

    func wait() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            lock.lock()
            if let result {
                lock.unlock()
                continuation.resume(with: result)
            } else {
                waiter = continuation
                lock.unlock()
            }
        }
    }

    func settle(_ outcome: Result<Void, any Error>) {
        lock.lock()
        guard result == nil else {
            lock.unlock()
            return
        }
        result = outcome
        let waiting = waiter
        waiter = nil
        lock.unlock()
        waiting?.resume(with: outcome)
    }
}
