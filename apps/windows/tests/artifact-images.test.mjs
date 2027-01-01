import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import {execFileSync,spawnSync} from "node:child_process";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createImageBroker,ImageRefused,publicAddress,safeImageUrl,sniffImage} from "../electron/artifact-images.mjs";
import {createMailPictures,mailPictureLimits,mailPictureOrigin} from "../electron/mail-pictures.mjs";
import {allowsRequest} from "../electron/artifact-guard.mjs";

// A real TLS server on this PC stands in for the public internet. Its certificate is made for the test and thrown away; the broker's resolver, address
// test, pinned connection, name check, redirect, type and size rules are the shipped code (`route` only swaps the address for the local one).
const PNG=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==","base64");
const folder=mkdtempSync(join(tmpdir(),"jarvis-images-"));
const openssl=[process.env.OPENSSL,"openssl","C:\\Program Files\\Git\\usr\\bin\\openssl.exe"].filter(Boolean).find(p=>spawnSync(p,["version"]).status===0);
if(!openssl)throw new Error("openssl is needed to make the throwaway test certificate");
execFileSync(openssl,["req","-x509","-newkey","rsa:2048","-nodes","-keyout",join(folder,"k.pem"),"-out",join(folder,"c.pem"),"-days","1","-subj","/CN=images.test",
  "-addext","subjectAltName=DNS:images.test,DNS:cdn.test,DNS:v6.test,DNS:late.test"],{stdio:"ignore"});
const cert=readFileSync(join(folder,"c.pem"));
const seen=[];let running=0,peak=0;
const server=https.createServer({key:readFileSync(join(folder,"k.pem")),cert},(req,res)=>{
  seen.push({url:req.url,headers:req.headers});
  const send=(status,type,body,extra={})=>{res.writeHead(status,{"Content-Type":type,...extra});res.end(body);};
  const path=req.url.split("?")[0];
  if(path==="/ok.png")return send(200,"image/png",PNG,{"Set-Cookie":"s=1; Path=/","Content-Length":PNG.length});
  if(path==="/ok.jpg")return send(200,"image/jpeg",Buffer.from([0xff,0xd8,0xff,0xe0,0,16]));
  if(path==="/ok.gif")return send(200,"image/gif",Buffer.from("GIF89a\x01\x00\x01\x00"));
  if(path==="/ok.webp")return send(200,"image/webp",Buffer.concat([Buffer.from("RIFF"),Buffer.alloc(4),Buffer.from("WEBPVP8 ")]));
  if(path==="/ok.avif")return send(200,"image/avif",Buffer.concat([Buffer.from([0,0,0,0x18]),Buffer.from("ftypavif")]));
  if(path==="/png-as-octet")return send(200,"application/octet-stream",PNG);
  if(path==="/redirect")return send(302,"text/plain","",{Location:"/ok.png?r=1"});
  if(path==="/redirect-cross")return send(301,"text/plain","",{Location:"https://cdn.test/ok.png"});
  if(path==="/redirect-private")return send(302,"text/plain","",{Location:"https://private.test/ok.png"});
  if(path==="/redirect-loopback-name")return send(302,"text/plain","",{Location:"https://loop.test/ok.png"});
  if(path==="/redirect-http")return send(302,"text/plain","",{Location:"http://images.test/ok.png"});
  if(path==="/redirect-literal")return send(302,"text/plain","",{Location:"https://127.0.0.1/ok.png"});
  if(path==="/redirect-credentials")return send(302,"text/plain","",{Location:"https://user:pw@images.test/ok.png"});
  if(path==="/redirect-port")return send(302,"text/plain","",{Location:"https://images.test:8443/ok.png"});
  if(path==="/loop")return send(302,"text/plain","",{Location:"/loop"});
  if(path==="/chain")return send(302,"text/plain","",{Location:"/chain2"});
  if(path==="/chain2")return send(302,"text/plain","",{Location:"/chain3"});
  if(path==="/chain3")return send(302,"text/plain","",{Location:"/ok.png"});
  if(path==="/html")return send(200,"text/html","<script>alert(1)</script>");
  if(path==="/svg")return send(200,"image/svg+xml","<svg xmlns='http://www.w3.org/2000/svg'/>");
  if(path==="/fake")return send(200,"image/png","<html>not a picture</html>");
  if(path==="/gzip")return send(200,"image/png",PNG,{"Content-Encoding":"gzip"});
  if(path==="/declared-big")return send(200,"image/png",PNG,{"Content-Length":String(PNG.length)});
  if(path==="/stream-big"){res.writeHead(200,{"Content-Type":"image/png"});res.write(PNG);res.end(Buffer.alloc(5000));return;}
  if(path==="/missing")return send(404,"text/plain","no");
  if(path==="/partial")return send(206,"image/png",PNG);
  if(path==="/hang"){res.writeHead(200,{"Content-Type":"image/png"});res.write(PNG);return;}
  if(path==="/slow"){running++;peak=Math.max(peak,running);setTimeout(()=>{running--;send(200,"image/png",PNG);},150);return;}
  send(404,"text/plain","no");
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const port=server.address().port;
test.after(()=>{server.closeAllConnections();server.close();rmSync(folder,{recursive:true,force:true});});

const names={"images.test":["93.184.216.34"],"cdn.test":["93.184.216.35"],"late.test":["93.184.216.36"],"v6.test":["2606:4700:4700::1111"],"mixed.test":["93.184.216.37","10.0.0.1"],
  "private.test":["10.0.0.5"],"loop.test":["127.0.0.1"],"mapped.test":["::ffff:127.0.0.1"],"nat64.test":["64:ff9b::7f00:1"],"linklocal.test":["fe80::1"],"metadata.test":["169.254.169.254"],
  "mismatch.test":["93.184.216.38"]};
const resolved=[],routed=[];
const resolve=async host=>{resolved.push(host);if(!names[host])throw Object.assign(new Error("ENOTFOUND"),{code:"ENOTFOUND"});return names[host].map(address=>({address,family:address.includes(":")?6:4}));};
const route=pinned=>{routed.push(pinned.address);return {address:"127.0.0.1",family:4,port,ca:cert};};
const broker=(limits)=>createImageBroker({resolve,route,limits});
const reason=async(promise)=>{try{await promise;return "served";}catch(error){assert.ok(error instanceof ImageRefused,String(error));return error.reason;}};
const reset=()=>{seen.length=0;resolved.length=0;routed.length=0;};

test("an address is public only if nothing about it points inside",()=>{
  for(const address of ["93.184.216.34","8.8.8.8","2606:4700:4700::1111","2a00:1450:4001:81b::200e","64:ff9b::5db8:d822","::ffff:93.184.216.34"])assert.equal(publicAddress(address),true,address);
  for(const address of ["0.0.0.0","10.1.2.3","100.64.0.1","127.0.0.1","169.254.169.254","172.16.0.1","172.31.255.255","192.0.0.1","192.168.1.1","198.18.0.1","224.0.0.1","255.255.255.255",
    "::","::1","fe80::1","fc00::1","fd12:3456::1","ff02::1","2001:db8::1","2001::1","2002:7f00:1::","::ffff:127.0.0.1","::ffff:7f00:1","::ffff:10.0.0.1","64:ff9b::7f00:1","64:ff9b::a00:1","fec0::1","not an address","1.2.3"])
    assert.equal(publicAddress(address),false,address);
});

test("only an https address with a public-looking name is accepted",()=>{
  for(const raw of ["https://images.example.com/a.png?x=1","https://cdn.example.co.uk/path/a.jpg#frag","https://xn--bcher-kva.example/a.png"])assert.ok(safeImageUrl(raw),raw);
  assert.equal(safeImageUrl("https://images.example.com/a.png#x").hash,"");
  for(const raw of ["http://images.example.com/a.png","ftp://images.example.com/a.png","data:image/png;base64,AA==","blob:https://x/1","file:///c:/a.png","//images.example.com/a.png","https://user@images.example.com/a.png",
    "https://user:pw@images.example.com/a.png","https://images.example.com:8443/a.png","https://127.0.0.1/a.png","https://[::1]/a.png","https://[2606:4700::1111]/a.png","https://2130706433/a.png","https://0x7f.1/a.png",
    "https://localhost/a.png","https://printer/a.png","https://a.localhost/a.png","https://nas.local/a.png","https://router.lan/a.png","https://x.home.arpa/a.png","https://x.internal/a.png",
    "https://images.example.com/"+"a".repeat(2100),"","not a url",42,null])assert.equal(safeImageUrl(raw),null,String(raw));
});

test("what the first bytes say decides the type",()=>{
  assert.equal(sniffImage(PNG),"image/png");
  assert.equal(sniffImage(Buffer.from([0xff,0xd8,0xff,0xe1])),"image/jpeg");
  assert.equal(sniffImage(Buffer.from("GIF87a....")),"image/gif");
  assert.equal(sniffImage(Buffer.concat([Buffer.from("RIFF"),Buffer.alloc(4),Buffer.from("WEBP")])),"image/webp");
  assert.equal(sniffImage(Buffer.concat([Buffer.from([0,0,0,0x1c]),Buffer.from("ftypavis")])),"image/avif");
  for(const bad of ["<html>","<svg ","<?xml","%PDF-1.4","MZ","","GIF"])assert.equal(sniffImage(Buffer.from(bad)),null,bad);
});

test("a public https picture arrives with nothing of the app: no cookie, authorization, referrer or origin, and the checked address is the one connected",async()=>{
  reset();const b=broker();
  const first=await b.fetchImage("https://images.test/ok.png?a=1");
  assert.equal(first.type,"image/png");assert.deepEqual(first.bytes,PNG);
  await b.fetchImage("https://images.test/ok.png?a=2");
  assert.equal(seen.length,2);
  for(const {headers} of seen){
    assert.deepEqual(Object.keys(headers).filter(h=>/^(cookie|authorization|referer|origin|proxy-authorization|x-.*)$/i.test(h)),[]);
    assert.equal(headers["accept-encoding"],"identity");
    assert.match(headers.host,/^images\.test:\d+$/);
  }
  assert.deepEqual(routed,["93.184.216.34","93.184.216.34"]);
  assert.deepEqual(resolved,["images.test","images.test"]);
});

test("every supported type is served, declared or not by the server as long as it is a picture type and the bytes agree",async()=>{
  const b=broker();
  for(const [path,type] of [["ok.jpg","image/jpeg"],["ok.gif","image/gif"],["ok.webp","image/webp"],["ok.avif","image/avif"]])assert.equal((await b.fetchImage("https://images.test/"+path)).type,type,path);
  assert.equal(await reason(b.fetchImage("https://images.test/png-as-octet")),"type");
});

test("a v6-only public name is reached too",async()=>{assert.equal((await broker().fetchImage("https://v6.test/ok.png")).type,"image/png");});

test("a name that resolves, even partly, to a private, loopback, link-local or mapped address never gets a connection",async()=>{
  reset();const b=broker();
  for(const host of ["mixed.test","private.test","loop.test","mapped.test","nat64.test","linklocal.test","metadata.test"])assert.equal(await reason(b.fetchImage("https://"+host+"/ok.png")),"address",host);
  assert.equal(await reason(b.fetchImage("https://unknown.test/ok.png")),"dns");
  assert.deepEqual([seen.length,routed.length],[0,0]);
});

test("redirects are followed to a public https picture and every hop is checked again",async()=>{
  reset();const b=broker();
  assert.equal((await b.fetchImage("https://images.test/redirect")).type,"image/png");
  assert.equal((await b.fetchImage("https://images.test/redirect-cross")).type,"image/png");
  assert.deepEqual(resolved.slice(-2),["images.test","cdn.test"]);
  assert.equal((await b.fetchImage("https://images.test/chain")).type,"image/png");
  reset();
  for(const [path,why] of [["redirect-private","address"],["redirect-loopback-name","address"],["redirect-http","redirect-target"],["redirect-literal","redirect-target"],["redirect-credentials","redirect-target"],["redirect-port","redirect-target"],["loop","redirect"]])
    assert.equal(await reason(b.fetchImage("https://images.test/"+path)),why,path);
  assert.ok(!seen.some(s=>s.headers.host?.startsWith("private.test")));
  const short=broker({redirects:1});
  assert.equal(await reason(short.fetchImage("https://images.test/chain")),"redirect");
});

test("a page that is not a picture, a refused type, a bad status, a wrong body or a compressed body is refused",async()=>{
  const b=broker();
  for(const [path,why] of [["html","type"],["svg","type"],["fake","content"],["gzip","encoding"],["missing","status"],["partial","status"]])assert.equal(await reason(b.fetchImage("https://images.test/"+path)),why,path);
});

test("a picture over the size limit is refused, declared or streamed, and a stalled one times out",async()=>{
  assert.equal(await reason(broker({bytes:50}).fetchImage("https://images.test/declared-big")),"size");
  assert.equal(await reason(broker({bytes:1000}).fetchImage("https://images.test/stream-big")),"size");
  const started=Date.now();
  assert.equal(await reason(broker({milliseconds:300}).fetchImage("https://images.test/hang")),"timeout");
  assert.ok(Date.now()-started<3000);
});

test("a certificate that does not name the host is refused (the name check is on)",async()=>{
  assert.match(await reason(broker().fetchImage("https://mismatch.test/ok.png")),/^connect:/);
});


test("an opened email gets every picture it names, four at a time, at addresses the app policy allows; closing it cancels what is left",async()=>{
  reset();peak=0;
  const mail=createMailPictures({broker:broker(mailPictureLimits)});
  const serve=url=>mail.serve({url,method:"GET"});
  const {urls}=mail.open(Array.from({length:40},(_,i)=>"https://images.test/slow?n="+i));
  assert.ok(urls.every(url=>url.startsWith(mailPictureOrigin)&&allowsRequest(url,{artifacts:{has:()=>false},pictures:mail})));
  const answers=await Promise.all(urls.map(serve));
  assert.deepEqual([answers.filter(a=>a.status===200&&a.headers.get("content-type")==="image/png").length,seen.length,peak],[40,40,4]);
  assert.ok(seen.every(r=>!r.headers.cookie&&!r.headers.referer&&!r.headers.authorization));
  assert.equal((await serve(mail.open(["https://images.test/ok.png?t="+"a".repeat(5000)]).urls[0])).status,200,"a long signed address is kept");

  reset();
  const left=mail.open(Array.from({length:10},(_,i)=>"https://images.test/hang?n="+i)),waiting=left.urls.map(serve);
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(seen.length,4,"four run and six wait");
  mail.close(left.id);
  assert.deepEqual((await Promise.all(waiting)).map(a=>a.status),Array(10).fill(404));
  await new Promise(resolve=>setTimeout(resolve,200));
  assert.equal(seen.length,4,"nothing queued starts after closing");
  assert.equal(mail.has(left.urls[0]),false);
  assert.equal((await serve(left.urls[0])).status,404);

  reset();
  const again=()=>serve(mail.open(["https://images.test/slow?n=3"]).urls[0]);
  assert.equal((await again()).status,200);
  assert.equal(seen.length,0,"a loaded picture is not fetched again");
  mail.clear();
  assert.equal((await again()).status,200);
  assert.equal(seen.length,1,"sign-out keeps nothing");
  assert.equal((await serve("jarvis-artifact://view/some-artifact")).status,404);
  assert.throws(()=>mail.open("https://images.test/ok.png"),/Invalid/);
});

test("one document's session: identical asks share a fetch, and the cache is bounded and drops the least recently used picture",async()=>{
  reset();
  const s=broker().session();
  await s.get("https://images.test/ok.png?x=1");await s.get("https://images.test/ok.png?x=1");
  assert.equal(seen.length,1);assert.equal(s.stats().cached,1);
  reset();
  const together=broker().session();
  const pair=await Promise.all([together.get("https://images.test/slow?same"),together.get("https://images.test/slow?same")]);
  assert.equal(seen.length,1);assert.deepEqual(pair[0].bytes,pair[1].bytes);
  const small=broker({total:PNG.length*2+5}).session();
  await small.get("https://images.test/ok.png?1");await small.get("https://images.test/ok.png?2");await small.get("https://images.test/ok.png?1");
  await small.get("https://images.test/ok.png?3");
  assert.equal(small.stats().evicted,1);assert.ok(small.stats().bytes<=PNG.length*2+5);
  const before=seen.length;
  await small.get("https://images.test/ok.png?1");
  assert.equal(seen.length,before,"the recently used picture stayed in the cache");
  // A dropped picture costs one more fetch; it is never refused.
  assert.equal(await reason(small.get("https://images.test/ok.png?2")),"served");
  assert.equal(seen.length,before+1);
});

test("every valid picture is served however many a document asks for and however long it has been open: asks wait in a queue, with no count, rate or lifetime refusal",async()=>{
  reset();
  const s=broker({total:PNG.length*10}).session();
  const results=await Promise.all(Array.from({length:200},(_,i)=>reason(s.get("https://images.test/ok.png?many="+i))));
  assert.equal(results.filter(r=>r==="served").length,200);
  const stats=s.stats();
  assert.equal(stats.refused,0);assert.equal(stats.fetches,200);assert.ok(stats.peakActive<=4,"peak "+stats.peakActive);assert.ok(stats.peakQueued>4);
  assert.equal(stats.queued,0);assert.ok(stats.bytes<=PNG.length*10);
  // A second round on the same session, as an open document does hours later, is served again from the queue.
  assert.equal(await reason(s.get("https://images.test/ok.png?many=1")),"served");
});

test("backpressure: at most `concurrent` fetches run at once and the asks are served first in, first out",async()=>{
  reset();peak=0;running=0;
  const queued=broker({concurrent:2}).session();
  const order=[];
  const all=await Promise.all(Array.from({length:6},(_,i)=>queued.get("https://images.test/slow?"+i).then(()=>order.push(i))));
  assert.equal(all.length,6);assert.ok(peak<=2,"peak "+peak);assert.equal(queued.stats().peakActive,2);
  assert.deepEqual(seen.map(s=>Number(s.url.split("?")[1])),[0,1,2,3,4,5]);
  assert.deepEqual([...order].sort(),[0,1,2,3,4,5]);
});

test("an ask the document cancels leaves the queue or stops its fetch; an ask others still wait for is kept",async()=>{
  reset();
  const s=broker({concurrent:1}).session();
  const first=reason(s.get("https://images.test/slow?a"));
  const control=new AbortController();
  const second=reason(s.get("https://images.test/ok.png?b",control.signal));
  const third=reason(s.get("https://images.test/ok.png?c"));
  await new Promise(r=>setTimeout(r,20));
  assert.equal(s.stats().queued,2);
  control.abort();
  assert.equal(await second,"cancelled");
  assert.equal(s.stats().queued,1);
  assert.equal(await first,"served");assert.equal(await third,"served");
  assert.deepEqual(seen.map(x=>x.url.split("?")[1]),["a","c"],"the cancelled picture was never fetched");
  // Shared by two asks: cancelling one keeps the fetch for the other; cancelling both stops it.
  reset();
  const shared=broker({concurrent:1}).session();
  const one=new AbortController(),two=new AbortController();
  const a=reason(shared.get("https://images.test/slow?s",one.signal)),b=reason(shared.get("https://images.test/slow?s",two.signal));
  await new Promise(r=>setTimeout(r,20));one.abort();
  assert.equal(await a,"cancelled");assert.equal(await b,"served");
  const c=new AbortController();
  const gone=reason(shared.get("https://images.test/hang?t",c.signal));
  await new Promise(r=>setTimeout(r,60));c.abort();
  assert.equal(await gone,"cancelled");
  assert.equal(await reason(shared.get("https://images.test/ok.png?after")),"served");
  assert.equal(shared.stats().queued,0);
  assert.equal(await reason(shared.get("https://images.test/ok.png?z",AbortSignal.abort())),"cancelled");
});

test("closing a session cancels what is in flight, delivers nothing late and refuses new asks",async()=>{
  const s=broker({milliseconds:5000}).session();
  const pending=reason(s.get("https://images.test/hang"));
  await new Promise(r=>setTimeout(r,200));s.close();
  assert.notEqual(await pending,"served");
  assert.equal(await reason(s.get("https://images.test/ok.png")),"closed");
  const late=broker().session();
  const slow=reason(late.get("https://images.test/slow?late"));
  await new Promise(r=>setTimeout(r,30));late.close();
  assert.notEqual(await slow,"served");
  assert.equal(late.stats().bytes,0);
});

test("closing a session with a long queue rejects every waiting ask at once and starts no fetch for any of them",async()=>{
  reset();
  const s=broker({concurrent:1,milliseconds:5000}).session();
  const asks=Array.from({length:50},(_,i)=>reason(s.get("https://images.test/slow?q"+i)));
  await new Promise(r=>setTimeout(r,30));
  assert.equal(s.stats().queued,49);
  s.close();
  const results=await Promise.all(asks);
  assert.ok(results.every(r=>r==="closed"||r==="cancelled"||r==="timeout"),results.join());
  assert.equal(s.stats().queued,0);
  await new Promise(r=>setTimeout(r,250));
  assert.ok(seen.length<=1,"only the fetch that was already running had started: "+seen.length);
});