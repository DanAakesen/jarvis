import { useState } from "react";
import { ArrowClockwise } from "@phosphor-icons/react";
import { isModelCatalogue, type ModelCatalogue } from "@jarvis/contracts";
import { Row, Section } from "../settings/parts";
import { assignmentsFor, choiceState, codexSourceReason, getPath, optionsFor, providerInfo, runtimeRoles, type Assignment, type CodexSourceReason, type Field, type Scalar, type SettingsReport } from "./settings-fields";
import { useWorkspaceRead } from "./useWorkspaceRead";

const sentence = (value: string) => {
  const text = value.replaceAll("_", " ").replaceAll("-", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const previewModels = (): ModelCatalogue => ({ source: "fallback", deployments: [] });

type Edits = Record<string, Scalar>;

const CODEX_CAUSE: Record<CodexSourceReason, string> = {
  not_published: "The Codex model list has not been published yet. Your saved choice is kept.",
  not_configured: "The server has no storage set up for the Codex model list.",
  invalid: "The published Codex model list could not be read.",
  oversized: "The published Codex model list is too large to read.",
  unavailable: "The server could not read the Codex model list. Try again.",
};

/** Why a role has no choices, from what the server actually reported. Never guessed from missing metadata. */
function causeFor(item: Assignment, name: string, models: ModelCatalogue | undefined, report: SettingsReport) {
  if (item.key === "codex") {
    const source = codexSourceReason(report);
    if (source) return CODEX_CAUSE[source];
    return "The server lists no Codex models.";
  }
  const found = models?.deployments.find(d => d.name === name);
  if (found && Array.isArray(found.capabilities) && !found.capabilities.length) return "Foundry reports no capabilities for " + name + ".";
  return "The server lists no models for this role.";
}

function Pick({ field, label, value, options, format, unavailable, onChange }: {
  field: Field; label: string; value: string; options: string[]; format: (value: string) => string; unavailable?: (value: string) => boolean; onChange: (value: string) => void;
}) {
  const retired = !!value && !options.includes(value);
  return <label className="jv-setpick" data-field={field.path}><span className="jv-sr">{label}</span>
    <select className="jv-select" value={value} onChange={e => onChange(e.target.value)}>
      {retired && <option value={value} disabled>{format(value)} (not offered now)</option>}
      {options.map(option => {
        const off = !!unavailable?.(option) && option !== value;
        return <option key={option} value={option} disabled={off}>{format(option)}{unavailable?.(option) ? " (unavailable)" : ""}</option>;
      })}
    </select></label>;
}

function AssignmentRow({ item, report, edits, edit, models, onRefresh }: {
  item: Assignment; report: SettingsReport; edits: Edits; edit: (field: Field, value: Scalar) => void; models: ModelCatalogue | undefined; onRefresh: () => void;
}) {
  const valueOf = (field: Field) => String(edits[field.path] ?? getPath(report.settings, field.path) ?? "");
  const model = valueOf(item.model);
  const state = choiceState(optionsFor(item.model, report, edits), model);
  const efforts = item.effort ? optionsFor(item.effort, report, edits) : [];
  const effort = item.effort ? valueOf(item.effort) : "";
  const dirty = [item.model, item.effort].some(field => field && Object.hasOwn(edits, field.path));
  const info = item.key === "decisions" ? providerInfo(report, model) : undefined;
  const active = runtimeRoles(report).find(role => role.role === item.key)?.active;
  const help = state.kind === "missing" ? causeFor(item, model, models, report)
    : state.kind === "retired" ? "The saved choice is no longer offered."
    : info ? info.label
    : active && active !== model ? "Active now: " + active : undefined;
  const label = (field: Field) => field.label;
  return <Row plain label={item.label} help={help} dirty={dirty}>
    {state.kind === "missing"
      ? <>
        <span className="jv-mono" data-assignment-saved={item.key}>{model || "Not set"}</span>
        {effort && <span className="jv-unit2">{sentence(effort)}</span>}
        <button type="button" className="jv-btn jv-btn--sm" onClick={onRefresh}><ArrowClockwise />Refresh choices</button>
      </>
      : <>
        <Pick field={item.model} label={label(item.model)} value={model} options={state.options}
          format={value => item.key === "decisions" ? sentence(value) + (providerInfo(report, value) ? " · " + providerInfo(report, value)!.model : "") : value}
          unavailable={item.key === "decisions" ? value => !!providerInfo(report, value)?.unavailable : undefined}
          onChange={value => edit(item.model, value)} />
        {item.effort && (efforts.length
          ? <Pick field={item.effort} label={label(item.effort)} value={effort} options={efforts} format={sentence} onChange={value => edit(item.effort!, value)} />
          : effort ? <span className="jv-unit2">{sentence(effort)}</span> : <span className="jv-unit2">No reasoning setting</span>)}
      </>}
  </Row>;
}

export function ModelAssignments({ account, report, edits, edit, onRefresh, children }: {
  account: string | null; report: SettingsReport; edits: Edits; edit: (field: Field, value: Scalar) => void; onRefresh: () => void; children?: React.ReactNode;
}) {
  const list = useWorkspaceRead(account, "models", {}, previewModels, isModelCatalogue);
  const refresh = () => { onRefresh(); list.refresh(); };
  const [advanced, setAdvanced] = useState(false);
  const items = assignmentsFor(report);
  const transcription = runtimeRoles(report).find(role => role.role === "transcription");
  const pinnedVoice = getPath(report.settings, "roles.voice.model") !== undefined;
  const row = (item: Assignment) => <AssignmentRow key={item.key} item={item} report={report} edits={edits} edit={edit} models={list.data} onRefresh={refresh} />;
  const of = (section: Assignment["section"]) => items.filter(item => item.section === section);
  const legacy = of("advanced");
  const legacyEdited = legacy.some(item => [item.model, item.effort].some(field => field && Object.hasOwn(edits, field.path)));
  return <>
    {children}
    {!!of("decisions").length && <Section>{of("decisions").map(row)}</Section>}
    {!!of("coding").length && <Section title="Coding agents">{of("coding").map(row)}</Section>}
    {(!!of("specialist").length || !!transcription || pinnedVoice) && <Section title="Specialist roles">
      {pinnedVoice && <Row plain label="Voice" help="Chosen in Settings → Voice.">
        <button type="button" className="jv-btn jv-btn--sm" onClick={() => window.dispatchEvent(new CustomEvent("jarvis-settings-category", { detail: "Voice" }))}>Open Voice</button>
      </Row>}
      {of("specialist").map(row)}
      {transcription && <Row plain label="Transcription" help="Captions and history · Read only">
        <span className="jv-mono">{transcription.active || "No active deployment"}</span></Row>}
    </Section>}
    {!!legacy.length && <Section title="Advanced">
      {advanced || legacyEdited
        ? <>{legacy.map(row)}<Row plain label="Does not change PI" help="Only the legacy runtime uses these settings. Ordinary Chat and Voice handoffs are unchanged." /></>
        : <Row plain label="Legacy Chat" help="Legacy runtime only. Does not change PI or ordinary Chat.">
          <button type="button" className="jv-btn jv-btn--sm" aria-expanded="false" onClick={() => setAdvanced(true)}>Show</button></Row>}
    </Section>}
    {!items.length && <Section title="Assignments"><Row plain label="No assignments reported" help="The server returned no model assignments." /></Section>}
  </>;
}
