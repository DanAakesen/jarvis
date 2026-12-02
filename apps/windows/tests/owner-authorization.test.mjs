import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { authorizeOwner } from "../electron/owner-authorization.mjs";

test("the browser confirms sign-in only after the verified code and saved app session",async()=>{
  let options;
  const client={getAuthCodeUrl:async o=>{options=o;return "https://login.microsoftonline.com/fixture";},
    acquireTokenByCode:async o=>{
      assert.equal(o.code,"fixture-code");
      assert.equal(createHash("sha256").update(o.codeVerifier).digest("base64url"),options.codeChallenge);
      assert.equal(o.redirectUri,options.redirectUri);
      return {accessToken:"fixture"};
    }};
  const result=await authorizeOwner(client,"scope",async()=>{
    assert.equal(options.responseMode,"query");
    assert.equal(options.loginHint,"dan@novaro.dk");
    const peek=await fetch(options.redirectUri);
    assert.match(await peek.text(),/waiting for Microsoft/);
    const wrong=await fetch(options.redirectUri+"?code=unused&state=wrong");
    assert.equal(wrong.status,400);
    const accepted=await fetch(options.redirectUri+"?code=fixture-code&state="+options.state,{redirect:"manual"});
    assert.equal(accepted.status,303);
    assert.equal(accepted.headers.get("location"),"/complete");
  },async token=>{
    assert.equal(token.accessToken,"fixture");
    const pending=await fetch(new URL("/complete",options.redirectUri));
    assert.match(await pending.text(),/connecting your account/);
    return {name:"Owner"};
  });
  assert.equal(result.name,"Owner");
  assert.match(await (await fetch(new URL("/complete",options.redirectUri))).text(),/You are signed in/);
});

test("abandoned sign-in expires and can restart without claiming success",async()=>{
  let redirect;
  const client={getAuthCodeUrl:async o=>{redirect=o.redirectUri;return "https://login.microsoftonline.com/fixture";}};
  await assert.rejects(authorizeOwner(client,"scope",async()=>{},async()=>{},30),/expired/);
  assert.match(await (await fetch(new URL("/complete",redirect))).text(),/did not finish/);
});
