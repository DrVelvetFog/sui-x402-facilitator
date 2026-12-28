/**
 * Buys from an x402 endpoint on Sui, such as shop.mjs. Testnet only.
 *
 *   node examples/buyer.mjs http://localhost:4500/report
 *   node examples/buyer.mjs "http://localhost:4500/lookup?domain=example.com"
 *
 * The first run creates a test wallet and prints its address; send it testnet
 * USDC from https://faucet.circle.com. It needs no SUI: the payment is gas-free.
 * The key is kept in .secrets/buyer.key, or KEY_FILE. It won't pay more than
 * MAX_AMOUNT, in the coin's smallest unit: 20000 by default, which is 0.02 USDC.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { toBase64 } from "@mysten/sui/utils";

const stop = (why) => { console.error(why); process.exit(1); };
const keyFile = process.env.KEY_FILE ?? ".secrets/buyer.key";
if (!fs.existsSync(keyFile)) {
  const wallet = new Ed25519Keypair();
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, wallet.getSecretKey(), { mode: 0o600 });
  console.log(`New test wallet: ${wallet.toSuiAddress()}\nSend it testnet USDC from https://faucet.circle.com, then run this again.`);
  process.exit(0);
}
const buyer = Ed25519Keypair.fromSecretKey(fs.readFileSync(keyFile, "utf8").trim());

const url = process.argv[2] ?? "http://localhost:4500/report";
const MAX_AMOUNT = BigInt(process.env.MAX_AMOUNT ?? 20_000); // never pay more than this, whatever the shop asks
const decode = (header) => JSON.parse(Buffer.from(header, "base64").toString("utf8"));

// 1. Ask, and read the price.
const first = await fetch(url);
if (first.status !== 402) stop(`Expected a price (402), got ${first.status}: ${await first.text()}`);
const { accepts, resource, extensions } = decode(first.headers.get("payment-required"));
const offer = accepts.find((a) => a.scheme === "exact" && a.network === "sui:testnet");
if (!offer) stop("The shop doesn't take exact payments on sui:testnet.");
if (BigInt(offer.amount) > MAX_AMOUNT) stop(`The price, ${offer.amount}, is over your limit of ${MAX_AMOUNT}. To allow it, set MAX_AMOUNT=${offer.amount}.`);
console.log(`price: ${offer.amount} of ${offer.asset}`);

// 2. Build and sign a transfer of exactly that amount. Nothing is sent to the chain here.
const client = new SuiGrpcClient({ network: "testnet", baseUrl: "https://fullnode.testnet.sui.io:443" });
const { balance } = await client.core.getBalance({ owner: buyer.toSuiAddress(), coinType: offer.asset });
if (BigInt(balance.balance) < BigInt(offer.amount)) {
  stop(`${buyer.toSuiAddress()} holds ${balance.balance} and needs ${offer.amount}.\nGet testnet USDC from https://faucet.circle.com. If you just did, wait a minute or two and run this again.`);
}
const [{ systemState }, { chainIdentifier }] = await Promise.all([
  client.core.getCurrentSystemState(),
  client.core.getChainIdentifier(),
]);
const tx = new Transaction();
tx.setSender(buyer.toSuiAddress());
tx.setExpiration({
  ValidDuring: {
    minEpoch: String(systemState.epoch),
    maxEpoch: String(BigInt(systemState.epoch) + 1n),
    minTimestamp: null,
    maxTimestamp: null,
    chain: chainIdentifier,
    nonce: Math.floor(Math.random() * 2 ** 32),
  },
});
tx.moveCall({
  target: "0x2::balance::send_funds",
  typeArguments: [offer.asset],
  arguments: [tx.balance({ type: offer.asset, balance: BigInt(offer.amount) }), tx.pure.address(offer.payTo)],
});
const bytes = await tx.build({ client });
const { signature } = await buyer.signTransaction(bytes);
console.log(`gas-free: ${String(Transaction.from(bytes).getData().gasData.price) === "0"}`);

// 3. If the shop takes payment IDs, add a random one. It proves a resend comes from us, so keep it private.
const paymentId = extensions?.["payment-identifier"];
const withId = paymentId && {
  "payment-identifier": { ...paymentId, info: { ...paymentId.info, id: `pay_${randomUUID()}` } },
};

// 4. Ask again with the payment. On a 503 or a lost answer, resend the same one: never build a second.
const payment = Buffer.from(JSON.stringify({
  x402Version: 2,
  resource,
  accepted: offer,
  payload: { transaction: toBase64(bytes), signature },
  ...(withId ? { extensions: withId } : {}),
})).toString("base64");
let answer, content;
for (let tries = 0; tries < 3 && (!answer || answer.status >= 500); tries++) {
  try {
    const r = await fetch(url, { headers: { "PAYMENT-SIGNATURE": payment } });
    content = await r.text();
    answer = r;
  } catch {
    // the answer was lost on the way: ask again
  }
}
if (!answer) throw new Error("no answer from the shop; the payment may have gone through");
console.log(answer.status, content);
const receipt = answer.headers.get("payment-response");
if (receipt) console.log("receipt:", decode(receipt));
if (answer.status !== 200) process.exit(1);
