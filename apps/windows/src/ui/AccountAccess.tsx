import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Groceries } from "../library/useGroceries";
import { JarvisLogo } from "./JarvisLogo";
import { ArrowUpRight } from "@phosphor-icons/react";
import { Button } from "../design/Buttons";
import type { AppearanceController } from "./useAppearance";
import { useWorkspaceRead } from "./useWorkspaceRead";
import { Row, Section } from "../settings/parts";
import "./account-access.css";

const noGroceries=()=>()=>{};

/** The sign-in prompt. In the full window it stands in for a whole page, so there it draws the page frame and header itself;
 *  in the widget it stays the small centred prompt. */
export function AccountAccess({controller,title="Sign in"}:{controller:AppearanceController;title?:string}){
  const probe=useRef<HTMLElement>(null);
  const [page,setPage]=useState(false);
  useLayoutEffect(()=>{setPage(!!probe.current?.closest(".full-chat-app"));},[]);
  const error=controller.error&&<p role="alert">{controller.error.replace(/^Error invoking remote method '[^']+': Error: /,"")}</p>;
  if(page)return <div className="jv jv-page jv-account-page">
    <header className="jv-pagehead"><h1>{title}</h1></header>
    <section className="jv-panel jv-account-card">
      <JarvisLogo size={56}/>
      <strong>Welcome back</strong>
      <p>Sign in with Microsoft to pick up your conversation, notes and tasks.</p>
      <button type="button" className="jv-btn jv-btn--primary" disabled={controller.saving} onClick={()=>void controller.changeAccount()}>
        {controller.accountActionLabel}<ArrowUpRight/>
      </button>
      {error}
    </section>
  </div>;
  return <section className="account-access" ref={probe}>
    <JarvisLogo size={72}/>
    <h2>Welcome back</h2>
    <p>Sign in with Microsoft to pick up your conversation, notes and tasks.</p>
    <Button disabled={controller.saving} variant="primary" onClick={()=>void controller.changeAccount()}>
      {controller.accountActionLabel}<ArrowUpRight size={16}/>
    </Button>
    {error}
  </section>;
}

type Credential={state:string;expiresAt?:string};
const preview=():Credential=>({state:"Preview"});
const valid=(value:Credential)=>typeof value?.state==="string";

/** The Health uploads credential, as one row of the Connections list in Settings. */
export function HealthUploads({account}:{account:string|null}){
  const health=useWorkspaceRead(account,"uploadCredential",{},preview,valid);
  return <Row plain label="Health uploads" help={health.data?.expiresAt?"Expires "+new Date(health.data.expiresAt).toLocaleString():undefined}>
    <span className="jv-status">{health.data?.state??(health.loading?"Checking…":"Unavailable")}</span>
    {health.error&&<button type="button" className="jv-btn jv-btn--sm" onClick={health.refresh}>Retry</button>}
  </Row>;
}

/** Sign out of this device, or of every device after one confirmation. */
export function SignOut({controller,groceries}:{controller:AppearanceController;groceries?:Groceries}){
  const [confirm,setConfirm]=useState(false);
  const unsent=useSyncExternalStore(groceries?.subscribe??noGroceries,()=>groceries?.unsent()??0);
  return <Section title="Sign out">
    {controller.error&&<Row plain label="Could not change account" help={<span role="alert">{controller.error}</span>}/>}
    {!!unsent&&<Row plain label="Grocery changes not sent yet" help="Signing out discards them. Changes Jarvis already has are kept.">{unsent}</Row>}
    <Row plain label="Sign out of this device">
      <button type="button" className="jv-btn jv-btn--sm" disabled={controller.saving} onClick={()=>void controller.changeAccount()}>Sign out of this device</button>
    </Row>
    <Row plain label="Sign out everywhere" help={confirm?"Sign out of Jarvis on every device?":"Every device must sign in again. Asks once."}>
      {confirm?<>
        <button type="button" className="jv-btn jv-btn--sm" onClick={()=>setConfirm(false)}>Cancel</button>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--danger" disabled={controller.saving} onClick={()=>void controller.changeAccount(true)}>Sign out everywhere</button>
      </>:<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost jv-btn--danger" disabled={controller.saving} onClick={()=>setConfirm(true)}>Sign out everywhere…</button>}
    </Row>
  </Section>;
}
