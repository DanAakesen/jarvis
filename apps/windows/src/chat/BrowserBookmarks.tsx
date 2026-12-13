import { Loading } from "../design/Loading";
import { useEffect, useState } from "react";
import { Bookmarks, CaretRight, FolderSimple, Globe } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";

export type Bookmark = {title:string; url:string} | {title:string; children:Bookmark[]};
export type BookmarkSnapshot = {bar:Bookmark[]; all:Bookmark[]};

function BookmarkList({items,onOpen,root=false}:{items:Bookmark[];onOpen:(url:string)=>void;root?:boolean}) {
  return <ul>{items.map((item,index)=><li key={index}>
    {"url" in item
      ? <Button variant="quiet" title={item.title} onClick={()=>onOpen(item.url)}><Globe size={14}/><span>{item.title}</span></Button>
      : <details open={root&&index===0}><summary><CaretRight size={12}/><FolderSimple size={15}/><span>{item.title}</span></summary>
        <BookmarkList items={item.children} onOpen={onOpen}/></details>}
  </li>)}</ul>;
}

export function BrowserBookmarks({read,onOpen}:{read:()=>Promise<BookmarkSnapshot>;onOpen:(url:string)=>void}) {
  const [snapshot,setSnapshot]=useState<BookmarkSnapshot | null>(null);
  const [failed,setFailed]=useState(false);
  const [selected,setSelected]=useState<"all" | number | null>(null);
  useEffect(()=>{
    let active=true, request=0;
    function refresh(){
      const latest=++request;
      read().then(value=>{
        if(active&&request===latest){setSnapshot(value);setFailed(false);}
      },()=>{
        if(active&&request===latest)setFailed(true);
      });
    }
    refresh();
    window.addEventListener("focus",refresh);
    return ()=>{active=false;window.removeEventListener("focus",refresh);};
  },[read]);
  function open(url:string){setSelected(null);onOpen(url);}
  const folder=typeof selected==="number"?snapshot?.bar[selected]:undefined;
  const items=selected==="all"?snapshot?.all:folder&&"children" in folder?folder.children:undefined;
  return <>
    <div className="browser-bookmark-bar" aria-label="Dan bookmarks bar">
      <div className="browser-bookmark-shortcuts">
        {snapshot?.bar.map((item,index)=>"url" in item
          ? <Button key={index} variant="quiet" title={item.title} onClick={()=>open(item.url)}><Globe size={14}/><span>{item.title}</span></Button>
          : <Button key={index} variant="quiet" title={item.title} aria-expanded={selected===index}
            onClick={()=>setSelected(current=>current===index?null:index)}><FolderSimple size={15}/><span>{item.title}</span></Button>)}
      </div>
      <IconButton label="All bookmarks" aria-expanded={selected==="all"} onClick={()=>setSelected(current=>current==="all"?null:"all")}><Bookmarks size={16}/></IconButton>
    </div>
    {selected!==null&&<section className="browser-bookmarks" aria-label="Dan bookmarks">
      {items?.length ? <BookmarkList key={selected} items={items} onOpen={open} root={selected==="all"}/>
        : failed ? <p role="status">Couldn’t read bookmarks from the Chrome profile named Dan.</p>
        : snapshot ? <p>No bookmarks yet.</p> : <Loading shape="text" rows={4} />}
    </section>}
  </>;
}
