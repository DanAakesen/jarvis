import { createHash, randomUUID } from "node:crypto";
import { externalWebUrl } from "../shared/markdown-links.mjs";
import { irreversibleKeys, irreversiblePattern, keyEvents, looksSecret } from "./browser-input.mjs";

// This function runs in an isolated world of the page (see `evaluate` in browser-host/Program.cs), so the page can
// neither see nor change it. Its input is a closed set of operations.
// The result describes visible reading content, links and the areas that scroll, without serializing forms or page
// HTML. In a tab the owner shared it also lists the page's controls, and prepares a click or typing there: it checks
// the control, brings it into view and answers a point where the control itself takes the click. The click, the text
// and the keys themselves come from the browser helper as real input, never from this script.
// The page is read as it is drawn: open shadow roots are walked into. Closed shadow roots and frames stay out of reach.
function readPage(operation, snapshotId, index, options) {
  const secret=/password|passcode|one.time|verification|credit.card|cc-|token|secret|otp|cvv|cvc|security.code/i;
  const payment=/cc-|credit.?card|card.?(number|holder|name)|cardnumber|cvv|cvc|iban|security.?code/i;
  const roles=["button","link","tab","menuitem","menuitemcheckbox","menuitemradio","option","treeitem","combobox","checkbox","radio","switch","textbox","searchbox"];
  const containers=/^(region|dialog|alertdialog|main|navigation|banner|contentinfo|complementary|search|form|list|listbox|grid|treegrid|table|tablist|tabpanel|tree|menu|menubar|toolbar|group|document|application|article|feed|log)$/;
  const dialogSel='dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]';
  const modalSel='dialog:modal,[aria-modal="true"],[role="alertdialog"]:not([aria-modal="false"])';
  const skip=/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD|IFRAME|FRAME|OBJECT)$/;
  const filter={acceptNode:node=>skip.test(node.tagName)||node.hasAttribute("hidden")||node.hasAttribute("inert")||node.getAttribute("aria-hidden")==="true"?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT};
  const sensitiveWrap="form,[contenteditable]:not([contenteditable=false])";
  const sensitiveText="form,textarea,[contenteditable]:not([contenteditable=false]),input[type=password]";
  const sensitiveSel="form,input,textarea,select,[contenteditable]:not([contenteditable=false])";
  const actionable="a[href],button,input,select,textarea,summary,[contenteditable]:not([contenteditable=false]),"+roles.map(role=>"[role="+role+"]").join(",");
  // The parent across a shadow boundary: a node in an open shadow root belongs to its host.
  const up=node=>node.parentElement||(node.parentNode?.host??null);
  function closest(node,selector){for(let el=node;el;el=up(el))if(el.matches?.(selector))return el;return null;}
  function within(outer,node){for(let el=node;el;el=up(el))if(el===outer)return true;return false;}
  function deepActive(){let el=document.activeElement;while(el?.shadowRoot?.activeElement)el=el.shadowRoot.activeElement;return el;}
  function hasDescendant(el,selector){
    if(el.shadowRoot&&hasDescendant(el.shadowRoot,selector))return true;
    const w=document.createTreeWalker(el,NodeFilter.SHOW_ELEMENT);
    for(let n=w.nextNode(),k=0;n&&k<2000;n=w.nextNode(),k++){
      if(n.matches(selector))return true;
      if(n.shadowRoot&&hasDescendant(n.shadowRoot,selector))return true;
    }
    return false;
  }
  const disabled=el=>!!(el.disabled||el.hasAttribute?.("disabled")||el.matches?.(":disabled")||closest(el,'[aria-disabled="true"]'));
  const readOnly=el=>!!(el.readOnly||el.getAttribute?.("aria-readonly")==="true");
  const labelable=el=>el.tagName==="INPUT"&&["checkbox","radio"].includes(el.type);
  // What a real click at a point reaches, inside open shadow roots too.
  function hit(x,y){
    let top=document.elementFromPoint(x,y);
    while(top?.shadowRoot){const inner=top.shadowRoot.elementFromPoint(x,y);if(!inner||inner===top)break;top=inner;}
    return top;
  }
  function labelledBy(el,safe=false){
    const root=el.getRootNode();
    return (el.getAttribute("aria-labelledby")||"").split(/\s+/).filter(Boolean).slice(0,4).map(id=>{
      const ref=root.getElementById?.(id);
      if(!ref)return "";
      if(safe&&(closest(ref,sensitiveWrap)||hasDescendant(ref,sensitiveSel)))return "";
      return ref.textContent||"";
    }).join(" ").trim();
  }
  const blockedForms=new WeakMap();
  // A form that asks for a password or a payment card is the owner's alone: nothing in it is listed, clicked or typed into.
  function formBlocked(el) {
    const form=el.form||closest(el,"form");
    if(!form)return false;
    if(blockedForms.has(form))return blockedForms.get(form);
    const blocked=!!(form.querySelector("input[type=password]")||hasDescendant(form,"input[type=password]")||
      Array.from(form.elements).slice(0,200).some(field=>field.type==="password"||payment.test([
        field.name,field.id,field.autocomplete,field.getAttribute("aria-label"),field.placeholder,labelledBy(field),
        field.labels?Array.from(field.labels).map(l=>l.textContent).join(" "):""
      ].join(" "))));
    blockedForms.set(form,blocked);
    return blocked;
  }
  const strong=el=>["BUTTON","SELECT","TEXTAREA","SUMMARY","INPUT"].includes(el.tagName)||el.tagName==="A"&&el.hasAttribute("href")||
    roles.includes(el.getAttribute("role")||"")||el.isContentEditable&&el.hasAttribute("contenteditable");
  function overflows(el){
    if(el===document.documentElement||el.scrollHeight-el.clientHeight<2)return false;
    // The body scrolls on its own only when the root does not hand its overflow to the window.
    if(el===document.body&&getComputedStyle(document.documentElement).overflowY==="visible")return false;
    return /auto|scroll|overlay/.test(getComputedStyle(el).overflowY);
  }
  function control(el) {
    if(!options.shared||disabled(el)||readOnly(el))return;
    const tag=el.tagName,given=el.getAttribute("role")||"";
    if(tag==="INPUT"&&!["text","search","number","email","url","tel","checkbox","radio","button","submit","reset"].includes(el.type))return;
    // A plain link stays a link: it is followed by its address, in a shared tab too.
    if(tag==="A"&&el.hasAttribute("href")&&!given)return;
    // An element a page made focusable or gave a click handler, without saying what it is, is a control only when it is
    // one: not a region, list or dialog, not an area that scrolls, not most of the page, and not a wrapper around
    // controls or links of its own, which are listed themselves.
    if(!strong(el)){
      if(containers.test(given)||overflows(el))return;
      const rect=el.getBoundingClientRect();
      if(rect.width*rect.height>.6*innerWidth*innerHeight||hasDescendant(el,actionable))return;
    }
    const role=tag==="SELECT"?"combobox":
      tag==="TEXTAREA"||tag==="INPUT"&&["text","search","number","email","url","tel"].includes(el.type)||given==="textbox"||given==="searchbox"||el.isContentEditable&&el.hasAttribute("contenteditable")?"textbox":
      labelable(el)?el.type:
      given==="checkbox"||given==="switch"||given==="menuitemcheckbox"?"checkbox":given==="radio"||given==="menuitemradio"?"radio":
      tag==="BUTTON"||tag==="SUMMARY"||tag==="INPUT"||roles.includes(given)||el.hasAttribute("onclick")||el.hasAttribute("tabindex")&&el.tabIndex>=0?"button":"";
    if(!role)return;
    const own=role==="textbox"||role==="combobox"||hasDescendant(el,sensitiveText)?"":(el.innerText||"");
    const labelText=labelledBy(el);
    const fromLabels=el.labels?Array.from(el.labels).map(l=>l.textContent||"").join(" ").trim():"";
    const name=(el.getAttribute("aria-label")||labelText||el.labels?.[0]?.innerText||el.placeholder||own||el.title||el.name||
      (tag==="INPUT"&&role==="button"?el.value:"")||(el.isContentEditable?el.getAttribute("aria-placeholder")||el.getAttribute("data-placeholder")||"Text box":"")||"").trim().replace(/\s+/g," ").slice(0,160);
    const words=[name,el.id,el.name,el.autocomplete,el.placeholder,el.title,el.getAttribute("aria-label"),labelText,fromLabels].join(" ");
    if(!name||formBlocked(el)||secret.test(words)||payment.test(words))return;
    return {name,role,signature:[name,role,tag,el.type,el.formAction,el.form?.action].join("|")};
  }
  function visible(element) {
    if (!element.isConnected || closest(element,'[hidden],[inert],[aria-hidden="true"]')) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  }
  // A checkbox or radio button a page hides to draw its own is clicked through its label, when the label shows.
  const stand=el=>labelable(el)&&el.isConnected&&!closest(el,"[hidden],[inert]")?Array.from(el.labels||[]).find(visible):undefined;
  // The part of an element on screen: within the window and within every ancestor that clips it.
  function onScreen(el){
    const rect=el.getBoundingClientRect();
    let left=Math.max(rect.left,0),top=Math.max(rect.top,0),right=Math.min(rect.right,innerWidth),bottom=Math.min(rect.bottom,innerHeight);
    if(right-left<1||bottom-top<1)return null;
    let pos=getComputedStyle(el).position;
    if(pos!=="fixed"){
      for(let node=up(el),depth=0;node&&node!==document.documentElement&&depth<40;node=up(node),depth++){
        const style=getComputedStyle(node);
        const block=style.position!=="static"||style.transform!=="none"||style.filter!=="none"||style.perspective!=="none";
        if(pos==="absolute"&&!block)continue;
        if(pos==="absolute")pos=style.position;
        if(style.overflowX!=="visible"||style.overflowY!=="visible"){
          const clip=node.getBoundingClientRect();
          left=Math.max(left,clip.left);top=Math.max(top,clip.top);right=Math.min(right,clip.right);bottom=Math.min(bottom,clip.bottom);
          if(right-left<1||bottom-top<1)return null;
        }
        if(style.position==="fixed")break;
      }
    }
    return right-left>=1&&bottom-top>=1?{left,top,right,bottom}:null;
  }
  function inFixed(el){
    for(let node=el,depth=0;node&&node!==document.documentElement&&depth<40;node=up(node),depth++)if(getComputedStyle(node).position==="fixed")return true;
    return false;
  }
  // A safe name for a scroll area: never reads form fields, blocked forms, or editable text.
  function areaName(element){
    if(["FORM","INPUT","TEXTAREA","SELECT"].includes(element.tagName)||element.isContentEditable||closest(element,sensitiveWrap)||formBlocked(element))return "";
    let raw=element.getAttribute("aria-label")||labelledBy(element,true);
    if(!raw){
      for(const heading of element.querySelectorAll("h1,h2,h3,h4,[role=heading]")){
        if(visible(heading)&&!closest(heading,sensitiveWrap)&&!hasDescendant(heading,sensitiveSel)){raw=heading.innerText||"";if(raw.trim())break;}
      }
    }
    if(!raw){
      for(const item of element.querySelectorAll("p,li")){
        if(visible(item)&&!closest(item,sensitiveWrap)&&!hasDescendant(item,sensitiveSel)){raw=item.innerText||"";if(raw.trim())break;}
      }
    }
    if(!raw&&!hasDescendant(element,sensitiveSel))raw=element.innerText||"";
    const name=(raw||"").replace(/[\u200B-\u200D\u2060\uFEFF]/g,"").trim().replace(/\s+/g," ").slice(0,80);
    if(!name||secret.test(name)||payment.test(name))return "";
    return /^page$/i.test(name)?"Inner pane: "+name:name;
  }
  // Something between the point reached and the control that would take the click itself: another listed control, a
  // link, a button or anything the page made clickable. What lies in the control's own shadow root is its own.
  function takesClick(node,el,others){
    return others.has(node)||(!el.shadowRoot||node.getRootNode()!==el.shadowRoot)&&(node.matches(actionable)||node.hasAttribute("onclick"));
  }
  function clear(top,end,el,others){
    for(let node=top;node&&node!==end&&node!==el;node=up(node))if(takesClick(node,el,others))return false;
    return true;
  }
  const where=box=>[[.5,.5],[.3,.5],[.7,.5],[.5,.3],[.5,.7],[.2,.2],[.8,.2],[.2,.8],[.8,.8],[.08,.5],[.92,.5]]
    .map(([fx,fy])=>({x:box.left+(box.right-box.left)*fx,y:box.top+(box.bottom-box.top)*fy}));
  // A point where the click reaches this control, and not another control inside it (a row's own Delete button or
  // link), nor anything on top of it (a cookie banner, a dialog, a page's transparent layer). Only its own non-competing
  // label may take the click for a checkbox/radio (or a non-passthrough input); a clickable ancestor under a
  // pointer-events:none child is never clicked.
  function spot(el,others){
    const label=visible(el)?undefined:stand(el),shown=label??el,box=onScreen(shown);
    if(!box)return null;
    const allowLabel=labelable(el)||getComputedStyle(el).pointerEvents!=="none";
    let fallback=null;
    for(const point of where(box)){
      const top=hit(point.x,point.y);
      if(!top)continue;
      if(within(el,top)||within(shown,top)){
        const end=within(el,top)?el:shown;
        if(clear(top,end,el,others)&&(!label||!takesClick(label,el,others)))return point;
      }else if(!fallback&&allowLabel){
        const own=Array.from(el.labels||[]).find(item=>within(item,top));
        if(own&&clear(top,own,el,others)&&!takesClick(own,el,others))fallback=point;
      }
    }
    return fallback;
  }
  function isBlockingModal(el,targetEl){
    return !!el?.matches?.(modalSel)&&visible(el)&&!!onScreen(el)&&(!targetEl||!within(el,targetEl));
  }
  function blockingModal(targetEl=null,scope=document){
    if(scope===document&&(document.documentElement?.matches?.("[inert],[hidden]")||document.body?.matches?.("[inert],[hidden]")))return document.documentElement;
    for(const el of scope.querySelectorAll(modalSel))if(isBlockingModal(el,targetEl))return el;
    const walker=document.createTreeWalker(scope,NodeFilter.SHOW_ELEMENT,filter);
    for(let node=walker.nextNode(),k=0;node&&k<40000;node=walker.nextNode(),k++){
      if(node.shadowRoot){
        const found=blockingModal(targetEl,node.shadowRoot);
        if(found)return found;
      }
    }
    return null;
  }
  const hasModal=(scope=document)=>!!blockingModal(null,scope);
  function stopActiveScroll(){
    const current=globalThis.jarvisReadingScroll;
    if(current&&typeof current.stop==="function")current.stop("replaced");
  }
  const passageText=el=>(el.innerText||"").replace(/\s+/g," ").trim().slice(0,4000);
  const pinned=el=>{for(let node=el;node&&node!==document.documentElement;node=up(node)){const position=getComputedStyle(node).position;if(position==="fixed"||position==="sticky")return true;}return false;};
  // The page's own element at the top reading edge of the area that moves: the nearest one around it that has an id the
  // page owns (found again by that id alone), not the page's furniture and not part of a form. No id, no passage.
  function passageAt(scroller){
    const view=scroller.viewport(),box=scroller.kind==="element"?scroller.element.getBoundingClientRect():{top:0,left:0,right:innerWidth};
    const left=Math.max(0,box.left),right=Math.min(innerWidth,box.right),top=Math.max(0,box.top);
    if(!(view>0)||!(right>left))return null;
    for(const share of [.5,.25,.75]){
      const stack=document.elementsFromPoint(left+(right-left)*share,top+2);
      const first=stack.find(el=>el!==document.documentElement&&el!==document.body&&(scroller.kind!=="element"||el!==scroller.element&&within(scroller.element,el)));
      if(!first||pinned(first))continue;
      for(let el=first;el&&el!==document.body&&el!==document.documentElement&&(scroller.kind!=="element"||el!==scroller.element);el=el.parentElement){
        const id=el.id;
        if(!id||id.length>128||el.getRootNode()!==document||document.getElementById(id)!==el)continue;
        if(el.getBoundingClientRect().height>view||closest(el,sensitiveWrap)||hasDescendant(el,sensitiveSel))continue;
        const text=passageText(el);
        if(text)return {id,text};
      }
    }
    return null;
  }
  function rootScroller(){
    if(!document.documentElement||hasModal())return null;
    if(document.body&&overflows(document.body)){
      const el=document.body,room=el.scrollHeight-el.clientHeight;
      if(room>=2&&el.clientHeight>0)return {mode:"body",element:el,at:el.scrollTop,room};
    }
    const html=getComputedStyle(document.documentElement),body=document.body?getComputedStyle(document.body):html;
    const flow=html.overflowY!=="visible"?html.overflowY:body.overflowY;
    const root=document.scrollingElement||document.documentElement;
    if(!root||flow==="hidden"||flow==="clip")return null;
    const room=root.scrollHeight-root.clientHeight;
    if(room<2||root.clientHeight<=0)return null;
    const at=Math.max(0,Number.isFinite(root.scrollTop)?root.scrollTop:scrollY);
    return {mode:"window",element:root,at,room};
  }
  function makeScroller(kind,element){
    return {
      kind,
      element,
      isRoot:kind!=="element",
      readPos(){
        if(kind==="window"){
          const top=element.scrollTop;
          return Math.max(0,Number.isFinite(top)?top:scrollY);
        }
        return element.scrollTop;
      },
      readMax(){return Math.max(0,element.scrollHeight-element.clientHeight);},
      viewport(){return kind==="window"?innerHeight:element.clientHeight;},
      applyBy(delta){
        if(kind==="window")window.scrollBy({top:delta,behavior:"instant"});
        else element.scrollBy({top:delta,behavior:"instant"});
      },
      // O(1)/O(depth) per-frame validity check with no DOM scans.
      canStillScroll(){
        if(document.documentElement?.matches?.("[inert],[hidden]")||document.body?.matches?.("[inert],[hidden]"))return false;
        if(kind==="body"){
          return document.body===element&&element.isConnected&&overflows(element)&&
            element.clientHeight>0&&element.scrollHeight-element.clientHeight>=2;
        }
        if(kind==="window"){
          if(!document.documentElement||document.body&&overflows(document.body))return false;
          const html=getComputedStyle(document.documentElement),body=document.body?getComputedStyle(document.body):html;
          const flow=html.overflowY!=="visible"?html.overflowY:body.overflowY;
          if(flow==="hidden"||flow==="clip")return false;
          const cur=document.scrollingElement||document.documentElement;
          return cur===element&&element.clientHeight>0&&element.scrollHeight-element.clientHeight>=2;
        }
        return element.isConnected&&overflows(element)&&
          element.clientHeight>0&&element.scrollHeight-element.clientHeight>=2&&visible(element);
      },
    };
  }
  // Resolves the area the entry is in (the nearest one around it that scrolls, or the entry itself when it is one),
  // else the page. At the end of that area nothing else moves in its place, and a targeted entry never transfers
  // scroll to an unrelated scroll area. An area the page locked (overflow hidden, such as behind an open dialog) is
  // left alone.
  function resolveScroller(target,areas,allowSoleFallback){
    if(target?.root){
      const root=rootScroller();
      return root?makeScroller(root.mode,root.element):null;
    }
    const element=target?.element??null;
    if(target?.area){
      if(!element?.isConnected||!visible(element)||!overflows(element)||blockingModal(element))return null;
      return makeScroller("element",element);
    }
    for(let node=element,depth=0;node&&depth<100;node=up(node),depth++){
      if(overflows(node)){
        if(!visible(node)||blockingModal(node))return null;
        return makeScroller("element",node);
      }
      if(node.matches?.(dialogSel))return null;
    }
    const root=rootScroller();
    if(root)return makeScroller(root.mode,root.element);
    // The page itself does not scroll, as in an app that scrolls one inner pane: that pane is meant only when no
    // specific entry was targeted, no modal dialog is open, and it is the sole area on show.
    if(element||!allowSoleFallback)return null;
    if(hasModal()||Array.from(document.querySelectorAll(dialogSel)).some(visible))return null;
    const open=areas.filter(node=>node.isConnected&&visible(node)&&overflows(node)&&(()=>{const box=onScreen(node);return box&&within(node,hit((box.left+box.right)/2,(box.top+box.bottom)/2));})());
    return open.length===1?makeScroller("element",open[0]):null;
  }
  function runReadingScroll(scroller,direction,continuous){
    stopActiveScroll();
    const sign=direction==="up"?-1:1;
    const startPos=scroller.readPos();
    const initialMax=scroller.readMax();
    const remaining=sign>0?initialMax-startPos:startPos;
    if(remaining<1)return {edge:true};

    const reducedMotion=!continuous&&typeof matchMedia==="function"&&matchMedia("(prefers-reduced-motion: reduce)").matches;
    if(!continuous&&(reducedMotion||typeof requestAnimationFrame!=="function")){
      const dist=Math.max(40,scroller.viewport()*.8);
      scroller.applyBy(sign*dist);
      return Math.abs(scroller.readPos()-startPos)>=1?true:{edge:true};
    }
    if(typeof requestAnimationFrame!=="function")return {edge:true};
    if(document.hidden||document.visibilityState==="hidden")return {edge:true};

    const startUrl=location.href;
    const startDoc=document;
    const startDocEl=document.documentElement;
    const modalTarget=scroller.isRoot?null:scroller.element;

    return new Promise(resolve=>{
      let active=true,settled=false,rafId=0,observer=null,modalDirty=false,moved=false;
      let startTime=null,lastTime=null,expectedPos=startPos,carry=0,stalledSteps=0;
      const listeners=[];

      const stepDistance=Math.max(40,scroller.viewport()*.8);
      const stepEnd=Math.max(0,Math.min(initialMax,startPos+sign*stepDistance));
      const stepTotal=stepEnd-startPos;
      // One-shot smooth glide: ~0.8 viewport over 300-420ms.
      const duration=Math.round(Math.min(420,Math.max(300,300+(Math.abs(stepTotal)/800)*120)));
      // Continuous reading pace: slow ~30 CSS px/s.
      const speedPxPerSec=30;

      const settle=value=>{if(settled)return;settled=true;resolve(value);};
      function stop(reason="stopped"){
        if(!active)return;
        active=false;
        if(rafId){cancelAnimationFrame(rafId);rafId=0;}
        for(const [node,type,fn,opts] of listeners)node.removeEventListener(type,fn,opts);
        listeners.length=0;
        if(observer){observer.disconnect();observer=null;}
        if(globalThis.jarvisReadingScroll===session)delete globalThis.jarvisReadingScroll;
        finish(true);
        if(moved)settle(true);
        else if(reason==="changed")settle(null);
        else settle({edge:true});
      }

      let finish;
      const ended=new Promise(done=>{finish=done;});
      const session={kind:continuous?"continuous":"step",stop,ended,snapshotId,capture:()=>passageAt(scroller),began:()=>moved};
      globalThis.jarvisReadingScroll=session;

      const on=(node,type,fn,opts)=>{node.addEventListener(type,fn,opts);listeners.push([node,type,fn,opts]);};
      const cancelManual=()=>stop("manual");
      const cancelNav=()=>stop("changed");
      const onVisibility=()=>{if(document.hidden||document.visibilityState==="hidden")stop("hidden");};
      const onFocusIn=()=>{
        const activeEl=deepActive();
        const modal=activeEl&&closest(activeEl,modalSel);
        if(modal&&isBlockingModal(modal,modalTarget))stop("modal");
      };

      const manualOpts={capture:true,passive:true};
      for(const type of ["wheel","touchstart","touchmove","pointerdown","mousedown","keydown"])on(window,type,cancelManual,manualOpts);
      for(const type of ["pagehide","beforeunload","hashchange","popstate"])on(window,type,cancelNav,{capture:true});
      on(document,"visibilitychange",onVisibility,{capture:true});
      on(document,"focusin",onFocusIn,{capture:true});

      if(typeof MutationObserver==="function"&&startDocEl){
        observer=new MutationObserver(records=>{
          if(!active)return;
          for(const record of records){
            if(record.type==="childList"){
              for(const node of record.addedNodes){
                if(node.nodeType!==1)continue;
                if(isBlockingModal(node,modalTarget)){stop("modal");return;}
                if(node.querySelectorAll){
                  for(const m of node.querySelectorAll(modalSel))if(isBlockingModal(m,modalTarget)){stop("modal");return;}
                }
              }
            }else if(record.type==="attributes"){
              const target=record.target;
              if((record.attributeName==="inert"||record.attributeName==="hidden")&&(target===document.documentElement||target===document.body)&&target.matches?.("[inert],[hidden]")){
                stop("modal");return;
              }
              if(isBlockingModal(target,modalTarget)){stop("modal");return;}
              if(record.attributeName==="hidden"||record.attributeName==="style"||record.attributeName==="class")modalDirty=true;
            }
          }
        });
        observer.observe(startDocEl,{childList:true,subtree:true,attributes:true,attributeFilter:["open","aria-modal","role","hidden","inert","style","class"]});
      }

      function environmentOk(){
        if(location.href!==startUrl||document!==startDoc||document.documentElement!==startDocEl){stop("changed");return false;}
        if(document.hidden||document.visibilityState==="hidden"){stop("hidden");return false;}
        if(!scroller.isRoot&&!scroller.element.isConnected){stop("changed");return false;}
        if(!scroller.canStillScroll()){stop("locked");return false;}
        if(modalDirty){
          modalDirty=false;
          for(const m of document.querySelectorAll(modalSel))if(isBlockingModal(m,modalTarget)){stop("modal");return false;}
        }
        return true;
      }

      function frame(ts){
        rafId=0;
        if(!active||!environmentOk())return;
        const now=typeof ts==="number"&&Number.isFinite(ts)?ts:performance.now();
        const currentPos=scroller.readPos();
        if(lastTime!==null){
          // Native scrollbar drag or page scrollTo moves the scroller outside our step.
          const drift=currentPos-expectedPos;
          if(Math.abs(drift)>=4||sign*drift<=-2){stop("manual");return;}
        }
        if(startTime===null){
          startTime=now;lastTime=now;expectedPos=currentPos;
          rafId=requestAnimationFrame(frame);
          return;
        }
        const dt=Math.min(100,Math.max(0,now-lastTime));
        lastTime=now;

        if(!continuous){
          const t=duration>0?Math.min(1,Math.max(0,(now-startTime)/duration)):1;
          const ease=1-Math.pow(1-t,3);
          const maxNow=scroller.readMax();
          const clampedEnd=Math.max(0,Math.min(maxNow,stepEnd));
          const desired=startPos+(clampedEnd-startPos)*ease;
          const delta=desired-currentPos;
          if(Math.abs(delta)>=.5||t>=1){
            if(Math.abs(delta)>0)scroller.applyBy(delta);
            const after=scroller.readPos();
            expectedPos=after;
            if(Math.abs(after-startPos)>=1)moved=true;
          }
          if(t>=1){stop("done");return;}
          rafId=requestAnimationFrame(frame);
          return;
        }

        // Accumulate subpixel steps so 30px/s moves smoothly even when scrollTop quantizes to 1px integers.
        carry+=sign*speedPxPerSec*(dt/1000);
        const step=Math.trunc(carry);
        if(step!==0){
          carry-=step;
          const maxNow=scroller.readMax();
          if(sign>0?currentPos>=maxNow-.5:currentPos<=.5){stop("edge");return;}
          scroller.applyBy(step);
          const after=scroller.readPos();
          expectedPos=after;
          const progress=sign*(after-currentPos);
          if(progress>=.5){
            stalledSteps=0;
            if(!moved&&Math.abs(after-startPos)>=1){moved=true;settle(true);}
            const afterMax=scroller.readMax();
            if(sign>0?after>=afterMax-.5:after<=.5){stop("edge");return;}
          }else if(++stalledSteps>=3){stop("edge");return;}
        }
        rafId=requestAnimationFrame(frame);
      }

      rafId=requestAnimationFrame(frame);
    });
  }
  if (operation === "inspect") {
    const root=rootScroller();
    // Buckets by priority so long pages (>100 elements) always expose on-screen shared controls (especially late
    // consent dialogs / fixed overlays and controls visible after scroll) within the 100-element budget:
    // 0: on-screen control in dialog, 1: on-screen control in fixed layer, 2: other on-screen control,
    // 3: on-screen scroll area, 4: on-screen text/link in dialog or fixed layer, 5: other on-screen text/link,
    // 6: off-screen scroll area or control, 7: off-screen text/link.
    const buckets=Array.from({length:8},()=>[]);
    const allAreas=[];
    const taken=new Map();
    const reading="h1,h2,h3,h4,p,li,a[href]",basic="button,input,textarea,select,[role=button]";
    const wanted=reading+","+basic+(options.shared?","+actionable+",[onclick],[tabindex]":"");
    let seen=0,order=0;
    const push=(tier,entry,target,area=false)=>{
      if(buckets[tier].length<100)buckets[tier].push({order:order++,entry,target,area});
    };
    const look=element=>{
      if(++seen>40000)return false;
      // An area that scrolls is listed, so it can be scrolled by its own entry; what it holds is listed as well.
      if(element!==document.body&&element.clientHeight>=40&&element.clientWidth>=80&&overflows(element)&&visible(element)){
        if(allAreas.length<32&&!["FORM","INPUT","TEXTAREA","SELECT"].includes(element.tagName)&&!element.isContentEditable&&!closest(element,sensitiveWrap)&&!formBlocked(element)){
          allAreas.push(element);
        }
        const name=areaName(element);
        if(name){
          const room=element.scrollHeight-element.clientHeight,at=element.scrollTop;
          const on=!!onScreen(element);
          push(on?3:6,{role:"scroll area",name,value:at<1?"more below":at>=room-1?"more above":"more above and below"},{element,area:true},true);
        }
      }
      if(!element.matches(wanted))return;
      const shownVisible=visible(element);
      const label=shownVisible?null:options.shared?stand(element):undefined;
      if(label===undefined)return;
      // A control inside a listed control is the same click, unless it is a control of its own with its own name.
      let holder;
      for(let node=up(element),depth=0;node&&depth<12&&!holder;node=up(node),depth++)if(taken.has(node))holder=node;
      const field=control(element);
      if(holder&&!(field&&strong(element)&&field.name!==taken.get(holder)))return;
      if(field){
        taken.set(element,field.name);
        const shown=label??element;
        const on=!!onScreen(shown);
        const tier=!on?6:closest(shown,dialogSel)?0:inFixed(shown)?1:2;
        push(tier,{role:field.role,name:field.name,value:element.checked||element.getAttribute("aria-checked")==="true"?"checked":""},{element,field});
        return;
      }
      if(label||element.matches(basic)||!element.matches(reading)||closest(element,sensitiveWrap))return;
      const rect=element.getBoundingClientRect();
      const maybeOn=rect.right>=1&&rect.bottom>=1&&rect.left<=innerWidth-1&&rect.top<=innerHeight-1;
      if(!maybeOn&&buckets[7].length>=100)return;
      if(hasDescendant(element,sensitiveText))return;
      const isLink = element instanceof HTMLAnchorElement;
      const name = (element.innerText || (isLink ? element.getAttribute("aria-label") : "") || "").trim().replace(/\s+/g," ").slice(0,320);
      if (!name) return;
      const on=maybeOn&&!!onScreen(element);
      const tier=!on?7:closest(element,dialogSel)||inFixed(element)?4:5;
      push(tier,{role:isLink?"link":/^H\d$/.test(element.tagName)?"heading":"text",name,value:""},isLink?{element,href:element.href}:{element});
    };
    // Every element in the order it is drawn, open shadow roots included; hidden subtrees and scripts are skipped.
    const walk=scope=>{
      const walker=document.createTreeWalker(scope,NodeFilter.SHOW_ELEMENT,filter);
      for(let node=walker.nextNode();node;node=walker.nextNode()){
        if(look(node)===false)return false;
        if(node.shadowRoot&&walk(node.shadowRoot)===false)return false;
      }
    };
    walk(document);
    const picked=root?[{
      order:-1,
      entry:{role:"scroll area",name:"Page",value:root.at<1?"more below":root.at>=root.room-1?"more above":"more above and below"},
      target:{root:true},
    }]:[];
    let areaCount=0;
    for(let tier=0;tier<buckets.length&&picked.length<100;tier++){
      for(const item of buckets[tier]){
        if(picked.length>=100)break;
        if(item.area){if(areaCount>=8)continue;areaCount++;}
        picked.push(item);
      }
    }
    picked.sort((a,b)=>a.order-b.order);
    const elements=picked.map((item,i)=>({index:i,...item.entry}));
    const targets=picked.map(item=>item.target);
    globalThis.jarvisReadingSnapshot = { snapshotId, url: location.href, grant: options.grant||"", targets, areas: allAreas };
    return { snapshotId, title: document.title.slice(0,200), url: location.href, elements };
  }
  // Keys and text go to whatever has the focus, so the focus itself is checked before each of them: never a password, a
  // code or a card. Enter and Space also press things, so what they would press is judged as a click on it would be.
  function focusCheck() {
    if(!options.shared||Date.now()>=options.expires||(options.url&&location.href!==options.url))return null;
    const el=deepActive();
    // Inside a frame (a payment field often is one) the focus cannot be seen, so nothing is sent there.
    if(!el||el.tagName==="IFRAME"||el.tagName==="FRAME")return {blocked:true};
    const words=[el.type,el.autocomplete,el.name,el.id,el.title,el.getAttribute("aria-label"),labelledBy(el),el.getAttribute("placeholder"),el.labels&&Array.from(el.labels).map(label=>label.textContent).join(" ")].join(" ");
    if(el.type==="password"||secret.test(words)||payment.test(words)||formBlocked(el))return {blocked:true};
    const tag=el.tagName,line=tag==="INPUT"&&["text","search","number","email","url","tel"].includes(el.type),lines=tag==="TEXTAREA"||el.isContentEditable;
    if(options.editable&&(!(line||lines)||disabled(el)||readOnly(el)))return null;
    const key=options.key;
    if(!options.editable&&disabled(el)&&key!=="Tab"&&key!=="Escape")return null;
    if((key!=="Enter"&&key!==" ")||options.confirmed)return {ready:true};
    const lasting=text=>new RegExp(options.irreversible,"iu").test(text);
    const around=node=>(closest(node,'form,dialog,[role=dialog],[role=alertdialog],[aria-modal=true]')?.innerText||"").slice(0,4000);
    const nameOf=node=>(node.getAttribute("aria-label")||node.innerText||node.value||node.title||"").trim().slice(0,160);
    if(lines){
      // In a chat or a comment box Enter sends; only Shift+Enter is sure to be a new line.
      return key==="Enter"&&!options.shift?{confirm:true}:{ready:true};
    }
    if(line){
      if(key===" ")return {ready:true};
      // Enter in a field submits its form through the form's own button. Outside a search it is taken as a send.
      const form=el.form;
      const search=el.type==="search"||el.getAttribute("role")==="searchbox"||!!closest(el,"[role=search],search")||
        /search|s\u00f8g|find/i.test([el.name,el.id,el.placeholder,el.getAttribute("aria-label"),form?.getAttribute("action")].join(" "));
      if(!form)return search?{ready:true}:{confirm:true};
      const button=Array.from(form.elements).find(field=>!disabled(field)&&(field.tagName==="BUTTON"&&field.type==="submit"||field.tagName==="INPUT"&&["submit","image"].includes(field.type)));
      const label=button?nameOf(button):"";
      return lasting(label+" "+around(el))||!search&&!label?{confirm:true}:{ready:true};
    }
    if(tag==="SELECT")return {ready:true};
    if(el===document.body||el===document.documentElement){
      // Nothing has the focus: Enter may still answer an open dialog.
      const open=Array.from(document.querySelectorAll(dialogSel)).filter(visible).slice(0,4);
      return open.some(dialog=>lasting((dialog.innerText||"").slice(0,4000)))?{confirm:true}:{ready:true};
    }
    // Anything else that has the focus (a button, a link, a checkbox, a page's own control) is pressed, as a click would.
    if(lasting(nameOf(el)+" "+around(el)))return {confirm:true};
    if(visible(el)){
      const rect=el.getBoundingClientRect(),x=rect.left+rect.width/2,y=rect.top+rect.height/2;
      const top=x>=0&&y>=0&&x<innerWidth&&y<innerHeight?hit(x,y):null;
      if(top&&!(within(el,top)||within(top,el)))return {covered:true};
    }
    return {ready:true};
  }
  if(operation==="stop"){
    if(!options.shared)return null;
    // Only a motion that is still going has a place it stopped at. A stop with nothing moving changes nothing and says so.
    // `started` is the receipt the cancelled motion began with and `began` whether that start had moved the page yet.
    const moving=globalThis.jarvisReadingScroll,held=moving?.kind==="continuous"&&typeof moving.capture==="function";
    let found=null;
    if(held)try{found=moving.capture();}catch{found=null;}
    const began=held&&moving.began?.()===true,started=held&&typeof moving.snapshotId==="string"?moving.snapshotId:"";
    stopActiveScroll();
    return held?{moved:true,started,began,url:location.href,load:String(performance.timeOrigin),anchor:found?{id:found.id}:null,text:found?found.text:""}:{moved:false};
  }
  // The text under one anchor now, for a check that the stopped passage is still the one Dan stopped on.
  if(operation==="verify"){
    if(!options.shared)return null;
    const el=typeof options.anchor==="string"&&options.anchor?document.getElementById(options.anchor):null;
    return {url:location.href,load:String(performance.timeOrigin),text:el?passageText(el):null};
  }
  // The keys of one command after the first: the receipt was taken by the first, the focus is checked again for each.
  if(operation==="refocus"){stopActiveScroll();return focusCheck();}
  const state = globalThis.jarvisReadingSnapshot;
  if (!state || state.snapshotId !== snapshotId || state.url !== location.href) return null;
  // A receipt can be consumed only once. The next step starts with a fresh observation.
  delete globalThis.jarvisReadingSnapshot;
  if(operation==="focused"){
    if(!options.shared||state.grant!==(options.grant||""))return null;
    stopActiveScroll();
    return focusCheck();
  }
  const target=state.targets[index];
  if(target?.field&&["link","type","select"].includes(operation)){
    if(!options.shared||state.grant!==(options.grant||""))return null;
    stopActiveScroll();
    const el=target.element,field=control(el);
    if(!field||!(visible(el)||operation==="link"&&stand(el))||field.signature!==target.field.signature||Date.now()>=options.expires)return null;
    if(operation==="link"&&field.role!=="combobox"){
      // A control that cannot be taken back waits for the owner's yes; the same receipt then serves the confirmed click.
      const around=(closest(el,'form,dialog,[role=dialog],[role=alertdialog],[aria-modal=true]')?.innerText||"").slice(0,4000);
      // A click on a text field only puts the cursor there, so it is not held back by the words of its form.
      if(!options.confirmed&&field.role!=="textbox"&&new RegExp(options.irreversible,"iu").test(field.name+" "+around)){globalThis.jarvisReadingSnapshot=state;return {confirm:true};}
      (visible(el)?el:stand(el)).scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
      const others=new Set(state.targets.filter(item=>item?.field&&item.element!==el).map(item=>item.element));
      return spot(el,others)??{covered:true};
    }
    if(operation==="type"&&field.role==="textbox"){
      el.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
      el.focus();
      if(deepActive()!==el)return null;
      // What is typed replaces what the field holds.
      if(el.isContentEditable)getSelection().selectAllChildren(el);else if(el.select)el.select();else return null;
      return {ready:true};
    }
    if(operation==="select"&&field.role==="combobox"){
      const choices=[...el.options].filter(o=>!o.disabled&&!o.matches(":disabled")&&(o.value===options.value||o.label===options.value));
      if(choices.length!==1)return null;
      el.selectedIndex=choices[0].index;
      el.dispatchEvent(new Event("input",{bubbles:true}));
      el.dispatchEvent(new Event("change",{bubbles:true}));
      return true;
    }
    return null;
  }
  if (operation === "link") {
    stopActiveScroll();
    if(target&&!target.field&&!target.href)return {unavailable:true};
    return target && visible(target.element) && target.element.href === target.href ? target.href : null;
  }
  if (operation === "continuous") {
    if(!options.shared||state.grant!==(options.grant||""))return null;
    if(!["up","down"].includes(options.direction))return {edge:true};
    if(index<0||!target||!target.root&&(!target.element?.isConnected||!(visible(target.element)||stand(target.element))))return null;
    stopActiveScroll();
    const scroller=resolveScroller(target,[],false);
    return scroller?runReadingScroll(scroller,options.direction,true):{edge:true};
  }
  if (operation === "up" || operation === "down") {
    // An entry that is missing, gone from the page or hidden is a changed page; without an entry the page itself is scrolled.
    if(index>=0&&(!target||!target.root&&(!target.element?.isConnected||!(visible(target.element)||stand(target.element)))))return null;
    stopActiveScroll();
    const areas=state.areas??state.targets.filter(item=>item?.area).map(item=>item.element);
    const scroller=resolveScroller(index>=0?target:null,areas,true);
    return scroller?runReadingScroll(scroller,operation,false):{edge:true};
  }
  if (operation === "wait") {
    stopActiveScroll();
    return true;
  }
  return false;
}

/** Evaluable isolated-world snippet that immediately cancels any active reading scroll and leaves no animation frames,
 *  observers, timers or listeners behind. */
export const stopReadingScript = "(()=>{const s=globalThis.jarvisReadingScroll;if(!s||typeof s.stop!=='function')return false;s.stop('external');return true;})()";

const unavailable = "This action is unavailable in the Jarvis reading pane.", changed = "The shared control changed.";
const idle = "Nothing was moving.";
const needsYes = "This step waits for the owner's yes.", refused = "Jarvis does not type there.", covers = "Something covers this control.";

/** What a stop found, with the page's own ids only: the address, the load of the page (it changes on every reload or
 *  navigation) and the id of the element at the top edge when it has one. The text is kept as a digest, never as text.
 *  The load is how this page was loaded, not a revision of a document: no web page says one. */
const digestOf = text => createHash("sha256").update(text).digest("hex").slice(0, 32);
const stoppedFrom = found => {
  const url = externalWebUrl(found.url), load = typeof found.load === "string" ? found.load.slice(0, 64) : "";
  const id = typeof found.anchor?.id === "string" && found.anchor.id.length <= 128 ? found.anchor.id : "";
  const text = typeof found.text === "string" ? found.text.slice(0, 4000) : "";
  // `started` is the snapshot the cancelled motion began with, `began` whether it had moved the page: the caller names a stopped motion only from these.
  return { url: url ?? "", load, started: typeof found.started === "string" ? found.started : "", began: found.began === true,
    passage: id && text && url && load ? { anchor: { id }, digest: digestOf(text) } : null };
};
const sameAddress = (a, b) => { try { return new URL(a).href === new URL(b).href; } catch { return false; } };

/** One read of the passage an earlier stop recorded, and what it found: `state` is "current", "changed" (another
 *  address, another load of the page, the anchor gone or its text different), "no-passage" (the stop kept no anchor,
 *  the page is the same) or "unavailable" (closed, not shared or not answering). Only in "current" is `text` there, and
 *  it is the very text this read compared with the digest, so what is returned is what was verified. The address is
 *  checked before the read and again after it, because the page can move on while the read is on its way. */
export async function readStoppedPassage(page, record) {
  const url = externalWebUrl(page.url());
  if (page.closed() || !url) return { state: "unavailable" };
  if (!sameAddress(url, record.url)) return { state: "changed" };
  let seen;
  try {
    seen = await page.evaluate("(" + readPage.toString() + ")(..." + JSON.stringify(["verify", "", -1, { shared: true, anchor: record.passage?.anchor.id ?? "" }]) + ")");
  } catch { return { state: "unavailable" }; }
  if (page.closed()) return { state: "unavailable" };
  const now = externalWebUrl(page.url());
  if (!now || !sameAddress(now, record.url)) return { state: "changed" };
  if (!seen || typeof seen !== "object") return { state: "changed" };
  if (!sameAddress(String(seen.url), record.url) || String(seen.load) !== record.load) return { state: "changed" };
  if (!record.passage) return { state: "no-passage" };
  if (typeof seen.text !== "string") return { state: "changed" };
  const text = seen.text.slice(0, 4000);
  return digestOf(text) === record.passage.digest ? { state: "current", text } : { state: "changed" };
}

/** Whether the passage of an earlier stop is still on the page (see `readStoppedPassage`), without its text. */
export async function verifyStoppedPassage(page, record) {
  return (await readStoppedPassage(page, record)).state;
}

/** `page` is one tab in the browser helper: `url()` is its address now, `closed()` says whether it is gone,
 *  `evaluate(code)` runs code in the tab's isolated world, `load(url)` resolves once the page has loaded and
 *  `input(events)` sends real clicks, text and keys to the page.
 *  Any tab is read, scrolled (the area under the chosen entry, else the page) and its links followed. Only in a tab the owner shared (`command.grant`) does Jarvis act:
 *  click a control, type into a field, choose in a list, press keys, type at the focus, and start/stop continuous reading scroll. */
export async function inspectOrFollow(tabId, page, command, signal, observe, cancelledStart = false) {
  const url = externalWebUrl(page.url());
  if (signal.aborted || !url || page.closed() || Date.now() >= command.expiresAt) throw Error("The requested page is unavailable.");
  const input = command.input, shared = !!command.grant;
  const grantTag = shared ? createHash("sha256").update(String(command.grant)).digest("hex").slice(0, 16) : "";
  const invoke = (operation, id, index = -1, extra = {}) => page.evaluate(
    "(" + readPage.toString() + ")(..." + JSON.stringify([operation,id,index,{shared,grant:grantTag,url,expires:command.expiresAt,value:input?.text??input?.value,
      irreversible:irreversiblePattern,confirmed:input?.confirmed===true,...extra}]) + ")");
  if (command.kind === "inspect") {
    const result = await invoke("inspect", randomUUID());
    if (!result || !externalWebUrl(result.url)) throw Error("The page changed while reading.");
    return shared ? { ...result, tabId, supportsContinuousScroll: true } : { ...result, tabId };
  }
  if (command.kind !== "act" || !input || input.tabId !== tabId ||
      typeof input.snapshotId !== "string" || !/^[a-f0-9-]{36}$/i.test(input.snapshotId)) throw Error("Invalid page action.");
  if (input.action === "scroll" && input.mode === "stop") {
    if (!shared) throw Error(unavailable);
    if (input.direction !== undefined || input.elementIndex !== undefined) throw Error("Invalid page action.");
    const stopped = await invoke("stop", input.snapshotId);
    if (!stopped) throw Error(unavailable);
    // Only a motion this very stop cancelled counts as stopped, and so does a start the caller says it cancelled before the
    // page ever ran it. With neither there is nothing to credit, and the refusal uses no reason that clears what the broker
    // keeps for a motion that is still going.
    if (stopped.moved !== true && cancelledStart !== true) throw Error(idle);
    // `observe` hears what the page showed at the top edge of the motion that was ended. The receipt stays as it was.
    if (typeof observe === "function" && stopped.moved === true) observe(stoppedFrom(stopped));
    return { acted: true, action: input.action, scrollState: "stopped" };
  }
  // Real input is sent only while the tab is shared, the command stands and the page is the one that was checked.
  const send = events => {
    if (!shared || signal.aborted || page.closed() || page.url() !== url || Date.now() >= command.expiresAt) throw Error(changed);
    return page.input(events);
  };
  const runScroll = async (op, id, idx, extra) => {
    const onAbort = () => { if (!page.closed()) void page.evaluate(stopReadingScript).catch(() => {}); };
    signal.addEventListener("abort", onAbort, { once: true });
    try { return await invoke(op, id, idx, extra); }
    finally { signal.removeEventListener("abort", onAbort); }
  };
  const element = Number.isInteger(input.elementIndex) && input.elementIndex >= 0 && input.elementIndex < 100;
  if (input.action === "click" && element) {
    const result=await invoke("link",input.snapshotId,input.elementIndex);
    if(result&&typeof result==="object"){
      if(result.unavailable)throw Error(unavailable);
      if(result.confirm)throw Error(needsYes);
      if(result.covered)throw Error(covers);
      if(!shared||!Number.isFinite(result.x)||!Number.isFinite(result.y))throw Error(changed);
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
  } else if (input.action === "scroll" && input.mode !== undefined) {
    if (input.mode !== "continuous") throw Error("Invalid page action.");
    if (!shared) throw Error(unavailable);
    if (!["up","down"].includes(input.direction) || !element) throw Error("Invalid page action.");
    const moved = await runScroll("continuous", input.snapshotId, input.elementIndex, { direction: input.direction });
    if (signal.aborted || page.closed() || page.url() !== url || Date.now() >= command.expiresAt) {
      if (!page.closed()) void page.evaluate(stopReadingScript).catch(() => {});
      throw Error(unavailable);
    }
    if (!moved) throw Error("The page changed.");
    if (moved !== true) throw Error(unavailable);
    return { acted: true, action: input.action, scrollState: "running" };
  } else if (input.action === "scroll" && ["up","down"].includes(input.direction) && (input.elementIndex === undefined || element)) {
    // The area under the chosen entry moves, else the page; when nothing can move further that way, nothing was done.
    const moved = await runScroll(input.direction, input.snapshotId, element ? input.elementIndex : -1);
    if (!moved) throw Error("The page changed.");
    if (moved !== true) throw Error(unavailable);
  } else if (input.action === "wait" && Number.isFinite(input.waitMs) && input.waitMs >= 0 && input.waitMs <= 2000) {
    if (!await invoke("wait", input.snapshotId)) throw Error("The page changed.");
    await new Promise(resolve => setTimeout(resolve, input.waitMs));
  } else throw Error(unavailable);
  return { acted:true, action:input.action };
}
