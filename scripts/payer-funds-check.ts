/**
 * Offline check that a payment can only be made with the payer's own money.
 * The node here says every transaction credits payTo correctly, so only the
 * list of allowed commands can refuse one. No network, no funds.
 *
 *   npx tsx scripts/payer-funds-check.ts
 */
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { toBase64 } from "@mysten/sui/utils";
import { NETWORKS } from "../src/config.js";
import { FailoverRpc } from "../src/rpc.js";

process.env.STARTUP_HOLD_MS = "0"; // read when facilitator.ts loads
const { verify, settle } = await import("../src/facilitator.js");

const SUI = "0x2::sui::SUI";
const PAY_TO = "0x" + "ab".repeat(32), CONTRACT = "0x" + "77".repeat(32);
const DIGEST = "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S"; // any valid base58 32-byte digest
const CETUS = NETWORKS[0].swapCalls[0].split("::")[0];
const payer = new Ed25519Keypair();

let broadcasts = 0;
const credited = { effects: { status: { status: "success" } }, balanceChanges: [{ owner: { AddressOwner: PAY_TO }, coinType: SUI, amount: "10000" }] };
Object.assign(FailoverRpc.prototype as any, {
  getTransactionBlock: async () => null,
  dryRunTransactionBlock: async () => credited,
  findSpent: async () => undefined,
  getCurrentEpoch: async () => 100n,
  executeTransactionBlock: async () => { broadcasts++; return { digest: DIGEST, ...credited }; },
  waitForTransaction: async () => ({ digest: DIGEST, timestampMs: String(Date.now()) }),
});

let nonce = 0;
async function payment(build: (tx: Transaction) => void) {
  const tx = new Transaction();
  tx.setSender(payer.toSuiAddress());
  tx.setGasPayment([{ objectId: "0x" + "cd".repeat(32), version: "1", digest: DIGEST }]);
  tx.setGasBudget(3_000_000);
  tx.setGasPrice(1000);
  tx.setExpiration({ ValidDuring: { minEpoch: "100", maxEpoch: "101", minTimestamp: null, maxTimestamp: null, chain: DIGEST, nonce: ++nonce } });
  build(tx);
  const bytes = await tx.build();
  const { signature } = await payer.signTransaction(bytes);
  const terms = { scheme: "exact", network: "sui:testnet", amount: "10000", asset: SUI, payTo: PAY_TO, maxTimeoutSeconds: 5, extra: {} };
  return { x402Version: 2, paymentRequirements: terms, paymentPayload: { x402Version: 2, accepted: terms, payload: { transaction: toBase64(bytes), signature } } } as any;
}

const print = console.log;
console.log = console.warn = console.error = () => {};
let failed = 0;
async function check(name: string, allowed: boolean, build: (tx: Transaction) => void) {
  const body = await payment(build);
  const before = broadcasts;
  const v: any = await verify(body), s: any = await settle(body);
  const ok = allowed
    ? v.isValid && s.success
    : v.invalidReason === "invalid_payload" && s.errorReason === "invalid_payload" && broadcasts === before;
  print(`${ok ? "PASS" : "FAIL"}  ${allowed ? "accepted" : "refused"}: ${name}${ok ? "" : `\n      got ${JSON.stringify({ v, s })}`}`);
  if (!ok) failed++;
}
const T = [SUI];
const plain = (tx: Transaction) => { tx.transferObjects([tx.splitCoins(tx.gas, [10_000n])], PAY_TO); };

// Every way to pay that the README lists, and what the SDK builds for them.
await check("split and transfer", true, plain);
await check("merge, split and transfer", true, (tx) => { tx.mergeCoins(tx.gas, [tx.objectRef({ objectId: "0x5", version: "1", digest: DIGEST })]); plain(tx); });
await check("gas-free: balance::send_funds", true, (tx) => {
  tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: T, arguments: [tx.moveCall({ target: "0x2::balance::redeem_funds", typeArguments: T, arguments: [tx.withdrawal({ amount: 10_000n })] }), tx.pure.address(PAY_TO)] });
});
await check("coin::send_funds, long form of 0x2", true, (tx) => { tx.moveCall({ target: `0x${"0".repeat(63)}2::coin::send_funds`, typeArguments: T, arguments: [tx.splitCoins(tx.gas, [10_000n]), tx.pure.address(PAY_TO)] }); });
await check("transfer::public_transfer", true, (tx) => { tx.moveCall({ target: "0x2::transfer::public_transfer", typeArguments: [`0x2::coin::Coin<${SUI}>`], arguments: [tx.splitCoins(tx.gas, [10_000n]), tx.pure.address(PAY_TO)] }); });
await check("swap through Cetus, as mainnet-smoke.ts builds it", true, (tx) => {
  const pool = tx.sharedObjectRef({ objectId: "0x8", initialSharedVersion: 1, mutable: true });
  const purse = tx.moveCall({ target: "0x2::coin::into_balance", typeArguments: T, arguments: [tx.splitCoins(tx.gas, [30_000n])] });
  const [bought, noSui, receipt] = tx.moveCall({ target: `${CETUS}::pool::flash_swap`, typeArguments: [SUI, SUI], arguments: [pool] });
  const price = tx.moveCall({ target: `${CETUS}::pool::swap_pay_amount`, arguments: [receipt] });
  const paid = tx.moveCall({ target: "0x2::balance::split", typeArguments: T, arguments: [purse, price] });
  const none = tx.moveCall({ target: "0x2::balance::zero", typeArguments: T });
  tx.moveCall({ target: `${CETUS}::pool::repay_flash_swap`, arguments: [pool, none, paid, receipt] });
  tx.moveCall({ target: "0x2::balance::join", typeArguments: T, arguments: [purse, noSui] });
  tx.transferObjects([tx.moveCall({ target: "0x2::coin::from_balance", typeArguments: T, arguments: [purse] })], payer.toSuiAddress());
  tx.transferObjects([tx.moveCall({ target: "0x2::coin::from_balance", typeArguments: T, arguments: [bought] })], PAY_TO);
});

// Anything that could pay payTo with somebody else's money.
await check("a contract releases payTo's own money", false, (tx) => { tx.moveCall({ target: `${CONTRACT}::vault::release` }); });
await check("the same, hidden behind a real transfer", false, (tx) => { plain(tx); tx.moveCall({ target: `${CONTRACT}::vault::release` }); });
await check("another function of the swap contract", false, (tx) => { plain(tx); tx.moveCall({ target: `${CETUS}::pool::collect_fee` }); });
await check("a listed name in another contract", false, (tx) => { tx.moveCall({ target: `${CONTRACT}::pool::flash_swap` }); });
await check("a coin module that isn't Sui's", false, (tx) => { tx.moveCall({ target: `${CONTRACT}::coin::send_funds` }); });
await check("another Sui framework module", false, (tx) => { plain(tx); tx.moveCall({ target: "0x2::kiosk::default" }); });
await check("another transfer function", false, (tx) => { plain(tx); tx.moveCall({ target: "0x2::transfer::public_receive" }); });
await check("publishing a contract", false, (tx) => { plain(tx); tx.transferObjects([tx.publish({ modules: [[1]], dependencies: [] })], payer.toSuiAddress()); });

print(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
