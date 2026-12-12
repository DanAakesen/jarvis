#if targetEnvironment(simulator)
import Darwin
import SwiftUI

/// Measures how deep every view's body type nests and how much stack the Swift runtime needs to resolve it (#2454).
///
/// SwiftUI asks the runtime for a view's body type the first time the view is drawn, and the runtime builds that type
/// recursively, a few stack frames per level of generic nesting. On an iPhone the main thread has a 1 MB stack; a page
/// whose body type nested deep enough overflowed it when the page opened (TestFlight build 180: Notes, Proactive,
/// Usage and an opened calendar event). The Simulator's main thread has 8 MB, so the navigation tap test never saw
/// it. The probe resolves each body type in `JarvisViewTypeCatalog` on a thread of its own with a painted stack and
/// reads how much of that stack the resolution touched. Simulator only; launch argument `--ui-test-view-types`.
enum JarvisViewTypeProbe {
    struct Measurement: Sendable {
        let name: String
        /// Deepest nesting of generic arguments and tuples in the reflected type name.
        let depth: Int
        /// Characters in the reflected type name.
        let length: Int
        /// Stack the runtime touched to resolve the type the first time.
        let stackBytes: Int
    }

    static let argument = "--ui-test-view-types"
    static var isRequested: Bool { ProcessInfo.processInfo.arguments.contains(argument) }

    /// The iPhone main thread's stack is 1 MB and the app is already deep in UIKit and SwiftUI frames when a body type
    /// is resolved, so no body type may need more than a quarter of it.
    static let stackLimit = 256 * 1024
    static let depthLimit = 1_000

    private static let stackSize = 8 * 1024 * 1024
    private static let paint: Int32 = 0xA5

    static func measureAll() -> [Measurement] {
        JarvisViewTypeCatalog.bodies.map { entry in
            let (type, used) = stackUsed { entry.body() }
            let name = type.map { String(reflecting: $0) } ?? ""
            return Measurement(name: entry.name, depth: nesting(of: name), length: name.count, stackBytes: used)
        }
    }

    static func failures(_ measurements: [Measurement]) -> [Measurement] {
        measurements.filter { $0.stackBytes > stackLimit || $0.depth > depthLimit || $0.stackBytes < 0 }
    }

    /// The deepest nesting of `<…>` and `(…)` in a reflected type name; the `>` of a function arrow is not a bracket.
    static func nesting(of name: String) -> Int {
        var depth = 0
        var deepest = 0
        var previous: Character = " "
        for character in name {
            switch character {
            case "<", "(":
                depth += 1
                deepest = max(deepest, depth)
            case ">" where previous != "-", ")":
                depth -= 1
            default:
                break
            }
            previous = character
        }
        return deepest
    }

    private final class Job: @unchecked Sendable {
        let resolve: () -> Any.Type
        var type: Any.Type?
        init(_ resolve: @escaping () -> Any.Type) { self.resolve = resolve }
    }

    /// Runs `resolve` on a new thread whose stack is filled with a known byte, then finds the lowest byte that changed.
    private static func stackUsed(_ resolve: @escaping () -> Any.Type) -> (Any.Type?, Int) {
        let page = Int(getpagesize())
        guard let base = mmap(nil, stackSize, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0),
              base != UnsafeMutableRawPointer(bitPattern: -1) else { return (nil, -1) }
        defer { munmap(base, stackSize) }
        // The lowest page stays unreadable, so an overflow stops there as it does on the phone.
        let usable = base + page
        let usableSize = stackSize - page
        memset(usable, paint, usableSize)
        mprotect(base, page, PROT_NONE)

        var attributes = pthread_attr_t()
        pthread_attr_init(&attributes)
        defer { pthread_attr_destroy(&attributes) }
        pthread_attr_setstack(&attributes, base, stackSize)

        let job = Job(resolve)
        let context = Unmanaged.passRetained(job).toOpaque()
        var thread: pthread_t?
        let created = pthread_create(&thread, &attributes, { raw in
            let job = Unmanaged<Job>.fromOpaque(raw).takeRetainedValue()
            job.type = job.resolve()
            return nil
        }, context)
        guard created == 0, let thread else {
            Unmanaged<Job>.fromOpaque(context).release()
            return (nil, -1)
        }
        pthread_join(thread, nil)

        // The stack grows down from the top; below the deepest frame every page still holds the paint.
        let clean = [UInt8](repeating: UInt8(paint), count: page)
        var offset = 0
        while offset < usableSize, clean.withUnsafeBytes({ memcmp(usable + offset, $0.baseAddress!, page) }) == 0 {
            offset += page
        }
        let bytes = usable.assumingMemoryBound(to: UInt8.self)
        while offset < usableSize, bytes[offset] == UInt8(paint) { offset += 1 }
        return (job.type, usableSize - offset)
    }
}

/// Shows the probe's result for the navigation UI test: the deepest body types and every one over a limit.
struct JarvisViewTypeProbeView: View {
    @State private var measurements: [JarvisViewTypeProbe.Measurement]?

    var body: some View {
        VStack(alignment: .leading) {
            if let measurements {
                let worst = measurements.sorted { $0.stackBytes > $1.stackBytes }.prefix(40)
                let failures = JarvisViewTypeProbe.failures(measurements)
                Text(failures.isEmpty ? "none" : failures.map(\.name).joined(separator: ", "))
                    .accessibilityIdentifier("viewTypes.failures")
                Text(
                    "\(measurements.count) body types; limits: \(JarvisViewTypeProbe.stackLimit / 1024) KB stack, "
                        + "depth \(JarvisViewTypeProbe.depthLimit)\n"
                        + worst.map { "\($0.name) stack=\($0.stackBytes / 1024)KB depth=\($0.depth) length=\($0.length)" }
                        .joined(separator: "\n")
                )
                .accessibilityIdentifier("viewTypes.report")
            } else {
                Text("Measuring")
            }
        }
        .task {
            let measured = await Task.detached(priority: .userInitiated) { JarvisViewTypeProbe.measureAll() }.value
            // Every measurement, longest type first, for a run launched with `simctl launch --console-pty`.
            for entry in measured.sorted(by: { $0.length > $1.length }) {
                print("[view-types] \(entry.name) stack=\(entry.stackBytes / 1024)KB depth=\(entry.depth) length=\(entry.length)")
            }
            fflush(stdout)
            if ProcessInfo.processInfo.arguments.contains("--view-types-exit") { exit(0) }
            measurements = measured
        }
    }
}
#endif
