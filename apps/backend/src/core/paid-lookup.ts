import { AsyncLocalStorage } from 'node:async_hooks';
import { DKK_PER_USD } from './usage-pricing.js';

/** Tavily pay-as-you-go per credit and X per returned post. Tavily's free credits are priced too, so a hold never runs short. */
export const webSearchCreditDkk = 0.008 * DKK_PER_USD;
export const xPostReadDkk = 0.005 * DKK_PER_USD;

/** The most one lookup can cost: a web search and its one retry, or a full page of ten posts. */
export const paidLookupWorstCaseDkk: Readonly<Record<string, number>> = Object.freeze({
  search_web: 2 * webSearchCreditDkk, search_x: 10 * xPostReadDkk,
});

/** One lookup of a caller that meters it. The tool says when it sends the request and what the provider charged. */
export interface PaidLookup {
  sent(): void;
  charged(dkk: number): void;
  /** The tool has answered or given up: an unsent lookup is released, a sent one without a reported charge keeps its hold. */
  finished(): void;
}

/** Set only around a metered call, so Chat, Voice and ordinary wakes report nothing. */
export const paidLookup = new AsyncLocalStorage<PaidLookup>();
