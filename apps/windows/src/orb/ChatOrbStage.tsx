import { JarvisOrb } from "./JarvisOrb";
import type { JarvisOrbState } from "./orb-state";

/** The voice stage: the orb, fed by the live voice. */
export function ChatOrbStage({ activity, still, levels }: {
  activity: JarvisOrbState; still: boolean; levels: () => { input: number; playback: number };
}) {
  return <div className="chat-orb-world" aria-hidden="true">
    <div className="chat-orb-anchor"><JarvisOrb reduced={still} activity={activity} levels={levels} /></div>
  </div>;
}
