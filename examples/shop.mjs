/**
 * A paid HTTP endpoint on Sui: one file, no packages to install, Node 20+.
 *
 *   PAY_TO=0x<your address> node examples/shop.mjs
 *
 * GET /report answers 402 with the price. A buyer's agent pays and asks again
 * with a PAYMENT-SIGNATURE header, and gets the report. You hold no key here:
 * payments go straight to PAY_TO.
 *
 * A buyer who paid but lost the answer sends the same request again. The shop
 * hands the saved answer back only if the buyer set a payment ID (x402's
 * payment-identifier extension): the payment itself is public once it's on
 * chain, so anyone could copy it, but the ID never goes there.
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

// Tells buyers they can add an ID of their own to the payment.
const PAYMENT_ID = "payment-identifier";
const extensions = {
  [PAYMENT_ID]: {
    info: { required: false },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { required: { type: "boolean" }, id: { type: "string", minLength: 16, maxLength: 128 } },
      required: ["required"],
    },
  },
};

/** What you sell. It runs before the buyer is charged, so a failure here costs them nothing. */
async function makeReport() {
  return { report: "Your paid content goes here.", madeAt: new Date().toISOString() };
}

// One sale per payment: { key, buyerId, report, receipt, unresolved, given, run }.
// Keep these in a database: in memory they are lost on a restart, and a second
// copy of this shop, or another shop paid at the same address, can't see them.
// If you sell more than one thing, save which one too, and refuse a resend for another.
const sales = new Map(); // by payment
const saleByBuyerId = new Map();
const KEEP_ANSWER_MS = 60 * 60 * 1000;

function forget(sale) {
  sales.delete(sale.key);
  if (saleByBuyerId.get(sale.buyerId) === sale) saleByBuyerId.delete(sale.buyerId);
}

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
async function settle(sale, body) {
  for (let tries = 0; tries < 3; tries++) {
    if (tries) await wait(2_000);
    const result = await ask("/settle", body).catch(() => null);
    if (!result || result.errorReason === "settlement_pending") {
      sale.unresolved = true;
      continue;
    }
    // A duplicate normally means the payment was already used. After an unknown
    // outcome it means our own earlier attempt went through.
    const ours = result.errorReason === "duplicate_settlement" && sale.unresolved;
    sale.unresolved = false;
    return ours ? { success: true, transaction: result.transaction, network: NETWORK, payer: result.payer } : result;
  }
  return null;
}

/** Do the work, then take the payment. Returns the settle result, or null if its outcome is still unknown. */
async function sell(sale, body) {
  try {
    sale.report ??= await makeReport();
  } catch (e) {
    forget(sale); // nothing was charged
    throw e;
  }
  const result = await settle(sale, body);
  if (result?.success === true) {
    sale.receipt = result;
    console.log(`sold: ${result.payer} paid ${AMOUNT} in ${result.transaction}`);
    // Later than this, the facilitator still refuses the payment as already used.
    setTimeout(forget, KEEP_ANSWER_MS, sale).unref();
  } else if (result) {
    forget(sale);
  }
  return result;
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
      extensions,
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
  const transaction = paymentPayload?.payload?.transaction;
  if (typeof transaction !== "string") return askForPayment("PAYMENT-SIGNATURE carries no Sui transaction");
  const key = Buffer.from(transaction, "base64").toString("base64"); // one spelling per transaction

  // The buyer's ID unlocks the saved answer, so it isn't passed on to the facilitator.
  const { extensions: sent, ...payment } = paymentPayload;
  const buyerId = sent?.[PAYMENT_ID]?.info?.id;
  if (buyerId !== undefined && !(typeof buyerId === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(buyerId))) {
    return reply(400, { error: "the payment ID must be 16 to 128 letters, digits, - or _" });
  }
  const reused = () => buyerId !== undefined && saleByBuyerId.has(buyerId) && saleByBuyerId.get(buyerId).key !== key;
  if (reused()) return reply(409, { error: "this payment ID was used with another payment" });
  const body = { x402Version: 2, paymentPayload: payment, paymentRequirements: price };

  // 1. Check a payment we haven't seen, and tie it to the ID it first came with.
  if (!sales.has(key)) {
    const check = await ask("/verify", body);
    if (check.isValid !== true) return askForPayment(`payment refused: ${check.invalidReason}`);
    if (reused()) return reply(409, { error: "this payment ID was used with another payment" });
    if (!sales.has(key)) {
      const sale = { key, buyerId };
      sales.set(key, sale);
      if (buyerId !== undefined) saleByBuyerId.set(buyerId, sale);
    }
  }
  const sale = sales.get(key);
  if (sale.buyerId !== buyerId) return askForPayment("this payment was already used");

  // 2. Do the work and take the payment, once, however many times the buyer asks.
  if (!sale.receipt) {
    sale.run ??= sell(sale, body).finally(() => { sale.run = undefined; });
    const result = await sale.run;
    if (!result) return reply(503, { error: "payment outcome unknown: send the same PAYMENT-SIGNATURE again, don't pay twice" });
    if (result.success !== true) return askForPayment(`payment failed: ${result.errorReason}`, result);
  }
  // 3. Deliver. Without an ID we can't tell the buyer from a copycat, so only once.
  if (buyerId === undefined && sale.given) return askForPayment("this payment was already used");
  sale.given = true;
  reply(200, sale.report, { "PAYMENT-RESPONSE": base64(sale.receipt) });
}

http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "something went wrong; try again with the same payment" }));
  });
}).listen(Number(PORT), () => console.log(`selling ${PUBLIC_URL}/report for ${AMOUNT} of ${price.asset} on ${NETWORK}`));
