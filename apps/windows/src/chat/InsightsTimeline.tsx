import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDown,
  CalendarBlank,
  CaretDown,
  CaretRight,
  CaretUp,
  Check,
  CheckSquare,
  Code,
  EnvelopeSimple,
  Globe,
  Heartbeat,
  MagnifyingGlass,
  NoteBlank,
  Sparkle,
  WarningCircle,
  Wrench,
} from "@phosphor-icons/react";
import { JarvisOrb } from "../orb/JarvisOrb";
import { failedCount, unsettledReceipt, type InsightEntry, type InsightIcon } from "./chat-insights";

export function BeatIcon({ icon }: { icon: InsightIcon }) {
  const props = { size: 13, weight: "regular" as const, "aria-hidden": true as const };
  switch (icon) {
    case "search":
      return <MagnifyingGlass {...props} />;
    case "calendar":
      return <CalendarBlank {...props} />;
    case "mail":
      return <EnvelopeSimple {...props} />;
    case "note":
      return <NoteBlank {...props} />;
    case "task":
      return <CheckSquare {...props} />;
    case "browser":
      return <Globe {...props} />;
    case "health":
      return <Heartbeat {...props} />;
    case "code":
      return <Code {...props} />;
    case "warn":
      return <WarningCircle {...props} />;
    case "spark":
      return <Sparkle {...props} />;
    default:
      return <Wrench {...props} />;
  }
}

function runningVerb(icon: InsightIcon): string {
  switch (icon) {
    case "search":
      return "Checking";
    case "browser":
    case "note":
    case "mail":
      return "Reading";
    default:
      return "Working";
  }
}

export function statusMeta(item: InsightEntry): { label: string; kind: string } | null {
  if (item.status === "running") {
    return { label: runningVerb(item.icon), kind: "running" };
  }
  if (item.status === "ok" && item.kind === "tool") {
    return { label: "Done", kind: "ok" };
  }
  if (item.status === "partialUnknown") return { label: "Partially completed · Some unconfirmed", kind: "unverified" };
  if (item.status === "partial") return { label: "Partially completed", kind: "unverified" };
  if (item.status === "unconfirmed") return { label: "Outcome unconfirmed", kind: "unverified" };
  if (item.status === "unverified") {
    return { label: "Opened · unverified", kind: "unverified" };
  }
  if (item.status === "refused") {
    return { label: "Refused", kind: "error" };
  }
  if (item.status === "error") {
    return { label: "Failed", kind: "error" };
  }
  if (item.kind === "stopped") {
    return { label: "Stopped", kind: "warn" };
  }
  return null;
}

/**
 * Borderless inline vertical Insights carousel/timeline placed between the user's message and Jarvis's reply.
 * Shows 4–5 visible rows with icons linked by a fine vertical track; gently recedes earlier rows, emphasizes the
 * latest active row, smoothly follows new live updates unless the owner scrolls up, and folds cleanly on completion.
 */
export function InsightsTimeline({
  items,
  active,
  hasReply,
  reduced,
  compact = false,
}: {
  items: InsightEntry[];
  active: boolean;
  hasReply: boolean;
  reduced: boolean;
  compact?: boolean;
}) {
  const hasProblem = items.some((item) => item.status === "error" || item.status === "refused" || item.kind === "stopped");
  // Open automatically while live, or if a turn ended with an error/stop before producing a reply.
  const [open, setOpen] = useState(() => active || (hasProblem && !hasReply));
  const userToggledRef = useRef(false);
  const wasActiveRef = useRef(active);

  useEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (!wasActive && active) {
      userToggledRef.current = false;
      setOpen(true);
    } else if (wasActive && !active) {
      // Fold cleanly on completion unless the turn failed without a reply or the owner manually toggled open after.
      if (!userToggledRef.current) {
        setOpen(hasProblem && !hasReply);
      }
    }
  }, [active, hasProblem, hasReply]);

  const reelRef = useRef<HTMLDivElement>(null);
  const [tail, setTail] = useState(true);
  const [scrollBounds, setScrollBounds] = useState({ scrollable: false, atTop: true, atBottom: true });

  const updateScrollBounds = () => {
    const el = reelRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const scrollable = maxScroll > 6;
    const atTop = el.scrollTop <= 4;
    const atBottom = maxScroll - el.scrollTop <= 14;
    setScrollBounds((prev) =>
      prev.scrollable === scrollable && prev.atTop === atTop && prev.atBottom === atBottom
        ? prev
        : { scrollable, atTop, atBottom },
    );
    return { atBottom };
  };

  useLayoutEffect(() => {
    if (!open) return;
    const el = reelRef.current;
    if (!el) return;
    if (tail) {
      el.scrollTo({
        top: el.scrollHeight,
        behavior: reduced ? "auto" : "smooth",
      });
    }
    updateScrollBounds();
  }, [items, open, tail, reduced]);

  useEffect(() => {
    if (!open) return;
    const el = reelRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => updateScrollBounds());
    observer.observe(el);
    return () => observer.disconnect();
  }, [open]);

  if (!items.length) return null;

  const toggleOpen = () => {
    userToggledRef.current = true;
    setOpen((prev) => !prev);
  };

  const jumpLatest = () => {
    setTail(true);
    const el = reelRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? "auto" : "smooth" });
  };

  const stepReel = (direction: -1 | 1) => {
    const el = reelRef.current;
    if (!el) return;
    const rowStep = Math.max(38, Math.round(el.clientHeight / 3));
    if (direction < 0) setTail(false);
    el.scrollBy({ top: direction * rowStep, behavior: reduced ? "auto" : "smooth" });
  };

  const handleScroll = () => {
    const res = updateScrollBounds();
    if (!res) return;
    if (res.atBottom) {
      if (!tail) setTail(true);
    } else if (tail) {
      setTail(false);
    }
  };

  const failed = failedCount(items);
  const unsettled = unsettledReceipt(items);
  const countLabel = items.length === 1 ? "1 update" : `${items.length} updates`;

  return (
    <section
      className={"jv-ic-insights" + (open ? " is-open" : "") + (active ? " is-live" : "") + (compact ? " is-compact" : "")}
      aria-label="Insights"
      data-insights-open={open}
      data-insights-live={active}
    >
      <div className="jv-ic-insights__head">
        <button
          type="button"
          className="jv-ic-insights__toggle"
          aria-expanded={open}
          onClick={toggleOpen}
        >
          <CaretRight className="jv-ic-insights__caret" size={13} aria-hidden="true" />
          <span className="jv-ic-insights__title">Insights</span>
          <span className="jv-ic-insights__count">{countLabel}</span>
          {active && (
            <span className="jv-ic-insights__live" role="status">
              <i className="jv-ic-beacon" aria-hidden="true" />
              Live
            </span>
          )}
          {!active && failed > 0 && (
            <span className="jv-ic-insights__warn">
              <WarningCircle size={13} aria-hidden="true" />
              {failed} failed
            </span>
          )}
          {!open && unsettled && <span className="jv-ic-insights__unsure">{statusMeta(unsettled)?.label}</span>}
        </button>

        {open && scrollBounds.scrollable && (
          <div className="jv-ic-insights__nav">
            {!tail && (
              <button
                type="button"
                className="jv-ic-insights__latest"
                onClick={jumpLatest}
              >
                <ArrowDown size={12} aria-hidden="true" />
                Latest
              </button>
            )}
            <button
              type="button"
              className="jv-ic-insights__step"
              aria-label="Earlier insight updates"
              disabled={scrollBounds.atTop}
              onClick={() => stepReel(-1)}
            >
              <CaretUp size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="jv-ic-insights__step"
              aria-label="Newer insight updates"
              disabled={scrollBounds.atBottom}
              onClick={() => stepReel(1)}
            >
              <CaretDown size={13} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {open && (
        <div
          ref={reelRef}
          className="jv-ic-reel"
          role="log"
          aria-label="Turn insights timeline"
          aria-live={active ? "polite" : "off"}
          onScroll={handleScroll}
        >
          <ol className="jv-ic-beats">
            {items.map((item, idx) => {
              const isLatest = idx === items.length - 1;
              const isLiveRow = active && (item.status === "running" || isLatest);
              const isReceded = idx < items.length - 3;
              const meta = statusMeta(item);
              const isError = item.status === "error" || item.status === "refused";
              const useLiveOrb = isLiveRow && item.kind === "commentary";
              return (
                <li
                  key={item.id}
                  className={
                    "jv-ic-beat" +
                    (item.kind === "commentary" ? " is-comment" : "") +
                    (isLiveRow ? " is-live" : "") +
                    (isReceded ? " is-receded" : "") +
                    (isError ? " is-error" : "") +
                    (item.status === "unverified" || item.status === "unconfirmed" || item.status === "partial" || item.status === "partialUnknown" ? " is-unverified" : "")
                  }
                  data-insight-id={item.id}
                  data-insight-status={item.status}
                >
                  <span className="jv-ic-beat__rail" aria-hidden="true">
                    {useLiveOrb ? (
                      <span className="jv-ic-mini-orb is-beat">
                        <span className="jv-ic-mini-orb__canvas">
                          <JarvisOrb reduced={reduced} activity="thinking" />
                        </span>
                      </span>
                    ) : (
                      <span className="jv-ic-beat__node">
                        <BeatIcon icon={item.icon} />
                      </span>
                    )}
                  </span>
                  <span className="jv-ic-beat__body">
                    <span className="jv-ic-beat__text">{item.text}</span>
                    {meta && (
                      <span className={"jv-ic-beat__meta is-" + meta.kind}>
                        {meta.kind === "running" && <i className="jv-ic-beacon" aria-hidden="true" />}
                        {meta.kind === "ok" && <Check size={11} weight="bold" aria-hidden="true" />}
                        {meta.label}
                      </span>
                    )}
                  </span>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}
