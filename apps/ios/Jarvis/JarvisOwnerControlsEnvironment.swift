import JarvisCore
import SwiftUI

extension EnvironmentValues {
    /// The one store for the owner controls that live inside existing pages (Proactive, Settings Models, Limits).
    @Entry var jarvisOwnerControls: JarvisOwnerControlsModel? = nil
}
