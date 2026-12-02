import { useEffect } from "react";
import {
  animate,
  motion,
  useMotionValue,
  useTransform,
  type MotionValue,
} from "motion/react";

/** A brief hairline trace acknowledges opening or changing views, then disappears. */
export function WidgetBorder({
  width,
  height,
  bottom,
  reduced,
  trigger,
}: {
  width: MotionValue<number>;
  height: MotionValue<number>;
  bottom: boolean;
  reduced: boolean;
  trigger: string;
}) {
  const sweep = useMotionValue(reduced ? 180 : 0);
  const opacity = useMotionValue(0);
  useEffect(() => {
    sweep.set(reduced ? 180 : 0);
    opacity.set(0);
    if (reduced) return;
    const drawing = animate(sweep, 180, {
      duration: 0.78,
      delay: 0.28,
      ease: [0.22, 1, 0.36, 1],
    });
    const fading = animate(opacity, [0, 0.55, 0.55, 0], {
      duration: 1.5,
      times: [0, 0.16, 0.72, 1],
      ease: "easeInOut",
    });
    return () => {
      drawing.stop();
      fading.stop();
    };
  }, [reduced, sweep, opacity, trigger]);
  const paintWidth = useTransform(width, (value) => value + 256);
  const paintHeight = useTransform(height, (value) => value + 256);
  const reveal = useTransform(() => {
    const angle = sweep.get();
    const tail = Math.max(0, angle - 8);
    const tip = Math.max(0, angle - 3);
    const light = angle >= 179.99 ? "var(--amber)" : "#ffd08c";
    const centerY = bottom ? height.get() - 32 : 32;
    return `conic-gradient(from ${bottom ? 180 : 0}deg at ${width.get() / 2 + 128}px ${centerY + 128}px,
      var(--amber) 0deg ${tail}deg, ${light} ${tip}deg ${angle}deg,
      transparent ${angle}deg ${360 - angle}deg,
      ${light} ${360 - angle}deg ${360 - tip}deg, var(--amber) ${360 - tail}deg 360deg)`;
  });
  return (
    <motion.g
      className="widget-border"
      style={{ opacity }}
      exit={{ opacity: 0, transition: { duration: reduced ? 0 : 0.12 } }}
    >
      <motion.foreignObject
        x="-128"
        y="-128"
        width={paintWidth}
        height={paintHeight}
      >
        <motion.div
          style={{ width: "100%", height: "100%", backgroundImage: reveal }}
        />
      </motion.foreignObject>
    </motion.g>
  );
}
