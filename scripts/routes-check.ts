/**
 * Offline check of the HTTP layer's limits: whose address the rate limit counts,
 * and that gas-station requests which get no gas don't use up the daily total.
 * Enoki is a stub. No network, no funds.
 *
 *   npx tsx scripts/routes-check.ts
 */
import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";

if (process.env.ROUTES_CHECK_CHILD) {
  // One facilitator, configured by this process's environment.
  const real = globalThis.fetch;
  let enokiUp = false;
  globalThis.fetch = (async (url: any, init: any) => {
    if (!String(url).startsWith("https://api.enoki")) return real(url, init);
    return enokiUp ? Response.json({ data: { bytes: "AA==", digest: "d" } }) : Response.json({ errors: [{ message: "no gas" }] }, { status: 400 });
  }) as typeof fetch;
  const { facilitatorRoutes } = await import("../src/routes.js");
  const srv = http.createServer(async (req, res) => {
    if (req.url === "/enoki-up") { enokiUp = true; return res.end(); }
    if (!(await facilitatorRoutes(req, res))) { res.writeHead(404); res.end(); }
  });
  srv.listen(0, "127.0.0.1", () => process.stdout.write(`port ${(srv.address() as any).port}\n`));
} else {
  let failed = 0;
  const check = (name: string, ok: boolean, got: unknown) => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      got ${JSON.stringify(got)}`}`);
    if (!ok) failed++;
  };
  const start = async (env: Record<string, string>) => {
    const { RENDER, TRUST_PROXY, ENOKI_KEY, ...clean } = process.env;
    const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)], { env: { ...clean, ROUTES_CHECK_CHILD: "1", ...env }, stdio: ["ignore", "pipe", "inherit"] });
    const port = await new Promise<string>((r) => child.stdout.on("data", (d) => { const m = /port (\d+)/.exec(String(d)); if (m) r(m[1]); }));
    const post = async (path: string, body: unknown, xff?: string, cf?: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { ...(xff && { "x-forwarded-for": xff }), ...(cf && { "cf-connecting-ip": cf }) }, body: JSON.stringify(body) })).status;
    return { post, stop: () => child.kill() };
  };
  const rotate = async (env: Record<string, string>, xff: (i: number) => string, cf?: (i: number) => string) => {
    const s = await start({ RATE_LIMIT: "3", ...env });
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push(await s.post("/verify", {}, xff(i), cf?.(i)));
    s.stop();
    return codes.filter((c) => c === 429).length;
  };
  const caps = async () => {
    const s = await start({ ENOKI_KEY: "stub", SPONSOR_GLOBAL_DAILY_CAP: "3", SPONSOR_DAILY_CAP: "2" });
    const ask = (sender: string) => s.post("/gas-station", { sender, transactionKindBytes: "AA==", network: "sui:testnet" });
    const long = await ask("x".repeat(50_000)), short = await ask("not an address");
    const refused = [];
    for (let i = 1; i <= 5; i++) refused.push(await ask(`0x${i}`));
    await s.post("/enoki-up", {});
    const [a, aLong, aAgain] = [await ask("0xa"), await ask("0x" + "a".padStart(64, "0")), await ask("0xA")];
    const [b, c] = [await ask("0xb"), await ask("0xc")];
    s.stop();
    return { long, short, refused, a, aLong, aAgain, b, c };
  };
  const [direct, render, flagged, sameClient, cfMany, cfOne, cfElsewhere, g] = await Promise.all([
    rotate({}, (i) => `10.0.0.${i}`),
    rotate({ RENDER: "true" }, (i) => `10.0.0.${i}`),
    rotate({ TRUST_PROXY: "1" }, (i) => `10.0.0.${i}`),
    rotate({ RENDER: "true" }, (i) => `10.0.0.${i}, 9.9.9.9`),
    rotate({ RENDER: "true" }, () => "10.0.0.1", (i) => `203.0.113.${i}`),
    rotate({ RENDER: "true" }, (i) => `10.0.0.${i}`, () => "203.0.113.1"),
    rotate({ TRUST_PROXY: "1" }, () => "10.0.0.1", (i) => `203.0.113.${i}`),
    caps(),
  ]);
  check("no proxy: changing X-Forwarded-For doesn't dodge the limit", direct === 3, direct);
  check("on Render: each client address has its own limit", render === 0, render);
  check("TRUST_PROXY=1: the same", flagged === 0, flagged);
  check("on Render: only the last hop counts", sameClient === 3, sameClient);
  check("on Render: callers behind the same last hop each have their own limit", cfMany === 0, cfMany);
  check("on Render: one caller through many proxies has one limit", cfOne === 3, cfOne);
  check("not on Render: CF-Connecting-IP doesn't dodge the limit", cfElsewhere === 3, cfElsewhere);
  check("gas station: a sender that isn't an address is refused", g.long === 400 && g.short === 400, g);
  check("gas station: requests that got no gas don't use up the total", g.refused.every((c) => c === 502) && g.a === 200, g);
  check("gas station: one address, however written, has one cap", g.aLong === 200 && g.aAgain === 429, g);
  check("gas station: the global cap still holds", g.b === 200 && g.c === 503, g);
  console.log(failed ? `\n${failed} FAILED` : "\nall passed");
  process.exit(failed ? 1 : 0);
}
