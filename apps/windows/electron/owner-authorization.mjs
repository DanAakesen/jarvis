import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

// Ephemeral loopback receiver for MSAL's authorization-code flow. Only validated callbacks
// settle the attempt. A plain GET (including reloads and browser previews) reports progress.
export async function authorizeOwner(client, scope, openBrowser, finish, timeoutMs = 5 * 60_000, onStage = () => {}) {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  let phase = "waiting";
  let accept, decline, redirectUri;
  const callback = new Promise((resolve,reject) => { accept=resolve; decline=reject; });
  void callback.catch(()=>{});
  const server = createServer((req,res) => {
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("Content-Security-Policy","default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (!redirectUri || req.headers.host !== new URL(redirectUri).host || req.method !== "GET") {
      res.writeHead(400);res.end();return;
    }
    let url;
    try { url = new URL(req.url,"http://localhost"); } catch { res.writeHead(400);res.end();return; }
    if (url.pathname !== "/jarvis-windows" && url.pathname !== "/complete") { res.writeHead(404);res.end();return; }
    const query = url.searchParams;
    if (url.pathname === "/jarvis-windows" && (query.has("code") || query.has("error"))) {
      if (phase !== "waiting" || query.getAll("state").length !== 1 || query.get("state") !== state) {
        res.writeHead(400);res.end("This sign-in attempt is no longer active.");return;
      }
      if(query.has("error")){
        phase="failed";decline(Error("Microsoft sign-in was cancelled or declined. You can try again."));
      } else if(query.getAll("code").length===1 && query.get("code")) {
        phase="exchanging";onStage("exchanging");accept(query.get("code"));
      } else {res.writeHead(400);res.end();return;}
      res.writeHead(303,{Location:"/complete"});res.end();return;
    }
    res.setHeader("Content-Type","text/html; charset=utf-8");
    const message = phase==="signed-in" ? "You are signed in to Jarvis. You can close this tab." :
      phase==="failed" ? "Sign-in did not finish. Return to Jarvis to see the result and try again." :
      phase==="waiting" ? "Jarvis is waiting for Microsoft. Reopen sign-in from the app to continue." : "Jarvis is connecting your account…";
    res.end("<!doctype html><meta charset=utf-8><title>Jarvis sign-in</title>"+
      (phase==="exchanging"?'<meta http-equiv="refresh" content="1;url=/complete">':"")+"<h1>Jarvis</h1><p>"+message+"</p>");
  });
  const close=()=>{server.close();server.closeAllConnections();};
  let timer;
  try {
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    server.unref();
    redirectUri="http://localhost:"+server.address().port+"/jarvis-windows";
    timer=setTimeout(()=>decline(Error("Sign-in expired. Open it again from Jarvis.")),timeoutMs);
    const url=await client.getAuthCodeUrl({scopes:[scope],redirectUri,state,responseMode:"query",
      codeChallenge:challenge,codeChallengeMethod:"S256",loginHint:"dan@novaro.dk"});
    onStage("browser");
    await openBrowser(url);
    const code=await callback;
    clearTimeout(timer);
    const result=await client.acquireTokenByCode({scopes:[scope],redirectUri,code,codeVerifier:verifier});
    onStage("session");
    const owner=await finish(result);
    phase="signed-in";onStage("signed-in");
    return owner;
  } catch(error) {
    phase="failed";onStage("failed");
    throw error;
  } finally {
    clearTimeout(timer);
    // Allow the browser's final clean-URL refresh to show the actual app result.
    setTimeout(close,3500).unref();
  }
}
