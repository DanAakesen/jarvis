import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import {
  isWorkspaceCommand, type ChatBlockInput, type GeneratedView, type WorkspaceChartInput,
  type WorkspaceCommand, type WorkspaceModelCommand,
} from '@jarvis/contracts';
import { chartDocument, readingSummary, type ChartDocument } from './chart-document.js';
import { voiceWindowTurn } from './chat-blocks.js';
import { generatedViewValidationOptions } from './generated-view-validation.js';
import { validateHtmlApp } from './html-artifact-validation.js';
import { nativeResultTurn } from './native-results.js';
import { phoneTurn } from './phone-origin.js';
import { dispatchFieldsOf, ToolFailure, ToolRefusal } from './tool-registry.js';
import { windowsTurn } from './windows-origin.js';

type Forecast = Extract<ChatBlockInput, { type: 'chart' }>;
type Language = ChartDocument['language'];
interface ChartCommand {
  command: WorkspaceCommand;
  chartSummary: string;
  artifactVersion: number;
  onDispatchError(error: unknown): void;
}

interface PreparedChart {
  view: Promise<GeneratedView>;
  command?: WorkspaceCommand;
}

export interface WorkspaceChartState {
  forecasts: Map<string, { chart: Forecast; language: Language }>;
  commands: Map<string, PreparedChart>;
}

// Only an authenticated Voice origin makes "active" interchangeable with an explicit device.
function boundForecastKey(ownerId: string, forecastId: string, target: WorkspaceCommand['target'] = 'active') {
  const voice = voiceWindowTurn.getStore();
  if (!voice || voice.carPlay) return undefined;
  const windows = windowsTurn.getStore();
  if (windows?.ownerId === ownerId) {
    return target === 'active' || target === 'desktop' ? JSON.stringify([forecastId, 'desktop', windows.clientId]) : undefined;
  }
  const phone = phoneTurn.getStore();
  if (phone?.ownerId === ownerId && phone.ownerSessionId && (target === 'active' || target === 'phone')) {
    return JSON.stringify([forecastId, 'phone', phone.ownerSessionId]);
  }
  return undefined;
}

/** A read returns a ready-to-use view, never an unsolicited workspace command or a saved artifact. */
export function forecastWorkspaceView(app: FastifyInstance, chart: Forecast, language: Language): WorkspaceChartInput | undefined {
  const turn = nativeResultTurn.getStore();
  if (!turn || turn.ownerId !== app.ownerObjectId) return undefined;
  const { forecasts } = app.nativeResults.chartsForTurn(turn.ownerId, turn.turnId);
  const existing = [...forecasts].find(([, item]) => item.chart.title === chart.title &&
    item.language === language && item.chart.summary === chart.summary &&
    isDeepStrictEqual(item.chart.data, chart.data) && item.chart.source.reason === chart.source.reason);
  const forecastId = existing?.[0] ?? randomUUID();
  if (!existing) forecasts.set(forecastId, { chart, language });
  const { source } = existing?.[1].chart ?? chart;
  return {
    version: 1, title: chart.title, renderer: 'chart', data: { forecastId },
    source: { id: 'now', status: source.status ?? 'complete', ...(source.issuedAt ? { updatedAt: source.issuedAt } : {}),
      ...(source.reason ? { reason: source.reason } : {}) },
  };
}

async function saveChart(app: FastifyInstance, view: WorkspaceChartInput, document: ChartDocument,
  signal: AbortSignal, forecast?: Forecast): Promise<GeneratedView> {
  const store = app.workspaceHtmlArtifacts;
  if (!store?.create) throw new ToolFailure('Chart storage is unavailable. Nothing was shown.');
  const html = chartDocument(document);
  const sources = forecast?.source.url ? [{ title: forecast.source.label, url: forecast.source.url }] : [];
  if (!validateHtmlApp(document.title, html, sources)) throw new ToolRefusal('The chart did not fit the workspace document. Nothing was shown.');
  signal.throwIfAborted();
  const artifact = await store.create(app.ownerObjectId, document.title, html, sources, signal);
  const source = forecast?.source;
  return {
    ...view, title: document.title, renderer: 'html-app', data: { artifactId: artifact.id },
    source: { id: 'html_generation', status: source ? source.status ?? 'complete' : 'partial',
      updatedAt: source?.issuedAt ?? view.source.updatedAt ?? artifact.createdAt,
      ...(document.reason ? { reason: document.reason } : {}) },
  };
}

/** Only the model chart input differs from the wire contract. The caller has validated the full command. */
export function isDirectWorkspaceCommand(command: WorkspaceModelCommand): command is WorkspaceCommand & WorkspaceModelCommand {
  if (!('view' in command) || command.view?.renderer !== 'chart') return true;
  const { data } = command.view;
  if ('forecastId' in data) return false;
  if (!data.series.some(item => item.points.some(point => point.y !== null))) {
    throw new ToolRefusal('There are no readings to plot. No chart was shown.');
  }
  return data.series.every(item => item.points.every(point => point.y !== null));
}

/** Installed clients require numeric chart points. Resolve a sparse plot or forecast before dispatch. */
export async function workspaceChartCommand(app: FastifyInstance,
  command: WorkspaceModelCommand, language: Language, signal: AbortSignal): Promise<ChartCommand> {
  if (!('view' in command) || command.view?.renderer !== 'chart') throw new ToolRefusal('Invalid chart.');
  const { view } = command;
  const { data } = view;
  const turn = nativeResultTurn.getStore();
  const state = turn?.ownerId === app.ownerObjectId ? app.nativeResults.chartsForTurn(turn.ownerId, turn.turnId) : undefined;
  let chart: Forecast | undefined;
  let document: ChartDocument;
  if ('forecastId' in data) {
    const forecast = state?.forecasts.get(data.forecastId);
    if (!forecast) throw new ToolRefusal('This forecast is not available in the current turn. Nothing was shown.');
    chart = forecast.chart;
    document = { ...chart.data, title: chart.title, language: forecast.language,
      summary: chart.summary, ...(chart.source.reason ? { reason: chart.source.reason } : {}) };
  } else {
    const da = language === 'da';
    const panels = [{ ...data, title: view.title, unit: '' }];
    document = { title: view.title.trim(), language, panels, summary: readingSummary(panels, language).slice(0, 1_000),
      xLabel: da ? 'Punkt' : 'Point', reason: view.source.reason || (da ? 'Nogle målinger mangler.' : 'Some readings are missing.') };
  }
  // Concurrent creates share one document. The broker owns the outcome for each delivery attempt.
  const forecastId = command.operation === 'create' && 'forecastId' in data && !view.actions?.length ? data.forecastId : undefined;
  const key = forecastId ? JSON.stringify([forecastId, command.target ?? 'active']) : JSON.stringify(command);
  const boundKey = forecastId ? boundForecastKey(app.ownerObjectId, forecastId, command.target) : undefined;
  let prepared = state?.commands.get(key);
  if (!prepared && boundKey) prepared = state?.commands.get(boundKey);
  if (!prepared) {
    prepared = { view: saveChart(app, view, document, signal, chart).catch(error => {
      state?.commands.delete(key);
      if (boundKey) state?.commands.delete(boundKey);
      throw error;
    }) };
    state?.commands.set(key, prepared);
    if (boundKey) state?.commands.set(boundKey, prepared);
  }
  const saved = await prepared.view;
  // Remember a newly used alias too, even if a later retry loses the device binding.
  if (boundKey && state && !state.commands.has(key)) state.commands.set(key, prepared);
  const outgoing = prepared.command ?? { ...command, view: saved };
  if (!isWorkspaceCommand(outgoing, generatedViewValidationOptions(app))) throw new ToolFailure('The chart could not be displayed.');
  prepared.command = outgoing;
  return {
    command: outgoing, chartSummary: document.summary, artifactVersion: 1,
    onDispatchError(error) {
      // A late refusal cannot release a newer attempt. An unacknowledged window may already be visible.
      const delivery = dispatchFieldsOf(error)?.dispatchState;
      if (prepared.command === outgoing && (delivery === 'sent_refused' || delivery === 'not_sent')) delete prepared.command;
    },
  };
}
