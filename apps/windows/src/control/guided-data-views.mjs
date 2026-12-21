// Pure guided-view resolvers for Tasks, Calendar and Usage on Windows.
// Each resolver is invoked repeatedly by useGuidedView (~80ms) with the latest render snapshot:
// - returns null while applying view-only state transitions or waiting for data to load
// - returns the actual rendered HTMLElement once the target data is present
// - throws a fixed generic Error when the requested view is unsupported, unavailable, hidden or empty
// None of these resolvers ever persist preferences, layouts, tasks, events or localStorage entries.

import { addDays } from "../home/home-data.mjs";
import {
  ERR_AVAILABILITY_UNEXPECTED,
  ERR_FREE_PERIOD_UNSUPPORTED,
  parseCalendarAvailability,
} from "../calendar/calendar-availability.mjs";

/**
 * @typedef {import("../calendar/calendar-availability.mjs").VerifiedCalendarAvailability} VerifiedCalendarAvailability
 * @typedef {{topic?:string,period?:string,scope?:string,filter?:string,muscle?:string,notePath?:string,availability?:unknown}} GuideRequestLike
 * @typedef {"All"|"Work"|"Personal"} TaskScopeValue
 * @typedef {"Day"|"Week"|"Month"|"Agenda"} CalendarPeriodValue
 * @typedef {"current_month"|"last_month"|"7d"|"30d"|"90d"|"all"|"today"} UsagePeriodValue
 */

/** @type {Record<string, TaskScopeValue>} */
const taskScopes = { all: "All", work: "Work", personal: "Personal" };
/** @type {Record<string, UsagePeriodValue>} */
const usagePeriods = { month: "current_month", last_month: "last_month", week: "7d" };

/** First local calendar day of the month before `today` (YYYY-MM-DD), without day-of-month rollover bugs.
 * @param {string} today */
export function previousMonthStart(today) {
  const [year, month] = today.split("-").map(Number);
  const targetYear = month === 1 ? year - 1 : year;
  const targetMonth = month === 1 ? 12 : month - 1;
  return String(targetYear).padStart(4, "0") + "-" + String(targetMonth).padStart(2, "0") + "-01";
}

/**
 * @template T
 * @param {GuideRequestLike} request
 * @param {{
 *   signedOut: boolean,
 *   loading: boolean,
 *   error: boolean,
 *   scope: TaskScopeValue,
 *   day: string,
 *   query: string,
 *   today: string,
 *   groups: { name: string, rows: unknown[], shown: unknown[] }[],
 *   filteredCount: number,
 *   listElement: T | null,
 *   groupElement: (name: string) => T | null,
 * }} state
 * @param {{
 *   setScope: (scope: TaskScopeValue) => void,
 *   setDay: (day: string) => void,
 *   clearQuery: () => void,
 * }} actions
 * @returns {T | null}
 */
export function resolveTasksGuide(request, state, actions) {
  if (request.availability !== undefined) {
    throw Error(ERR_AVAILABILITY_UNEXPECTED);
  }
  if (request.scope !== undefined && !(request.scope in taskScopes)) {
    throw Error("That scope is unavailable in Tasks.");
  }
  if (request.filter !== undefined && request.filter !== "overdue") {
    throw Error("That filter is unavailable in Tasks.");
  }
  if (request.filter === "overdue" && request.period !== undefined) {
    throw Error("That period cannot be combined with overdue tasks.");
  }

  /** @type {TaskScopeValue} */
  const targetScope = request.scope ? taskScopes[request.scope] : "All";
  let targetDay = "";
  if (request.filter === "overdue") {
    targetDay = "overdue";
  } else if (request.period !== undefined) {
    if (request.period === "today") targetDay = state.today;
    else if (request.period === "tomorrow") targetDay = addDays(state.today, 1);
    else throw Error("That period is unavailable in Tasks.");
  }

  if (state.signedOut) throw Error("Sign in to load your tasks.");
  if (state.loading) return null;
  if (state.error) throw Error("Tasks could not be loaded.");

  let changed = false;
  if (state.scope !== targetScope) {
    actions.setScope(targetScope);
    changed = true;
  }
  if (state.day !== targetDay) {
    actions.setDay(targetDay);
    changed = true;
  }
  if (state.query !== "") {
    actions.clearQuery();
    changed = true;
  }
  if (changed) return null;

  const findGroup = (/** @type {string[]} */ preferred) =>
    preferred.find(name => state.groups.some(group => group.name === name && group.shown.length > 0));

  if (request.filter === "overdue") {
    const groupName = findGroup(["Overdue", "Pinned"]);
    if (!groupName) throw Error("No overdue tasks match that view.");
    return state.groupElement(groupName) ?? null;
  }
  if (request.period === "today") {
    const groupName = findGroup(["Today", "Pinned"]);
    if (!groupName) throw Error("No tasks match that view.");
    return state.groupElement(groupName) ?? null;
  }
  if (request.period === "tomorrow") {
    const groupName = findGroup(["Upcoming", "Pinned"]);
    if (!groupName) throw Error("No tasks match that view.");
    return state.groupElement(groupName) ?? null;
  }

  if (state.filteredCount === 0) throw Error("No tasks match that view.");
  return state.listElement ?? null;
}

/**
 * @template T
 * @param {GuideRequestLike} request
 * @param {{
 *   locked: boolean,
 *   hasDraft: boolean,
 *   period: CalendarPeriodValue,
 *   selected: string,
 *   filter: string,
 *   picked: string,
 *   today: string,
 *   now?: number | Date | string,
 *   loading: boolean,
 *   error: boolean,
 *   truncated: boolean,
 *   availabilityKey?: string | null,
 *   mainElement: T | null,
 *   agendaElement: T | null,
 *   availabilityElement?: T | null,
 * }} state
 * @param {{
 *   setPeriod: (period: CalendarPeriodValue) => void,
 *   setSelected: (day: string) => void,
 *   clearFilter: () => void,
 *   clearPicked: () => void,
 *   setAvailability?: (availability: VerifiedCalendarAvailability) => void,
 *   clearAvailability?: () => void,
 * }} actions
 * @returns {T | null}
 */
export function resolveCalendarGuide(request, state, actions) {
  const clearStale = () => {
    if (state.availabilityKey && !state.hasDraft) {
      actions.clearAvailability?.();
    }
  };

  if (!request || typeof request !== "object" || Array.isArray(request)) {
    clearStale();
    throw Error("That data view is unavailable.");
  }
  if (request.topic !== undefined && request.topic !== "calendar") {
    clearStale();
    throw Error("That data view is unavailable.");
  }
  if (request.muscle !== undefined || request.notePath !== undefined) {
    clearStale();
    throw Error("That data view is unavailable.");
  }
  if (request.scope === "work") {
    clearStale();
    throw Error("Work calendar is not available in Jarvis.");
  }
  if (request.scope !== undefined && request.scope !== "personal") {
    clearStale();
    throw Error("That scope is unavailable in Calendar.");
  }
  if (request.filter !== undefined && request.filter !== "free") {
    clearStale();
    throw Error("That filter is unavailable in Calendar.");
  }
  if (request.filter !== "free" && request.availability !== undefined) {
    clearStale();
    throw Error(ERR_AVAILABILITY_UNEXPECTED);
  }

  if (request.filter === "free") {
    if (request.period !== "today" && request.period !== "tomorrow") {
      clearStale();
      if (request.period !== undefined && request.period !== "week" && request.period !== "month" && request.period !== "last_month") {
        throw Error("That period is unavailable in Calendar.");
      }
      throw Error(ERR_FREE_PERIOD_UNSUPPORTED);
    }
    let parsed;
    try {
      parsed = parseCalendarAvailability(request.availability, request.period, { now: state.now, today: state.today });
    } catch (error) {
      clearStale();
      throw error;
    }

    if (state.hasDraft) throw Error("Finish the current edit or dialog first.");
    if (state.locked) {
      clearStale();
      throw Error("Sign in to load your calendar.");
    }
    if (typeof actions.setAvailability !== "function") {
      throw Error("That data view is unavailable.");
    }

    let changed = false;
    if (state.period !== "Day") {
      actions.setPeriod("Day");
      changed = true;
    }
    if (state.selected !== parsed.day) {
      actions.setSelected(parsed.day);
      changed = true;
    }
    if (state.filter !== "") {
      actions.clearFilter();
      changed = true;
    }
    if (state.picked !== "") {
      actions.clearPicked();
      changed = true;
    }
    if (changed) {
      if (!state.error && !state.truncated && state.availabilityKey !== parsed.key) {
        actions.setAvailability(parsed);
      }
      return null;
    }

    if (state.loading) return null;
    if (state.error) {
      clearStale();
      throw Error("Calendar could not be loaded.");
    }
    if (state.truncated) {
      clearStale();
      throw Error("Calendar results were incomplete.");
    }

    if (state.availabilityKey !== parsed.key) {
      actions.setAvailability(parsed);
      return null;
    }

    return state.availabilityElement ?? null;
  }

  const span = request.period ?? "today";
  /** @type {CalendarPeriodValue} */
  let targetPeriod;
  let targetDay;
  if (span === "today") {
    targetPeriod = "Day";
    targetDay = state.today;
  } else if (span === "tomorrow") {
    targetPeriod = "Day";
    targetDay = addDays(state.today, 1);
  } else if (span === "week") {
    targetPeriod = "Week";
    targetDay = state.today;
  } else if (span === "month") {
    targetPeriod = "Month";
    targetDay = state.today;
  } else if (span === "last_month") {
    targetPeriod = "Month";
    targetDay = previousMonthStart(state.today);
  } else {
    clearStale();
    throw Error("That period is unavailable in Calendar.");
  }

  if (state.hasDraft) throw Error("Finish the current edit or dialog first.");
  if (state.locked) {
    clearStale();
    throw Error("Sign in to load your calendar.");
  }

  let changed = false;
  if (state.period !== targetPeriod) {
    actions.setPeriod(targetPeriod);
    changed = true;
  }
  if (state.selected !== targetDay) {
    actions.setSelected(targetDay);
    changed = true;
  }
  if (state.filter !== "") {
    actions.clearFilter();
    changed = true;
  }
  if (state.picked !== "") {
    actions.clearPicked();
    changed = true;
  }
  if (state.availabilityKey) {
    actions.clearAvailability?.();
    changed = true;
  }
  if (changed) return null;

  if (state.loading) return null;
  if (state.error) throw Error("Calendar could not be loaded.");
  if (state.truncated) throw Error("Calendar results were incomplete.");

  if (targetPeriod === "Day") {
    return state.agendaElement ?? state.mainElement ?? null;
  }
  return state.mainElement ?? null;
}

/**
 * @template T
 * @param {GuideRequestLike} request
 * @param {{
 *   signedOut: boolean,
 *   editingLayout: boolean,
 *   breakdownHidden: boolean,
 *   period: UsagePeriodValue,
 *   selected: number | null,
 *   loading: boolean,
 *   error: boolean,
 *   hasReport: boolean,
 *   reportPeriod: string | null,
 *   usesCost: boolean,
 *   breakdownCount: number,
 *   breakdownElement: T | null,
 * }} state
 * @param {{
 *   setPeriod: (period: UsagePeriodValue) => void,
 *   clearSelected: () => void,
 * }} actions
 * @returns {T | null}
 */
export function resolveUsageGuide(request, state, actions) {
  if (request.availability !== undefined) {
    throw Error(ERR_AVAILABILITY_UNEXPECTED);
  }
  if (request.scope !== undefined) {
    throw Error("That scope is unavailable in Usage.");
  }
  if (request.filter !== undefined) {
    throw Error("That filter is unavailable in Usage.");
  }

  /** @type {UsagePeriodValue} */
  let targetPeriod = "current_month";
  if (request.period !== undefined) {
    if (!(request.period in usagePeriods)) {
      throw Error("That period is unavailable in Usage.");
    }
    targetPeriod = usagePeriods[request.period];
  }

  if (state.signedOut) throw Error("Sign in to load usage.");
  if (state.editingLayout) throw Error("Finish editing the Usage layout first.");
  if (state.breakdownHidden) throw Error("The Breakdown panel is hidden.");

  let changed = false;
  if (state.period !== targetPeriod) {
    actions.setPeriod(targetPeriod);
    changed = true;
  }
  if (state.selected !== null) {
    actions.clearSelected();
    changed = true;
  }
  if (changed) return null;

  if (state.loading) return null;
  if (state.error || !state.hasReport) throw Error("Usage could not be loaded.");
  if (state.reportPeriod !== targetPeriod) return null;
  if (!state.usesCost) throw Error("No recorded cost is available for that period.");
  if (state.breakdownCount === 0) throw Error("No cost breakdown entries are available for that period.");

  return state.breakdownElement ?? null;
}
