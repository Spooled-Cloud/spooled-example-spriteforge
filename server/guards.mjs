import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";

/** Session ids are minted by the browser (crypto.randomUUID) or the server. */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** True for a bounded, url-safe session id (the shape the SSE endpoint keeps). */
export function isValidSessionId(raw) {
  return typeof raw === "string" && SESSION_ID_RE.test(raw);
}

/**
 * Why a client-supplied sessionId is unusable, or null when it is fine
 * (400 `missing_session_id` / `invalid_session_id` on /api/forge and
 * /api/jobs/batch: the id ends up in workflow names, payloads and metadata).
 */
export function sessionIdProblem(raw) {
  if (raw == null || raw === "") return "missing_session_id";
  return isValidSessionId(raw) ? null : "invalid_session_id";
}

/** Return `raw` when it is a plausible session id, otherwise `fallback()`. */
export function normalizeSessionId(raw, fallback) {
  return isValidSessionId(raw) ? raw : fallback();
}

/**
 * TRUST_PROXY: on unless explicitly switched off. Blank / unset keeps the
 * default (on); false, 0, no and off (trimmed, any case) turn it off.
 */
export function parseTrustProxy(raw) {
  if (raw == null) return true;
  const v = String(raw).trim().toLowerCase();
  return !["false", "0", "no", "off"].includes(v);
}

/**
 * Integer env var with a default. Blank, non-numeric and below-`min` values
 * fall back to `fallback`, so compose can pass a variable through empty
 * (`FOO: ${FOO:-}`) and still get the code default.
 */
export function parseIntEnv(raw, fallback, min = 1) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

/**
 * Before API 0.1.134 all organizations shared the worker ids, so the default
 * prefix has to differ per organization: derive it from the API key (8 hex of
 * its sha256, never the key itself). Two apps with different keys can never
 * collide; a restart with the same key reuses its rows.
 */
export function defaultWorkerIdPrefix(apiKey) {
  const h = crypto.createHash("sha256").update(String(apiKey)).digest("hex");
  return `spriteforge-${h.slice(0, 8)}`;
}

/** WORKER_ID_PREFIX when set (sanitized), otherwise the per-key default. */
export function resolveWorkerIdPrefix(raw, apiKey) {
  const v = raw == null ? "" : String(raw).trim();
  if (!v) return defaultWorkerIdPrefix(apiKey);
  return v.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100);
}

const FEATURE_DISABLED_MESSAGE = /^(.+?) is not available on the (.+?) plan\b/i;

/**
 * A plan that does not include a feature answers 403 `feature_disabled`
 * (Free + workflows). The SDK keeps only `body.code`, which older API builds
 * do not send (the app then saw UNKNOWN_ERROR), so also recognise the message.
 * Returns `{ feature, plan, message }` or null.
 */
export function featureDisabledInfo(err) {
  if (!err || Number(err.statusCode) !== 403) return null;
  const message = String(err.message || "");
  const m = FEATURE_DISABLED_MESSAGE.exec(message);
  if (err.code !== "FEATURE_DISABLED" && !m) return null;
  return {
    feature: m ? m[1] : null,
    plan: m ? m[2].toLowerCase() : null,
    message,
  };
}

/** The eight groups of an IPv6 address, or null when it is none. */
function ipv6Groups(ip) {
  if (!net.isIPv6(ip)) return null;
  // URL writes every IPv6 address in one canonical form.
  const canonical = new URL(`http://[${ip.split("%")[0]}]`).hostname.slice(1, -1);
  const [head, tail] = canonical.split("::");
  const left = head ? head.split(":") : [];
  if (tail === undefined) return left;
  const right = tail ? tail.split(":") : [];
  return [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
}

/** `raw` as an IP address (::ffff:1.2.3.4 as 1.2.3.4), or null when it is none. */
export function parseIp(raw) {
  const ip = typeof raw === "string" ? raw.trim() : "";
  if (net.isIPv4(ip)) return ip;
  const groups = ipv6Groups(ip);
  if (!groups) return null;
  if (groups.slice(0, 5).every((g) => g === "0") && groups[5] === "ffff") {
    const bytes = groups.slice(6).flatMap((g) => {
      const n = parseInt(g, 16);
      return [n >> 8, n & 255];
    });
    return bytes.join(".");
  }
  return ip.toLowerCase();
}

/**
 * What the limits count as one visitor. An IPv6 connection comes with a whole
 * /64 network (2^64 addresses), so the network counts, not the address.
 */
export function addressKey(ip) {
  const groups = ipv6Groups(ip);
  return groups ? `${groups.slice(0, 4).join(":")}::/64` : ip;
}

const PRIVATE_NETWORKS = new net.BlockList();
for (const [address, prefix] of [
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
]) {
  PRIVATE_NETWORKS.addSubnet(address, prefix, "ipv4");
}
PRIVATE_NETWORKS.addAddress("::1", "ipv6");
PRIVATE_NETWORKS.addSubnet("fc00::", 7, "ipv6");
PRIVATE_NETWORKS.addSubnet("fe80::", 10, "ipv6");

/** True for loopback, private and link-local addresses: where a proxy sits. */
export function isPrivateAddress(ip) {
  return PRIVATE_NETWORKS.check(
    ip.split("%")[0],
    net.isIPv6(ip) ? "ipv6" : "ipv4",
  );
}

/**
 * The visitor's address in one proxy header. Every proxy appends to a list
 * (X-Forwarded-For) and the client may send the beginning of it, so the last
 * public address is the one to believe.
 */
function addressInHeader(value) {
  const list = String(value ?? "")
    .split(",")
    .map(parseIp)
    .filter(Boolean);
  return list.findLast((ip) => !isPrivateAddress(ip)) ?? list.at(-1) ?? null;
}

const PROXY_HEADERS = ["cf-connecting-ip", "x-real-ip", "x-forwarded-for"];

/**
 * Client IP for the limits. A proxy header counts only when it can come from a
 * proxy: `header` (TRUSTED_CLIENT_IP_HEADER) names the one your proxy always
 * sets; without a name the usual ones count, but only on a connection from a
 * private address. A visitor who connects directly cannot choose an address.
 */
export function getClientIp(req, trustProxy = true, header = "") {
  const peer = parseIp(req.socket?.remoteAddress);
  if (trustProxy && (header || !peer || isPrivateAddress(peer))) {
    for (const name of header ? [header] : PROXY_HEADERS) {
      const ip = addressInHeader(req.headers[name]);
      if (ip) return ip;
    }
  }
  return peer ?? "unknown";
}

/** TRUSTED_CLIENT_IP_HEADER as Node spells header names; blank means none. */
export function parseHeaderName(raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  return /^[a-z0-9-]+$/.test(v) ? v : "";
}

/** True for a request the page of another site makes in a visitor's browser. */
function isCrossSite(headers) {
  const site = headers["sec-fetch-site"];
  if (site) return site !== "same-origin";
  // Older browsers and plain HTTP send no Sec-Fetch-Site; programs no Origin.
  if (!headers.origin) return false;
  try {
    return new URL(headers.origin).host !== headers.host;
  } catch {
    return true; // "null": a sandboxed frame or a local file
  }
}

/**
 * Why a request to the API is refused, or null. Without this any web page could
 * make its visitors forge sprites here or hold live streams open, each from an
 * address of their own.
 */
export function apiProblem(method, headers) {
  if (isCrossSite(headers)) {
    return {
      status: 403,
      error: "cross_site",
      message: "Open the demo itself: other websites cannot use it from their pages",
    };
  }
  const type = String(headers["content-type"] ?? "").split(";")[0].trim();
  if (method === "POST" && type.toLowerCase() !== "application/json") {
    return {
      status: 415,
      error: "json_required",
      message: "Send Content-Type: application/json",
    };
  }
  return null;
}

/** True when `full` is `base` itself or lives below it (separator-aware). */
export function isInsideDir(base, full) {
  const rel = path.relative(base, full);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Caps concurrent SSE clients per process and per IP.
 * `acquire(ip)` returns `{ ok: true, release }` or
 * `{ ok: false, status, code, message }` (503 at the process cap, 429 per IP).
 */
export function createSseLimiter({ maxClients = 500, maxPerIp = 10 } = {}) {
  let total = 0;
  /** @type {Map<string, number>} */
  const perIp = new Map();

  return {
    acquire(ip) {
      if (total >= maxClients) {
        return {
          ok: false,
          status: 503,
          code: "sse_capacity",
          message: "Too many live connections on this server, try again shortly",
        };
      }
      const n = perIp.get(ip) || 0;
      if (n >= maxPerIp) {
        return {
          ok: false,
          status: 429,
          code: "sse_per_ip_limit",
          message: "Too many live connections from your address",
        };
      }
      total++;
      perIp.set(ip, n + 1);
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          total--;
          const left = (perIp.get(ip) || 1) - 1;
          if (left <= 0) perIp.delete(ip);
          else perIp.set(ip, left);
        },
      };
    },
    stats() {
      return { clients: total, ips: perIp.size, maxClients, maxPerIp };
    },
  };
}

/**
 * Content-Security-Policy for the bundled UI (public/). The page runs one
 * module script from this origin, one stylesheet from this origin plus the
 * Google Fonts stylesheet and font files, and talks only to this server
 * (fetch + EventSource); it has no inline script, inline style or iframe.
 * Cloudflare Web Analytics, when the zone injects its beacon at the edge, is
 * allowed too (script from static.cloudflareinsights.com, reports to
 * cloudflareinsights.com); without it every page load logged a CSP violation
 * and the zone's analytics silently stopped for this site.
 * Everything else is closed, and no other site may frame it.
 */
export const DEFAULT_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self'",
  "connect-src 'self' https://cloudflareinsights.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * CONTENT_SECURITY_POLICY: blank / unset keeps the default policy; off, false,
 * 0, no or none (any case) send no CSP header (for a proxy that sets its own);
 * any other value replaces the policy. A value Node cannot send as a header
 * (control or non-ASCII characters) falls back to the default instead of
 * failing every request. Returns the policy string, or null for "no header".
 */
export function resolveContentSecurityPolicy(raw) {
  if (raw == null) return DEFAULT_CONTENT_SECURITY_POLICY;
  const v = String(raw).trim();
  if (!v) return DEFAULT_CONTENT_SECURITY_POLICY;
  if (["off", "false", "0", "no", "none"].includes(v.toLowerCase())) {
    return null;
  }
  return /^[\x20-\x7e]+$/.test(v) ? v : DEFAULT_CONTENT_SECURITY_POLICY;
}

/**
 * Headers every response carries: no framing (clickjacking), no MIME
 * sniffing, a trimmed Referer, and the browser features the page never uses
 * switched off. `csp` is the policy string or null (no Content-Security-Policy).
 */
export function securityHeaders(csp = DEFAULT_CONTENT_SECURITY_POLICY) {
  const headers = {
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy":
      "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  };
  if (csp) headers["Content-Security-Policy"] = csp;
  return headers;
}
