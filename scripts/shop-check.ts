/**
 * examples/shop.mjs against a stand-in facilitator: it must deliver exactly once
 * per payment, including when the facilitator's answer is late, lost or unclear.
 * Offline; run with `tsx scripts/shop-check.ts`.
 */
import http from "node:http";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` — ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
};
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
const decode = (h: string | null) => (h ? JSON.parse(Buffer.from(h, "base64").toString()) : null);

const NET = "sui:testnet", USDC = "0xaa::usdc::USDC", PAY_TO = `0x${"1".repeat(64)}`;
const ok = (id: string) => ({ success: true, transaction: `D-${id}`, network: NET, payer: "0xb" });
const no = (errorReason: string, id = "") => ({ success: false, errorReason, transaction: id && `D-${id}`, network: NET, payer: "0xb" });

// Per payment id: the settle answers to give, in order. "lost" drops the connection.
const script: Record<string, (object | "lost")[]> = {};
const refuse = new Set<string>();
const calls: string[] = [];
let last: any;
let down = false;
const facilitator = http.createServer(async (req, res) => {
  const say = (o: unknown) => res.end(JSON.stringify(o));
  if (req.url === "/supported") return say({ kinds: [{ scheme: "exact", network: NET, extra: { usdc: USDC } }] });
  let raw = "";
  for await (const c of req) raw += c;
  last = JSON.parse(raw);
  const id = last.paymentPayload.payload.transaction;
  calls.push(`${req.url} ${id}`);
  if (down) return void res.writeHead(500).end("{}");
  if (req.url === "/verify") return say(refuse.has(id) ? { isValid: false, invalidReason: "nope" } : { isValid: true, payer: "0xb" });
  const next = script[id]?.shift() ?? no("duplicate_settlement", id);
  return next === "lost" ? void req.socket.destroy() : say(next);
});
await new Promise<void>((r) => facilitator.listen(0, r));
const facilitatorUrl = `http://localhost:${(facilitator.address() as AddressInfo).port}`;

const free = http.createServer();
await new Promise<void>((r) => free.listen(0, r));
const PORT = String((free.address() as AddressInfo).port);
await new Promise((r) => free.close(r));
const shop = spawn(process.execPath, ["examples/shop.mjs"], {
  env: { PATH: process.env.PATH, PAY_TO, PORT, FACILITATOR_URL: facilitatorUrl }, stdio: ["ignore", "pipe", "ignore"],
});
await new Promise<void>((resolve, reject) => {
  shop.stdout.once("data", () => resolve());
  shop.once("exit", (code) => reject(new Error(`the shop stopped: ${code}`)));
});

async function buy(id?: string, header?: string) {
  const h = header ?? (id && encode({ x402Version: 2, payload: { transaction: id, signature: "s" } }));
  const r = await fetch(`http://localhost:${PORT}/report`, h ? { headers: { "PAYMENT-SIGNATURE": h } } : {});
  const body: any = await r.json();
  return { status: r.status, got: "report" in body, body, terms: decode(r.headers.get("payment-required")), receipt: decode(r.headers.get("payment-response")) };
}
const count = (call: string) => calls.filter((c) => c === call).length;

try {
  const ask = await buy();
  const want = { scheme: "exact", network: NET, amount: "10000", asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: {} };
  check("no payment: 402 with the price", ask.status === 402 && !ask.got && ask.terms?.x402Version === 2 && JSON.stringify(ask.terms.accepts) === JSON.stringify([want]), ask);
  const junk = await Promise.all([buy(undefined, "%%%"), buy(undefined, encode(null)), buy(undefined, encode({ payload: {} }))]);
  check("junk payments: 402, facilitator never asked", junk.every((j) => j.status === 402 && !j.got) && calls.length === 0, junk);

  refuse.add("bad");
  const bad = await buy("bad");
  check("refused at verify: nothing delivered or settled", bad.status === 402 && !bad.got && count("/settle bad") === 0, bad);

  script.good = [ok("good")];
  const good = await buy("good");
  check("paid: delivered with a receipt", good.status === 200 && good.got && good.receipt?.transaction === "D-good", good);
  check("the shop's own price is what gets enforced", JSON.stringify(last.paymentRequirements) === JSON.stringify(want), last);
  const again = await buy("good");
  check("same payment again: refused", again.status === 402 && !again.got, again);

  script.race = [ok("race")];
  const race = await Promise.all([buy("race"), buy("race"), buy("race")]);
  check("same payment three times at once: delivered once", race.filter((r) => r.got).length === 1, race.map((r) => r.status));

  script.fail = [no("transaction_failed", "fail")];
  const fail = await buy("fail");
  check("settle fails: nothing delivered, reason given", fail.status === 402 && !fail.got && fail.receipt?.errorReason === "transaction_failed", fail);

  script.used = [no("duplicate_settlement", "used")];
  const used = await buy("used");
  check("already used elsewhere: refused", used.status === 402 && !used.got, used);

  // Slow paths, side by side.
  script.pending = [no("settlement_pending", "pending"), ok("pending")];
  script.lost = ["lost"]; // it went through, but the answer never arrived
  script.unclear = [no("settlement_pending", "unclear"), no("settlement_pending", "unclear"), no("settlement_pending", "unclear"), ok("unclear")];
  const [pending, lost, unclear] = await Promise.all([buy("pending"), buy("lost"), buy("unclear")]);
  check("pending, then settled: delivered", pending.status === 200 && pending.got, pending);
  check("answer lost, payment went through: delivered", lost.status === 200 && lost.receipt?.transaction === "D-lost", lost);
  check("still unknown: 503, told to resend the same payment", unclear.status === 503 && !unclear.got && /same PAYMENT-SIGNATURE/.test(unclear.body.error), unclear);
  refuse.add("unclear"); // by now verify would say "already executed"
  const resent = await buy("unclear");
  check("resent: delivered without paying twice", resent.status === 200 && resent.got, resent);
  const more = await Promise.all([buy("unclear"), buy("lost"), buy("pending")]);
  check("and only once each", more.every((m) => m.status === 402 && !m.got), more.map((m) => m.status));

  down = true;
  const off = await buy("off");
  check("facilitator down: nothing delivered or settled", off.status === 502 && !off.got && count("/settle off") === 0, off);
} finally {
  shop.kill();
  facilitator.close();
}
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
