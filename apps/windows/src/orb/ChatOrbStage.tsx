import { JarvisOrb } from "./JarvisOrb";
import type { JarvisOrbState } from "./shared/voice-presentation";

import { NeuralField } from "./NeuralField";

export function ChatOrbStage({activity,voice,busy,still,levels}:{
  activity:JarvisOrbState; voice:boolean; busy:boolean; still:boolean;
  levels:()=>{input:number; playback:number};
}) {
  return <div className="chat-orb-world" aria-hidden="true" data-busy={busy} data-still={still}>
    <NeuralField activity={activity} still={still} voice={voice} levels={levels}/>
    <div className="chat-orb-anchor"><div className="chat-orb-depth">
      <JarvisOrb large awake={voice || busy} reduced={still} activity={activity} levels={voice ? levels : undefined}/>
    </div></div>
  </div>;
}
