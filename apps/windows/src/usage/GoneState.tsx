import { ChartBar } from "@phosphor-icons/react";
import { Empty, clock } from "../design/Widget";
import type { Gone } from "./azure-bill";

/** Why a part of the Azure report is not there, in words, with the time the server last looked. Never drawn as zero. */
export function GoneState({ what, gone, retry }: { what: string; gone: Gone; retry?: () => void }) {
  const notSet = gone.state === "not_connected";
  return <Empty icon={<ChartBar size={24} aria-hidden="true" />} title={notSet ? what + " is not connected" : what + " is not available right now"}
    action={retry && <button type="button" className="jv-btn jv-btn--sm" onClick={retry}>Try again</button>}>
    {gone.reason || (notSet ? "Azure cost reading is not set up for this account." : "Azure did not answer.")}{gone.checkedAt && <> Checked {clock(gone.checkedAt)}.</>}</Empty>;
}
