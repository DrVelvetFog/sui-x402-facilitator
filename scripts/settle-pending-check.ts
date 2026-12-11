/**
 * Offline check for the settlement_pending path (x402 #3214 / #3082).
 *
 * Mocks the RPC layer (no network, no funds) and signs real payment bytes:
 *   1. broadcast acknowledged, then finality wait AND digest lookup fail
 *      -> settlement_pending with the digest and payer
 *   2. the resource server's one retry, tx has landed -> success
 *   3. a further settle of the same payment -> duplicate_settlement
 *   4. control: an already-landed payment never answered pending -> duplicate_settlement
 *   5. retry while the tx still hasn't landed -> re-broadcasts the same bytes, success
 *   6. bytes that aren't a Sui transaction -> refused without an RPC lookup
 *
 *   npx tsx scripts/settle-pending-check.ts
 */
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction, TransactionDataBuilder } from "@mysten/sui/transactions";
import { toBase64 } from "@mysten/sui/utils";
import { settle } from "../src/facilitator.js";
import { FailoverRpc } from "../src/rpc.js";

const NETWORK = "sui:testnet";
const SUI = "0x2::sui::SUI";
const AMOUNT = 10_000n;
const PAY_TO = "0x" + "ab".repeat(32);
const DIGEST = "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S"; // any valid base58 32-byte digest
const payer = new Ed25519Keypair();

async function payment(nonce: number) {
  const tx = new Transaction();
  tx.setSender(payer.toSuiAddress());
  tx.setGasPayment([{ objectId: "0x" + "cd".repeat(32), version: "1", digest: DIGEST }]);
  tx.setGasBudget(3_000_000);
  tx.setGasPrice(1000);
  tx.setExpiration({ ValidDuring: { minEpoch: "100", maxEpoch: "101", minTimestamp: null, maxTimestamp: null, chain: DIGEST, nonce } });
  const [coin] = tx.splitCoins(tx.gas, [AMOUNT]);
  tx.transferObjects([coin], PAY_TO);
  const bytes = await tx.build();
  const { signature } = await payer.signTransaction(bytes);
  const req = { scheme: "exact", network: NETWORK, amount: AMOUNT.toString(), asset: SUI, payTo: PAY_TO, maxTimeoutSeconds: 5, extra: {} };
  return {
    digest: TransactionDataBuilder.getDigestFromBytes(bytes),
    body: {
      x402Version: 2,
      paymentPayload: { x402Version: 2, resource: { url: "https://example.com/r", description: "", mimeType: "application/json" }, accepted: req, payload: { transaction: toBase64(bytes), signature } },
      paymentRequirements: req,
    } as any,
  };
}

const credit = [{ owner: { AddressOwner: PAY_TO }, coinType: SUI, amount: AMOUNT.toString() }];
const landed = (digest: string) => ({ digest, transaction: { data: { sender: payer.toSuiAddress() } }, effects: { status: { status: "success" } }, balanceChanges: credit });

// Mocked chain state, driven per scenario.
const chain = { onChain: new Set<string>(), lookupThrows: false, waitThrows: false, executes: 0, lookups: 0 };
const P = FailoverRpc.prototype as any;
P.getTransactionBlock = async ({ digest }: { digest: string }) => {
  chain.lookups++;
  if (chain.lookupThrows) throw new Error("lookup unavailable");
  return chain.onChain.has(digest) ? landed(digest) : null;
};
P.dryRunTransactionBlock = async () => ({ effects: { status: { status: "success" } }, balanceChanges: credit });
P.getCurrentEpoch = async () => 100n;
P.executeTransactionBlock = async ({ transactionBlock }: { transactionBlock: Uint8Array }) => {
  chain.executes++;
  const digest = TransactionDataBuilder.getDigestFromBytes(transactionBlock);
  return { digest, effects: { status: { status: "success" } }, balanceChanges: credit };
};
P.waitForTransaction = async ({ digest }: { digest: string }) => {
  if (chain.waitThrows) {
    chain.lookupThrows = true; // the node is unreachable for the rest of this settle
    throw new Error("confirmation timeout");
  }
  chain.onChain.add(digest);
  return landed(digest);
};

let failed = 0;
function check(name: string, ok: boolean, got: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      got ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
}

// 1-3: pending, then the retry after the tx landed, then a duplicate.
const a = await payment(1);
chain.waitThrows = true;
const r1 = await settle(a.body);
check("ambiguous broadcast -> settlement_pending with digest + payer",
  r1.success === false && r1.errorReason === "settlement_pending" && r1.transaction === a.digest && (r1 as any).payer === payer.toSuiAddress(), r1);

chain.waitThrows = false; chain.lookupThrows = false; chain.onChain.add(a.digest);
const executesBefore = chain.executes;
const r2 = await settle(a.body);
check("retry after it landed -> success, no re-broadcast",
  r2.success === true && r2.transaction === a.digest && chain.executes === executesBefore, r2);

const r3 = await settle(a.body);
check("third settle -> duplicate_settlement", r3.success === false && r3.errorReason === "duplicate_settlement", r3);

// 4: control — landed payment that was never pending stays a duplicate.
const b = await payment(2);
chain.onChain.add(b.digest);
const r4 = await settle(b.body);
check("landed, never pending -> duplicate_settlement", r4.success === false && r4.errorReason === "duplicate_settlement", r4);

// 5: retry while still not on-chain re-broadcasts the same bytes and settles.
const c = await payment(3);
chain.waitThrows = true;
const r5a = await settle(c.body);
chain.waitThrows = false; chain.lookupThrows = false;
const r5b = await settle(c.body);
const r5c = await settle(c.body);
check("retry before landing -> settles", r5a.errorReason === "settlement_pending" && r5b.success === true && r5b.transaction === c.digest, { r5a, r5b });
check("then duplicate_settlement", r5c.success === false && r5c.errorReason === "duplicate_settlement", r5c);

// 6: base64 that isn't a Sui transaction is refused before any RPC call.
const d = await payment(4);
d.body.paymentPayload.payload.transaction = toBase64(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
const lookupsBefore = chain.lookups;
const r6 = await settle(d.body);
check("undecodable bytes -> could_not_be_decoded, no RPC lookup",
  r6.success === false && r6.errorReason === "invalid_exact_sui_payload_transaction_could_not_be_decoded" && chain.lookups === lookupsBefore, { r6, lookups: chain.lookups - lookupsBefore });

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
