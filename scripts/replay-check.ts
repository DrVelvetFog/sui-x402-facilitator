/**
 * Offline check that one payment can't succeed twice, and of what callers are
 * told when nodes misbehave. Runs verify/settle over real gRPC-web against
 * stand-in Sui nodes on localhost. No network, no funds.
 *
 * A "restart" is a fresh copy of the facilitator module: empty memory, same nodes.
 *
 *   npx tsx scripts/replay-check.ts
 */
import http from "node:http";
import { GrpcTypes } from "@mysten/sui/grpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction, TransactionDataBuilder } from "@mysten/sui/transactions";
import { toBase64 } from "@mysten/sui/utils";

const SUI = "0x2::sui::SUI";
const PAY_TO = "0x" + "ab".repeat(32);
const DIGEST = "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S"; // any valid base58 32-byte digest
const payer = new Ed25519Keypair();

// --- the stand-in chain: digest -> when it executed. Nodes share it. ---
const chain = new Map<string, number>();
type Mode = "ok" | "down" | "http404" | "denied" | "refuses" | "expired" | "drops" | "no-time";
interface Node { mode: Mode; indexed: Set<string>; calls: string[]; url: string }

function executed(digest: string, withTime: boolean) {
  const at = chain.get(digest) ?? 0;
  return GrpcTypes.ExecutedTransaction.create({
    digest,
    transaction: {
      sender: payer.toSuiAddress(),
      kind: { data: { oneofKind: "programmableTransaction", programmableTransaction: { inputs: [], commands: [] } } },
      gasPayment: { objects: [], owner: payer.toSuiAddress(), price: 1000n, budget: 1n },
    },
    effects: { status: { success: true } },
    balanceChanges: [{ address: PAY_TO, coinType: SUI, amount: "10000" }],
    ...(withTime ? { checkpoint: 1n, timestamp: { seconds: BigInt(Math.floor(at / 1000)), nanos: (at % 1000) * 1_000_000 } } : {}),
  });
}
async function node(mode: Mode = "ok"): Promise<Node> {
  const n: Node = { mode, indexed: new Set(), calls: [], url: "" };
  const srv = http.createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const p of req) parts.push(p as Buffer);
    const raw = Buffer.concat(parts); // 5-byte frame header, then the message
    const msg = (/-text/.test(req.headers["content-type"] ?? "") ? Buffer.from(raw.toString(), "base64") : raw).subarray(5);
    const method = req.url!.split("/").pop()!;
    n.calls.push(method);
    const frame = (flag: number, b: Uint8Array) => { const h = Buffer.alloc(5); h[0] = flag; h.writeUInt32BE(b.length, 1); return Buffer.concat([h, b]); };
    const fail = (code: number, message: string) => { res.writeHead(200, { "content-type": "application/grpc-web+proto", "grpc-status": String(code), "grpc-message": message }); res.end(); };
    const reply = (b: Uint8Array) => { res.writeHead(200, { "content-type": "application/grpc-web+proto" }); res.end(Buffer.concat([frame(0, b), frame(0x80, Buffer.from("grpc-status:0\r\n"))])); };
    if (n.mode === "down") return req.socket.destroy();
    if (n.mode === "http404") { res.writeHead(404); return res.end(); }
    if (n.mode === "denied") return fail(7, "key expired");
    if (method === "GetEpoch") return reply(GrpcTypes.GetEpochResponse.toBinary(GrpcTypes.GetEpochResponse.create({ epoch: { epoch: 100n } })));
    if (method === "SimulateTransaction") {
      if (n.mode === "expired") return fail(13, "Transaction Expired");
      return reply(GrpcTypes.SimulateTransactionResponse.toBinary(GrpcTypes.SimulateTransactionResponse.create({ transaction: executed("sim", false) })));
    }
    if (method === "ExecuteTransaction") {
      const bytes = GrpcTypes.ExecuteTransactionRequest.fromBinary(msg).transaction!.bcs!.value!;
      const d = TransactionDataBuilder.getDigestFromBytes(bytes);
      if (n.mode === "refuses") return fail(3, "object version is stale");
      if (!chain.has(d)) chain.set(d, Date.now()); // a repeat gets the original result back
      if (n.mode !== "drops") n.indexed.add(d);
      if (n.mode === "drops") return req.socket.destroy(); // it landed, but we never hear
      return reply(GrpcTypes.ExecuteTransactionResponse.toBinary(GrpcTypes.ExecuteTransactionResponse.create({ transaction: executed(d, false) })));
    }
    if (method === "BatchGetObjects") { // every coin is still at the version payment() signs
      const objects = GrpcTypes.BatchGetObjectsRequest.fromBinary(msg).requests.map(({ objectId }) =>
        ({ result: { oneofKind: "object" as const, object: { objectId, version: 1n, digest: DIGEST, objectType: "0x2::coin::Coin<0x2::sui::SUI>", owner: { kind: 1, address: payer.toSuiAddress() } } } }));
      return reply(GrpcTypes.BatchGetObjectsResponse.toBinary(GrpcTypes.BatchGetObjectsResponse.create({ objects })));
    }
    const d = GrpcTypes.GetTransactionRequest.fromBinary(msg).digest!;
    if (!n.indexed.has(d)) return fail(5, `Transaction ${d} not found`);
    reply(GrpcTypes.GetTransactionResponse.toBinary(GrpcTypes.GetTransactionResponse.create({ transaction: executed(d, n.mode !== "no-time") })));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  n.url = `http://127.0.0.1:${(srv.address() as any).port}`;
  return n;
}

let copies = 0;
process.env.STARTUP_HOLD_MS = "0"; // read by each copy as it loads; 11 and 12 use the default
async function facilitator(...nodes: Node[]): Promise<{ verify: any; settle: any }> {
  const { NETWORKS } = await import("../src/config.js");
  NETWORKS[0].rpcUrls = nodes.map((x) => x.url);
  return import(`../src/facilitator.js?copy=${++copies}`);
}
let nonce = 0;
async function payment(amount: unknown = "10000") {
  const tx = new Transaction();
  tx.setSender(payer.toSuiAddress());
  tx.setGasPayment([{ objectId: "0x" + "cd".repeat(32), version: "1", digest: DIGEST }]);
  tx.setGasBudget(3_000_000);
  tx.setGasPrice(1000);
  tx.setExpiration({ ValidDuring: { minEpoch: "100", maxEpoch: "101", minTimestamp: null, maxTimestamp: null, chain: DIGEST, nonce: ++nonce } });
  const [coin] = tx.splitCoins(tx.gas, [10_000n]);
  tx.transferObjects([coin], PAY_TO);
  const bytes = await tx.build();
  const { signature } = await payer.signTransaction(bytes);
  const req = { scheme: "exact", network: "sui:testnet", amount, asset: SUI, payTo: PAY_TO, maxTimeoutSeconds: 5, extra: {} };
  const body = { x402Version: 2, paymentPayload: { x402Version: 2, accepted: req, payload: { transaction: toBase64(bytes), signature } }, paymentRequirements: req };
  return { body, digest: TransactionDataBuilder.getDigestFromBytes(bytes) };
}

console.log = ((log) => (...a: unknown[]) => { if (/^(PASS|FAIL|\n)/.test(String(a[0]))) log(...a); })(console.log);
console.warn = console.error = () => {};
let failed = 0;
function check(name: string, ok: boolean, got: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      got ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
}
const isDup = (r: any, digest: string) => r.success === false && r.errorReason === "duplicate_settlement" && r.transaction === digest;
const MINUTE = 60_000;

// 1. The reported case: settled a while ago, restarted, first node is behind.
{
  const [behind, knows] = [await node(), await node()];
  const p = await payment();
  chain.set(p.digest, Date.now() - MINUTE); knows.indexed.add(p.digest);
  const f = await facilitator(behind, knows);
  const v = await f.verify(p.body);
  check("behind + a node that knows: verify says already executed", v.isValid === false && v.invalidReason.endsWith("already_executed"), v);
  const s = await f.settle(p.body);
  check("behind + a node that knows: settle says duplicate, no broadcast", isDup(s, p.digest) && !behind.calls.includes("ExecuteTransaction"), s);
}
// 2. The same with only one node, which is how the hosted service runs.
{
  const only = await node();
  const p = await payment();
  chain.set(p.digest, Date.now() - MINUTE);
  const f = await facilitator(only);
  const s = await f.settle(p.body);
  check("single node that is behind: settle says duplicate", isDup(s, p.digest), s);
  const again = await f.settle(p.body);
  check("and still does when asked again", isDup(again, p.digest), again);
}
// 3. The repeat's own broadcast ends in doubt; its retry must not turn into a success.
{
  const only = await node("drops");
  const p = await payment();
  chain.set(p.digest, Date.now() - MINUTE);
  const f = await facilitator(only);
  const first = await f.settle(p.body);
  only.mode = "ok"; only.indexed.add(p.digest);
  const retry = await f.settle(p.body);
  check("old payment, broadcast in doubt: pending, then duplicate", first.errorReason === "settlement_pending" && isDup(retry, p.digest), { first, retry });
}
// 4. New payments still work, whatever the backup does.
for (const mode of ["ok", "down", "denied", "http404"] as Mode[]) {
  const [a, b] = [await node(), await node(mode)];
  const p = await payment();
  const f = await facilitator(a, b);
  const v = await f.verify(p.body), s = await f.settle(p.body), again = await f.settle(p.body);
  check(`new payment settles once, backup ${mode}`, v.isValid === true && s.success === true && isDup(again, p.digest), { v, s, again });
}
// 5. A first node that refuses us is passed over.
{
  const p = await payment();
  const s = await (await facilitator(await node("denied"), await node())).settle(p.body);
  check("first node denies access: the second settles it", s.success === true, s);
}
// 6. A lost broadcast answer still reconciles to a success on retry.
{
  const only = await node("drops");
  const p = await payment();
  const f = await facilitator(only);
  const first = await f.settle(p.body);
  only.mode = "down";
  const down = await f.settle(p.body);
  only.mode = "ok"; only.indexed.add(p.digest);
  const retry = await f.settle(p.body), again = await f.settle(p.body);
  check("new payment, answer lost: pending, survives an outage, then success once",
    first.errorReason === "settlement_pending" && down.errorReason === "unexpected_settle_error" && retry.success === true && isDup(again, p.digest), { first, down, retry, again });
}
// 7. A proxy's 404 is not "never executed".
{
  const p = await payment();
  const f = await facilitator(await node("http404"));
  const v = await f.verify(p.body), s = await f.settle(p.body);
  check("HTTP 404 on the lookup fails closed", v.invalidReason?.endsWith("verification_error") && s.errorReason === "unexpected_settle_error", { v, s });
}
// 8. A node's refusal, and no node at all, are told apart.
{
  const refusing = await node("refuses");
  const p = await payment();
  const f = await facilitator(refusing);
  const s = await f.settle(p.body);
  check("broadcast refused as invalid: transaction_failed, not pending", s.errorReason === "transaction_failed" && s.transaction === p.digest, s);
  refusing.mode = "ok";
  const later = await f.settle(p.body);
  check("and a later try is judged afresh", later.success === true, later);

  // Unless an earlier try is still in doubt: that one may have landed.
  const doubtful = await node("drops");
  const d = await payment();
  const h = await facilitator(doubtful);
  const lost = await h.settle(d.body);
  doubtful.mode = "refuses";
  const refused = [await h.settle(d.body), await h.settle(d.body)];
  doubtful.mode = "ok"; doubtful.indexed.add(d.digest);
  const landed = await h.settle(d.body), repeat = await h.settle(d.body);
  check("refused while an earlier try is in doubt: stays pending, then success once",
    [lost, ...refused].every((r) => r.errorReason === "settlement_pending" && r.transaction === d.digest) && landed.success === true && isDup(repeat, d.digest),
    { lost, refused, landed, repeat });

  const q = await payment();
  const expired = await (await facilitator(await node("expired"), await node("down"))).verify(q.body);
  check("node says expired: simulation_failed", expired.invalidReason?.endsWith("simulation_failed"), expired);
  const flaky = await node();
  const g = await facilitator(flaky);
  const real = http.Server.prototype.emit; // drop only the simulate call
  http.Server.prototype.emit = function (this: any, ev: string, ...a: any[]) {
    if (ev === "request" && a[0].url.endsWith("SimulateTransaction")) { a[0].socket.destroy(); return true; }
    return (real as any).call(this, ev, ...a);
  } as any;
  const v = await g.verify(q.body), s2 = await g.settle(q.body);
  http.Server.prototype.emit = real;
  check("no node can simulate: our error, not the payment's", v.invalidReason?.endsWith("verification_error") && s2.errorReason === "unexpected_settle_error", { v, s2 });
  const ok = await g.settle(q.body);
  check("and trying again works", ok.success === true, ok);
}
// 9. Without an on-chain time the check can't run; the payment still settles.
{
  const p = await payment();
  const s = await (await facilitator(await node("no-time"))).settle(p.body);
  check("node gives no on-chain time: new payment still settles", s.success === true, s);
}
// 10. Amounts are positive integer strings and nothing else.
for (const amount of [" 10000 ", "+10000", "010000", "0x2710", 10000, "0", "-1", "", "1e4", "10000\n"]) {
  const p = await payment(amount);
  const f = await facilitator(await node());
  const v = await f.verify(p.body), s = await f.settle(p.body);
  check(`amount ${JSON.stringify(amount)} refused`, v.invalidReason === "invalid_payment_requirements" && s.errorReason === "invalid_payment_requirements", { v, s });
}

// 11. A deploy: the old process and the new one get the same payment.
{
  const nodes = await Promise.all([node(), node(), node(), node()]);
  const [p, q, r] = [await payment(), await payment(), await payment()];
  const old = await facilitator(nodes[0]);
  const noHold = await facilitator(nodes[1]);
  delete process.env.STARTUP_HOLD_MS;
  const behind = await facilitator(nodes[2]);
  const [a, b] = await Promise.all([old.settle(p.body), noHold.settle(p.body)]);
  check("without the hold, both report success (what it is for)", a.success && b.success, { a, b });

  const t = Date.now();
  const [c, d, dAgain, fresh] = await Promise.all([
    old.settle(q.body), behind.settle(q.body), behind.settle(q.body), behind.settle(r.body),
  ]);
  const ms = Date.now() - t;
  check("same moment, new process's node is behind: one success", c.success === true && isDup(d, q.digest), { c, d });
  check("a second request during the hold is a duplicate too", isDup(dAgain, q.digest), dAgain);
  check("a new payment during the hold still settles", fresh.success === true, fresh);
  check("the hold is about 6 seconds", ms >= 6_000 && ms < 8_000, ms);

  // 12. Once a process has been up for a minute it settles at once.
  const now = Date.now;
  Date.now = () => now() - 61_000;
  const warm = await facilitator(nodes[3]);
  Date.now = now;
  const s = await payment(), t2 = Date.now(), done = await warm.settle(s.body);
  check("after the first minute there is no hold", done.success === true && Date.now() - t2 < 2_000, { done, ms: Date.now() - t2 });
}

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
