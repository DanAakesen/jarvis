import Foundation

/// Render vault emphasis as text without changing the task's stored Markdown or write identity.
enum JarvisTaskTitle {
    static func formatted(_ source: String) -> AttributedString {
        var title = (try? AttributedString(
            markdown: source,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(source)
        // The row opens task details; links in a title must not create nested navigation actions.
        title.link = nil
        return title
    }

    static func plain(_ source: String) -> String {
        String(formatted(source).characters)
    }
}
