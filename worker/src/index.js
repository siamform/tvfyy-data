// TVfyy optional HLS relay for Cloudflare Workers (free tier).
//
// Purpose: let the website play the few public channels that browsers block
// (http:// streams on an https site, or servers without CORS). It is OPTIONAL:
// the site plays everything it can directly, and only falls back here.
//
// Security (CWE-918 SSRF / open-proxy prevention):
//   • Top-level playlist hosts must be in the published allow-list (hosts.json).
//   • Every child URL (variant playlists, segments, keys) is HMAC-signed by this worker when it
//     rewrites a playlist, so arbitrary URLs can't be relayed.
//   • Private/loopback hosts and non-http(s) schemes are refused.
//   • Only GET/HEAD/OPTIONS. Response size is bounded per request by Cloudflare limits.

const ALLOW_TTL_MS = 60 * 60 * 1000;
let allowCache = { at: 0, hosts: new Set() };

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range",
};

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:)|^172\.(1[6-9]|2\d|3[01])\./i;

function reply(status, msg) {
  return new Response(msg, { status, headers: { ...CORS, "Content-Type": "text/plain" } });
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 22);
}

async function allowedHosts(env) {
  if (Date.now() - allowCache.at < ALLOW_TTL_MS && allowCache.hosts.size) return allowCache.hosts;
  try {
    const res = await fetch(env.ALLOWLIST_URL, { cf: { cacheTtl: 3600 } });
    if (res.ok) allowCache = { at: Date.now(), hosts: new Set(await res.json()) };
  } catch {
    /* keep previous list */
  }
  return allowCache.hosts;
}

function isPlaylist(url, ctype, firstBytes) {
  return /mpegurl/i.test(ctype) || /\.m3u8?(\?|$)/i.test(url) || firstBytes.startsWith("#EXTM3U");
}

async function rewritePlaylist(text, base, origin, env) {
  const sign = async (abs) => `${origin}/p?u=${encodeURIComponent(abs)}&s=${await hmac(env.SIGNING_SECRET, abs)}`;
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) {
      out.push(line);
    } else if (t.startsWith("#")) {
      // URI="..." attributes (EXT-X-KEY, EXT-X-MEDIA, EXT-X-MAP, ...)
      const m = [...t.matchAll(/URI="([^"]+)"/g)];
      let replaced = t;
      for (const mm of m) {
        const abs = new URL(mm[1], base).toString();
        replaced = replaced.replace(mm[0], `URI="${await sign(abs)}"`);
      }
      out.push(replaced);
    } else {
      out.push(await sign(new URL(t, base).toString()));
    }
  }
  return out.join("\n");
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (!["GET", "HEAD"].includes(request.method)) return reply(405, "method not allowed");

    const url = new URL(request.url);
    if (url.pathname === "/health") return reply(200, "ok");
    if (url.pathname !== "/p") return reply(404, "not found");

    const target = url.searchParams.get("u");
    const sig = url.searchParams.get("s");
    let t;
    try {
      t = new URL(target);
    } catch {
      return reply(400, "bad url");
    }
    if (!["http:", "https:"].includes(t.protocol) || t.username || t.password || PRIVATE_HOST.test(t.hostname)) return reply(400, "refused");

    // Authorisation: allow-listed playlist host, or a URL this worker signed itself.
    let ok = false;
    if (sig) ok = sig === (await hmac(env.SIGNING_SECRET, t.toString()));
    if (!ok) ok = (await allowedHosts(env)).has(t.host);
    if (!ok) return reply(403, "host not allowed");

    const headers = { "User-Agent": "Mozilla/5.0 (TVfyy relay)" };
    const range = request.headers.get("Range");
    if (range) headers.Range = range;

    let upstream;
    try {
      upstream = await fetch(t.toString(), { headers, redirect: "follow", cf: { cacheTtl: 2, cacheEverything: false } });
    } catch {
      return reply(502, "upstream unreachable");
    }
    if (!upstream.ok && upstream.status !== 206) return reply(upstream.status === 404 ? 404 : 502, `upstream ${upstream.status}`);

    const ctype = upstream.headers.get("content-type") || "";
    const finalUrl = upstream.url || t.toString();

    // Playlists are small: read and rewrite. Segments are streamed through untouched.
    if (/mpegurl|text|octet-stream/i.test(ctype) || /\.m3u8?(\?|$)/i.test(finalUrl)) {
      const peek = upstream.clone();
      const text = await peek.text();
      if (isPlaylist(finalUrl, ctype, text.slice(0, 7))) {
        const body = await rewritePlaylist(text, finalUrl, url.origin, env);
        return new Response(body, {
          headers: { ...CORS, "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" },
        });
      }
    }

    const h = new Headers(CORS);
    for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const v = upstream.headers.get(k);
      if (v) h.set(k, v);
    }
    h.set("Cache-Control", "public, max-age=30");
    return new Response(upstream.body, { status: upstream.status, headers: h });
  },
};
