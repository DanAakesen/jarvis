/**
 * The owner's release receipt on an approved issue: which merged pull requests released the approved change, and which pull
 * requests that still name the issue do not hold it. A preview stays open after a part of it ships separately, and nothing else
 * says which part that was.
 */
import { factoryTestDeviceKeys, type FactoryTestDeviceKey } from '@jarvis/contracts';
import type { IssueTimelineEntry } from '../github/issues.js';
import { awaitingTestLabel, testApprovedLabel, testFailedLabel } from './board.js';
import { linkedPullLimit } from './approved-work.js';
import { verdictMarkerPrefix } from './test-handoff.js';

const marker = '<!-- jarvis-delivery-receipt -->';
const receiptLine = /^(?:delivered[ \t]+([a-z]+)|not part of this approval)[ \t]*:(.*)$/iu;
const pullList = /^#[1-9][0-9]{0,8}(?:[ \t]*,[ \t]*#[1-9][0-9]{0,8})*$/u;
const roundLabels = new Set([awaitingTestLabel, testApprovedLabel, testFailedLabel]);

export interface DeliveryReceipt {
  readonly delivered: ReadonlySet<number>;
  /** The delivered pull requests listed for the backend, whose deployment must be live too. */
  readonly server: ReadonlySet<number>;
  readonly setAside: ReadonlySet<number>;
}

/** Null unless every listed line can be read and every device of the issue has a release. */
function parseBody(body: string, devices: readonly FactoryTestDeviceKey[]): DeliveryReceipt | null {
  const delivered = new Set<number>();
  const server = new Set<number>();
  const setAside = new Set<number>();
  const covered = new Set<string>();
  for (const line of body.split(/\r?\n/u)) {
    const match = receiptLine.exec(line.trim());
    if (!match) continue;
    const device = match[1]?.toLowerCase();
    const list = match[2]!.trim();
    if ((device !== undefined && !(factoryTestDeviceKeys as readonly string[]).includes(device)) || !pullList.test(list)) {
      return null;
    }
    for (const entry of list.split(',')) {
      const number = Number(entry.trim().slice(1));
      (device === undefined ? setAside : delivered).add(number);
      if (device === 'backend') server.add(number);
    }
    if (device !== undefined) covered.add(device);
  }
  const usable = delivered.size > 0 && delivered.size + setAside.size <= linkedPullLimit &&
    devices.every((device) => covered.has(device)) && ![...setAside].some((number) => delivered.has(number));
  return usable ? { delivered, server, setAside } : null;
}

/**
 * The owner's newest receipt for the approval that stands, or null. A test or verdict label, a verdict comment or a reopening
 * after it ends it, and an unusable newer receipt does not bring an older one back.
 */
export function parseDeliveryReceipt(
  timeline: readonly IssueTimelineEntry[], owner: string, devices: readonly FactoryTestDeviceKey[],
): DeliveryReceipt | null {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const entry = timeline[index]!;
    if (entry.type === 'reopened' || (entry.type === 'labeled' && roundLabels.has(entry.label.toLowerCase()))) return null;
    if (entry.type !== 'commented') continue;
    if (entry.author.endsWith('[bot]') && entry.body.includes(verdictMarkerPrefix)) return null;
    if (entry.author.toLowerCase() === owner.toLowerCase() &&
        entry.body.split(/\r?\n/u).some((line) => line.trim() === marker)) return parseBody(entry.body, devices);
  }
  return null;
}
