/**
 * A paid HTTP endpoint on Sui: one file, no packages to install, Node 20+.
 *
 *   PAY_TO=0x<your address> node examples/shop.mjs
 *
 * GET /report answers 402 with the price. A buyer's agent pays and asks again
 * with a PAYMENT-SIGNATURE header, and gets the report. You hold no key here:
 * payments go straight to PAY_TO.
 *
 *   NETWORK          sui:testnet (default) or sui:mainnet
 *   AMOUNT           price in the coin's smallest unit; 10000 = 0.01 USDC
 *   ASSET            coin type; the network's USDC by default
 *   PORT             4500
 *   PUBLIC_URL       this shop's address as buyers see it; http://localhost:<PORT> by default
 *   FACILITATOR_URL  https://sui-facilitator.onrender.com
 */
import http from "node:http";

const { PAY_TO = "", NETWORK = "sui:testnet", AMOUNT = "10000", PORT = "4500" } = process.env;
const PUBLIC_URL = process.env.PUBLIC_URL ?? `http://localhost:${PORT}`;
const FACILITATOR = process.env.FACILITATOR_URL ?? "https://sui-facilitator.onrender.com";
if (!/^0x[0-9a-f]{64}$/i.test(PAY_TO)) throw new Error("set PAY_TO to your full Sui address (0x and 64 hex digits)");
if (!/^[1-9][0-9]*$/.test(AMOUNT)) throw new Error("AMOUNT must be a whole number of the coin's smallest unit");

const supported = await (await fetch(`${FACILITATOR}/supported`)).json();
const kind = supported.kinds.find((k) => k.scheme === "exact" && k.network === NETWORK);
if (!kind) throw new Error(`the facilitator doesn't support ${NETWORK}`);

const price = {
  scheme: "exact",
  network: NETWORK,
  amount: AMOUNT,
  asset: process.env.ASSET ?? kind.extra.usdc,
  payTo: PAY_TO,
  maxTimeoutSeconds: 60,
  extra: {},
};

/** What you sell. It runs before the buyer is charged, so a failure here costs them nothing. */
async function makeReport() {
  return { report: "Your paid content goes here.", madeAt: new Date().toISOString() };
}

// Payments already used for a delivery, and ones whose outcome isn't known yet.
// Keep both in a database: in memory they are lost on a restart, and a second
// copy of this shop, or another shop paid at the same address, can't see them.
const delivered = new Set();
const unresolved = new Set();

const base64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function ask(route, body) {
  const r = await fetch(`${FACILITATOR}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!r.ok) throw new Error(`the facilitator answered ${r.status}`);
  return r.json();
}

/**
 * Take the payment. When the answer is lost or "settlement_pending" the buyer
 * may already have paid, so ask again about the same payment.
 * Returns null if the outcome is still unknown.
 */
async function settle(id, body) {
  for (let tries = 0; tries < 3; tries++) {
    if (tries) await wait(2_000);
    const result = await ask("/settle", body).catch(() => null);
    if (!result || result.errorReason === "settlement_pending") {
      unresolved.add(id);
      continue;
    }
    // A duplicate normally means the payment was already used. After an unknown
    // outcome it means our own earlier attempt went through.
    const ours = result.errorReason === "duplicate_settlement" && unresolved.has(id);
    unresolved.delete(id);
    return ours ? { success: true, transaction: result.transaction, network: NETWORK, payer: result.payer } : result;
  }
  return null;
}

async function handle(req, res) {
  const reply = (status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  };
  if (req.method !== "GET" || req.url !== "/report") return reply(404, { error: "try GET /report" });

  const askForPayment = (error, result) => {
    const terms = {
      x402Version: 2,
      error,
      resource: { url: `${PUBLIC_URL}/report`, description: "A paid report", mimeType: "application/json" },
      accepts: [price],
    };
    reply(402, { error }, {
      "PAYMENT-REQUIRED": base64(terms),
      ...(result ? { "PAYMENT-RESPONSE": base64(result) } : {}),
    });
  };

  const header = req.headers["payment-signature"];
  if (!header) return askForPayment("PAYMENT-SIGNATURE header is required");
  let paymentPayload;
  try {
    paymentPayload = JSON.parse(Buffer.from(String(header), "base64").toString("utf8"));
  } catch {
    return askForPayment("PAYMENT-SIGNATURE is not base64 JSON");
  }
  const id = paymentPayload?.payload?.transaction;
  if (typeof id !== "string") return askForPayment("PAYMENT-SIGNATURE carries no Sui transaction");
  const body = { x402Version: 2, paymentPayload, paymentRequirements: price };

  // 1. Check the payment. One we already checked, whose outcome is unknown, goes straight to step 3.
  if (!unresolved.has(id)) {
    const check = await ask("/verify", body);
    if (check.isValid !== true) return askForPayment(`payment refused: ${check.invalidReason}`);
  }
  // 2. Do the work.
  const report = await makeReport();
  // 3. Take the payment.
  const result = await settle(id, body);
  if (!result) return reply(503, { error: "payment outcome unknown: send the same PAYMENT-SIGNATURE again, don't pay twice" });
  if (result.success !== true) return askForPayment(`payment failed: ${result.errorReason}`, result);
  // 4. Deliver, once per payment.
  if (delivered.has(result.transaction)) return askForPayment("this payment was already used");
  delivered.add(result.transaction);
  console.log(`sold: ${result.payer} paid ${AMOUNT} in ${result.transaction}`);
  reply(200, report, { "PAYMENT-RESPONSE": base64(result) });
}

http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "something went wrong; try again with the same payment" }));
  });
}).listen(Number(PORT), () => console.log(`selling ${PUBLIC_URL}/report for ${AMOUNT} of ${price.asset} on ${NETWORK}`));
