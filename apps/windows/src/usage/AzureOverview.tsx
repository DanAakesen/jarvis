import { clock } from "../design/Widget";
import { Roll } from "../design/Roll";
import { budgetAlertNote, budgetUsed, dayLabel, forecastNote, money, monthLabel, rangeLabel, type Azure, type Budget, type Gone, type Subscription } from "./azure-bill";
import { postingFlags, staleMark } from "./azure-status";

type Part = Subscription | Budget;
const meter = (value: number) => ({ "--v": Math.max(0, Math.min(100, value)) }) as React.CSSProperties;

/** Why a part is not there. Compact, because the other part of the card can still be complete. */
function PartNotice({ what, part, retry }: { what: string; part: Exclude<Part, { state: "ok" }>; retry: () => void }) {
  const gone = part as Gone;
  const text = part.state === "missing" ? "This server does not report " + what + " yet."
    : part.state === "invalid" ? part.reason
    : (gone.state === "not_connected" ? what[0].toUpperCase() + what.slice(1) + " is not connected. " : "Azure did not answer for " + what + ". ") + (gone.reason ?? "") + (gone.checkedAt ? " Checked " + clock(gone.checkedAt) + "." : "");
  return <p className="jv-usage-note" role={part.state === "missing" ? undefined : "status"}>{text}{part.state !== "missing" && <> <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={retry}>Try again</button></>}</p>;
}

function SubscriptionPart({ subscription, retry }: { subscription: Subscription; retry: () => void }) {
  if (subscription.state !== "ok") return <div className="jv-overview__part"><div className="jv-kpi__label">Whole subscription</div><PartNotice what="the subscription total" part={subscription} retry={retry} /></div>;
  const none = subscription.currency === null, unit = [none ? "" : subscription.currency, ...postingFlags(subscription)].filter(Boolean).join(" · ");
  return <div className="jv-overview__part"><div className="jv-kpi__label">Whole subscription · all resource groups</div>
    <div className="jv-kpi__value"><span className="num-lg">{none ? "No cost recorded" : <Roll>{money.format(subscription.total)}</Roll>}</span>{unit && <span className="jv-unit">{unit}</span>}</div>
    <p className="jv-sub">{rangeLabel(subscription.from, subscription.to)}{subscription.billedThrough ? " · billed through " + dayLabel(subscription.billedThrough) : ""} · read {clock(subscription.fetchedAt)}{subscription.stale ? " · " + staleMark : ""}</p>
  </div>;
}

function BudgetPart({ budget, retry }: { budget: Budget; retry: () => void }) {
  if (budget.state !== "ok") return <div className="jv-overview__part"><div className="jv-kpi__label">Monthly budget</div><PartNotice what="the monthly budget" part={budget} retry={retry} /></div>;
  const used = budgetUsed(budget), alert = budgetAlertNote(budget);
  return <div className="jv-overview__part"><div className="jv-kpi__label">Monthly budget · {monthLabel(budget.month)}</div>
    <div className="jv-kpi__value"><span className="num-lg"><Roll>{money.format(budget.spent)}</Roll></span><span className="jv-unit">of {money.format(budget.amount)} {budget.currency}</span></div>
    <div className="jv-overview__meter" role="meter" aria-label={"Billed so far against the " + monthLabel(budget.month) + " budget"} aria-valuemin={0} aria-valuemax={budget.amount} aria-valuenow={Math.min(budget.spent, budget.amount)}
      aria-valuetext={money.format(budget.spent) + " of " + money.format(budget.amount) + " " + budget.currency + (used === null ? "" : ", " + used + "%")} style={meter(used ?? 0)} />
    <p className="jv-sub">{used === null ? "" : used + "% billed · "}month to date{budget.billedThrough ? " · billed through " + dayLabel(budget.billedThrough) : ""} · read {clock(budget.fetchedAt)}{budget.stale ? " · " + staleMark : ""}</p>
    <p className="jv-sub">{forecastNote(budget.forecast, budget.currency, budget.amount)}</p>
    {alert && <p className="jv-sub">{alert}</p>}
  </div>;
}

/** The first card of the Azure view: the whole subscription and the monthly budget side by side. Each keeps its own scope, dates and freshness, and nothing here is added up or compared. rg-jarvis ActualCost stays the main bill below. */
export function AzureOverview({ azure, retry }: { azure: Azure; retry: () => void }) {
  return <section className="jv-panel is-overview" aria-label="Azure overview">
    <header className="jv-panel__head"><h3>Azure overview</h3><span className="jv-sub">two separate figures · not added together</span></header>
    <div className="jv-overview"><SubscriptionPart subscription={azure.subscription} retry={retry} /><BudgetPart budget={azure.budget} retry={retry} /></div>
    <p className="jv-usage-note">The monthly budget is always the current month. The subscription covers every resource group for the period picked above, and rg-jarvis ActualCost below is the bill Jarvis reports.</p>
  </section>;
}
