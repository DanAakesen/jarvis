// The icons of something in progress in the chat. Each one changes in a loop that says what is going on, instead of
// one icon that fades in and out: a level meter while Jarvis replies or speaks, an orbit while it thinks, rings going
// out while it listens, an arc that grows and shrinks while it connects. With motion off each rests as a plain icon.

export type LiveKind = "wave" | "think" | "listen" | "connect";

/** The icon that fits a status line such as "Thinking", "Listening" or "Connecting to Jarvis…". */
export function liveKind(status: string): LiveKind {
  if (/listen|microphone/i.test(status)) return "listen";
  if (/speak|replying/i.test(status)) return "wave";
  if (/connect|opening/i.test(status)) return "connect";
  return "think";
}

// The level meter: x, full height, seconds of one loop, delay. The paces differ, so the shape never repeats exactly.
const bars = [[1.2, 7, 1.15, -.3], [4.1, 12, .95, -.9], [7.2, 9, 1.3, -.1], [10.3, 12, 1.05, -.6], [13.2, 7, 1.2, -1.1]];

export function LiveIcon({ kind, size = 16 }: { kind: LiveKind; size?: number }) {
  return <svg className={"jv-live jv-live--" + kind} width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">
    {kind === "wave" && bars.map(([x, height, seconds, delay]) => <rect key={x} x={x} y={8 - height / 2} width={1.6} height={height} rx={.8} style={{ "--t": seconds + "s", "--dl": delay + "s" } as React.CSSProperties} />)}
    {kind === "think" && <><circle className="jv-live__core" cx={8} cy={8} r={1.7} /><g className="jv-live__near"><circle cx={8} cy={3.4} r={1.25} /></g><g className="jv-live__far"><circle cx={8} cy={14.3} r={.95} /></g></>}
    {kind === "listen" && <><circle cx={8} cy={8} r={1.7} /><circle className="jv-live__ring" cx={8} cy={8} r={6.5} /><circle className="jv-live__ring" cx={8} cy={8} r={6.5} /></>}
    {kind === "connect" && <><circle className="jv-live__track" cx={8} cy={8} r={5.6} /><circle className="jv-live__arc" cx={8} cy={8} r={5.6} pathLength={100} /></>}
  </svg>;
}
