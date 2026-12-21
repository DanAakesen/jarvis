import { useCallback, useEffect, useRef, useState } from "react";
import { uiRouteForPage, uiTargetForRoute } from "../../shared/ui-navigation-routes.mjs";
import type { Destination } from "./DesktopNavigation";
import type { WorkspaceDisplay } from "./useWorkspaceDisplay";

type UsageView = "azure" | "github" | "estimates";
type Outcome = "applied" | "unsupported" | "unverified";
const settle = 8_000;
const pressed = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="group"][aria-label="Usage view"] button[aria-pressed="true"]')].some(button => button.textContent === label);

/**
 * Lets the server open a page of the full app for Dan ("show me GitHub usage"), and keeps it told which page is open.
 * Main owns the negotiation and the binding; this reports the page, applies a command through the app's own navigation, and
 * sends `applied` only after the page is on screen. A context is never sent while a command is applied, because the next
 * context cancels a pending command: the receipt goes first.
 */
export function useUiNavigation({ page, open, usageRoute, workspace }: {
  page: string;
  open: (id: Destination) => void;
  usageRoute: (route: string) => boolean;
  workspace: Pick<WorkspaceDisplay, "lease" | "dirty">;
}) {
  const [usage, setUsage] = useState<UsageView | null>(null);
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  const latest = useRef({ page, usage, visible, open, usageRoute, workspace });
  latest.current = { page, usage, visible, open, usageRoute, workspace };
  const applying = useRef<string | null>(null);
  const aborted = useRef(new Set<string>());

  const publish = useCallback((leaving = false) => {
    const { page: now, usage: view, visible: front, workspace: space } = latest.current;
    const lease = space.lease();
    const api = window.jarvisWindow;
    if (!lease || !api || applying.current) return;
    // The usage view reports itself a moment after the page opens; without it the route is not known yet.
    if (now === "usage" && view === null && !leaving) return;
    void Promise.resolve().then(() => api.publishUiNavigation(lease, uiRouteForPage(now, view), front && !leaving)).catch(() => { /* No UI navigation on this connection. */ });
  }, []);

  useEffect(() => {
    const show = (event: Event) => setUsage((event as CustomEvent<UsageView | null>).detail ?? null);
    window.addEventListener("jarvis-usage-visible", show);
    const seen = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", seen);
    return () => { window.removeEventListener("jarvis-usage-visible", show); document.removeEventListener("visibilitychange", seen); };
  }, []);

  useEffect(() => { publish(); }, [page, usage, visible, publish]);

  useEffect(() => {
    const api = window.jarvisWindow;
    if (!api) return;
    let alive = true;
    async function apply(command: { commandId: string; route: string }, until: number) {
      const { commandId, route } = command;
      const valid = () => alive && !aborted.current.has(commandId) && Date.now() < until;
      if (!valid()) return;
      const lease = latest.current.workspace.lease();
      if (!lease) return;
      if (applying.current) {
        // A second command while one is being applied is never queued behind a page the owner has not seen yet.
        await api!.acknowledgeUiNavigation(lease, commandId, "stale", undefined, "Another page is still opening.").catch(() => {});
        return;
      }
      applying.current = commandId;
      let outcome: Outcome = "unverified", reason: string | undefined;
      try {
        const target = uiTargetForRoute(route);
        if (!target) { outcome = "unsupported"; reason = "Jarvis Windows cannot open this page."; }
        else if (latest.current.workspace.dirty()) { outcome = "unsupported"; reason = "Finish the current edit or dialog first."; }
        else {
          const opened = target.usage ? latest.current.usageRoute(route) : (latest.current.open(target.page as Destination), true);
          if (!opened) { outcome = "unsupported"; reason = "Jarvis Windows cannot open this page."; }
          else {
            const limit = Math.min(until, Date.now() + settle);
            while (valid() && Date.now() < limit) {
              await new Promise(resolve => setTimeout(resolve, 35));
              if (document.querySelector(".desktop-page-content")?.getAttribute("data-destination") !== target.page) continue;
              if (target.usage && !pressed(target.usage === "github" ? "GitHub" : "Azure bill")) continue;
              outcome = "applied";
              break;
            }
            if (outcome !== "applied") reason = "The page did not open in time.";
          }
        }
        // A command that was cancelled or ran out of time gets no receipt: the server has settled it already.
        if (valid()) await api!.acknowledgeUiNavigation(lease, commandId, outcome, outcome === "applied" ? route : undefined, reason).catch(() => {});
      } finally {
        applying.current = null;
        aborted.current.delete(commandId);
        publish();
      }
    }
    const unsubscribe = api.onWorkspaceEvent(event => {
      if (event.type === "ui-ready") publish();
      else if (event.type === "ui-cancel" && event.id) aborted.current.add(event.id);
      else if (event.type === "ui-command" && event.expiresAt && event.navigation) void apply(event.navigation, event.expiresAt);
    });
    return () => { alive = false; unsubscribe(); applying.current = null; publish(true); };
  }, [publish]);
}
