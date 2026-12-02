import { useState } from "react";
import { ArrowUpRight } from "@phosphor-icons/react";
import { Button } from "./Controls";
import type { AppearanceController } from "./useAppearance";
import { useWorkspaceRead } from "./useWorkspaceRead";
import "./account-access.css";

export function AccountAccess({controller}:{controller:AppearanceController}){
  return <section className="account-access">
    <img src="./jarvis-orb.png" width="72" height="72" alt=""/>
    <h2>Welcome back</h2>
    <p>Sign in with Microsoft to pick up your conversation, notes and tasks.</p>
    <Button disabled={controller.saving} variant="primary" onClick={()=>void controller.changeAccount()}>
      {controller.accountActionLabel}<ArrowUpRight size={16}/>
    </Button>
    {controller.error&&<p role="alert">{controller.error.replace(/^Error invoking remote method '[^']+': Error: /,"")}</p>}
  </section>;
}

type Credential={state:string;expiresAt?:string};
const preview=():Credential=>({state:"Preview"});
const valid=(value:Credential)=>typeof value?.state==="string";

export function DeviceAccess({controller}:{controller:AppearanceController}){
  const [confirm,setConfirm]=useState(false);
  const health=useWorkspaceRead(controller.account?.name??null,"uploadCredential",{},preview,valid);
  return <>
    <div className="insight-pair"><span>Health uploads<small>{health.data?.expiresAt&&"Expires "+new Date(health.data.expiresAt).toLocaleString()}</small></span>
      <strong>{health.data?.state??(health.loading?"Checking…":"Unavailable")}</strong>
      {health.error&&<Button variant="quiet" onClick={health.refresh}>Retry</Button>}
    </div>
    {controller.error&&<p role="alert">{controller.error}</p>}
    <div className="account-devices">{confirm?<>
      <p>Sign out of Jarvis on every device?</p>
      <Button onClick={()=>setConfirm(false)}>Cancel</Button>
      <Button disabled={controller.saving} onClick={()=>void controller.changeAccount(true)}>Sign out everywhere</Button>
    </>:<>
      <Button disabled={controller.saving} onClick={()=>void controller.changeAccount()}>Sign out of this device</Button>
      <Button variant="quiet" disabled={controller.saving} onClick={()=>setConfirm(true)}>Sign out everywhere…</Button>
    </>}</div>
  </>;
}
