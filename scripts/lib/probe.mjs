// Stream health probe.
// Decides whether an HLS stream is alive and whether a browser on an HTTPS site can play it
// directly (HTTPS on every hop + CORS on every hop + no custom User-Agent/Referer needed).

import { UA } from "./util.mjs";

export const PROBE_ORIGIN = "https://tvfyy.app";
const MAX_BODY = 256 * 1024;
const MAX_HOPS = 5;

function corsOk(res) {
  const v = res.headers.get("access-control-allow-origin");
  return v === "*" || v === PROBE_ORIGIN;
}

async function readCapped(res) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < MAX_BODY) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8", 0, Math.min(size, MAX_BODY));
}

/** Follow redirects manually so CORS/HTTPS can be checked on every hop (browsers require that). */
async function fetchChain(url, headers, signal) {
  let cur = url;
  let allCors = true;
  let allHttps = true;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const u = new URL(cur);
    if (u.protocol !== "https:") allHttps = false;
    const res = await fetch(cur, { redirect: "manual", headers, signal });
    if (!corsOk(res)) allCors = false;
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      res.body?.cancel().catch(() => {});
      cur = new URL(res.headers.get("location"), cur).toString();
      continue;
    }
    return { res, finalUrl: cur, allCors, allHttps };
  }
  throw new Error("TOO_MANY_REDIRECTS");
}

/**
 * @returns {{state:'ok'|'geo'|'fail', web:boolean, code:number, reason:string}}
 *   ok   = reachable and looks like a playlist/media
 *   geo  = 401/403/451 from the runner's region (may work elsewhere; unverified)
 *   fail = dead, timeout, invalid content
 */
export async function probeStream(url, opts = {}) {
  // One deadline for the whole probe (headers + body + variant). Prevents slow-trickle hangs (CWE-400).
  const deadline = opts.deadlineMs || 15000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deadline);
  let hard;
  // Hard cap even if a socket ignores the abort signal (DNS/TLS stalls).
  const cap = new Promise((resolve) => {
    hard = setTimeout(() => resolve({ state: "fail", web: false, code: 0, reason: "TIMEOUT" }), deadline + 2000);
  });
  try {
    return await Promise.race([probeInner(url, opts, ctrl.signal), cap]);
  } finally {
    clearTimeout(timer);
    clearTimeout(hard);
    ctrl.abort();
  }
}

async function probeInner(url, { userAgent, referrer } = {}, signal) {
  const headers = { "User-Agent": userAgent || UA, Origin: PROBE_ORIGIN, Accept: "*/*" };
  if (referrer) headers.Referer = referrer;
  const needsHeaders = Boolean(userAgent || referrer);

  try {
    const { res, finalUrl, allCors, allHttps } = await fetchChain(url, headers, signal);
    const code = res.status;
    if ([401, 403, 451].includes(code)) {
      res.body?.cancel().catch(() => {});
      return { state: "geo", web: false, code, reason: `HTTP_${code}` };
    }
    if (code < 200 || code >= 300) {
      res.body?.cancel().catch(() => {});
      return { state: "fail", web: false, code, reason: `HTTP_${code}` };
    }

    const ctype = (res.headers.get("content-type") || "").toLowerCase();
    const body = (await readCapped(res)).replace(/^\uFEFF/, "").trimStart();
    const isPlaylist = body.startsWith("#EXTM3U");
    const isMedia = /video\/|audio\/|mp2t|octet-stream/.test(ctype) && !isPlaylist;
    if (!isPlaylist && !isMedia) return { state: "fail", web: false, code, reason: "NOT_A_STREAM" };

    let web = allCors && allHttps && !needsHeaders && isPlaylist;

    // Master playlist: the first variant must also be reachable (and CORS-enabled for web).
    if (isPlaylist && body.includes("#EXT-X-STREAM-INF")) {
      const lines = body.split(/\r?\n/);
      const idx = lines.findIndex((l) => l.startsWith("#EXT-X-STREAM-INF"));
      const variant = lines.slice(idx + 1).find((l) => l.trim() && !l.startsWith("#"));
      if (variant) {
        try {
          const vUrl = new URL(variant.trim(), finalUrl).toString();
          const v = await fetchChain(vUrl, headers, signal);
          const ok = v.res.status >= 200 && v.res.status < 300;
          v.res.body?.cancel().catch(() => {});
          if (!ok) {
            if ([401, 403, 451].includes(v.res.status)) return { state: "geo", web: false, code: v.res.status, reason: "VARIANT_BLOCKED" };
            return { state: "fail", web: false, code: v.res.status, reason: "VARIANT_DEAD" };
          }
          web = web && v.allCors && v.allHttps;
        } catch {
          return { state: "fail", web: false, code: 0, reason: "VARIANT_ERROR" };
        }
      }
    }
    return { state: "ok", web, code, reason: web ? "WEB_OK" : needsHeaders ? "NEEDS_HEADERS" : !allHttps ? "INSECURE_HTTP" : !allCors ? "NO_CORS" : "MEDIA" };
  } catch (e) {
    return { state: "fail", web: false, code: 0, reason: e?.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR" };
  }
}
