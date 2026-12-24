/**
 * Offline check that a hung RPC endpoint is given up on (security report #3,
 * finding C: the SDK ignores a constructor `timeout`, so nothing had a deadline).
 *
 * Runs FailoverRpc against local servers that accept a call and never finish
 * it, with a backup that answers at once, and checks that a broken or hung
 * backup never sinks a new payment. No network, no funds.
 *
 *   npx tsx scripts/rpc-timeout-check.ts
 */
import http from "node:http";

process.env.RPC_TIMEOUT_MS = "500"; // read when rpc.ts loads
const { FailoverRpc } = await import("../src/rpc.js");

async function server(handler: http.RequestListener) {
  const s = { hits: 0, url: "" };
  const srv = http.createServer((req, res) => { s.hits++; handler(req, res); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  s.url = `http://127.0.0.1:${(srv.address() as any).port}`;
  return s;
}
const silent = () => server(() => {});
const stallsMidReply = () => server((_q, res) => {
  res.writeHead(200, { "content-type": "application/grpc-web+proto" });
  res.write(Buffer.from([0, 0, 0, 0, 50, 1])); // announces 50 bytes, sends 1
});
const DIGEST = "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S";
// Answers every call with gRPC NOT_FOUND: a real answer, and a deterministic one.
const answers = () => server((_q, res) => {
  res.writeHead(200, { "content-type": "application/grpc-web+proto", "grpc-status": "5", "grpc-message": `Transaction ${DIGEST} not found` });
  res.end();
});

let failed = 0;
function check(name: string, ok: boolean, got: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      got ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
}
const HUNG = Symbol("still hanging");
async function timed(op: Promise<unknown>) {
  const t = Date.now();
  const out = await Promise.race([
    op.then((v) => ({ v }), (e) => ({ e: String(e?.code ?? e?.name ?? e) })),
    new Promise((r) => setTimeout(() => r(HUNG), 5_000)),
  ]);
  return { out: out as any, ms: Date.now() - t };
}
const calls: Record<string, (r: InstanceType<typeof FailoverRpc>) => Promise<unknown>> = {
  getTransactionBlock: (r) => r.getTransactionBlock({ digest: DIGEST }),
  dryRunTransactionBlock: (r) => r.dryRunTransactionBlock({ transactionBlock: new Uint8Array([1]) }),
  executeTransactionBlock: (r) => r.executeTransactionBlock({ transactionBlock: new Uint8Array([1]), signature: "AA==" }),
  getCurrentEpoch: (r) => r.getCurrentEpoch(),
  waitForTransaction: (r) => r.waitForTransaction({ digest: DIGEST, timeout: 60_000 }),
};

for (const [kind, make] of [["silent", silent], ["stalls mid-reply", stallsMidReply]] as const) {
  for (const [name, call] of Object.entries(calls)) {
    const [hung, backup] = [await make(), await answers()];
    const only = await timed(call(new FailoverRpc([hung.url], "testnet")));
    check(`${kind}: ${name} alone gives up`, only.out !== HUNG && !!only.out.e && only.ms >= 400 && only.ms < 1_500, only);
    const both = await timed(call(new FailoverRpc([hung.url, backup.url], "testnet")));
    check(`${kind}: ${name} moves to the backup`, both.out !== HUNG && backup.hits > 0 && both.ms < 2_500, { ...both, hits: backup.hits });
  }
}

// A lookup that times out everywhere must throw, never read as "not executed".
const dead = await silent();
const miss = await timed(new FailoverRpc([dead.url], "testnet").getTransactionBlock({ digest: DIGEST }));
check("timed-out lookup throws, is not a miss", !!miss.out.e, miss);

// The hung endpoint is skipped for a while, then still used if nothing else works.
const [slow, good] = [await silent(), await answers()];
const r = new FailoverRpc([slow.url, good.url], "testnet");
await timed(r.getTransactionBlock({ digest: DIGEST }));
const second = await timed(r.getTransactionBlock({ digest: DIGEST }));
check("next call goes straight to the backup", second.ms < 300 && slow.hits === 1 && good.hits === 2, { ...second, slow: slow.hits, good: good.hits });

// Every node is asked about a digest, but one that is down is passed over.
const [healthy, broken] = [await answers(), await server((q) => q.socket.destroy())];
const fresh = await timed(new FailoverRpc([healthy.url, broken.url], "testnet").getTransactionBlock({ digest: DIGEST }));
check("new payment is a miss even if the backup is broken", fresh.out.v === null && broken.hits > 0 && fresh.ms < 300, { ...fresh, broken: broken.hits });
const hungBackup = await timed(new FailoverRpc([healthy.url, (await silent()).url], "testnet").getTransactionBlock({ digest: DIGEST }));
check("new payment is a miss even if the backup hangs", hungBackup.out.v === null && hungBackup.ms < 2_500, hungBackup);

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
