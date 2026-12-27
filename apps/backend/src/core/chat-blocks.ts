import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  chatBlockInputSchema,
  chatBlockLimits,
  isChatBlock,
  isNativeResults,
  nativeResultVersion,
  type ChatBlock,
  type ChatBlockInput,
  type GeneratedView,
  type NativeResult,
  type NativeResultPayload,
  type WorkspaceCommand,
} from '@jarvis/contracts';
import {
  collapseForecastBlocks, drawsForecast, forecastAlreadyShownNote, forecastChartedNote, forecastChartInput, forecastRestatements,
  visualLanguage, type ForecastLanguage, type ForecastMatch,
} from './forecast-visual.js';
import { appleMapsGuidance, generatedViewValidationOptions, proseViewGuidance } from './generated-view-validation.js';
import { htmlDeliveryId, isHtmlAppView, voiceWindowSourceItemId } from './html-delivery.js';
import { markTurnVisual, nativeResultTurn, visualAnswerRule } from './native-results.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from './tool-registry.js';
import { isNewerMessage } from './work-context.js';

const pendingTtlMs = 15 * 60 * 1000;

declare module 'fastify' {
  interface FastifyInstance {
    chatBlocks: ChatBlockBuffer;
  }
}

/**
 * Blocks a model has produced while a chat turn is running. The turn takes them when it stores the assistant
 * reply, so each block is saved inside the message it belongs to and nowhere else.
 */
export class ChatBlockBuffer {
  private readonly pending = new Map<string, { blocks: ChatBlock[]; at: number }>();
  // The owner message each block answers. A steered turn runs one round per owner message and shares this buffer.
  private readonly answers = new WeakMap<ChatBlock, string>();

  /** `turnId` is the owner message the producing tool call was attributed to; without it the block belongs to whichever reply takes it. */
  add(sessionId: string, block: ChatBlock, now = Date.now(), turnId?: string): boolean {
    for (const [key, entry] of this.pending) {
      if (now - entry.at > pendingTtlMs) this.pending.delete(key);
    }
    const entry = this.pending.get(sessionId) ?? { blocks: [], at: now };
    if (block.type === 'view' && block.windowId) {
      const index = entry.blocks.findIndex(existing => existing.type === 'view' && existing.windowId === block.windowId);
      if (index >= 0) {
        const existing = entry.blocks[index]!;
        const kept = this.answers.get(existing);
        // A window of a newer round is never rewritten by an older round that settles after it.
        if (turnId !== undefined && kept !== undefined && isNewerMessage(kept, turnId)) return false;
        const replacement = { ...block, id: existing.id };
        entry.blocks[index] = replacement;
        if (turnId !== undefined) this.answers.set(replacement, turnId);
        entry.at = now;
        return true;
      }
    }
    if (entry.blocks.length >= chatBlockLimits.blocksPerMessage) return false;
    entry.blocks.push(block);
    if (turnId !== undefined) this.answers.set(block, turnId);
    entry.at = now;
    this.pending.set(sessionId, entry);
    return true;
  }

  discardMaps(sessionId: string, ids: Set<string>): void {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    entry.blocks = entry.blocks.filter(block => block.type !== 'view' || !('view' in block.data) ||
      block.data.view.renderer !== 'map' || !ids.has(block.data.view.data.lookupId));
  }

  take(sessionId: string): ChatBlock[] {
    const blocks = this.pending.get(sessionId)?.blocks ?? [];
    this.pending.delete(sessionId);
    return blocks;
  }

  /**
   * Takes what the reply for owner message `turnId` may show. A block from an older round of the same turn that settled late
   * (its round was aborted by a correction, so its answer is obsolete) is left out and counted, never shown under the newer reply.
   * Blocks without an owner message and blocks of this or a newer round are kept.
   */
  takeFor(sessionId: string, turnId: string): { blocks: ChatBlock[]; late: number } {
    const all = this.take(sessionId);
    const blocks = all.filter(block => {
      const answered = this.answers.get(block);
      return answered === undefined || !isNewerMessage(turnId, answered);
    });
    return { blocks: collapseForecastBlocks(blocks), late: all.length - blocks.length };
  }

  discard(sessionId: string): void {
    this.pending.delete(sessionId);
  }
}

/** Stamps the server-owned fields. The issue time is the model's when it gave one, otherwise now. */
export function finalizeChatBlock(input: ChatBlockInput, now = new Date()): ChatBlock {
  return {
    ...input,
    id: randomUUID(),
    source: { ...input.source, issuedAt: input.source.issuedAt ?? now.toISOString() },
  } as ChatBlock;
}

/** Adds the server-drawn chart of each fetched forecast to this reply. Forecasts Dan already has are left out. */
export function attachForecastCharts(
  app: FastifyInstance, sessionId: string, matches: readonly ForecastMatch[], language: ForecastLanguage,
  turnId?: string, shown: { title?: string; reason?: string | undefined } = {},
): string[] {
  const added: string[] = [];
  for (const { series, days } of matches.filter(match => !match.series.shown)) {
    const chart = forecastChartInput(series.place, days, language, {
      label: 'Open-Meteo', url: 'https://open-meteo.com/', issuedAt: series.issuedAt,
      status: shown.reason ? 'partial' : 'complete', ...(shown.reason ? { reason: shown.reason } : {}),
    }, matches.length === 1 ? shown.title : undefined);
    if (!chart) continue;
    const block = finalizeChatBlock(chart);
    if (!isChatBlock(block) || !app.chatBlocks.add(sessionId, block, Date.now(), turnId)) {
      throw new ToolRefusal('The forecast chart could not be added to this reply. Nothing more was shown.');
    }
    series.shown = true;
    added.push(block.id);
  }
  if (added.length && !shown.reason) markTurnVisual();
  return added;
}

// Detached tool jobs inherit the turn that started them, including when another call has since opened.
export const voiceWindowTurn = new AsyncLocalStorage<{ app: FastifyInstance; turnId: string; carPlay: boolean }>();

export function isCarPlayVisualTurn(): boolean {
  return voiceWindowTurn.getStore()?.carPlay === true;
}

export async function chatWindowTurn(request: FastifyRequest) {
  if (voiceWindowTurn.getStore() || request.headers?.['x-jarvis-pi-channel'] === 'voice') return null;
  const messageId = request.headers?.['x-jarvis-message-id'] ?? request.jarvisConversationMessage?.id ?? request.jarvisMemorySourceMessageId;
  const store = request.server.conversationStore;
  const sessionId = typeof messageId === 'string' ? await store?.getMessageSessionId?.(messageId) : null;
  return sessionId && typeof messageId === 'string' && (await store?.getSession(sessionId))?.channel === 'chat' ? { sessionId, messageId } : null;
}

export async function chatReplySession(request: FastifyRequest) {
  return (await chatWindowTurn(request))?.sessionId ?? null;
}

// A signed image link is for the live workspace only. History reopens its owner-scoped artifact.
function savedWindowData(viewId: string, view: GeneratedView): { imageArtifactId: string } | { view: GeneratedView } {
  const imageId = /^image-([0-9a-f]{8})([0-9a-f]{4})(4[0-9a-f]{3})([89ab][0-9a-f]{3})([0-9a-f]{12})$/iu.exec(viewId);
  if (imageId && view.renderer === 'image' && view.source.id === 'image_generation') {
    return { imageArtifactId: imageId.slice(1).join('-').toLowerCase() };
  }
  const snapshot = { ...view };
  delete snapshot.actions;
  return { view: snapshot };
}

export async function deliverChatWindow(app: FastifyInstance, sessionId: string,
  command: Extract<WorkspaceCommand, { operation: 'create' | 'update' }>, signal: AbortSignal, artifactVersion?: number, backgroundTurnId?: string) {
  const { viewId: windowId, view } = command;
  const title = view.title.trim().slice(0, 200) || 'Window';
  const identity = { version: 1, type: 'view', windowId, id: randomUUID(), title, summary: title,
    source: { label: 'Jarvis', issuedAt: new Date().toISOString() } } as const;
  const data = savedWindowData(windowId, view);
  const block: ChatBlock = 'imageArtifactId' in data ? { ...identity, data }
    : { ...identity, data, ...(artifactVersion !== undefined ? { artifactVersion } : {}) };
  if (!isChatBlock(block, generatedViewValidationOptions(app))) throw new ToolRefusal('Invalid chat window.');
  if (backgroundTurnId) {
    // A background job can finish after the next turn. Keep its updates on one row tied to its source message.
    const sourceItemId = 'chat-window:' + createHash('sha256').update(backgroundTurnId + ':' + windowId).digest('hex');
    const payload = app.nativeResults?.syncDeliveredChatWindow(app.ownerObjectId, backgroundTurnId, windowId, view, block);
    const nativeResult: NativeResult | undefined = payload
      ? { version: nativeResultVersion, blockId: block.id, ...payload }
      : undefined;
    const saved = nativeResult
      ? await app.conversationStore?.saveChatWindow?.(app.ownerObjectId, backgroundTurnId, sourceItemId, block, nativeResult)
      : await app.conversationStore?.saveChatWindow?.(app.ownerObjectId, backgroundTurnId, sourceItemId, block);
    if (!saved) throw new ToolFailure('The background window was not saved to Chat.');
    app.nowEventHub.publish({ type: 'refresh' });
  } else {
    const nativeTurn = nativeResultTurn.getStore();
    // The round that produced the window owns it, so a round that settles after a newer one cannot show it there.
    if (!app.chatBlocks.add(sessionId, block, Date.now(), nativeTurn?.turnId)) {
      throw new ToolRefusal('The window could not be attached to this reply.');
    }
    if (nativeTurn) {
      app.nativeResults?.syncDeliveredChatWindow(nativeTurn.ownerId, nativeTurn.turnId, windowId, view, block);
    }
    markTurnVisual();
  }
  // Browsers show generated content in the workspace; native Chat renders the saved inline block.
  try {
    await app.workspaceCommands.displayChatWindowInBrowser(app.ownerObjectId, command, signal);
  } catch (error) {
    if (command.operation === 'update' && error instanceof ToolRefusal) {
      await app.workspaceCommands.displayChatWindowInBrowser(app.ownerObjectId,
        { ...command, commandId: randomUUID(), operation: 'create' }, signal).catch(() => undefined);
    }
  }
  return { confirmation: `Window attached to this chat reply. No additional display command is needed. ${visualAnswerRule}` };
}

export class VoiceWindowArchiveFailure extends ToolFailure {
  constructor() { super('Window displayed. Saving it in Chat could not be confirmed.', { outcomeUnknown: true }); }
}

export async function archiveVoiceWindow(
  { app, turnId }: { app: FastifyInstance; turnId: string },
  viewId: string,
  view: GeneratedView,
  explicitPayload?: NativeResultPayload | null,
  artifactVersion?: number,
): Promise<void> {
  const title = view.title.trim().slice(0, 200) || 'Voice window';
  const sourceItemId = voiceWindowSourceItemId(turnId, viewId, view, artifactVersion);
  const data = savedWindowData(viewId, view);
  const savedView = 'view' in data ? data.view : undefined;
  const partialCalendar = explicitPayload?.kind === 'calendar' && view.source.status === 'partial' && view.source.reason
    ? { status: 'partial' as const, reason: view.source.reason } : {};
  // The card title and source reason already report the batch outcome. The summary describes only the rows shown.
  const summary = partialCalendar.status && view.renderer === 'list'
    ? view.data.items.slice(0, 3).map(item => item.title).join(', ').slice(0, 1_000) : undefined;
  const pinned = artifactVersion !== undefined && savedView !== undefined && isHtmlAppView(savedView);
  const block: ChatBlock = {
    version: 1, type: 'voice-window',
    id: pinned ? htmlDeliveryId(app.ownerObjectId, turnId, viewId, savedView.data.artifactId, artifactVersion) : randomUUID(),
    title, summary: summary || title,
    source: { label: 'Voice', issuedAt: new Date().toISOString(), ...partialCalendar }, data,
    ...(pinned ? { artifactVersion } : {}),
  };
  if (explicitPayload === null) {
    app.nativeResults?.clearWindow(app.ownerObjectId, turnId, viewId);
  }
  const payload = explicitPayload === null
    ? undefined
    : (explicitPayload ?? app.nativeResults?.resolveVoiceWindow(app.ownerObjectId, turnId, viewId, view, block));
  const candidateResult: NativeResult | undefined = payload
    ? { version: nativeResultVersion, blockId: block.id, ...payload }
    : undefined;
  const nativeResult = candidateResult && isNativeResults([candidateResult], [block]) ? candidateResult : undefined;
  const saved = nativeResult
    ? await app.conversationStore?.saveVoiceWindow?.(app.ownerObjectId, turnId, sourceItemId, block, nativeResult)
    : await app.conversationStore?.saveVoiceWindow?.(app.ownerObjectId, turnId, sourceItemId, block);
  if (!saved) throw new ToolFailure('Saving the visual in Chat could not be confirmed.', { outcomeUnknown: true });
  app.nowEventHub.publish({ type: 'refresh' });
}

const contractRefusal = 'The block does not match the contract: version 1, a type, title, source.label, summary and data for the type. ' +
  'Forecast: place, YYYY-MM-DD date, conditions, symbol, low not above high. Chart: xLabel and 1-4 panels, one unit each, 1-3 named series, null for a missing y. ' +
  'View: list, table, detail, timeline, task-card, status or image with open-route or open-link actions only. Nothing was shown.';

export const showInChatTool: JarvisTool = {
  name: 'show_in_chat',
  description: 'Show structured content inside this chat reply, below your text, when a sentence is not the best way to present a result: a forecast, a chart, a list, a table, a timeline or a status. ' +
    'Use it only in typed chat; in a voice conversation show it on the screen with workspace_command instead. An interactive HTML app is created with create_html_view, which Chat shows inline. Call it in the same turn. The block already shows the result. ' +
    'You choose the type: forecast (one place and date: conditions, high and low in °C), chart (panels, each with one unit and its own scale, for example temperature in °C and rain probability in %, never mixed; use null for a missing value), or view (a generated view with the list, table, detail, timeline, task-card, status or image renderer; prose belongs in the reply, never in a block, and a refused text view is final: write those words in the reply). ' +
    'The block is saved with the reply and never changes later. Use real values from a tool result, never invented ones; say so in source.status partial with a reason when data is incomplete. ' +
    'source.label names where the data came from; source.issuedAt is when it was issued (it defaults to now). summary is the text alternative and must state the key values.',
  inputSchema: chatBlockInputSchema as JarvisTool['inputSchema'],
  execution: { defaultEffect: 'read' },
  sensitive: true,
  explainInvalidInput: appleMapsGuidance,
  async execute(input, request) {
    const app: FastifyInstance = request.server;
    const turn = nativeResultTurn.getStore();
    const forecasts = turn ? app.nativeResults?.forecasts(turn.ownerId, turn.turnId) ?? [] : [];
    const matches = forecastRestatements(input, forecasts);
    // Forecast values written as words are drawn as their chart below, so only other prose is refused.
    const guidance = appleMapsGuidance(input) ?? (matches.length ? undefined : proseViewGuidance(input));
    if (guidance) throw new ToolRefusal(guidance);
    const messageId = request.headers['x-jarvis-message-id'] ?? request.jarvisMemorySourceMessageId;
    const store = app.conversationStore;
    const sessionId = typeof messageId === 'string' ? await store?.getMessageSessionId?.(messageId) : null;
    if (!sessionId) {
      throw new ToolRefusal('There is no chat reply to attach this block to. Answer in text. Nothing was shown.');
    }
    // A block lives inside a typed reply. A spoken turn has none, so a block queued there would never be shown.
    if ((await store?.getSession(sessionId))?.channel !== 'chat') {
      throw new ToolRefusal('Blocks belong to typed chat replies. In a voice conversation show the result on the screen with workspace_command. Nothing was shown.');
    }
    if (!isChatBlock(input, { ...generatedViewValidationOptions(app), stored: false })) {
      throw new ToolRefusal(contractRefusal);
    }
    if (matches.length) {
      if (matches.every(match => match.series.shown)) {
        markTurnVisual();
        return { confirmation: forecastAlreadyShownNote };
      }
      const reason = input.source.status === 'partial' ? input.source.reason ?? 'Partial data.' : undefined;
      const [blockId] = attachForecastCharts(app, sessionId, matches, visualLanguage(input),
        turn!.turnId, { title: input.title, reason });
      return { blockId, confirmation: forecastChartedNote };
    }
    const block = finalizeChatBlock(input);
    if (!app.chatBlocks.add(sessionId, block, Date.now(), typeof messageId === 'string' ? messageId : undefined)) {
      throw new ToolRefusal(`A reply holds at most ${chatBlockLimits.blocksPerMessage} blocks. Nothing more was shown.`);
    }
    // A chart the model drew itself is the forecast's one visual too.
    for (const series of forecasts) if (drawsForecast(input, series)) series.shown = true;
    const partial = (input as { source?: { status?: unknown } }).source?.status === 'partial';
    // A partial block needs its caveat in words, so it never makes the turn visual-only.
    if (!partial) markTurnVisual();
    return {
      blockId: block.id,
      confirmation: `The block will appear under your reply. ${visualAnswerRule}` +
        (partial ? ' It is marked partial.' : ''),
    };
  },
};
