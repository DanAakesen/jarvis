import { useEffect, useId } from "react";
import {
  AnimatePresence,
  animate,
  motion,
  useMotionValue,
  useTransform,
  type MotionValue,
} from "motion/react";
import { headerOffsets } from "../shared/geometry.mjs";
import { WidgetBorder } from "./WidgetBorder";

function panelPath(width: number, height: number, inset: number) {
  const revealed = Math.min(1, Math.max(0, (width - 64) / 140));
  const opened = Math.min(1, Math.max(0, (height - 64) / 96));
  const r = 32 - (16 - 4 * opened) * revealed - inset;
  const right = width - inset;
  const base = height - inset;
  const c = r * 0.55228475;
  return `M${inset + r},${inset} H${right - r} C${right - r + c},${inset} ${right},${inset + r - c} ${right},${inset + r} V${base - r} C${right},${base - r + c} ${right - r + c},${base} ${right - r},${base} H${inset + r} C${inset + r - c},${base} ${inset},${base - r + c} ${inset},${base - r} V${inset + r} C${inset},${inset + r - c} ${inset + r - c},${inset} ${inset + r},${inset} Z`;
}

function collarPath(
  reach: number,
  inset: number,
  edge: Edge,
  offset: number,
  yOffset = 0,
  attachment = 1,
) {
  const end = 32 + reach * attachment + inset - 0.5;
  const control = (32 - inset) * 0.55228475;
  const point = (x: number, y: number) => {
    if (edge === "left") return `${offset + 64 - x},${64 - y + yOffset}`;
    if (edge === "top") return `${offset + y},${64 - x + yOffset}`;
    if (edge === "bottom") return `${offset + 64 - y},${x + yOffset}`;
    return `${offset + x},${y + yOffset}`;
  };
  return `M${point(end, -12 * attachment)} C${point(end, -3 * attachment)} ${point(end - 10 * attachment, inset)} ${point(32, inset)} C${point(32 - control, inset)} ${point(inset, 32 - control)} ${point(inset, 32)} C${point(inset, 32 + control)} ${point(32 - control, 64 - inset)} ${point(32, 64 - inset)} C${point(end - 10 * attachment, 64 - inset)} ${point(end, 64 + 3 * attachment)} ${point(end, 64 + 12 * attachment)} Z`;
}

/** The row and collar share one fill and rim; overlapping shapes never leave a seam. */
export function DockAttachment({
  edge,
  width,
  height,
  reach,
  active,
  detached,
  reduced,
  borderTrigger,
}: {
  edge: Edge;
  width: MotionValue<number>;
  height: MotionValue<number>;
  reach: MotionValue<number>;
  active: boolean;
  detached: boolean;
  reduced: boolean;
  borderTrigger: string;
}) {
  const id = useId();
  const attachment = useMotionValue(1);
  useEffect(() => {
    const retract = animate(attachment, detached ? 0 : 1, {
      duration: reduced ? 0 : 0.24,
      delay: reduced || !detached ? 0 : 0.28,
      ease: [0.22, 1, 0.36, 1],
    });
    return () => retract.stop();
  }, [attachment, detached, reduced]);
  const orbOffset = () => width.get() / 2 - 32;
  const orbY = () => headerOffsets(height.get(), edge).orbTop;
  const rowY = useTransform(() => headerOffsets(height.get(), edge).rowTop);
  const rowBase = useTransform(rowY, (y) => y + 64);
  const outerPanel = useTransform(() =>
    panelPath(width.get(), height.get(), 0.5),
  );
  const innerPanel = useTransform(() =>
    panelPath(width.get(), height.get(), 1.15),
  );
  const outerCollar = useTransform(() =>
    collarPath(reach.get(), 0.5, edge, orbOffset(), orbY(), attachment.get()),
  );
  const innerCollar = useTransform(() =>
    collarPath(reach.get(), 1.15, edge, orbOffset(), orbY(), attachment.get()),
  );
  const paintWidth = useTransform(width, (value) => value + 256);
  const paintHeight = useTransform(height, (value) => value + 256);
  return (
    <svg className="dock-attachment" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`${id}-fill`} x1="0" y1="0" x2="0" y2="1">
          <stop
            offset="0"
            stopColor="var(--window-fill-start)"
            stopOpacity="var(--widget-fill-start-opacity)"
          />
          <stop
            offset="1"
            stopColor="var(--window-fill-end)"
            stopOpacity="var(--widget-fill-end-opacity)"
          />
        </linearGradient>
        <motion.linearGradient
          id={`${id}-readability`}
          gradientUnits="userSpaceOnUse"
          x1="0"
          y1={rowY}
          x2="0"
          y2={rowBase}
        >
          <stop
            offset="0"
            stopColor="var(--widget-readability)"
            stopOpacity="0"
          />
          <stop
            offset=".25"
            stopColor="var(--widget-readability)"
            stopOpacity=".28"
          />
          <stop
            offset=".75"
            stopColor="var(--widget-readability)"
            stopOpacity=".28"
          />
          <stop
            offset="1"
            stopColor="var(--widget-readability)"
            stopOpacity="0"
          />
        </motion.linearGradient>
        <motion.mask
          id={`${id}-shape`}
          maskUnits="userSpaceOnUse"
          x="-128"
          y="-128"
          width={paintWidth}
          height={paintHeight}
        >
          <motion.path d={outerPanel} fill="white" />
          <motion.path d={outerCollar} fill="white" />
        </motion.mask>
        <motion.mask
          id={`${id}-rim`}
          maskUnits="userSpaceOnUse"
          x="-128"
          y="-128"
          width={paintWidth}
          height={paintHeight}
        >
          <motion.rect
            x="-128"
            y="-128"
            width={paintWidth}
            height={paintHeight}
            fill="white"
          />
          <motion.path d={innerPanel} fill="black" />
          <motion.path d={innerCollar} fill="black" />
        </motion.mask>
      </defs>
      {detached?<g>
        <motion.path className="dock-fill" d={outerPanel} fill={`url(#${id}-fill)`} stroke="var(--chat-rule)" strokeWidth={.7}/>
        {active&&<WidgetBorder width={width} height={height} bottom={edge==="bottom"} reduced={reduced} trigger={borderTrigger}/>}
      </g>:<g mask={`url(#${id}-shape)`}>
        <motion.rect
          className="dock-fill"
          x="-128"
          y="-128"
          width={paintWidth}
          height={paintHeight}
          fill={`url(#${id}-fill)`}
        />
        <motion.rect
          className="dock-readability"
          x="-128"
          y={rowY}
          width={paintWidth}
          height="64"
          fill={`url(#${id}-readability)`}
        />
        <motion.rect
          className="dock-rim"
          x="-128"
          y="-128"
          width={paintWidth}
          height={paintHeight}
          mask={`url(#${id}-rim)`}
        />
        <g mask={`url(#${id}-rim)`}>
          <AnimatePresence>
            {active && (
              <WidgetBorder
                width={width}
                height={height}
                bottom={edge === "bottom"}
                reduced={reduced}
                trigger={borderTrigger}
              />
            )}
          </AnimatePresence>
        </g>
      </g>}
    </svg>
  );
}
