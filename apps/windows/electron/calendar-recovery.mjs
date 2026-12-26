import { randomUUID } from "node:crypto";

// Only the main process retains the frozen PATCH and server credential. The
// renderer gets a short-lived reference, scoped to this signed-in session.
export function calendarRecovery(session, request) {
  let offer;
  const stale = () => Error("Could not confirm the original series. Check Apple Calendar before trying again.");
  return {
    clear() { offer = undefined; },
    async save(owner, route) {
      offer = undefined;
      const { method, path, headers, body } = structuredClone(route);
      if (session() !== owner) throw stale();
      const response = await request(owner.token, method, path, body, headers, [503]);
      if (session() !== owner) throw stale();
      if (response.status !== 503) return response.status === 204 ? null : response.json();
      const result = await response.json().catch(() => null);
      if (result?.code !== "series_partly_changed") throw Error("Jarvis returned HTTP 503.");
      const token = result.keepOriginalToken;
      if (typeof token !== "string" || !/^[a-f0-9]{32}$/.test(token) || method !== "PATCH" ||
          body.scope !== "following" || !headers["If-Match"] || headers["X-Jarvis-iCloud-Series"] !== "1" ||
          !/^icloud:[A-Za-z0-9_-]{16}$/.test(body.calendarId) ||
          !path.startsWith("/calendar/events/icloud_" + body.calendarId.slice(7) + "_") ||
          !/^\/calendar\/events\/icloud_[A-Za-z0-9_-]{16}_[0-9TZ]{8,16}_[A-Za-z0-9_-]{1,59}$/.test(path)) {
        throw Error(typeof result.error === "string" && !token ? result.error.slice(0, 300) : "Check the series in Apple Calendar.");
      }
      offer = { owner, path, headers, body, token, id: randomUUID() };
      return { calendarRecovery: offer.id };
    },
    async keep(owner, id) {
      const current = offer;
      if (!current || owner !== session() || current.owner !== owner || current.id !== id) throw stale();
      offer = undefined;
      try {
        const response = await request(owner.token, "POST", current.path + "/keep-original", current.body,
          { ...current.headers, "X-Jarvis-Recovery": current.token });
        if (response.status !== 200 || (await response.json()).resolution !== "original_kept" || session() !== owner) throw stale();
        return { resolution: "original_kept" };
      } catch { throw stale(); }
    },
  };
}
