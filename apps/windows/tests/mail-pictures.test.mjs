import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createMailPictures, pictureLimits } from "../electron/mail-pictures.mjs";

const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(8)]);
/** A synthetic network: no socket is ever opened. Each URL answers `{status, headers, body}`; `addresses` answers the name lookup. */
function network(answers, addresses = {}) {
  const requests = [];
  const lookup = (host, options, done) => done(null, addresses[host] ?? [{ address: "203.0.113.9", family: 4 }]);
  const request = (url, options, respond) => {
    const outgoing = new PassThrough();
    outgoing.end = () => options.lookup(url.hostname, { all: true }, error => {
      if (error) return outgoing.emit("error", error);
      requests.push({ url: url.href, headers: options.headers, agent: options.agent });
      const answer = answers[url.href] ?? { status: 404 };
      const response = new PassThrough();
      response.statusCode = answer.status ?? 200;
      response.headers = answer.headers ?? {};
      response.end(answer.body);
      respond(response);
    });
    return outgoing;
  };
  return { requests, picture: createMailPictures({ request, lookup }) };
}

test("a remote picture is fetched without cookies, referrer or sign-in, over HTTPS only", async () => {
  const net = network({
    "https://images.example.test/logo.png": { body: png },
    "https://images.example.test/moved": { status: 302, headers: { location: "https://cdn.example.test/logo.png" } },
    "https://cdn.example.test/logo.png": { body: png },
    "https://images.example.test/plain": { status: 302, headers: { location: "http://cdn.example.test/logo.png" } },
  });
  const data = "data:image/png;base64," + png.toString("base64");
  assert.equal(await net.picture("https://images.example.test/logo.png"), data);
  assert.equal(await net.picture("https://images.example.test/moved"), data);
  assert.deepEqual(Object.keys(net.requests[0].headers), ["Accept", "User-Agent"]);
  assert.equal(net.requests[0].agent, false);
  assert.equal(await net.picture("https://images.example.test/plain"), null, "a redirect to plain HTTP is not followed");
  const before = net.requests.length;
  for (const url of ["http://images.example.test/logo.png", "file:///C:/secret.png", "data:image/png;base64,AA==", "https://user:pass@images.example.test/a.png", 7, "", null])
    assert.equal(await net.picture(url), null, String(url));
  assert.equal(net.requests.length, before, "none of these reached the network");
});

test("a remote picture never reaches this PC or its network", async () => {
  const net = network({ "https://router.example.test/a.png": { body: png }, "https://mixed.example.test/a.png": { body: png } }, {
    "router.example.test": [{ address: "192.168.1.1", family: 4 }],
    "mixed.example.test": [{ address: "203.0.113.9", family: 4 }, { address: "::1", family: 6 }],
  });
  for (const url of ["https://127.0.0.1/a.png", "https://10.0.0.7/a.png", "https://[::1]/a.png", "https://[::ffff:127.0.0.1]/a.png", "https://[fe80::1]/a.png",
    "https://router.example.test/a.png", "https://mixed.example.test/a.png"]) assert.equal(await net.picture(url), null, url);
  assert.deepEqual(net.requests, []);
});

test("only a bounded raster picture comes back; a failed, wrong or oversized answer is nothing", async () => {
  const net = network({
    "https://x.example.test/page": { body: "<svg onload=alert(1)>" },
    "https://x.example.test/gone": { status: 410, body: png },
    "https://x.example.test/declared": { headers: { "content-length": String(pictureLimits.bytes + 1) }, body: png },
    "https://x.example.test/huge": { body: Buffer.concat([png, Buffer.alloc(pictureLimits.bytes)]) },
    "https://x.example.test/loop": { status: 302, headers: { location: "/loop" } },
  });
  for (const path of ["page", "gone", "declared", "huge", "loop"]) assert.equal(await net.picture("https://x.example.test/" + path), null, path);
  assert.equal(net.requests.filter(r => r.url.endsWith("/loop")).length, pictureLimits.redirects + 1);
});
