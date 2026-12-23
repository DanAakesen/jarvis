import type { ReactNode } from "react";
import "./burn.css";

const whole = (value: number) => Math.round(value).toLocaleString();

/** Energy burned, resting and active as measured. A missing part leaves the total unknown. */
export function BurnFigures({ resting, active, label, note }: { resting: number | null; active: number | null; label?: string;
  /** Why nothing could be read, in place of the parts. */ note?: ReactNode }) {
  const total = resting === null || active === null ? null : resting + active;
  const or = (value: number | null) => value === null ? "–" : whole(value);
  return <div className="jv-burn">
    <div className="jv-burn__top">{label && <span>{label}</span>}<b className="num-md">{or(total)}{total !== null && <small> kcal</small>}</b></div>
    <div className="jv-burn__bar" role="img" aria-label={"Burned: " + or(resting) + " resting, " + or(active) + " active calories"}>
      {/* A share bar needs both parts; one alone would look like the whole. */}
      {total !== null && <><i style={{ flexGrow: resting! }} /><i className="is-active" style={{ flexGrow: active! }} /></>}
    </div>
    <div className="jv-burn__key">{note ? <span>{note}</span>
      : <><span>{resting === null ? "Resting not synced" : whole(resting) + " resting"}</span><span>{active === null ? "Active not synced" : whole(active) + " active"}</span></>}</div>
  </div>;
}
