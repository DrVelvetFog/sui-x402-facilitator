# sui-x402-facilitator

**A non-custodial [x402](https://docs.x402.org) facilitator that settles on Sui, live on mainnet + testnet.**

Live service: **https://sui-facilitator.onrender.com** · on-chain proof: [PROOF.md](PROOF.md)

Implements the x402 v2 facilitator API (`/supported`, `/verify`, `/settle`) for
the [`exact` scheme on Sui](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_sui.md).

**Non-custodial by construction.** The payment payload carries the payer's
complete signed transaction. This service can only simulate it (verify) or
broadcast it verbatim (settle) — it holds no keys, never touches funds, and has
no way to redirect a payment: the payer signed the exact bytes being relayed.
Zero fees.

## Live demo — agents pay, verified humans read free

The hosted service also exposes a demo resource:

```sh
curl -i https://sui-facilitator.onrender.com/signal/whales
```

returns `402 Payment Required` with a base64 `PAYMENT-REQUIRED` header
($0.01 USDC per call, real money on Sui mainnet). Retry with a `PAYMENT-SIGNATURE` header carrying
a signed Sui payment and you get the data plus a `PAYMENT-RESPONSE` settlement
digest — an agent buying an API call on Sui rails.

The same endpoint waives payment for wallets holding a
[Proof of Real](https://por-proof-of-real.netlify.app) personhood credential
(`POR-PROOF` header: a personal-message signature + on-chain credential check —
see [`por-sdk`](https://www.npmjs.com/package/por-sdk)). *Humans verify once
and read free; agents pay per call.*

## Charge for your own API

[`examples/shop.mjs`](examples/shop.mjs) is a small paid API in one file, with no
packages to install (Node 20+). It uses the hosted facilitator, and payments go
straight to your address:

```sh
PAY_TO=0x<your Sui address> node examples/shop.mjs
```

Any Sui wallet shows your address. An Ethereum or Base address won't work.

That sells two things on testnet: `GET /report` for 0.01 USDC, and
`GET /lookup?domain=example.com`, which takes an input, for 0.02. Put your own in
`tools`, each with its price and the name of its input, and set
`NETWORK=sui:mainnet` for real money. Charge at least 0.01 USDC: testnet accepts
less, but mainnet refuses smaller gas-free payments. The shop runs your code
before charging, charges once per payment, and handles late or lost answers
from the facilitator. Before you go live, move its record of sales from memory
to a database.

If a buyer pays and loses the answer, sending the same request again gets it
back for up to an hour. That needs a payment ID (x402's
[`payment-identifier`](https://github.com/x402-foundation/x402/blob/main/specs/extensions/payment_identifier.md)
extension), which `buyer.mjs` adds. A Sui payment is public once it's on chain,
so without an ID the shop can't tell the buyer from someone who copied the
payment, and answers only once.

To buy from it on testnet:

```sh
npm install
node examples/buyer.mjs http://localhost:4500/report
node examples/buyer.mjs "http://localhost:4500/lookup?domain=example.com"
```

The first run creates a test wallet and prints its address. Send it testnet USDC
from [Circle's faucet](https://faucet.circle.com), choosing Sui as the network,
and run it again after a minute or two. It needs no SUI: the payment is gas-free.
It won't pay more than 0.02 USDC unless you raise `MAX_AMOUNT`.

## Add Sui to your Base shop

Already selling on Base with the official x402 packages? Keep your Base
facilitator and add this one beside it. Buyers then see both prices and pay on
whichever chain they use.

```sh
npm install @mysten-incubation/x402-sui@0.1.0 @mysten/sui@^2.38.0
```

For a new shop, also install the rest. `@x402/hono` needs Hono 4:

```sh
npm install @x402/core @x402/evm @x402/hono hono@4 @hono/node-server
```

A whole shop on testnet, with the Sui lines marked. Save it as `shop.mjs`:

```js
import { serve } from "@hono/node-server";
import { ExactSuiScheme } from "@mysten-incubation/x402-sui/exact/server"; // Sui
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { paymentMiddleware } from "@x402/hono";
import { Hono } from "hono";

const base = new HTTPFacilitatorClient({ url: "https://facilitator.payai.network" }); // or your own
const sui = new HTTPFacilitatorClient({ url: "https://sui-facilitator.onrender.com" }); // Sui
// Sui: say what it supports here, so your shop still starts if it can't be reached.
sui.getSupported = async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: "sui:testnet" }], extensions: [], signers: {} });

const server = new x402ResourceServer([base, sui])
  .register("eip155:84532", new ExactEvmScheme())
  .register("sui:testnet", new ExactSuiScheme()); // Sui

const app = new Hono();
app.use(paymentMiddleware({
  "GET /report": {
    description: "One report",
    accepts: [
      { scheme: "exact", network: "eip155:84532", price: "$0.01", payTo: process.env.BASE_PAY_TO },
      { scheme: "exact", network: "sui:testnet", price: "$0.01", payTo: process.env.SUI_PAY_TO }, // Sui
    ],
  },
}, server));
app.get("/report", (c) => c.json({ report: "Your paid content goes here." }));

serve({ fetch: app.fetch, port: 4500 });
```

```sh
BASE_PAY_TO=0x<your Base address> SUI_PAY_TO=0x<your Sui address> node shop.mjs
```

To test the Sui side, run this repo's [`examples/buyer.mjs`](examples/buyer.mjs)
against `http://localhost:4500/report`, as described above. For real money, use
`sui:mainnet` in all three places, and your own Base network and facilitator.

- **Keep the `getSupported` line.** By default, if a facilitator can't be reached
  when your shop starts, the x402 package stops the whole shop, Base sales
  included. With that line, only Sui payments fail until this one is back.
- **Charge at least $0.01 on Sui.** Below that, mainnet buyers need SUI for gas.
- **Lost answers aren't saved.** A buyer who pays and loses the connection can't
  collect the answer by resending the payment. `examples/shop.mjs` handles that;
  this short version doesn't.
- **Mysten's Sui package is temporary.** It will be replaced by `@x402/sui` once
  that is published, so expect to change the import.

Tested on 2026-12-28: one shop sold on both Base Sepolia and Sui testnet. On Sui
mainnet, a real 0.01 USDC purchase went through with no gas fee, using our own
wallets as buyer and seller. A real-money Base payment wasn't tested with this shop.

### With Express

[`examples/express/shop.mjs`](examples/express/shop.mjs) is the same shop on
Express 5, with the Sui lines marked. From this repo:

```sh
cd examples/express
npm install
BASE_PAY_TO=0x<your Base address> SUI_PAY_TO=0x<your Sui address> npm start
```

Adding it to a shop you already run takes the two Sui packages and the marked
lines. Your routes and your Base facilitator stay as they are. The notes above
apply here too.

Tested on 2026-12-30 with Express 5.3.0: one purchase on Sui testnet through the
hosted service, gas-free, and two on Base Sepolia, one of them with the Sui service
unreachable. Not tested with real money.

## Endpoints

```
GET  /supported   capability discovery -> { kinds, extensions, signers }
POST /verify      { x402Version, paymentPayload, paymentRequirements } -> { isValid, invalidReason?, payer }
POST /settle      same body -> { success, errorReason?, payer, transaction, network, amount? }
GET  /health
```

Semantic failures return HTTP 200 with `isValid: false` / `success: false` and
a spec §9 reason code; 400 is reserved for unparseable bodies.

### Optional gas station (sponsored payments)

When `ENOKI_KEY` is set, two extra routes let a payer with **no SUI for gas**
still pay, via an [Enoki](https://docs.enoki.mystenlabs.com) sponsor:

```
POST /gas-station          { sender, transactionKindBytes, network, recipients? } -> { bytes, digest }
POST /gas-station/execute  { digest, signature } -> { digest }
```

The payer builds the payment as a transaction *kind* (no gas), `/gas-station`
fills the gas and returns the full bytes, the payer signs them, and
`/gas-station/execute` adds the sponsor signature and broadcasts. **The sponsor
key pays gas only** — the payment coin lives in the payer-signed bytes, the
sponsor signs the *same* bytes, so it still cannot redirect funds. `recipients`
are allow-listed so the sponsored tx can only pay the payees the caller
declares. Both routes return `503 {"error":"sponsorship not configured"}` unless
`ENOKI_KEY` is configured, and it isn't on the hosted instance. Sponsored
payments aren't accepted through `/verify` and `/settle`: `/verify` rejects a
transaction whose gas owner isn't the sender, since `/settle` only broadcasts the
payer's signature.

## Networks & assets

| network | status | USDC (Circle, 6 decimals) |
|---|---|---|
| `sui:testnet` | live | `0xa1ec…7e29::usdc::USDC` |
| `sui:mainnet` | live — first payment settled 2026-06-12 ([PROOF.md](PROOF.md)) | `0xdba3…00e7::usdc::USDC` |

The hosted service settles on Sui only. A test version has also settled one real
USDC payment each on Base and Solana, between our own wallets
([PROOF.md](PROOF.md#base-and-solana-a-test-version)). Other shops can't use it, and
its code isn't public yet.

The facilitator is asset-agnostic: it enforces whatever coin type the
`PaymentRequirements.asset` names (USDC, SUI, anything `0x2::coin::Coin<T>`).

### Ways to pay

All of these have settled on mainnet through the live service, the first two in
both USDC and USDSUI ([PROOF.md](PROOF.md)):

- **Gas-free.** The payer needs the stablecoin and no SUI. Sui charges no gas for
  a plain transfer of [certain stablecoins](https://docs.sui.io/develop/transaction-payment/gasless-stablecoin-transfers)
  of at least 0.01, so no sponsor or gas station is involved.
- **Pay in one coin, get paid in another.** The payer's transaction can swap SUI
  for the shop's coin and pay it, in one step. The swap must use a contract
  function listed in `swapCalls` in [`src/config.ts`](src/config.ts), which
  today means Cetus.
- **An ordinary transfer**, with the payer covering gas in SUI.

The payer's client builds the transaction in each case; the facilitator only
checks it and relays it. A payment may split, merge and transfer coins, and call
Sui's own coin functions and the listed swap functions. Any other step is refused
with `invalid_payload`.

**Note on `sui:testnet`:** the spec defines `sui:mainnet` but no testnet id;
`sui:testnet` (CAIP-2 style) is our proposal pending a canonical answer from
the x402 foundation.

## How verification works

1. Structure: v2 envelope, `exact` scheme, supported network, and the payload's
   `accepted` terms match the `paymentRequirements` being enforced. The
   transaction contains only the steps allowed under [Ways to pay](#ways-to-pay).
2. Signature: it must be the sender's (= reported `payer`), over exactly these
   bytes. Sponsored transactions are refused.
3. Nonce: if the requirements carry `extra.nonce`, the transaction must too.
4. Expiration: the transaction must be limited to at most two epochs.
5. **Replay**: the tx digest is computed locally from the payload bytes and
   looked up on-chain; an already-executed payment is rejected. Simulation alone
   can't catch this, since a spent payment can still simulate cleanly.
6. Simulation of the signed bytes, unchanged: catches what execution would
   reject (bad gas, expired tx).
7. Balance assertion: the simulated balance changes must credit `payTo` with
   **exactly** `amount` of `asset`. Overpayment is refused too.
8. Unspent coins (`/verify` only): each coin the transaction uses is looked up,
   because a simulation still passes after another transaction has spent it. The
   broadcast itself refuses such a payment at `/settle`.

**Deliver only after `/settle` succeeds.** `/verify` says a payment looks good
right now; the buyer can still spend the same coins elsewhere a moment later.

Settlement re-runs checks 1 to 7 immediately before broadcast, then re-asserts
the balance change from **execution** results, not the simulation.

### Idempotency

Same transaction bytes ⇒ same Sui digest ⇒ same settlement. Concurrent settles
of one payment collapse into a single broadcast (in-flight promise cache), and
a settle repeated after a process restart is recognised from the chain and
answered `duplicate_settlement` with the original digest. Run one process per
deployment: claims aren't shared between processes (see
[SECURITY.md](SECURITY.md)).

### Error codes

x402 v2 codes, plus the ones from the draft Sui scheme spec
([#3081](https://github.com/x402-foundation/x402/pull/3081)), prefixed
`invalid_exact_sui_payload_`: `transaction_could_not_be_decoded`,
`missing_sender`, `invalid_signature`, `missing_nonce`, `invalid_expiration`,
`already_executed`, `simulation_failed`, `transfer_mismatch` and
`verification_error`.

`/settle` adds `duplicate_settlement`, `transaction_failed`,
`settlement_effects_mismatch`, `unexpected_settle_error`, and
`settlement_pending`: the broadcast may have gone through, so send the same
payment again instead of building a new one.

## Run your own

```sh
npm install
npm run serve          # PORT=4402 by default
npm run e2e            # needs a running server; testnet, fresh keypairs in .secrets/
ASSET=USDC npm run e2e # payer needs Circle testnet USDC: https://faucet.circle.com
```

The e2e covers the happy path (verify → settle → recipient balance up),
tampered signature, recipient mismatch, underpayment, double-settle
idempotency, and spent-payment re-verification — 14 checks, all against real
testnet broadcasts. `npm run stress` adds concurrency races: 12 simultaneous
settles of one payment credit the recipient exactly once (single broadcast).

These run offline, against stand-in nodes: `tsx scripts/replay-check.ts` (one
payment can't succeed twice, including after a restart), `routes-check.ts`,
`rpc-timeout-check.ts`, `settle-pending-check.ts`, `payer-funds-check.ts` (a
payment can only use the payer's own coins) and `shop-check.ts` (the example shop
delivers once per payment).

`tsx scripts/spent-coin-check.ts` checks on testnet that `/verify` refuses a
payment whose coins were spent by another transaction.

With `ENOKI_KEY` set (in `.env`), the gas station has its own tests:
`tsx scripts/enoki-test.ts` (one-call sponsorship probe) and
`tsx scripts/sponsored-e2e.ts` (full build → sponsor → sign → execute loop,
proving the payer pays zero gas).

## Reliability

`SUI_TESTNET_RPC` / `SUI_MAINNET_RPC` accept a **comma-separated failover
list** (first = primary). Calls retry across endpoints on transport failures
(network error, timeout, 5xx, 429, access refused) but not on deterministic
protocol errors — an honest node returns the same answer everywhere. Digest
lookups ask every endpoint, since "not found" may only mean that one is behind.
Defaults are official fullnodes only: verification trusts the RPC's answers, so
only add endpoints you trust.

## Outside testing

[![Tested with x402-conformance · Optitransfer](https://atsp-protocol.github.io/x402-conformance/badge/sui-facilitator-uig-studios.svg)](https://atsp-protocol.github.io/x402-conformance/matrix/#sui-facilitator-uig-studios) Conformance tested by [Optitransfer/x402-conformance](https://atsp-protocol.github.io/x402-conformance/matrix/#sui-facilitator-uig-studios)

The listed run covers version `0.1.0+f382028` on `sui:testnet`, without a
payment. It isn't a certification.

Checked in December 2026 by Ryan Gillespie, Optitransfer: `GET /supported`
with the [x402-conformance](https://github.com/atsp-protocol/x402-conformance)
suite, plus Optitransfer's own fault-injection cases on `/verify` and
`/settle` and a live `sui:testnet` payment run (SUI, not USDC or mainnet).

## Config

| env | default | |
|---|---|---|
| `PORT` | `4402` | |
| `ENABLE_MAINNET` | unset | `1` adds `sui:mainnet` |
| `SUI_TESTNET_RPC` | `https://fullnode.testnet.sui.io:443` | comma-separated failover list |
| `SUI_MAINNET_RPC` | `https://fullnode.mainnet.sui.io:443` | comma-separated failover list |
| `RPC_TIMEOUT_MS` | `20000` | per-call timeout before failover |
| `STARTUP_HOLD_MS` | `6000` | wait before each settle in a process's first minute, so a rollout can't settle one payment twice; `0` turns it off (handy for local runs) |
| `RATE_LIMIT` | `120` | requests per IP per minute |
| `TRUST_PROXY` | unset | `1` if you run behind a reverse proxy that appends `X-Forwarded-For`; Render is detected |
| `ENOKI_KEY` | unset | Enoki key; enables the gas-station routes (gas-only sponsor) |
| `SPONSOR_DAILY_CAP` | `60` | max sponsored txs per sender per day |

## Custody & terms

Non-custodial, zero fees: the service holds no keys and relays the payer's own
signed transaction — it cannot redirect funds. See [TERMS.md](TERMS.md).

## License

Apache-2.0 © UIG Studios LLC. Pairs with
[Proof of Real](https://por-proof-of-real.netlify.app) for
"humans verify free / agents pay" differential access.
