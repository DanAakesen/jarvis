import LivePeerNativeAdapter

// Throw-away compile check, never merged. LivePeerNativeAdapter wraps every source in `#if canImport(WebRTC)`, so the
// module would build empty if WebRTC did not resolve. Naming the real WebRTC-backed types here makes that a build error.
enum LivePeerCompileProbe {
    static let requiredTypes: [Any.Type] = [
        LiveNativeMedia.self,
        LiveNativeConfiguration.self,
        LiveScreenFeed.self,
        LiveIceServer.self,
    ]
}
