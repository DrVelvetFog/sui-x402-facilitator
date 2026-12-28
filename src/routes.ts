/**
 * Facilitator routes as an importable handler so the Render deploy can mux
 * the facilitator and the demo API onto one service/port (serve-all.ts at the
 * repo root). Returns false when the request isn't ours.
 */
import http from "node:http";
import { NETWORKS } from "./config.js";
import { settle, supported, verify } from "./facilitator.js";
import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";
import { sponsor, executeSponsored, sponsorshipEnabled } from "./enoki.js";

const MAX_BODY = 256 * 1024; // signed Sui tx payloads are ~2–6 KB; be generous
// A typo like "1,000" makes Number() return NaN, and every `> NaN` check is
// false — the limit would silently vanish. Refuse to start instead.
function positiveLimit(name: string, fallback: number): number {
  const v = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(v) || v <= 0) throw new Error(`${name} must be a positive number`);
  return v;
}

const RATE_LIMIT = positiveLimit("RATE_LIMIT", 120); // requests per IP per minute
const buckets = new Map<string, { min: number; n: number }>();

// Client IP = the LAST x-forwarded-for hop — the one our trusted proxy (Render)
// appends from the real socket. Any client-supplied prefix is attacker-
// controlled, so keying the limiter on xff[0] let an attacker bypass it by
// rotating spoofed values. With no proxy in front the whole header is
// attacker-controlled, so it is read only on Render (which sets RENDER) or when
// TRUST_PROXY=1 says there is one; otherwise the socket address is used.
//
// Render itself puts Cloudflare and an internal proxy in front of us, so there
// the last hop can be one that many callers share. Cloudflare sets the caller's
// address in CF-Connecting-IP, so on Render that wins.
const ON_RENDER = process.env.RENDER === "true";
const TRUST_PROXY = process.env.TRUST_PROXY === "1" || ON_RENDER;
function clientIp(req: http.IncomingMessage): string {
  const cf = ON_RENDER ? req.headers["cf-connecting-ip"] : undefined;
  if (typeof cf === "string" && cf.length) return cf;
  const xff = TRUST_PROXY ? req.headers["x-forwarded-for"] : undefined;
  if (typeof xff === "string" && xff.length) {
    const hops = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (hops.length) return hops[hops.length - 1];
  }
  return req.socket.remoteAddress ?? "?";
}

function rateLimited(ip: string): boolean {
  const min = Math.floor(Date.now() / 60_000);
  const b = buckets.get(ip);
  if (b && b.min === min) return ++b.n > RATE_LIMIT;
  // Evict the single oldest entry instead of clearing all — a full clear would
  // reset every IP's count, so a swarm of fresh IPs could wipe the limiter.
  if (buckets.size >= 50_000) { const o = buckets.keys().next().value; if (o !== undefined) buckets.delete(o); }
  buckets.set(ip, { min, n: 1 });
  return false;
}

// Per-sender daily cap on sponsorship — the gas station pays real gas, so an
// open endpoint is a free-gas faucet without this. Mirrors the Acre control.
const SPONSOR_DAILY_CAP = positiveLimit("SPONSOR_DAILY_CAP", 60);
const sponsorCount = new Map<string, { day: number; n: number }>();
function sponsorAllowed(addr: string): boolean {
  const day = Math.floor(Date.now() / 86_400_000);
  const e = sponsorCount.get(addr);
  if (e && e.day === day) { if (e.n >= SPONSOR_DAILY_CAP) return false; e.n++; return true; }
  // Evict oldest rather than clearing all (see rateLimited).
  if (sponsorCount.size >= 50_000) { const o = sponsorCount.keys().next().value; if (o !== undefined) sponsorCount.delete(o); }
  sponsorCount.set(addr, { day, n: 1 });
  return true;
}

// Global daily circuit breaker — the per-sender cap alone doesn't stop a swarm
// of fresh addresses draining the mainnet sponsor wallet's gas. Bounds total
// sponsored txs/day across all senders; tune SPONSOR_GLOBAL_DAILY_CAP per the
// sponsor wallet's funded SUI before flipping the gas station to mainnet.
const SPONSOR_GLOBAL_DAILY_CAP = positiveLimit("SPONSOR_GLOBAL_DAILY_CAP", 1000);
let globalSponsor = { day: 0, n: 0 };
function globalSponsorAllowed(): boolean {
  const day = Math.floor(Date.now() / 86_400_000);
  if (globalSponsor.day !== day) globalSponsor = { day, n: 0 };
  if (globalSponsor.n >= SPONSOR_GLOBAL_DAILY_CAP) return false;
  globalSponsor.n++; return true;
}
/** Give both counts back when a request got no gas, so failed requests can't
 * use up the day's total for everybody. */
function sponsorRefund(addr: string): void {
  const day = Math.floor(Date.now() / 86_400_000);
  const e = sponsorCount.get(addr);
  if (e && e.day === day && e.n > 0) e.n--;
  if (globalSponsor.day === day && globalSponsor.n > 0) globalSponsor.n--;
}

export function json(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type, payment-signature, por-proof",
    "access-control-allow-methods": "POST, GET, OPTIONS",
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) throw new Error("body too large");
  }
  return JSON.parse(raw);
}

export function facilitatorInfo() {
  return {
    service: "sui-x402-facilitator",
    networks: NETWORKS.map((n) => n.id),
    custody: "none — relays the payer's own signed transaction",
    fees: "none",
    terms: "https://github.com/DrVelvetFog/sui-x402-facilitator/blob/main/TERMS.md",
  };
}

/** Handle /supported, /verify, /settle. False = not a facilitator route. */
export async function facilitatorRoutes(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const isVerify = url.pathname === "/verify";
  const isSettle = url.pathname === "/settle";

  if (req.method === "GET" && url.pathname === "/supported") {
    json(res, 200, supported());
    return true;
  }
  if (req.method === "POST" && (isVerify || isSettle)) {
    const ip = clientIp(req);
    if (rateLimited(ip)) { json(res, 429, { error: "rate limited" }); return true; }
    let body: any;
    try { body = await readBody(req); } catch {
      json(res, 400, isVerify
        ? { isValid: false, invalidReason: "invalid_payload" }
        : { success: false, errorReason: "invalid_payload", transaction: "", network: "" });
      return true;
    }
    json(res, 200, isVerify ? await verify(body) : await settle(body));
    return true;
  }
  // Optional gas station (scheme_exact_sui.md): fill gas on a client's partial
  // payment tx via Enoki so agents don't need SUI. Sponsor key pays gas only.
  if (req.method === "POST" && url.pathname === "/gas-station") {
    if (!sponsorshipEnabled()) { json(res, 503, { error: "sponsorship not configured" }); return true; }
    const ip = clientIp(req);
    if (rateLimited(ip)) { json(res, 429, { error: "rate limited" }); return true; }
    let body: any;
    try { body = await readBody(req); } catch { json(res, 400, { error: "invalid_payload" }); return true; }
    const { transactionKindBytes, network, recipients } = body ?? {};
    // One spelling per address, so neither the cap nor the counter's size
    // depends on how the caller writes it.
    const sender = typeof body?.sender === "string" ? normalizeSuiAddress(body.sender) : "";
    if (!isValidSuiAddress(sender) || typeof transactionKindBytes !== "string" || typeof network !== "string") {
      json(res, 400, { error: "sender, transactionKindBytes, network required" }); return true;
    }
    const net = NETWORKS.find((n) => n.id === network);
    if (!net) { json(res, 400, { error: "unsupported network" }); return true; }
    if (!sponsorAllowed(sender)) { json(res, 429, { error: "daily sponsorship limit reached" }); return true; }
    if (!globalSponsorAllowed()) { sponsorCount.get(sender)!.n--; json(res, 503, { error: "sponsorship temporarily unavailable" }); return true; }
    // Allow-list the payer plus any declared payees so Enoki permits the payment
    // recipient. The caller scopes its own payees; gas spend is capped above.
    const allowed = [sender, ...(Array.isArray(recipients) ? recipients.filter((r: unknown) => typeof r === "string") : [])];
    try {
      json(res, 200, await sponsor(net.id.split(":")[1], transactionKindBytes, sender, allowed));
    } catch (e: any) {
      sponsorRefund(sender);
      json(res, 502, { error: String(e?.message ?? e) });
    }
    return true;
  }
  // Execute half of the gas station: the client signs the sponsored bytes from
  // /gas-station, then posts {digest, signature} here. Enoki adds the sponsor
  // signature it already holds for `digest` and broadcasts. Key pays gas only.
  if (req.method === "POST" && url.pathname === "/gas-station/execute") {
    if (!sponsorshipEnabled()) { json(res, 503, { error: "sponsorship not configured" }); return true; }
    const ip = clientIp(req);
    if (rateLimited(ip)) { json(res, 429, { error: "rate limited" }); return true; }
    let body: any;
    try { body = await readBody(req); } catch { json(res, 400, { error: "invalid_payload" }); return true; }
    const { digest, signature } = body ?? {};
    if (typeof digest !== "string" || typeof signature !== "string") {
      json(res, 400, { error: "digest, signature required" }); return true;
    }
    try {
      json(res, 200, { digest: await executeSponsored(digest, signature) });
    } catch (e: any) {
      json(res, 502, { error: String(e?.message ?? e) });
    }
    return true;
  }
  return false;
}
