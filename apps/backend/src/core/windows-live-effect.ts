import { ToolRefusal } from './tool-registry.js';
import type { WindowsBrowserChannel } from './windows-browser.js';
import type { LiveWorkName } from './windows-origin.js';

export type { LiveWorkName };

/**
 * What the host hands to Live's `reportEffect` (voice/live-webrtc.ts), exactly as Live takes it: the app's own answer to one stop,
 * against the call whose motion it stopped, in the ledger of the one transport the link is bound to. `receiptId` is that stop's
 * command id, so it is also the id the owner names later to carry the stopped passage into a draft. Only `device_stopped` is ever
 * reported here: a refusal, a timeout, a cancel, a closed session or an ended share leaves the call `unconfirmed`, because none of
 * them says the motion stopped. It carries no Live grant, because the transport it goes to is that grant's.
 */
export interface LiveEffectReport {
  readonly epoch: number;
  readonly callId: string;
  readonly effect: 'device_stopped';
  readonly receiptId: string;
}
export type LiveEffectOutcome = 'recorded' | 'duplicate' | 'not_stopped' | 'unknown_work';

/** Where a motion runs, as the server recorded it. A stop frame names no motion, only this tab under this share. */
export interface WindowsMotionTarget {
  readonly session: string;
  readonly tabId: string;
  readonly grant: string;
  readonly motionId: string;
}

export interface WindowsLiveEffects {
  /**
   * The tab to stop for this call's own motion, or nothing: for a call of another Live grant, for a motion that was stopped,
   * ended, run out or replaced by a newer start on the same tab (whoever started it), or whose share ended.
   */
  stopTarget(owner: string, work: LiveWorkName): WindowsMotionTarget | undefined;
  /**
   * Dan's tap-stop of this call's motion, whether or not the call's own start has settled. The target is resolved here, against this
   * link's Live grant, and checked again by the channel at the moment of sending, so a stop for older motion is never sent to a tab
   * that newer motion now moves. It rejects with a refusal, sending nothing, when there is no such motion. Resolving is not
   * proof: the motion has stopped only when the app's accepted receipt for the stop is reported.
   */
  stop(owner: string, work: LiveWorkName, signal: AbortSignal): Promise<unknown>;
  /** The same stop for every motion this grant's calls are still moving. Each is sent even if another is refused; then it rejects. */
  stopAll(owner: string, signal: AbortSignal): Promise<void>;
  close(): void;
}

interface Motion extends WindowsMotionTarget {
  readonly owner: string;
  readonly work: LiveWorkName;
}

/**
 * Reports the app's accepted stop receipts to Live, one per motion and only against the call that started that motion, for the
 * one Live grant the link is bound to. The channel tells every link of every grant about every motion, so a link keeps only
 * the motions that carry its own `liveGrantId`: epoch and call id repeat across two overlapping grants of one owner, so with
 * those alone a link would adopt, report and stop another grant's motion. One link serves one Live grant and is closed when that
 * grant is revoked or replaced; a replacement is a new link for the new grant, which never sees the old grant's motions.
 * A receipt counts only when the channel accepted it: for the owner and session it was issued to, once, while its share stood.
 * The motion is the one the server recorded for that tab and share (and the one the receipt names, when it names one), never
 * the latest call, the latest motion or the tab alone.
 *
 * How long a motion is kept. A tab moves one motion at a time, so a start on a tab, whoever made it and under whichever share,
 * ends what this link kept for that tab, and so does anything the channel no longer lists as the moving motion (a stop, the
 * app's own end, a revoked share, a closed session). Both are checked on every receipt the channel announces, after that
 * receipt's own stop was reported. The link therefore holds only motions that still move, at most one per tab, and has no count
 * limit that could forget one that does.
 */
export function linkWindowsStopsToLive(
  channel: Pick<WindowsBrowserChannel, 'observeMotions' | 'isMotionRunning' | 'stopMotion'>,
  binding: { readonly liveGrantId: string },
  report: (report: LiveEffectReport) => LiveEffectOutcome | void,
): WindowsLiveEffects {
  const motions = new Map<string, Motion>();

  // Runs only after a receipt was handled: the channel clears a stopped motion before it announces that stop, so dropping first would lose its report.
  const forgetEnded = () => {
    for (const [id, motion] of motions) {
      if (!channel.isMotionRunning(motion.owner, motion.session, motion.tabId, motion.grant, id)) motions.delete(id);
    }
  };

  const unobserve = channel.observeMotions(receipt => {
    const { kind, owner, session, tabId, grant, motionId } = receipt;
    try {
      if (kind === 'started') {
        for (const [id, motion] of motions) {
          if (motion.owner === owner && motion.session === session && motion.tabId === tabId) motions.delete(id);
        }
        if (receipt.work?.liveGrantId === binding.liveGrantId) {
          motions.set(motionId, { owner, session, tabId, grant, motionId, work: receipt.work });
        }
        return;
      }
      const motion = motions.get(motionId);
      if (!motion || motion.owner !== owner || motion.session !== session || motion.tabId !== tabId || motion.grant !== grant) return;
      motions.delete(motionId);
      report({ epoch: motion.work.epoch, callId: motion.work.callId, effect: 'device_stopped', receiptId: receipt.stopId });
    } finally {
      forgetEnded();
    }
  });

  const resolve = (owner: string, work: LiveWorkName): WindowsMotionTarget | undefined => {
    if (work.liveGrantId !== binding.liveGrantId) return undefined;
    let found: Motion | undefined;
    for (const motion of motions.values()) {
      if (motion.owner === owner && motion.work.epoch === work.epoch && motion.work.callId === work.callId) found = motion;
    }
    if (!found || !channel.isMotionRunning(owner, found.session, found.tabId, found.grant, found.motionId)) return undefined;
    const { session, tabId, grant, motionId } = found;
    return { session, tabId, grant, motionId };
  };

  return {
    stopTarget: resolve,
    async stop(owner, work, signal) {
      const target = resolve(owner, work);
      if (!target) throw new ToolRefusal('That call is no longer moving anything, so no stop was sent.');
      return channel.stopMotion(owner, target, signal);
    },
    async stopAll(owner, signal) {
      const targets = [...motions.values()].filter(motion => motion.owner === owner &&
        channel.isMotionRunning(owner, motion.session, motion.tabId, motion.grant, motion.motionId));
      const sent = await Promise.allSettled(targets.map(({ session, tabId, grant, motionId }) =>
        channel.stopMotion(owner, { session, tabId, grant, motionId }, signal)));
      const refused = sent.find(result => result.status === 'rejected');
      if (refused) throw refused.reason;
    },
    close() {
      unobserve();
      motions.clear();
    },
  };
}
