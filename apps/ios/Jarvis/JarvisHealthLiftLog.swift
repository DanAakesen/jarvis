import Foundation
import JarvisCore
import SwiftUI

struct JarvisHealthLiftLog: View {
    let lifts: [[String: JSONValue]]
    let searchText: String
    let loading: Bool
    let historyLoaded: Bool
    let failed: Bool
    let hasMore: Bool
    let language: JarvisAppLanguage
    let loadMore: () -> Void
    let deletingID: String?
    let onEdit: (JarvisEditableLift) -> Void
    let onDelete: (JarvisEditableLift) -> Void

    private var copy: JarvisHealthCopy { JarvisHealthCopy(language: language) }
    private func matches(_ lift: [String: JSONValue]) -> Bool {
        searchText.isEmpty ||
            (lift["exerciseName"]?.stringValue ?? "").localizedCaseInsensitiveContains(searchText)
    }

    var body: some View {
        let visibleLifts = lifts.filter(matches)
        JarvisRowGroup {
            if visibleLifts.isEmpty {
                emptyRows(loading: loading && !historyLoaded, failed: failed)
            } else {
                ForEach(visibleLifts.indices, id: \.self) { index in
                    liftRow(visibleLifts[index])
                        .jarvisListRow(separator: index < visibleLifts.count - 1)
                }
            }
        }
        if hasMore {
            JarvisLabelledButton(title: copy.text(.loadMore), isDisabled: loading, action: loadMore)
        }
    }

    private func emptyRows(loading: Bool, failed: Bool) -> some View {
        Group {
            if loading {
                JarvisHealthStateLine(state: .loading, language: language)
            } else {
                Text(copy.text(failed ? .loadFailed : searchText.isEmpty ? .noLifts : .noResults))
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
    }

    @ViewBuilder private func liftRow(_ lift: [String: JSONValue]) -> some View {
        if let editable = JarvisEditableLift(row: lift) {
            JarvisEditableRow(
                identifier: "health.lift.history." + editable.id,
                editTitle: "Edit",
                deleteTitle: "Delete",
                isBusy: deletingID == editable.id,
                onEdit: { onEdit(editable) }, onDelete: { onDelete(editable) }
            ) { liftContent(lift) }
            .id(editable.id)
        } else { liftContent(lift) }
    }

    private func liftContent(_ lift: [String: JSONValue]) -> some View {
        VStack(alignment: .leading, spacing: JarvisDesignTokens.healthRowSpacing) {
            Text(lift["exerciseName"]?.stringValue ?? "").font(.body.weight(.medium))
            let metrics = [
                lift["weightKg"]?.numberValue.map { "\($0.formatted()) kg" },
                lift["reps"]?.numberValue.map { "\($0.formatted()) reps" },
                lift["sets"]?.numberValue.map { "\($0.formatted()) \(copy.text(.sets))" }
            ].compactMap { $0 }
            Text(metrics.joined(separator: " · "))
            .font(.subheadline)
            .foregroundStyle(JarvisTextTone.secondary.style)
            if let performedAt = lift["performedAt"]?.stringValue {
                Text(JarvisHealthLocalization.formattedDateTime(performedAt, language: language))
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
