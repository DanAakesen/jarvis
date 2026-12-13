import { JarvisOrb } from "./orb/JarvisOrb";
import type { JarvisOrbState } from "./orb/orb-state";

/** The mark of the widget: at rest, in the mini bar and in the open widget's top bar.
 *  It is drawn here and nowhere else, so a new mark replaces this one component. */
export function WidgetMark({ still, activity }: { still: boolean; activity: JarvisOrbState }) {
  return <JarvisOrb reduced={still} activity={activity} />;
}
