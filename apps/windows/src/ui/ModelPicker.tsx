import {useId,useLayoutEffect,useRef,useState} from "react";
import {CaretDown} from "@phosphor-icons/react";

export function ModelPicker({value,options,change}:{value:string;options:string[];change:(name:string)=>void}){
  const id=useId(), input=useRef<HTMLInputElement>(null), menu=useRef<HTMLSpanElement>(null);
  const [open,setOpen]=useState(false),[active,setActive]=useState(-1);
  const [filter,setFilter]=useState("");
  const names=options.filter(name=>name.toLowerCase().includes(filter.trim().toLowerCase()));
  const visible=open&&names.length>0;
  function show(){setFilter("");setActive(options.indexOf(value));setOpen(true);}
  function choose(name:string){change(name);setOpen(false);setActive(-1);}
  useLayoutEffect(()=>{
    const list=menu.current,field=input.current?.parentElement;
    if(!list||!field||!visible)return;
    const place=()=>{
      const r=field.getBoundingClientRect(),above=innerHeight-r.bottom<240&&r.top>innerHeight-r.bottom;
      Object.assign(list.style,{left:Math.max(8,r.right-list.offsetWidth)+"px",
        top:above?"auto":r.bottom+4+"px",bottom:above?innerHeight-r.top+4+"px":"auto",
        maxHeight:Math.max(0,Math.min(320,(above?r.top:innerHeight-r.bottom)-16))+"px"});
    };
    list.showPopover();place();
    const scroll=(e:Event)=>{if(e.target!==list)setOpen(false);};
    window.addEventListener("resize",place);
    document.addEventListener("scroll",scroll,true);
    return ()=>{list.hidePopover();window.removeEventListener("resize",place);document.removeEventListener("scroll",scroll,true);};
  },[visible]);
  useLayoutEffect(()=>{
    if(visible&&menu.current){
      if(active<0)menu.current.scrollTop=0;
      else menu.current.children[active]?.scrollIntoView({block:"nearest"});
    }
  },[active,visible]);
  return <span className="jv-field is-text jv-mono">
    <input ref={input} aria-label="Model name" role="combobox" aria-controls={id} aria-expanded={visible}
      aria-autocomplete="list" aria-activedescendant={visible&&names[active]?id+"-"+active:undefined}
      autoFocus autoComplete="off" spellCheck={false} value={value} required maxLength={128}
      onClick={show} onBlur={()=>setOpen(false)}
      onChange={e=>{change(e.target.value);setFilter(e.target.value);setActive(-1);setOpen(true);}}
      onKeyDown={e=>{
        if(e.nativeEvent.isComposing)return;
        if(e.key==="ArrowDown"||e.key==="ArrowUp"){
          e.preventDefault();
          if(!visible){show();setActive(e.key==="ArrowDown"?0:options.length-1);}
          else setActive(Math.min(names.length-1,Math.max(0,active+(e.key==="ArrowDown"?1:-1))));
        }else if(visible&&e.key==="Enter"&&names[active]){e.preventDefault();choose(names[active]);}
        else if(open&&e.key==="Escape"){e.preventDefault();e.stopPropagation();setOpen(false);}
      }}/>
    {!!options.length&&<button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Show models"
      onMouseDown={e=>e.preventDefault()} onClick={()=>{input.current?.focus();if(visible)setOpen(false);else show();}}><CaretDown/></button>}
    <span ref={menu} id={id} popover="manual" role="listbox" aria-label="Foundry models" className="jv-menu jv-model-options"
      onMouseDown={e=>e.preventDefault()}>
      {names.map((name,i)=><span role="option" key={name} id={id+"-"+i} aria-selected={value===name}
        className={"jv-menu-row"+(active===i?" is-active":"")} onClick={()=>choose(name)}>{name}</span>)}
    </span>
  </span>;
}
