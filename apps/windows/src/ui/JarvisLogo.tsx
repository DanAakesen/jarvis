import "./jarvis-logo.css";

// The logo has a drawing for each size; a scaled drawing turns grey. Each box takes the drawing made for its own
// size, or the next larger one, and the one for twice that on a dense screen.
const drawings = { 20: [20, 40], 56: [64, 128], 72: [96, 256] } as const;

/** The Jarvis logo as a still image, in the ink of the current theme. */
export function JarvisLogo({ size }: { size: keyof typeof drawings }) {
  const [one, two] = drawings[size];
  return <span className="jarvis-logo" style={{ width: size, height: size }} aria-hidden="true">
    {(["dark", "light"] as const).map(surface =>
      <img key={surface} data-surface={surface} width={size} height={size} alt=""
        src={`./logo/mark-on-${surface}-${one}.png`} srcSet={`./logo/mark-on-${surface}-${one}.png 1x, ./logo/mark-on-${surface}-${two}.png 2x`} />)}
  </span>;
}
