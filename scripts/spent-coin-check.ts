/**
 * /verify must refuse a payment when one of its coins has been spent by another
 * transaction since it was signed. A simulation doesn't notice: it loads the
 * coin as it was. Runs the code in src/ against testnet, about 15 seconds:
 *
 *   npx tsx scripts/spent-coin-check.ts
 *
 * Needs testnet SUI in .secrets/e2e-payer.key. It only moves the payer's own
 * coins around, so it costs nothing but gas.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { toBase64 } from "@mysten/sui/utils";
import { verify } from "../src/facilitator.js";
import { FailoverRpc } from "../src/rpc.js";

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` — ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
};

// 1. Nodes that are behind, played by a stand-in: each look answers the next entry.
const URL = "https://fullnode.testnet.sui.io:443";
type Answer = string | null; // the coin's current version, or null when the node doesn't know it
async function look(...answers: Answer[]) {
  const rpc = new FailoverRpc([URL], "testnet");
  let looks = 0;
  (rpc as any).clients = [{
    getObjects: async () => {
      const version = answers[looks++];
      return { objects: [version === null ? Object.assign(new Error("gone"), { reason: "notFound" }) : { version }] };
    },
  }];
  return { spent: (await rpc.findSpent([{ objectId: "0xc", version: "10" }])) === "0xc", looks };
}
const [same, newer, older, late, gone, unknownThenNewer] = await Promise.all([
  look("10"), look("11"), look("9"), look(null, "10"), look(null, null), look(null, "11"),
]);
check("same version: unspent", !same.spent && same.looks === 1, same);
check("newer version: spent", newer.spent, newer);
check("a node that is behind shows an older version: unspent", !older.spent, older);
check("a coin the node hasn't seen yet: unspent after a second look", !late.spent && late.looks === 2, late);
check("missing on both looks: spent", gone.spent && gone.looks === 2, gone);
check("missing, then newer: spent", unknownThenNewer.spent, unknownThenNewer);
const down = new FailoverRpc([URL, URL], "testnet");
(down as any).clients = [
  { getObjects: async () => ({ objects: [Object.assign(new Error("internal"), { reason: "unknown" })] }) },
  { getObjects: async () => ({ objects: [{ version: "11" }] }) },
];
check("a node that can't say: the next one is asked", (await down.findSpent([{ objectId: "0xc", version: "10" }])) === "0xc", null);

// 2. Real payments on testnet.
const SUI = "0x2::sui::SUI";
const keyFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".secrets", "e2e-payer.key");
const payer = Ed25519Keypair.fromSecretKey(fs.readFileSync(keyFile, "utf8").trim());
const me = payer.toSuiAddress();
const payTo = new Ed25519Keypair().toSuiAddress();
const client = new SuiGrpcClient({ network: "testnet", baseUrl: URL });

type Coin = { objectId: string; version: string; digest: string; balance: string };
async function coins(): Promise<Coin[]> {
  const { objects } = await client.listCoins({ owner: me, coinType: SUI });
  return objects.sort((a, b) => Number(BigInt(b.balance) - BigInt(a.balance)));
}
const ref = ({ objectId, version, digest }: Coin) => ({ objectId, version, digest });
function start(gas: Coin): Transaction {
  const tx = new Transaction();
  tx.setSender(me);
  tx.setGasPayment([ref(gas)]);
  tx.setGasBudget(3_000_000n);
  return tx;
}
async function run(tx: Transaction): Promise<void> {
  const bytes = await tx.build({ client });
  const { signature } = await payer.signTransaction(bytes);
  const r = await client.executeTransaction({ transaction: bytes, signatures: [signature] });
  const done = r.$kind === "Transaction" ? r.Transaction : r.FailedTransaction;
  if (!done.status.success) throw new Error(`setup failed: ${JSON.stringify(done.status)}`);
  await client.waitForTransaction({ digest: done.digest });
}

const { systemState } = await client.getCurrentSystemState();
const { chainIdentifier } = await client.getChainIdentifier();
/** A signed payment of `amount` out of `coin`, with `gas` paying the fee. */
async function payment(gas: Coin, coin: Coin, amount = "1000") {
  const tx = start(gas);
  tx.setExpiration({
    ValidDuring: {
      minEpoch: String(systemState.epoch), maxEpoch: String(BigInt(systemState.epoch) + 1n),
      minTimestamp: null, maxTimestamp: null, chain: chainIdentifier, nonce: Math.floor(Math.random() * 2 ** 32),
    },
  });
  const [part] = tx.splitCoins(tx.objectRef(ref(coin)), [BigInt(amount)]);
  tx.transferObjects([part], payTo);
  const bytes = await tx.build({ client });
  const { signature } = await payer.signTransaction(bytes);
  const terms = { scheme: "exact", network: "sui:testnet", amount, asset: SUI, payTo, maxTimeoutSeconds: 60, extra: {} };
  return {
    x402Version: 2, paymentRequirements: terms,
    paymentPayload: { x402Version: 2, accepted: terms, payload: { transaction: toBase64(bytes), signature } },
  } as any;
}
const refused = (r: any) => r.isValid === false && r.invalidReason === "invalid_exact_sui_payload_simulation_failed";

const split = start((await coins())[0]);
const [one, two] = split.splitCoins(split.gas, [4_000_000n, 1_000_000n]);
split.transferObjects([one, two], me);
await run(split);
const [gas, a, b] = await coins();

const withA = await payment(gas, a);
const fresh = await verify(withA);
check("fresh coins: accepted", fresh.isValid === true, fresh);

// Another transaction uses the same gas coin. `a` itself is untouched.
await run(start(gas));
const gasMoved = await verify(withA);
check("gas coin used by another transaction: refused", refused(gasMoved), gasMoved);

// Another transaction merges `b` away, so it no longer exists.
const gas2 = (await coins()).find((c) => c.objectId === gas.objectId)!;
const gasForB = (await coins()).find((c) => c.objectId === a.objectId)!;
const withB = await payment(gasForB, b);
const before = await verify(withB);
const merge = start(gas2);
merge.mergeCoins(merge.gas, [merge.objectRef(ref(b))]);
await run(merge);
const merged = await verify(withB);
check("payment coin merged away: accepted before, refused after", before.isValid === true && refused(merged), { before, merged });

// SUI in the payer's address balance is no coin: Sui puts a stand-in for it among the gas coins.
const send = async (balance: bigint, to: string, gasFrom: Coin) => {
  const tx = start(gasFrom);
  tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: [SUI], arguments: [tx.balance({ type: SUI, balance }), tx.pure.address(to)] });
  await run(tx);
};
await send(8_000_000n, me, (await coins())[0]);
const [first, second] = await coins();
const plain = await payment(first, second);
const fromBalance = new Transaction();
fromBalance.setSender(me);
fromBalance.setExpiration(Transaction.from(plain.paymentPayload.payload.transaction).getData().expiration as any);
fromBalance.setGasBudget(5_000_000n);
const [bit] = fromBalance.splitCoins(fromBalance.gas, [1000n]);
fromBalance.transferObjects([bit], payTo);
const bytes = await fromBalance.build({ client });
const standIns = Transaction.from(bytes).getData().gasData.payment!.filter((p) => String(p.version) === "0").length;
plain.paymentPayload.payload = { transaction: toBase64(bytes), signature: (await payer.signTransaction(bytes)).signature };
const held = await verify(plain);
check("fee and price out of the address balance: accepted", standIns === 1 && held.isValid === true, { standIns, held });
const { balance } = await client.getBalance({ owner: me, coinType: SUI });
const drain = start((await coins())[0]);
const [out] = drain.moveCall({ target: "0x2::coin::redeem_funds", typeArguments: [SUI], arguments: [drain.withdrawal({ amount: BigInt(balance.addressBalance), type: SUI })] });
drain.transferObjects([out], me);
await run(drain);
const drained = await verify(plain);
check("address balance emptied since: refused", refused(drained), drained);

// Leave the wallet as it was: one coin.
const [big, ...rest] = await coins();
const tidy = start(big);
tidy.mergeCoins(tidy.gas, rest.map((c) => tidy.objectRef(ref(c))));
await run(tidy);

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
