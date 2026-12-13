import { randomUUID } from "node:crypto";
import { externalWebUrl } from "../shared/markdown-links.mjs";
import { irreversibleKeys, irreversiblePattern, keyEvents, looksSecret } from "./browser-input.mjs";

// This function runs in an isolated world of the page (see `evaluate` in browser-host/Program.cs), so the page can
// neither see nor change it. Its input is a closed set of operations.
// The result describes visible reading content and links without serializing forms or page HTML. In a tab the owner
// shared it also lists the page's controls, and prepares a click or typing there: it checks the control, brings it
// into view and answers where it is. The click, the text and the keys themselves come from the browser helper as real
// input, never from this script.
function readPage(operation, snapshotId, index, options) {
  const secret=/password|passcode|one.time|verification|credit.card|cc-|token|secret|otp|cvv|cvc|security.code/i;
  const payment=/cc-|credit.?card|card.?(number|holder|name)|cardnumber|cvv|cvc|iban|security.?code/i;
  // A form that asks for a password or a payment card is the owner's alone: nothing in it is listed, clicked or typed into.
  function formBlocked(el) {
    const form=el.form||el.closest("form");
    if(!form)return false;
    if(form.querySelector("input[type=password]"))return true;
    return Array.from(form.elements).slice(0,200).some(field=>payment.test([field.name,field.id,field.autocomplete].join(" ")));
  }
  function control(el) {
    if(!options.shared||el.disabled||el.readOnly||el.closest('[aria-disabled=true]'))return;
    const tag=el.tagName,given=el.getAttribute("role")||"";
    if(tag==="INPUT"&&!["text","search","number","email","url","tel","checkbox","radio","button","submit","reset"].includes(el.type))return;
    // A plain link stays a link: it is followed by its address, in a shared tab too.
    if(tag==="A"&&el.hasAttribute("href")&&!given)return;
    const role=tag==="SELECT"?"combobox":
      tag==="TEXTAREA"||tag==="INPUT"&&["text","search","number","email","url","tel"].includes(el.type)||given==="textbox"||given==="searchbox"||el.isContentEditable&&el.hasAttribute("contenteditable")?"textbox":
      tag==="INPUT"&&["checkbox","radio"].includes(el.type)?el.type:
      given==="checkbox"||given==="switch"?"checkbox":given==="radio"?"radio":
      tag==="BUTTON"||tag==="SUMMARY"||tag==="INPUT"||["button","link","tab","menuitem","option","combobox"].includes(given)||el.hasAttribute("onclick")||el.hasAttribute("tabindex")&&el.tabIndex>=0?"button":"";
    if(!role)return;
    const own=role==="textbox"||role==="combobox"?"":(el.innerText||"");
    const name=(el.getAttribute("aria-label")||el.labels?.[0]?.innerText||el.placeholder||own||el.title||el.name||
      (tag==="INPUT"&&role==="button"?el.value:"")||(el.isContentEditable?el.getAttribute("aria-placeholder")||el.getAttribute("data-placeholder")||"Text box":"")||"").trim().replace(/\s+/g," ").slice(0,160);
    if(!name||formBlocked(el)||secret.test([name,el.id,el.name,el.autocomplete].join(" ")))return;
    return {name,role,signature:[name,role,tag,el.type,el.formAction,el.form?.action].join("|")};
  }
  function visible(element) {
    if (!element.isConnected || element.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  }
  if (operation === "inspect") {
    const targets = [];
    const elements = [];
    const taken = new Set();
    const reading = "h1,h2,h3,h4,p,li,a[href]", basic = "button,input,textarea,select,[role=button]";
    const candidates = document.querySelectorAll(reading+","+basic+(options.shared?",summary,[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=option],[role=textbox],[role=searchbox],[role=combobox],[contenteditable]:not([contenteditable=false]),[onclick],[tabindex]":""));
    for (const element of candidates) {
      if (elements.length >= 100) break;
      if(!visible(element))continue;
      // A control inside a control that is already listed is the same click.
      let inside=false;
      for(let up=element.parentElement,depth=0;up&&depth<8&&!inside;up=up.parentElement,depth++)inside=taken.has(up);
      if(inside)continue;
      const field=control(element);
      if(field){
        elements.push({index:elements.length,role:field.role,name:field.name,value:element.checked||element.getAttribute("aria-checked")==="true"?"checked":""});
        targets.push({element,field});taken.add(element);continue;
      }
      if(element.matches(basic)||!element.matches(reading)||element.closest("form,[contenteditable]:not([contenteditable=false])"))continue;
      const isLink = element instanceof HTMLAnchorElement;
      const name = (element.innerText || (isLink ? element.getAttribute("aria-label") : "") || "").trim().replace(/\s+/g," ").slice(0,320);
      if (!name) continue;
      elements.push({ index: elements.length, role: isLink ? "link" : /^H\d$/.test(element.tagName) ? "heading" : "text", name, value: "" });
      targets.push(isLink ? { element, href: element.href } : null);
    }
    globalThis.jarvisReadingSnapshot = { snapshotId, url: location.href, targets };
    return { snapshotId, title: document.title.slice(0,200), url: location.href, elements };
  }
  // Keys and text go to whatever has the focus, so the focus itself is checked before each of them: never a password, a
  // code or a card. Enter and Space also press things, so what they would press is judged as a click on it would be.
  function focusCheck() {
    if(!options.shared||Date.now()>=options.expires)return null;
    let el=document.activeElement;
    while(el?.shadowRoot?.activeElement)el=el.shadowRoot.activeElement;
    // Inside a frame (a payment field often is one) the focus cannot be seen, so nothing is sent there.
    if(!el||el.tagName==="IFRAME"||el.tagName==="FRAME")return {blocked:true};
    const words=[el.type,el.autocomplete,el.name,el.id,el.getAttribute("aria-label"),el.getAttribute("placeholder"),el.labels&&Array.from(el.labels).map(label=>label.textContent).join(" ")].join(" ");
    if(el.type==="password"||secret.test(words)||formBlocked(el))return {blocked:true};
    const tag=el.tagName,line=tag==="INPUT"&&["text","search","number","email","url","tel"].includes(el.type),lines=tag==="TEXTAREA"||el.isContentEditable;
    if(options.editable&&(!(line||lines)||el.disabled||el.readOnly))return null;
    const key=options.key;
    if((key!=="Enter"&&key!==" ")||options.confirmed)return {ready:true};
    const lasting=text=>new RegExp(options.irreversible,"iu").test(text);
    const around=node=>(node.closest('form,dialog,[role=dialog],[role=alertdialog],[aria-modal=true]')?.innerText||"").slice(0,4000);
    const nameOf=node=>(node.getAttribute("aria-label")||node.innerText||node.value||node.title||"").trim().slice(0,160);
    if(lines){
      // In a chat or a comment box Enter sends; only Shift+Enter is sure to be a new line.
      return key==="Enter"&&!options.shift?{confirm:true}:{ready:true};
    }
    if(line){
      if(key===" ")return {ready:true};
      // Enter in a field submits its form through the form's own button. Outside a search it is taken as a send.
      const form=el.form;
      const search=el.type==="search"||el.getAttribute("role")==="searchbox"||!!el.closest("[role=search],search")||
        /search|s\u00f8g|find/i.test([el.name,el.id,el.placeholder,el.getAttribute("aria-label"),form?.getAttribute("action")].join(" "));
      if(!form)return search?{ready:true}:{confirm:true};
      const button=Array.from(form.elements).find(field=>!field.disabled&&(field.tagName==="BUTTON"&&field.type==="submit"||field.tagName==="INPUT"&&["submit","image"].includes(field.type)));
      const label=button?nameOf(button):"";
      return lasting(label+" "+around(el))||!search&&!label?{confirm:true}:{ready:true};
    }
    if(tag==="SELECT")return {ready:true};
    if(el===document.body||el===document.documentElement){
      // Nothing has the focus: Enter may still answer an open dialog.
      const open=Array.from(document.querySelectorAll("dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]")).filter(visible).slice(0,4);
      return open.some(dialog=>lasting((dialog.innerText||"").slice(0,4000)))?{confirm:true}:{ready:true};
    }
    // Anything else that has the focus (a button, a link, a checkbox, a page's own control) is pressed, as a click would.
    if(lasting(nameOf(el)+" "+around(el)))return {confirm:true};
    if(visible(el)){
      const rect=el.getBoundingClientRect(),x=rect.left+rect.width/2,y=rect.top+rect.height/2;
      const top=x>=0&&y>=0&&x<innerWidth&&y<innerHeight?document.elementFromPoint(x,y):null;
      if(top&&!(top===el||el.contains(top)||top.contains(el)))return {covered:true};
    }
    return {ready:true};
  }
  // The keys of one command after the first: the receipt was taken by the first, the focus is checked again for each.
  if(operation==="refocus")return focusCheck();
  const state = globalThis.jarvisReadingSnapshot;
  if (!state || state.snapshotId !== snapshotId || state.url !== location.href) return null;
  // A receipt can be consumed only once. The next step starts with a fresh observation.
  delete globalThis.jarvisReadingSnapshot;
  if(operation==="focused")return focusCheck();
  const target=state.targets[index];
  if(target?.field&&["link","type","select"].includes(operation)){
    const el=target.element,field=control(el);
    if(!field||!visible(el)||field.signature!==target.field.signature||Date.now()>=options.expires)return null;
    if(operation==="link"&&field.role!=="combobox"){
      // A control that cannot be taken back waits for the owner's yes; the same receipt then serves the confirmed click.
      const around=(el.closest('form,[role=dialog],[aria-modal=true]')?.innerText||"").slice(0,4000);
      // A click on a text field only puts the cursor there, so it is not held back by the words of its form.
      if(!options.confirmed&&field.role!=="textbox"&&new RegExp(options.irreversible,"iu").test(field.name+" "+around)){globalThis.jarvisReadingSnapshot=state;return {confirm:true};}
      el.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
      const rect=el.getBoundingClientRect(),x=rect.left+rect.width/2,y=rect.top+rect.height/2;
      if(!(x>=0&&y>=0&&x<innerWidth&&y<innerHeight))return null;
      const top=document.elementFromPoint(x,y);
      // A styled checkbox or radio sits under its own label, which takes the click for it. Anything else on top (a cookie banner, a dialog) is not clicked through.
      const own=top&&(top===el||el.contains(top)||top.contains(el));
      const label=top&&el.labels&&Array.from(el.labels).some(item=>item===top||item.contains(top));
      return own||label?{x,y}:{covered:true};
    }
    if(operation==="type"&&field.role==="textbox"){
      el.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
      el.focus();
      let now=document.activeElement;
      while(now?.shadowRoot?.activeElement)now=now.shadowRoot.activeElement;
      if(now!==el)return null;
      // What is typed replaces what the field holds.
      if(el.isContentEditable)getSelection().selectAllChildren(el);else if(el.select)el.select();else return null;
      return {ready:true};
    }
    if(operation==="select"&&field.role==="combobox"){
      const choices=[...el.options].filter(o=>!o.disabled&&(o.value===options.value||o.label===options.value));
      if(choices.length!==1)return null;
      el.selectedIndex=choices[0].index;
      el.dispatchEvent(new Event("input",{bubbles:true}));
      el.dispatchEvent(new Event("change",{bubbles:true}));
      return true;
    }
    return null;
  }
  if (operation === "link") {
    return target && !target.field && visible(target.element) && target.element.href === target.href ? target.href : null;
  }
  if (operation === "up" || operation === "down") {
    window.scrollBy({top: (operation === "up" ? -1 : 1) * Math.max(1, innerHeight * .8), behavior:"instant"});
    return true;
  }
  return operation === "wait";
}

const unavailable = "This action is unavailable in the Jarvis reading pane.", changed = "The shared control changed.";
const needsYes = "This step waits for the owner's yes.", refused = "Jarvis does not type there.", covers = "Something covers this control.";

/** `page` is one tab in the browser helper: `url()` is its address now, `closed()` says whether it is gone,
 *  `evaluate(code)` runs code in the tab's isolated world, `load(url)` resolves once the page has loaded and
 *  `input(events)` sends real clicks, text and keys to the page.
 *  Any tab is read, scrolled and its links followed. Only in a tab the owner shared (`command.grant`) does Jarvis act:
 *  click a control, type into a field, choose in a list, press keys and type at the focus. */
export async function inspectOrFollow(tabId, page, command, signal) {
  const url = externalWebUrl(page.url());
  if (signal.aborted || !url || page.closed()) throw Error("The requested page is unavailable.");
  const input = command.input, shared = !!command.grant;
  const invoke = (operation, id, index = -1, extra = {}) => page.evaluate(
    "(" + readPage.toString() + ")(..." + JSON.stringify([operation,id,index,{shared,expires:command.expiresAt,value:input?.text??input?.value,
      irreversible:irreversiblePattern,confirmed:input?.confirmed===true,...extra}]) + ")");
  if (command.kind === "inspect") {
    const result = await invoke("inspect", randomUUID());
    if (!result || !externalWebUrl(result.url)) throw Error("The page changed while reading.");
    return { ...result, tabId };
  }
  if (command.kind !== "act" || !input || input.tabId !== tabId || typeof input.snapshotId !== "string" ||
      !/^[a-f0-9-]{36}$/i.test(input.snapshotId)) throw Error("Invalid page action.");
  // Real input is sent only while the command stands and the page is the one that was checked.
  const send = events => {
    if (signal.aborted || page.closed() || page.url() !== url || Date.now() >= command.expiresAt) throw Error(changed);
    return page.input(events);
  };
  const element = Number.isInteger(input.elementIndex) && input.elementIndex >= 0 && input.elementIndex < 100;
  if (input.action === "click" && element) {
    const result=await invoke("link",input.snapshotId,input.elementIndex);
    if(result&&typeof result==="object"){
      if(result.confirm)throw Error(needsYes);
      if(result.covered)throw Error(covers);
      if(!Number.isFinite(result.x)||!Number.isFinite(result.y))throw Error(changed);
      await send([{kind:"click",x:result.x,y:result.y}]);
      return {acted:true,action:"click"};
    }
    const link=externalWebUrl(result);
    if (signal.aborted || !link || page.url() !== url || Date.now() >= command.expiresAt) throw Error("The link changed.");
    await page.load(link);
  } else if (shared && input.action === "type" && element) {
    const value=input.text;
    if(typeof value!=="string"||value.length>4096)throw Error(changed);
    if(looksSecret(value))throw Error(refused);
    if(!(await invoke("type",input.snapshotId,input.elementIndex))?.ready)throw Error(changed);
    // An empty value clears the field: its text is selected, so one Backspace removes it.
    await send(value?[{kind:"text",text:value}]:[{kind:"key",key:"Backspace",code:"Backspace",vk:8,modifiers:0}]);
  } else if (shared && input.action === "select" && element) {
    if(typeof input.value!=="string"||input.value.length>4096||!await invoke("select",input.snapshotId,input.elementIndex))throw Error(changed);
  } else if (shared && input.action === "keys") {
    const events=keyEvents(input.keys);
    if(!events)throw Error(unavailable);
    if((input.requiresConfirmation===true||irreversibleKeys(events))&&input.confirmed!==true)throw Error(needsYes);
    // One key at a time: a Tab moves the focus, so what the next key would reach or press is looked at again.
    for(const [at,event] of events.entries()){
      const focus=await invoke(at?"refocus":"focused",input.snapshotId,-1,{key:event.key,shift:(event.modifiers&8)!==0});
      // A later key that may not be pressed leaves the sequence half done: that is neither done nor not done.
      if(at&&!focus?.ready)throw Error("The keys stopped part way.");
      if(focus?.blocked)throw Error(refused);
      if(focus?.confirm)throw Error(needsYes);
      if(focus?.covered)throw Error(covers);
      if(!focus?.ready)throw Error("The page changed.");
      await send([event]);
    }
  } else if (shared && input.action === "type_focused") {
    const value=input.text;
    if(typeof value!=="string"||!value||value.length>4096)throw Error(changed);
    if(looksSecret(value))throw Error(refused);
    const focus=await invoke("focused",input.snapshotId,-1,{editable:true});
    if(focus?.blocked)throw Error(refused);
    if(!focus?.ready)throw Error(changed);
    await send([{kind:"text",text:value}]);
  } else if (input.action === "scroll" && ["up","down"].includes(input.direction)) {
    if (!await invoke(input.direction, input.snapshotId)) throw Error("The page changed.");
  } else if (input.action === "wait" && Number.isFinite(input.waitMs) && input.waitMs >= 0 && input.waitMs <= 2000) {
    if (!await invoke("wait", input.snapshotId)) throw Error("The page changed.");
    await new Promise(resolve => setTimeout(resolve, input.waitMs));
  } else throw Error(unavailable);
  return { acted:true, action:input.action };
}
