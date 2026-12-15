// Shared helpers: bounded network calls, retries and sanitising untrusted input.
// Everything fetched from public sources (iptv-org, ESPN, playlists) is treated as untrusted.

export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** fetch with a hard timeout (CWE-400: no unbounded waits). */
export async function fetchWithTimeout(url, opts = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

/**
 * GET JSON with bounded retries + exponential backoff + jitter.
 * Retries only transient failures (network, 429, 5xx). Never retries forever.
 */
export async function getJson(url, { retries = 3, timeoutMs = 20000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(url, { headers: { "User-Agent": UA, Accept: "application/json" } }, timeoutMs);
      if (res.ok) return await res.json();
      if (res.status !== 429 && res.status < 500) throw Object.assign(new Error(`HTTP ${res.status} ${url}`), { permanent: true });
      lastErr = new Error(`HTTP ${res.status} ${url}`);
    } catch (e) {
      if (e.permanent) throw e;
      lastErr = e;
    }
    if (attempt < retries) await sleep(1000 * 2 ** attempt + Math.random() * 500);
  }
  throw lastErr;
}

/** GET text (e.g. M3U) with the same retry policy. */
export async function getText(url, { retries = 2, timeoutMs = 30000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(url, { headers: { "User-Agent": UA } }, timeoutMs);
      if (res.ok) return await res.text();
      lastErr = new Error(`HTTP ${res.status} ${url}`);
      if (res.status !== 429 && res.status < 500) break;
    } catch (e) {
      lastErr = e;
    }
    if (attempt < retries) await sleep(1000 * 2 ** attempt + Math.random() * 500);
  }
  throw lastErr;
}

/** Run async fn over items with bounded concurrency. */
export async function pool(items, concurrency, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try {
        out[idx] = await fn(items[idx], idx);
      } catch (e) {
        out[idx] = undefined;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f<>]/g;

/** Plain-text field from an untrusted source: strip control chars/angle brackets, trim, cap length. */
export function cleanText(v, max = 120) {
  if (v === null || v === undefined) return "";
  return String(v).replace(CTRL, "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Only http(s) URLs, no credentials, capped length. Returns "" if invalid. */
export function cleanUrl(v, { httpsOnly = false } = {}) {
  if (!v || typeof v !== "string" || v.length > 2048) return "";
  try {
    const u = new URL(v.trim());
    if (u.protocol !== "https:" && (httpsOnly || u.protocol !== "http:")) return "";
    if (u.username || u.password) return "";
    return u.toString();
  } catch {
    return "";
  }
}

export function slugify(s) {
  return String(s)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/** Lowercase alnum-only name used for fuzzy name matching (broadcaster → channel). */
export function normName(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/\b(hd|sd|fhd|uhd|4k|tv|channel|network|\d{3,4}p)\b/g, "")
    .replace(/[^a-z0-9]+/g, "");
}
