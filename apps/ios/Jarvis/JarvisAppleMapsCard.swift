import CoreLocation
import JarvisCore
import MapKit
import SwiftUI

/// Displays the current phone's temporary MapKit response to a conversational lookup.
struct JarvisAppleMapsCard: View {
    let card: AppleMapsViewData
    @ObservedObject private var store = JarvisAppleMapsStore.shared
    @State private var refreshedLookupId: String?
    @State private var selection: Int?
    @State private var refreshing = false
    @State private var handoffFailed = false

    var body: some View {
        VStack(alignment: .leading, spacing: JarvisDesignTokens.rowSpacing) {
            if let result = store.result(for: refreshedLookupId ?? card.lookupId) {
                if !result.places.isEmpty {
                    map(for: result)
                    JarvisRowGroup {
                        ForEach(result.places.indices, id: \.self) { index in
                            placeRow(at: index, in: result)
                                .jarvisListRow(separator: index < result.places.count - 1)
                        }
                    }
                }
                if let reason = result.reason { Text(reason).font(.footnote).foregroundStyle(.secondary) }
                if result.places.isEmpty, let request = card.request {
                    refreshButton(title: "Search again", request: request)
                }
            } else if let request = card.request {
                Text(request.query).font(.body)
                refreshButton(title: "Look up in Apple Maps", request: request)
            } else {
                Text("This place selection expired. Ask for a fresh search.")
            }
            if handoffFailed {
                Text("Apple Maps couldn’t open directions.").font(.footnote).foregroundStyle(.secondary)
            }
        }
        .privacySensitive()
        .onChange(of: card.lookupId) { _, _ in
            refreshedLookupId = nil
            selection = nil
            handoffFailed = false
        }
    }

    private func placeRow(at index: Int, in result: AppleMapsResult) -> some View {
        let place = result.places[index]
        let single = result.places.count == 1
        let expanded = single || selection == index
        return VStack(alignment: .leading, spacing: JarvisDesignTokens.compactSpacing) {
            if single {
                placeSummary(place, disclosure: nil)
            } else {
                JarvisRowButton(identifier: "maps.place.\(index)") {
                    selection = expanded ? nil : index
                    handoffFailed = false
                } content: {
                    placeSummary(place, disclosure: expanded)
                }
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            }
            if expanded {
                if let seconds = place.travelSeconds, let minutes = place.travelMinutes {
                    Label("About \(minutes) min \(result.mode == "walking" ? "walking" : "driving")",
                          systemImage: result.mode == "walking" ? "figure.walk" : "car")
                    if let arrival = result.arriveBy.flatMap(AppleMapsResult.date) {
                        let leave = arrival.addingTimeInterval(-seconds - Double(result.bufferMinutes ?? 0) * 60)
                        Text("Leave by \(leave.formatted(date: .abbreviated, time: .shortened))")
                        if let buffer = result.bufferMinutes, buffer > 0 {
                            Text("Includes a \(buffer) min buffer").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    if let observed = AppleMapsResult.date(result.observedAt) {
                        Text("Estimated at \(observed.formatted(date: .omitted, time: .shortened))")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
                JarvisLabelledButton(title: "Directions", systemImage: "arrow.triangle.turn.up.right.diamond",
                                     identifier: "maps.directions", isEmphasised: true) {
                    Task { await directions(to: place, result: result) }
                }
            }
        }
    }

    private func placeSummary(_ place: AppleMapsPlace, disclosure: Bool?) -> some View {
        VStack(alignment: .leading, spacing: JarvisDesignTokens.compactSpacing) {
            HStack(alignment: .firstTextBaseline) {
                Text(place.name).font(.headline)
                Spacer(minLength: JarvisDesignTokens.compactSpacing)
                if let meters = place.distanceMeters, meters.isFinite, meters >= 0 {
                    let distance = meters < 1000 ? "\(meters.formatted(.number.precision(.fractionLength(0)))) m"
                        : "\((meters / 1000).formatted(.number.precision(.fractionLength(0...1)))) km"
                    Text(distance).font(.subheadline.weight(.semibold))
                        .foregroundStyle(JarvisDesignTokens.primaryAccent)
                        .accessibilityLabel("Route distance \(distance)")
                }
                if let disclosure {
                    Image(systemName: disclosure ? "chevron.up" : "chevron.down")
                        .font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
                }
            }
            if !place.address.isEmpty { Text(place.address).font(.subheadline).foregroundStyle(.secondary) }
            if place.distanceMeters.map({ $0.isFinite && $0 >= 0 }) != true,
               let direct = place.straightLineDistanceText {
                Text(direct).font(.footnote).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func selectedPlace(in result: AppleMapsResult) -> AppleMapsPlace? {
        if result.places.count == 1 { return result.places[0] }
        guard let selection, result.places.indices.contains(selection) else { return nil }
        return result.places[selection]
    }

    private func map(for result: AppleMapsResult) -> some View {
        Map(interactionModes: []) {
            ForEach(result.places.indices, id: \.self) { index in
                let place = result.places[index]
                Marker(place.name, coordinate: .init(latitude: place.latitude, longitude: place.longitude))
            }
            if let selected = selectedPlace(in: result), let path = selected.path, path.count > 1 {
                MapPolyline(coordinates: path.map { .init(latitude: $0.latitude, longitude: $0.longitude) })
                    .stroke(.blue, lineWidth: 4)
            }
        }
        .mapStyle(.standard)
        .frame(height: 148)
        .accessibilityLabel("Map showing \(result.places.map(\.name).joined(separator: ", "))")
    }

    private func refreshButton(title: String, request: AppleMapsRequest) -> some View {
        JarvisLabelledButton(title: title, systemImage: "map", identifier: "maps.refresh",
                             isBusy: refreshing, isDisabled: refreshing) {
            refreshing = true
            Task {
                let id = UUID().uuidString.lowercased()
                await store.refresh(lookupId: id, request: request)
                refreshedLookupId = id
                selection = nil
                refreshing = false
            }
        }
    }

    @MainActor
    private func directions(to place: AppleMapsPlace, result: AppleMapsResult) async {
        let destination = MKMapItem(location: CLLocation(latitude: place.latitude, longitude: place.longitude), address: nil)
        destination.name = place.name
        var items: [MKMapItem] = []
        if let origin = result.origin, origin.isCurrentLocation != true {
            let start = MKMapItem(location: CLLocation(latitude: origin.latitude, longitude: origin.longitude), address: nil)
            start.name = origin.name
            items.append(start)
        }
        items.append(destination)
        let mode = result.mode == "walking" ? MKLaunchOptionsDirectionsModeWalking : MKLaunchOptionsDirectionsModeDriving
        let opened = await MKMapItem.openMaps(with: items, launchOptions: [MKLaunchOptionsDirectionsModeKey: mode])
        handoffFailed = !opened
    }
}
