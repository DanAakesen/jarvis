import { useEffect, useRef } from "react";
import {
  getLatticeModel,
  makeLatticeScene,
  latticeDetailForSize,
} from "./shared/jarvis-lattice";
import { createOrbAnimator } from "./shared/jarvis-orb-motion";
import { paintLattice } from "./shared/jarvis-lattice-painter";
import type { JarvisOrbState } from "./shared/voice-presentation";
export function JarvisOrb({
  awake,
  reduced,
  activity = "idle",
  levels,
}: {
  awake: boolean;
  reduced: boolean;
  activity?: JarvisOrbState;
  levels?: () => {input:number;playback:number};
}) {
  const audio = useRef(levels);
  audio.current = levels;
  const ref = useRef<HTMLCanvasElement>(null);
  const state = useRef({ awake, reduced, activity });
  const redraw = useRef(() => {});
  useEffect(() => {
    state.current = { awake, reduced, activity };
    redraw.current();
  }, [awake, reduced, activity]);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const animator = createOrbAnimator();
    const model = getLatticeModel();
    let id = 0,
      last = performance.now() - 40,
      disposed = false;
    const draw = (now: number) => {
      id = 0;
      if (disposed || document.hidden) return;
      if (!state.current.reduced && now - last < 31) {
        id = requestAnimationFrame(draw);
        return;
      }
      const size = canvas.clientWidth || 56;
      const dpr = Math.min(devicePixelRatio, 2);
      if (canvas.width !== Math.round(size * dpr)) {
        canvas.width = Math.round(size * dpr);
        canvas.height = canvas.width;
      }
      const level = audio.current?.();
      const frame = animator.step(Math.min(0.12, (now - last) / 1000), {
        awake: state.current.awake ? 0.65 : 0.35,
        state: state.current.activity,
        input: level?.input ?? 0,
        playback: level?.playback ?? 0,
        reducedMotion: state.current.reduced,
      });
      last = now;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paintLattice(
        ctx,
        makeLatticeScene(model, frame, latticeDetailForSize(size)),
        frame,
        { size },
      );
      if (!state.current.reduced) id = requestAnimationFrame(draw);
    };
    const wake = () => {
      if (!id && !document.hidden) {
        last = performance.now() - 40;
        id = requestAnimationFrame(draw);
      }
    };
    const visibility = () => {
      if (document.hidden) {
        cancelAnimationFrame(id);
        id = 0;
      } else wake();
    };
    redraw.current = () => {
      cancelAnimationFrame(id);
      id = 0;
      wake();
    };
    const resize = new ResizeObserver(wake);
    resize.observe(canvas);
    document.addEventListener("visibilitychange", visibility);
    wake();
    return () => {
      disposed = true;
      resize.disconnect();
      cancelAnimationFrame(id);
      document.removeEventListener("visibilitychange", visibility);
      redraw.current = () => {};
    };
  }, []);
  return <canvas ref={ref} className="orb-canvas" aria-hidden="true" />;
}
