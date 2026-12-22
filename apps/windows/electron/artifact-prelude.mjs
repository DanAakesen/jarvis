// What every model-written document gets before its own code runs: the app theme, a lock on real-time media constructors and a small, validated
// channel to the page that frames it. The page and the document talk only through the three messages below, and each side accepts a message
// only from the other's window. Nothing here widens the CSP: the document still has no network, no frames, no popups and no same-origin access.

/** The `<style>` rules of a theme. Colours are validated here, so a message from the page cannot inject anything but a colour. The rules sit in
 *  `:where()`, so anything the document sets itself wins. It must stay self-contained: the document receives its source text. */
export function themeCss(theme){
  if(!theme||typeof theme!=="object")return "";
  const colour=/^(#[0-9a-f]{3,8}|rgba?\([\d\s.,/%]+\))$/i;
  const pick=(value,fallback)=>typeof value==="string"&&colour.test(value.trim())?value.trim():fallback;
  const dark=theme.dark!==false, ink=pick(theme.ink,dark?"#f4f1ef":"#1d1a17"), accent=pick(theme.accent,"#ffb45c"), surface=pick(theme.surface,dark?"#1d1b19":"#ffffff");
  return ":root{color-scheme:"+(dark?"dark":"light")+";--jarvis-text:"+ink+";--jarvis-accent:"+accent+";--jarvis-surface:"+surface+"}:where(html){background:"+surface+";color:"+ink+";font-family:system-ui,-apple-system,\"Segoe UI\",sans-serif}:where(a){color:"+accent+"}";
}

/** Runs inside the document. Written as a function so it is checked and linted like code, then sent as text. */
function prelude(themeCss){
  // Real-time media stays closed to a generated document: with the constructors gone the document cannot open a peer connection of its own.
  for(const name of ["RTCPeerConnection","webkitRTCPeerConnection"]){try{delete window[name];}catch{/* Not removable here. */}}
  const send=message=>{try{parent.postMessage(message,"*");}catch{/* No page to tell. */}};
  const limits={controls:64,value:20000,total:100000};
  const skipped=/^(button|submit|reset|image|file|password|hidden)$/i;
  const controls=()=>[...document.querySelectorAll("input,textarea,select")].filter(control=>!skipped.test(control.type||"")).slice(0,limits.controls);
  const signature=list=>list.map(control=>control.localName+":"+(control.type||"")+":"+(control.name||control.id||"").slice(0,40)).join("|");
  const checkable=control=>control.type==="checkbox"||control.type==="radio";
  const read=control=>checkable(control)?(control.checked?"1":"0"):control.localName==="select"&&control.multiple?[...control.selectedOptions].map(option=>option.index).join(","):String(control.value);
  let timer=0;
  // A control the person changed in this document (a real input or change; never a script's or the restore's own) is theirs: a late restore does not put
  // an older value over it.
  const touched=new WeakSet();
  let restored=false;
  // A radio group is one choice (ticking one clears the rest), so a group the person chose in is theirs as a whole. A group is the browser's: the same tree,
  // the same form owner (or none) and the same non-empty name; an unnamed radio is alone.
  const sameGroup=(a,b)=>a.type==="radio"&&b.type==="radio"&&Boolean(a.name)&&a.name===b.name&&a.form===b.form&&a.getRootNode()===b.getRootNode();
  const chosen=()=>[...document.querySelectorAll("input")].filter(control=>control.type==="radio"&&touched.has(control));
  const theirs=(control,radios)=>touched.has(control)||radios.some(other=>sameGroup(control,other));
  const report=()=>{
    timer=0;
    const list=controls(),values=list.map(read);
    const total=values.reduce((sum,value)=>sum+value.length,0);
    // Too much to keep: the page forgets what it had rather than restoring something old.
    if(values.some(value=>value.length>limits.value)||total>limits.total){send({type:"jarvis-state",sig:"",values:[]});return;}
    // Until saved values have been put back, the controls the person left alone hold the document's own defaults, not their earlier edits: the report
    // names the ones they edited, and the page lets only those replace what it kept.
    const radios=chosen(),state={type:"jarvis-state",sig:signature(list),values};
    if(!restored)state.edited=list.flatMap((control,index)=>theirs(control,radios)?[index]:[]);
    send(state);
  };
  const later=event=>{
    if(event&&event.isTrusted&&event.target&&typeof event.target==="object")touched.add(event.target);
    if(!timer)timer=setTimeout(report,200);
  };
  addEventListener("input",later,true);
  addEventListener("change",later,true);
  addEventListener("message",event=>{
    if(event.source!==parent)return;
    const data=event.data;
    if(!data||typeof data!=="object")return;
    if(data.type==="jarvis-theme"){
      const css=themeCss(data.theme);
      if(!css)return;
      let style=document.querySelector("style[data-jarvis-theme]");
      if(!style){style=document.createElement("style");style.setAttribute("data-jarvis-theme","");(document.head||document.documentElement).prepend(style);}
      style.textContent=css;
    }else if(data.type==="jarvis-restore"&&typeof data.sig==="string"&&Array.isArray(data.values)){
      const list=controls();
      // Only a document that still has the same controls in the same order gets its values back.
      if(!data.sig||signature(list)!==data.sig||list.length!==data.values.length)return;
      restored=true;
      const radios=chosen();
      list.forEach((control,index)=>{
        const value=data.values[index];
        if(typeof value!=="string"||theirs(control,radios))return;
        if(checkable(control))control.checked=value==="1";
        else if(control.localName==="select"&&control.multiple){const picked=new Set(value.split(","));for(const option of control.options)option.selected=picked.has(String(option.index));}
        else control.value=value;
        control.dispatchEvent(new Event("input",{bubbles:true}));
        control.dispatchEvent(new Event("change",{bubbles:true}));
      });
    }
  });
}

export const artifactPrelude="<script data-jarvis-prelude>("+prelude.toString()+")("+themeCss.toString()+")</script>";

/** Where the theme and prelude go: after `<head>`, else after the doctype and `<html>`, never before a doctype (that would change the page to quirks mode)
 *  and never into a comment or an attribute that happens to contain "<head>". */
export function insertionPoint(html){
  const tag=/<(!doctype|html|head)(?=[\s/>])/iy, n=html.length;
  let i=0,at=0;
  for(;;){
    while(i<n&&/\s/.test(html[i]))i++;
    if(html.startsWith("<!--",i)){const end=html.indexOf("-->",i+4);if(end<0)return at;i=end+3;continue;}
    tag.lastIndex=i;
    const found=tag.exec(html);
    if(!found)return at;
    let j=i+found[0].length,quote="";
    for(;j<n;j++){
      const c=html[j];
      if(quote){if(c===quote)quote="";}
      else if(c==="\""||c==="'")quote=c;
      else if(c===">")break;
    }
    if(j>=n)return at;
    if(found[1].toLowerCase()==="head")return j+1;
    i=at=j+1;
  }
}
