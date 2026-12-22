import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,readdir,readFile,writeFile,copyFile,utimes} from "node:fs/promises";
import {createHash} from "node:crypto";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {mailboxStore} from "../electron/mailbox-blobs.mjs";

// Windows seals the data key; the fake here only has to be reversible and refuse bytes it did not seal.
const crypto={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from("sealed:"+s),decryptString:b=>{const t=b.toString();if(!t.startsWith("sealed:"))throw Error("not sealed");return t.slice(7);}};
const bytes=text=>new TextEncoder().encode(text);
const text=data=>data&&new TextDecoder().decode(data);

async function rig(limits){
  const dir=await mkdtemp(join(tmpdir(),"mailbox-test-"));
  const state={session:{ownerKey:"owner-1",token:"t1"}};
  const open=()=>mailboxStore(dir,crypto,()=>state.session,limits);
  return {dir,state,open,done:()=>rm(dir,{recursive:true,force:true})};
}

test("mailbox: the same owner reads its mail after a restart, and the files hold no plain text",async()=>{
  const r=await rig();
  try{
    const first=r.open();
    const {lease}=await first.begin();
    await first.write(lease,"acct-a","t.00",bytes("Subject: the quarterly numbers"));
    const files=await readdir(join(r.dir,"mailbox"),{recursive:true});
    assert.ok(files.length>2);
    for(const f of files)if(f.endsWith(".bin"))assert.ok(!(await readFile(join(r.dir,"mailbox",f))).includes("quarterly"));
    // A new process, a new session token (a sign-in) and the same owner key.
    r.state.session={ownerKey:"owner-1",token:"t2"};
    const second=r.open();
    const again=await second.begin();
    assert.equal(text(await second.read(again.lease,"acct-a","t.00")),"Subject: the quarterly numbers");
    assert.deepEqual(await second.list(again.lease,"acct-a","t."),[{name:"t.00",size:(await second.list(again.lease,"acct-a","t."))[0].size}]);
  }finally{await r.done();}
});

test("mailbox: accounts are separate, a late lease is refused, and another owner finds nothing and removes the old owner's files",async()=>{
  const r=await rig();
  try{
    const store=r.open();
    const a=await store.begin();
    await store.write(a.lease,"acct-a","t.00",bytes("A"));
    await store.write(a.lease,"acct-b","t.00",bytes("B"));
    assert.equal(text(await store.read(a.lease,"acct-a","t.00")),"A");
    assert.equal(text(await store.read(a.lease,"acct-b","t.00")),"B");
    await store.purge(a.lease,"acct-a");
    assert.equal(await store.read(a.lease,"acct-a","t.00"),null);
    assert.equal(text(await store.read(a.lease,"acct-b","t.00")),"B");
    // A different owner signs in; the first owner's request that was still out is refused.
    r.state.session={ownerKey:"owner-2",token:"t9"};
    await assert.rejects(store.write(a.lease,"acct-b","t.00",bytes("late")),/not available/);
    await assert.rejects(store.read(a.lease,"acct-b","t.00"),/not available/);
    const b=await store.begin();
    assert.notEqual(b.owner,a.owner);
    assert.equal(await store.read(b.lease,"acct-b","t.00"),null);
    assert.deepEqual(await readdir(join(r.dir,"mailbox")),[b.owner]);
    // A 401 ends the session; sign-out clears everything.
    r.state.session=null;
    await assert.rejects(store.read(b.lease,"acct-b","t.00"),/not available/);
    r.state.session={ownerKey:"owner-2",token:"t10"};
    const c=await store.begin();
    await store.write(c.lease,"acct-b","t.01",bytes("x"));
    await store.clear();
    await assert.rejects(store.read(c.lease,"acct-b","t.01"),/not available/);
    assert.deepEqual(await readdir(r.dir),[]);
  }finally{await r.done();}
});

test("mailbox: a copied, cut or changed file is a miss, never another account's mail",async()=>{
  const r=await rig();
  try{
    const store=r.open();
    const {lease,owner}=await store.begin();
    const folder=account=>join(r.dir,"mailbox",owner,createHash("sha256").update("mailbox-account\n"+account).digest("hex").slice(0,32));
    await store.write(lease,"acct-a","t.00",bytes("secret"));
    await store.write(lease,"acct-b","t.01",bytes("other"));
    await copyFile(join(folder("acct-a"),"f-t.00.bin"),join(folder("acct-b"),"f-t.00.bin"));
    assert.equal(await store.read(lease,"acct-b","t.00"),null);
    assert.equal(text(await store.read(lease,"acct-a","t.00")),"secret");
    const path=join(folder("acct-a"),"f-t.00.bin");
    await writeFile(path,(await readFile(path)).subarray(0,20));
    assert.equal(await store.read(lease,"acct-a","t.00"),null);
    assert.deepEqual(await store.list(lease,"acct-a"),[]);
    await assert.rejects(store.write(lease,"acct-a","../x",bytes("x")),/Unknown/);
    await assert.rejects(store.write(lease,"acct-a","Con",bytes("x")),/Unknown/);
  }finally{await r.done();}
});

test("mailbox: kept attachments stay within the budget and the least recently used goes first",async()=>{
  const r=await rig({item:1024,attachments:300,name:120});
  try{
    const store=r.open();
    const {lease,owner}=await store.begin();
    const folder=join(r.dir,"mailbox",owner,createHash("sha256").update("mailbox-account\nacct-a").digest("hex").slice(0,32));
    const big=n=>new Uint8Array(100).fill(n);
    await store.write(lease,"acct-a","a.one",big(1));
    await store.write(lease,"acct-a","a.two",big(2));
    // Opening "one" last makes "two" the oldest.
    await utimes(join(folder,"f-a.one.bin"),new Date(2026,0,1),new Date(2026,0,1));
    await utimes(join(folder,"f-a.two.bin"),new Date(2026,0,2),new Date(2026,0,2));
    assert.ok(await store.read(lease,"acct-a","a.one"));
    await store.write(lease,"acct-a","a.three",big(3));
    assert.deepEqual((await store.list(lease,"acct-a","a.")).map(f=>f.name).sort(),["a.one","a.three"]);
    await assert.rejects(store.write(lease,"acct-a","a.huge",new Uint8Array(2000)),/too large/);
  }finally{await r.done();}
});

