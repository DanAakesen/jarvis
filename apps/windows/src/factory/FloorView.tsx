import { usePageState } from "../design/PageMemory";
import { PanelGrid, PanelSlot, type PageLayout } from "../design/PanelLayout";
import { Roll } from "../design/Roll";
import { useContext, useEffect, useMemo, useState } from "react";
import { CaretRight, GitMerge, Robot, Stack, Timer, Wallet, Warning } from "@phosphor-icons/react";
import { actionName, controls, FactoryDetail, stateName } from "../chat/FactoryTask";
import { Menu, MenuRow } from "../design/Menu";
import { isMenuKey, menuPoint } from "../library/note-menu.mjs";
import { FactoryState, useFactoryRefresh, useProjectReleases } from "../chat/FactoryReadStatus";
import { clockTime, decisionCount, forDan, freshLabel, freshness, testAction, waitingCount, waitingFor } from "./overview";
import { releaseName, releaseState, stateLook } from "./release-state";
import { refreshDim, refreshLine } from "../design/Loading";
import { sampleJobs, titleCase, validTasks, type Job, type Project } from "../chat/factory-data";
import { FloorVisit, PageReadContext } from "../ui/useWorkspaceRead";
import { advice, agentRunning, calm, fallbackStages, floorStatusError, floorRows, onTheLine, previewDelivery, stageIds, stageNames, validStatus, type Delivery, type FloorRow } from "./delivery";
import { DeliveryPanel, useFactoryOverview } from "./DeliveryOverview";

// Every state a task on the line can be in. A finished worker stays on the line until its pull request is merged or closed.
const lineStates = ["Running", "NeedsAttention", "Paused", "PauseRequested", "Ready", "Done"];
// Each delivery report is a live GitHub read on the server, so only this many rows ask for one, and an unchanged task asks again only after this long.
const reportRows = 24, reportAge = 120000;
const signature = (task: Job) => [task.state, task.checks, task.checkConclusion, task.pullRequest?.number, task.pullRequest?.state, task.attemptCount, task.latestSessionEndReason].join("|");
type Known = Record<string, { at: number; signature: string; value: Delivery | null }>;
type Floor = { key: string; tasks?: Job[]; statuses: Record<string, Delivery | null | undefined>; capped: boolean; loading: boolean; error?: string; at?: number };
// What one project's line showed last, kept for the signed-in session so a return paints it at once. `run` lets only the newest read write it.
type Kept = { floor?: Floor; reports: Known; run: number; revision?: number };
const fresh = (): Kept => ({ reports: {}, run: 0 });
/** The tasks on the line of one project with the delivery report of each. */
function useFloor(account: string | null, projectId: string) {
  const key = JSON.stringify([account, projectId]);
  const reads = useContext(PageReadContext);
  const visit = useMemo(() => reads.sequence, [reads, key]);
  const kept = useMemo(() => reads.hold(account, "floor:" + projectId, fresh), [reads, account, projectId]);
  const blank: Floor = { key, statuses: {}, capped: false, loading: true };
  const [version, setVersion] = useState(0);
  const since = useMemo(() => reads.sequence, [reads, key, version]);
  const [floor, setFloor] = useState<Floor>(() => kept.floor ?? blank);
  // The selected task rechecks its delivery on every visit. Share that result with the line
  // and its retained snapshot, without issuing another request or renewing the task list.
  useEffect(() => reads.subscribeStatus(slot => {
    const previous = kept.floor;
    if (previous?.key !== key) return;
    const task = previous.tasks?.find(t => t.projectId === projectId && slot === reads.key(account, "factoryTaskStatus", JSON.stringify({ id: t.id })));
    if (!task) return;
    const next = reads.settledStatus(slot, (v: Delivery) => validStatus(v) && v.taskId === task.id, visit);
    if (next === undefined || previous.statuses[task.id] === next) return;
    kept.reports[task.id] = { at: Date.now(), signature: signature(task), value: next };
    kept.floor = { ...previous, statuses: { ...previous.statuses, [task.id]: next } };
    setFloor(kept.floor);
  }), [reads, visit, kept, key, account, projectId]);
  useEffect(() => {
    const revision = reads.factoryRevision;
    const age = Date.now() - (kept.floor?.at ?? -Infinity);
    if (!version && kept.revision === revision && kept.floor && !kept.floor.loading && !kept.floor.error
      && kept.floor.tasks?.slice(0, reportRows).every(task => kept.floor?.statuses[task.id]) && age >= 0 && age < 30_000) {
      setFloor(kept.floor);
      return;
    }
    let current = true;
    const api = window.jarvisWindow, all = kept.revision !== revision, run = ++kept.run;
    const latest = () => run === kept.run && revision === reads.factoryRevision;
    // A read that ends after Dan left the page still updates what he sees on return.
    const publish = (next: Floor) => { if (!latest()) return; kept.floor = next; if (current) setFloor(next); };
    const read = <T,>(operation: string, params: Record<string, string>, preview: () => T, valid: (value: T) => boolean, forced: boolean) =>
      reads.read<T>(api ? reads.key(account, operation, JSON.stringify(params)) : "", async () => api ? api.workspace<T>(operation, params) : preview(), valid, forced, operation === "factoryTaskStatus" ? visit : undefined);
    publish({ ...(kept.floor ?? blank), loading: true });
    async function load() {
      if (api && !account) throw new Error("Sign in to load your workspace.");
      const lists = await Promise.all(lineStates.map(state => read<{ tasks: Job[] }>("factoryTasks", { projectId, state, offset: "0", limit: "50" },
        () => ({ tasks: sampleJobs().tasks.filter(task => task.projectId === projectId && task.state === state) }), validTasks, version > 0)));
      if (!latest()) return;
      if (!lists.every(list => validTasks(list) && list.tasks.every(task => task.projectId === projectId))) throw new Error("Jarvis returned an incomplete report. Refresh to try again.");
      const tasks = lists.flatMap(list => list.tasks).filter(onTheLine), capped = lists.some(list => list.tasks.length === 50);
      const reports = kept.reports;
      for (const id of Object.keys(reports)) if (!tasks.some(task => task.id === id)) delete reports[id];
      const snapshot = () => Object.fromEntries(tasks.map(task => [task.id, reports[task.id]?.value]));
      const now = Date.now();
      const outdated = (task: Job) => !!reports[task.id] && reports[task.id].signature !== signature(task);
      const wanted = tasks.slice(0, reportRows).filter(task => all || !reports[task.id]?.value || outdated(task) || now - reports[task.id].at > reportAge);
      kept.revision = revision;
      for (const task of wanted) if (outdated(task) || all) delete reports[task.id];
      publish({ key, tasks, statuses: snapshot(), capped, loading: wanted.length > 0, at: now });
      if (!wanted.length) return;
      await Promise.all(wanted.map(async task => {
        let value: Delivery | null = null;
        const params = { id: task.id };
        const valid = (v: Delivery) => validStatus(v) && v.taskId === task.id;
        const slot = reads.key(account, "factoryTaskStatus", JSON.stringify(params));
        try {
          const report = reads.statusSince(slot, valid, since) ??
            await read<Delivery>("factoryTaskStatus", params, () => previewDelivery(task.id), valid, false);
          if (validStatus(report) && report.taskId === task.id) value = report;
        } catch { /* The row falls back to what the task record says. */ }
        // A newer detail check may have finished while this row was waiting.
        const settled = api ? reads.settledStatus(slot, valid, visit) : value;
        if (latest() && settled !== undefined) reports[task.id] = { at: now, signature: signature(task), value: settled };
      }));
      if (!latest()) return;
      publish({ key, tasks, statuses: snapshot(), capped, loading: false, at: now });
    }
    void load().catch(e => publish({ ...(kept.floor ?? blank), loading: false, error: e instanceof Error ? e.message : "Could not read the workspace." }));
    return () => { current = false; };
  }, [key, version, account, projectId, reads, kept, since]);
  const result = floor.key === key ? floor : blank;
  const error = result.error ?? floorStatusError(result.statuses);
  return { ...result, error, visit, data: result.tasks, refresh: () => setVersion(n => n + 1) };
}

// Only an issue with a decision or a test open is Dan's, and only the overview knows that: a stopped or paused task is not.
const ballNames = { run: "Agent working", wait: "Waiting", you: "Ready or paused", test: "Awaiting test", bad: "Stopped", ok: "Merged" };

function Track({ row, index }: { row: FloorRow; index: number }) {
  const stages = row.status?.flowStages?.length ? row.status.flowStages : fallbackStages(row.step);
  const at = stageIds.indexOf(row.step);
  return <span className="jv-track" aria-hidden="true">
    {stageIds.map((id, i) => {
      const stage = stages.find(item => item.id === id);
      return <i key={id} className={[i < at ? "is-done" : i === at ? "is-now is-" + row.ball : "is-next", stage || i === at ? "" : "is-skip"].join(" ")} />;
    })}
    {at > 0 && <b style={{ "--p": ((at + .5) / stageIds.length * 100).toFixed(2) + "%", "--d": (index * .47 % 3.2).toFixed(2) + "s" } as React.CSSProperties} />}
  </span>;
}

/** The Floor: every task on the line as one row through the real steps, the selected task beside what was shipped. */
export function FloorView({ describe, layout, account, project, query, onOpen, onReleases }: { describe: (task: string) => void; layout: PageLayout; account: string | null; project: Project; query: string; onOpen: (id: string) => void; onReleases: () => void }) {
  const floor = useFloor(account, project.id);
  const shipped = useProjectReleases(account, project.id);
  const overview = useFactoryOverview(account, project.id);
  useFactoryRefresh(floor.refresh);
  useFactoryRefresh(shipped.refresh);
  const rows = useMemo(() => floorRows(floor.tasks ?? [], floor.statuses, task => waitingFor(overview.data, task)?.tone === "test"), [floor.tasks, floor.statuses, overview.data]);
  const search = query.trim().toLowerCase();
  const shown = rows.filter(({ task }) => !search || task.title.toLowerCase().includes(search) || String(task.issueNumber ?? "") === search.replace(/^#/, ""));
  const [chosen, setChosen] = usePageState("floor." + project.id, "");
  // The menu of a row (right click, the context-menu key or Shift+F10). An action selects the task and is carried out by its panel below, which shows the result.
  const [menu, setMenu] = useState<{ row: FloorRow; anchor: HTMLElement; point: { x: number; y: number } } | null>(null);
  const [ask, setAsk] = useState<{ id: string; action: string; n: number } | null>(null), [linkError, setLinkError] = useState("");
  const github = (path: string) => { setLinkError(""); void window.jarvisWindow?.openWebLink("https://github.com/" + project.repo + "/" + path).catch(() => setLinkError("Could not open GitHub.")); };
  const canLink = !!window.jarvisWindow && /^[-\w.]+\/[-\w.]+$/.test(project.repo);
  const selected = shown.find(row => row.task.id === chosen) ?? shown.find(row => row.ball !== "wait" && row.ball !== "ok") ?? shown[0];
  useEffect(() => { window.dispatchEvent(new Event("jarvis-factory-visible")); }, [selected?.task.id]);
  useEffect(() => {
    describe(selected ? "Task " + selected.task.id + " · " + selected.task.title : "");
    return () => describe("");
  }, [describe, selected?.task.id, selected?.task.title]);

  const count = (test: (row: FloorRow) => boolean) => rows.filter(test).length;
  const working = rows.filter(row => row.ball === "run");
  const agents = [...new Set(working.map(row => row.task.agent))].map(agent => working.filter(row => row.task.agent === agent).length + " " + agent).join(" · ");
  const lastLine = floor.error && floor.at ? "Last available · " + clockTime(floor.at) : undefined;
  const counts = overview.data?.counts;
  const waiting = counts && waitingCount(counts);
  const decisions = counts && decisionCount(counts);
  const asks = overview.data?.items.filter(item => forDan(item.tone) && item.tone !== "test").map(item => "#" + item.issue.number).join(" · ");
  const coding = (row: FloorRow) => row.step === "working" && row.ball !== "test" && (row.task.state !== "Running" || agentRunning(row.task));
  const tests = count(row => row.ball === "test");
  const costs = rows.map(row => row.task.usageSummary?.costDkk).filter((cost): cost is number => typeof cost === "number");
  const more = floor.capped ? "+" : "";
  const merged = shipped.data?.pullRequests.filter(pull => pull.state === "merged").slice(0, 30) ?? [];

  return <PanelGrid layout={layout} className="jv-floorview">
    <PanelSlot title="The line now" w={12}><section className="jv-panel" aria-label="The line now"><div className="jv-kpis">
      <div className="jv-kpi"><div className="jv-kpi__label"><Stack aria-hidden="true" />On the line<span className="jv-grow" />{floor.at && <span className={"jv-fresh" + (floor.error ? " is-stale" : "")} title={floor.error}>{lastLine ?? (window.jarvisWindow ? "GitHub " + clockTime(floor.at) : "Sample data")}</span>}</div>
        <div className="jv-kpi__value"><span className="num-lg">{floor.tasks ? <Roll>{rows.length - tests + more}</Roll> : "–"}</span><span className="jv-unit">tasks</span></div>
        <div className="jv-kpi__foot"><span>{count(coding)} coding · {count(row => row.step === "queued" && row.ball !== "test")} queued</span></div></div>
      <div className="jv-kpi"><div className="jv-kpi__label"><Robot aria-hidden="true" />Agents working</div>
        <div className="jv-kpi__value"><span className="num-lg">{floor.tasks ? <Roll>{working.length}</Roll> : "–"}</span><span className="jv-unit">running</span></div>
        <div className="jv-kpi__foot"><span>{agents || "No agent is running"}</span></div></div>
      <div className="jv-kpi"><div className="jv-kpi__label"><Warning aria-hidden="true" />Needs you<span className="jv-grow" />{overview.data && freshness(overview.data, !!overview.error) && <span className="jv-fresh is-stale" title={overview.error}>{freshLabel(overview.data, !!overview.error, !window.jarvisWindow)}</span>}</div>
        <div className="jv-kpi__value"><span className="num-lg">{decisions === undefined ? "–" : <Roll>{decisions}</Roll>}</span><span className="jv-unit">{counts?.unverified ? "waiting" : decisions === 1 ? "decision" : "decisions"}</span></div>
        <div className="jv-kpi__foot jv-wrap">{!counts || !waiting ? <span>{counts ? "Nothing needs you" : "–"}</span> : <>
          <span className="jv-row jv-wrap">
            {counts.needsDan > 0 && <span className="jv-status jv-status--decision"><i className="jv-led" />{counts.needsDan} to decide</span>}
            {!!counts.tests && <span className="jv-status jv-status--test"><i className="jv-led" />{counts.tests} awaiting test</span>}
            {!!counts.unverified && <span className="jv-status jv-status--idle"><i className="jv-led" />{counts.unverified} not sorted</span>}
          </span>
          {asks && <span className="jv-trunc" title={asks}>{asks}</span>}</>}</div></div>
      <div className="jv-kpi"><div className="jv-kpi__label"><Timer aria-hidden="true" />Waiting on GitHub</div>
        <div className="jv-kpi__value"><span className="num-lg">{floor.tasks ? <Roll>{count(row => row.ball === "wait" && row.step !== "queued")}</Roll> : "–"}</span><span className="jv-unit">tasks</span></div>
        <div className="jv-kpi__foot"><span>Checks, review or merge queue</span></div></div>
      {costs.length > 0 && <div className="jv-kpi"><div className="jv-kpi__label"><Wallet aria-hidden="true" />Cost on the line</div>
        <div className="jv-kpi__value"><span className="num-lg">{costs.reduce((sum, cost) => sum + cost, 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span><span className="jv-unit">kr</span></div>
        <div className="jv-kpi__foot"><span>The tasks shown here, all attempts</span></div></div>}
    </div></section></PanelSlot>

    <PanelSlot title="Delivery" w={12}><DeliveryPanel read={overview} onOpen={onOpen} /></PanelSlot>

    <PanelSlot title="Active tasks" w={12}><section className="jv-panel jv-floorpanel" aria-label="Active tasks">
      <header className={"jv-panel__head" + (floor.loading && floor.tasks ? refreshLine : "")}><h3>Active tasks</h3><span className="jv-sub">from start to merged · furthest along first</span><span className="jv-grow" />
        {lastLine && <span className="jv-fresh is-stale">{lastLine}</span>}
        <span className="jv-legend">{(["run", "wait", "you", "test", "bad"] as const).map(ball => <span key={ball}><i className={"jv-key is-" + ball} />{ball === "wait" ? "Waiting on GitHub" : ballNames[ball]}</span>)}</span></header>
      {!floor.tasks ? <FactoryState read={floor} what="the tasks on the line" /> : <div className="jv-floor">
        {floor.error && <FactoryState read={floor} what="the tasks on the line" />}
        <div className="jv-floor__head"><span className="jv-sub">Task</span>
          <div className="jv-floor__st">{stageIds.map(id => { const n = count(row => row.step === id && (id === "merged" || row.ball !== "test")); return <span key={id}>{stageNames[id]}<em className={n ? undefined : "is-zero"}>{n}</em></span>; })}</div>
          <span className="jv-sub">Now</span></div>
        <div className="jv-floor__rows jv-scroll">
          {shown.map((row, index) => {
            const { task, status } = row;
            const test = row.ball === "test";
            const stuck = test ? null : advice(task, status);
            // A test keeps what still fails: failing checks are said with the action.
            const wanted = test ? waitingFor(overview.data, task) : undefined;
            const failing = wanted?.pr?.checks === "failing" || status?.pullRequest?.checks === "failed";
            const headline = test ? wanted?.headline ?? "Ready for your test" : stuck?.headline ?? status?.headline ?? (task.state === "Running" && !agentRunning(task) ? "Session ended" : stateName(task.state));
            const detail = test ? (failing ? "Checks are failing. " : "") + (wanted?.action ?? testAction) : stuck?.text ?? (status ? status.explanation ?? task.activity : task.activity ?? "Delivery status unavailable");
            return <button type="button" key={task.id} className={"jv-floor__row is-" + row.ball + (selected?.task.id === task.id ? " is-selected" : "")} aria-pressed={selected?.task.id === task.id}
              aria-label={(task.issueNumber ? "#" + task.issueNumber + " " : "") + task.title + ", " + stageNames[row.step] + ", " + ballNames[row.ball]} onClick={() => setChosen(task.id)} onDoubleClick={() => onOpen(task.id)}
              onContextMenu={event => { event.preventDefault(); setChosen(task.id); setMenu({ row, anchor: event.currentTarget, point: menuPoint(event.nativeEvent, event.currentTarget.getBoundingClientRect()) }); }}
              onKeyDown={event => { if (!isMenuKey(event.nativeEvent)) return; event.preventDefault(); setChosen(task.id); setMenu({ row, anchor: event.currentTarget, point: menuPoint({ button: 0 }, event.currentTarget.getBoundingClientRect()) }); }}>
              <span className="jv-floor__t"><b>{task.issueNumber ? <em>#{task.issueNumber} </em> : null}{task.title}</b><small>{titleCase(task.agent)} · {task.attemptCount ? "attempt " + task.attemptCount : "not started"}</small></span>
              <Track row={row} index={index} />
              <span className="jv-floor__s"><b title={headline}>{headline}</b><small title={detail ?? undefined}>{row.ball === "run" && detail ? <span className="jv-wait">{detail}</span> : detail}</small></span>
            </button>;
          })}
          {!shown.length && <div className="jv-empty"><Stack aria-hidden="true" /><strong>{search ? "No task on the line matches" : "Nothing on the line"}</strong><span>{search ? "Clear the search to see every active task." : "New tasks show here from the moment they are queued until their pull request is merged."}</span></div>}
        </div>
        {(floor.capped || rows.length > reportRows) && <footer className="jv-panel__foot"><span>{floor.capped ? "Showing the newest 50 tasks of each state. " : ""}{rows.length > reportRows ? "Rows after the first " + reportRows + " show the task record only." : ""}</span></footer>}
      </div>}
    </section></PanelSlot>

    {linkError && <p className="jv-fac-note is-bad" role="alert">{linkError}</p>}
    {menu && (() => {
      const { task, status } = menu.row, pull = status?.pullRequest ?? task.pullRequest, close = () => setMenu(null);
      const actions = controls(task, status).filter(action => action !== "steer");
      return <Menu anchor={menu.anchor} point={menu.point} width={232} label={"Actions for " + task.title} onClose={close}>
        <MenuRow onSelect={() => { close(); onOpen(task.id); }}>Open task</MenuRow>
        {actions.map(action => <MenuRow key={action} onSelect={() => { close(); setChosen(task.id); setAsk({ id: task.id, action, n: Date.now() }); }}>{actionName(action)}</MenuRow>)}
        {canLink && task.issueNumber ? <MenuRow onSelect={() => { close(); github("issues/" + task.issueNumber); }}>Open issue #{task.issueNumber} on GitHub</MenuRow> : null}
        {canLink && pull ? <MenuRow onSelect={() => { close(); github("pull/" + pull.number); }}>Open pull request #{pull.number} on GitHub</MenuRow> : null}
      </Menu>;
    })()}
    <div className="jv-floor__lower">
      <PanelSlot title="Selected task" w={8}>{selected ? <FloorVisit.Provider value={floor.visit}><FactoryDetail key={selected.task.id} account={account} id={selected.task.id} shared={overview} onOpen={() => onOpen(selected.task.id)} ask={ask?.id === selected.task.id ? ask : undefined} /></FloorVisit.Provider>
        : <section className="jv-panel jv-ftask" aria-label="Selected task"><div className="jv-empty"><CaretRight aria-hidden="true" /><strong>No task selected</strong><span>Select a task on the line to steer it and follow its events.</span></div></section>}</PanelSlot>
      <PanelSlot title="Shipped" w={4}><section className="jv-panel jv-shipped" aria-label="Merged">
        <header className={"jv-panel__head" + (shipped.loading && shipped.data ? refreshLine : "")}><h3>Merged</h3><span className="jv-sub">pull requests</span><span className="jv-grow" />{shipped.error && shipped.data && <span className="jv-fresh is-stale" title={shipped.error}>Last available</span>}<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={onReleases}>Releases</button></header>
        {!shipped.data ? <FactoryState read={shipped} what="the merged pull requests" /> : <div className={"jv-scroll" + (shipped.loading && !shipped.revalidating ? refreshDim : "")}>
          {merged.map(pull => {
            const data = shipped.data!, release = data.releases.find(item => item.sha === pull.headSha);
            const look = release && stateLook(releaseState(release, data));
            const line = <><span className="jv-sub jv-num">#{pull.number}</span><span className="jv-mono jv-trunc jv-grow">{pull.branch}</span>
              <span className={"jv-status jv-status--" + (look ? calm(look.tone) : "idle")} title={release && [releaseName(release, data), release.detail].filter(Boolean).join(" · ")}><i className="jv-led" />{look ? look.label : "merged"}</span></>;
            return pull.taskId ? <button type="button" key={pull.id} className="jv-shiprow" aria-label={"Open the task of pull request " + pull.number} onClick={() => onOpen(pull.taskId!)}>{line}</button> : <div key={pull.id} className="jv-shiprow">{line}</div>;
          })}
          {!merged.length && <div className="jv-empty"><GitMerge aria-hidden="true" /><strong>Nothing merged yet</strong></div>}
        </div>}
        <footer className="jv-panel__foot"><span>The state is the release of the same commit; without one only the merge is known.</span></footer>
      </section></PanelSlot>
    </div>
  </PanelGrid>;
}
