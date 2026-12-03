import test from "node:test";
import assert from "node:assert/strict";
import { danProfileDirectory, retryableSignIn, chromeSignInCommand } from "../electron/sign-in-browser.mjs";

test("Dan is selected by Chrome display name even when a different profile is Default", () => {
  const state = {profile:{info_cache:{Default:{name:"Other"},"Profile 5":{name:"Dan"}}}};
  assert.equal(danProfileDirectory(state), "Profile 5");
  state.profile.info_cache.Default.name="Dan";
  assert.throws(()=>danProfileDirectory(state), /one Chrome profile/);
  assert.throws(()=>danProfileDirectory({profile:{info_cache:{"../outside":{name:"Dan"}}}}));
});
test("retry after closing the browser reopens the same sign-in and exchanges it once", async () => {
  const launched=[];
  let release, requests=0;
  const start=retryableSignIn(async (open,received)=>{
    requests++;
    await open("fixture");
    await new Promise(resolve=>{release=resolve;});
    received();
    return {name:"Owner"};
  },async link=>{launched.push(link);});
  const first=start();
  await new Promise(resolve=>setImmediate(resolve));
  const retry=start();
  assert.deepEqual(launched,["fixture","fixture"]);
  release();
  assert.deepEqual(await Promise.all([first,retry]),[{name:"Owner"},{name:"Owner"}]);
  assert.equal(requests,1);
});
test("a failed browser launch releases the attempt for a new click", async () => {
  let launches=0;
  const start=retryableSignIn(async open=>{await open("fixture");return true;},async()=>{if(++launches===1)throw Error("unavailable");});
  await assert.rejects(start());
  assert.equal(await start(),true);
  await assert.rejects(chromeSignInCommand("https://example.org/signin"));
});
