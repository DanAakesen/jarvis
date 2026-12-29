import { request as httpsRequest } from "node:https";
import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP } from "node:net";

// Remote pictures of an opened email. The window never contacts a sender's server: they are fetched here over HTTPS from public
// addresses only, with no cookies, referrer, sign-in or client certificate, and handed back as one checked raster `data:` URL.
export const pictureLimits = { bytes: 4 * 1024 * 1024, redirects: 4, timeoutMs: 15_000, atOnce: 6 };

const local = new BlockList();
for (const [address, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]]) local.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) local.addSubnet(address, bits, "ipv6");
const isLocal = address => local.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

const types = [
  ["image/png", bytes => bytes.length > 8 && bytes.readUInt32BE(0) === 0x89504e47],
  ["image/jpeg", bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff],
  ["image/gif", bytes => /^GIF8[79]a/.test(bytes.toString("latin1", 0, 6))],
  ["image/webp", bytes => bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP"],
];

function publicUrl(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const url = new URL(value), host = url.hostname.replace(/^\[|\]$/g, "");
    return url.protocol === "https:" && !url.username && !url.password && !(isIP(host) && isLocal(host)) ? url : null;
  } catch { return null; }
}

export function createMailPictures({ request = httpsRequest, lookup = dnsLookup, limits = pictureLimits } = {}) {
  // A name that resolves to this PC or its network is refused at connection time.
  const publicLookup = (host, options, done) => lookup(host, { ...options, all: true }, (error, found) => {
    if (error) return done(error);
    if (!found.length || found.some(entry => isLocal(entry.address))) return done(new Error("That address is not public."));
    return options.all ? done(null, found) : done(null, found[0].address, found[0].family);
  });
  const get = (url, signal) => new Promise((resolve, reject) => {
    const outgoing = request(url, { method: "GET", agent: false, lookup: publicLookup, signal,
      headers: { Accept: "image/webp,image/png,image/jpeg,image/gif", "User-Agent": "Mozilla/5.0" } }, resolve);
    outgoing.on("error", reject);
    outgoing.end();
  });
  async function read(start) {
    const signal = AbortSignal.timeout(limits.timeoutMs);
    let url = start;
    for (let hop = 0; url && hop <= limits.redirects; hop++) {
      const response = await get(url, signal);
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.resume();
        url = publicUrl(new URL(response.headers.location, url).href);
        continue;
      }
      if (response.statusCode !== 200 || Number(response.headers["content-length"]) > limits.bytes) { response.destroy(); return null; }
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > limits.bytes) return null;
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks), type = types.find(([, matches]) => matches(bytes))?.[0];
      return type ? "data:" + type + ";base64," + bytes.toString("base64") : null;
    }
    return null;
  }
  let active = 0;
  const waiting = [];
  return async function picture(value) {
    const url = publicUrl(value);
    if (!url) return null;
    if (active < limits.atOnce) active++; else await new Promise(resolve => waiting.push(resolve));
    // Offline, refused, slow or not public: the picture stays missing.
    try { return await read(url); }
    catch { return null; }
    finally { const next = waiting.shift(); if (next) next(); else active--; }
  };
}
