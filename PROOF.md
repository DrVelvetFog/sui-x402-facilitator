# Proof: x402 payments settled on Sui

Verify any testnet digest at `https://testnet.suivision.xyz/txblock/<digest>`
and any mainnet digest at `https://suivision.xyz/txblock/<digest>`.

## 🟢 MAINNET — x402 payments settled on Sui mainnet

Real Circle USDC, real mainnet broadcasts, 2026-06-12:

| | digest | route |
|---|---|---|
| through the **live service** | [`HenUMqpDgdiAo9CsYc4mcoPpZYFMxDH8YVgEnVtAr5B9`](https://suivision.xyz/txblock/HenUMqpDgdiAo9CsYc4mcoPpZYFMxDH8YVgEnVtAr5B9) | https://sui-facilitator.onrender.com |
| first mainnet settlement | [`49z1am7SpkN16XGSGBowBdCAzzPQQK7ffeqekrwandQL`](https://suivision.xyz/txblock/49z1am7SpkN16XGSGBowBdCAzzPQQK7ffeqekrwandQL) | local instance, mainnet RPC |

Both: $0.01 USDC (`0xdba3…00e7::usdc::USDC`), `/verify` → `/settle`,
payer-signed transaction relayed verbatim, funds returned to the payer.

Latest check, 2026-12-24, through the live service:

| asset | amount | digest |
|---|---|---|
| USDC | $0.01, returned to the payer | [`7CEg26bEzHbWWrovXMxgCKuef4xamfWkY8jbE7hznMmc`](https://suivision.xyz/txblock/7CEg26bEzHbWWrovXMxgCKuef4xamfWkY8jbE7hznMmc) |
| native SUI | 0.001 SUI | [`9bWF4ELZ9Cz248H52pxykKHaTESYEMJ3FmExsaqUL1pu`](https://suivision.xyz/txblock/9bWF4ELZ9Cz248H52pxykKHaTESYEMJ3FmExsaqUL1pu) |

The same day, also through the live service, four ways to pay $0.01:

| the payer spent | `payTo` received | digest |
|---|---|---|
| 0.01 USDC, no gas and no SUI | 0.01 USDC | [`GMXLdXoxUtHax4z5DtNKehF2m26Dub9J3o6cZKcHZYa9`](https://suivision.xyz/txblock/GMXLdXoxUtHax4z5DtNKehF2m26Dub9J3o6cZKcHZYa9) |
| 0.01 USDSUI, no gas and no SUI | 0.01 USDSUI | [`EWXdPNJzjrapXsYifswSnZGCdz78EVKhVW6kiN7KaFM4`](https://suivision.xyz/txblock/EWXdPNJzjrapXsYifswSnZGCdz78EVKhVW6kiN7KaFM4) |
| SUI, swapped in the same transaction | 0.01 USDC | [`BG51GX6kjmKDBsvMcEViwGMCjFWLz6WkevnjGhgek14`](https://suivision.xyz/txblock/BG51GX6kjmKDBsvMcEViwGMCjFWLz6WkevnjGhgek14) |
| SUI, swapped in the same transaction | 0.01 USDSUI | [`5ZJ3kGmq6TWuQnkyrZFjm44BUUeDj958HioVBTnH3Zei`](https://suivision.xyz/txblock/5ZJ3kGmq6TWuQnkyrZFjm44BUUeDj958HioVBTnH3Zei) |

All `/verify` → `/settle`; payer and payee are both our own test wallets.

2026-12-28, a full purchase from the live paid API, `GET /signal/whales`
(402 → signed payment → data and receipt):

| the payer spent | `payTo` received | digest |
|---|---|---|
| 0.01 USDC, no gas and no SUI | 0.01 USDC | [`5craAWWwnskNeAzydMDeFtqAszD1gewHw74Wj4EQR1DD`](https://suivision.xyz/txblock/5craAWWwnskNeAzydMDeFtqAszD1gewHw74Wj4EQR1DD) |

Payer and payee are our own wallets here too.

2026-12-31, an item bought from our live store for $0.01, paid in SUI:

| the payer spent | `payTo` received | digest |
|---|---|---|
| 0.0183 SUI, plus 0.0001 SUI for gas | 0.0183 SUI | [`6Uwh8CFmGQKr1f2QCXJL7Qcwn91mdGERuMAcuFAJBJQG`](https://suivision.xyz/txblock/6Uwh8CFmGQKr1f2QCXJL7Qcwn91mdGERuMAcuFAJBJQG) |

Again, both wallets are ours.

## Base and Solana: a test version

**The hosted service settles on Sui only.** On 2026-12-31 we ran a test version
of the facilitator on our own computer that also settles USDC on Base and
Solana. It settled one real purchase on each network:

| network | amount | transaction |
|---|---|---|
| Base | 0.01 USDC | [`0x3fea1a41…3b9390`](https://basescan.org/tx/0x3fea1a414fa1e6e64fbed6d14f5fc5b3973685faa64ed786d008acc07f3b9390) |
| Solana | 0.01 USDC | [`EqyYsrEi…B65hePz`](https://explorer.solana.com/tx/EqyYsrEiMwoBXs2TGfkPKA8rE7otc2Kp3NcbAM5eS3UDXjbq49pLbzX967Cv2hBtyQgo6QL8K2snCLUJB65hePz) |

These were our own test purchases: our wallets paid our own addresses, through a
copy of our store on the same computer. Other shops can't use this version, and
its code isn't public yet. In our live store, Coinbase's facilitator settles the
Base and Solana sales.

On Sui the buyer covers any network fee. On Base and Solana the test version pays
it, from a small wallet of its own. It can't change the amount or the receiver,
because the buyer signed both. The hosted service has no wallet
([TERMS.md](TERMS.md)).

## Production — first testnet payment

**The facilitator is live at https://sui-facilitator.onrender.com**
(`GET /supported` advertises `sui:testnet` / `exact`). First payment through
the **production** deployment, 2026-06-12:

| | |
|---|---|
| settlement digest | [`22NXwKmciPXT4aKX3bhqPAkJuqXPQjT5z5CK4ZTovbfi`](https://testnet.suivision.xyz/txblock/22NXwKmciPXT4aKX3bhqPAkJuqXPQjT5z5CK4ZTovbfi) |
| amount | $0.01 USDC, paid by an agent for `GET /signal/whales` |
| human door | same endpoint, `POR-PROOF` header → `200` free, verified live |

## The first run — 2026-06-12

**An autonomous agent bought an API response for $0.01 USDC over x402,
settled on Sui rails** (402 → signed Sui USDC payment → verify → fulfill →
settle → 200 + data):

| | |
|---|---|
| settlement digest | [`4GnrC3xbJfKSwFWpxJXDQVuqwtcudCACBnZtB5wtNFzs`](https://testnet.suivision.xyz/txblock/4GnrC3xbJfKSwFWpxJXDQVuqwtcudCACBnZtB5wtNFzs) |
| amount | 10000 (= $0.01 Circle USDC, 6 decimals) |
| payer (agent) | `0x0de7508579dca6a2e6a40fab7c267f12068511fd9254bec459c9ef2d4a1273dc` |
| flow | `PAYMENT-REQUIRED` → `PAYMENT-SIGNATURE` → `PAYMENT-RESPONSE` (x402 v2 HTTP transport) |

## Facilitator e2e settlements

Full suite (12 checks: happy path, tampered signature, recipient mismatch,
underpayment, double-settle idempotency, spent-payment re-verification):

| date | asset | digest |
|---|---|---|
| 2026-06-12 | USDC (10000 = $0.01) | [`5GCkEANobgKXonD3gV6muxHCbKWXZ13dir7HRN3zdHfy`](https://testnet.suivision.xyz/txblock/5GCkEANobgKXonD3gV6muxHCbKWXZ13dir7HRN3zdHfy) |
| 2026-06-12 | SUI (1000000 MIST) | [`4WZzq5jWQ2pLGQRZ1fxSXijbyJdxmomjidTKRCKh85zL`](https://testnet.suivision.xyz/txblock/4WZzq5jWQ2pLGQRZ1fxSXijbyJdxmomjidTKRCKh85zL) |
| 2026-06-12 | SUI, agent flow | [`9SUDSAuSqZCZcwo1rRVH7pUUU1EuiA51BaLA8jbtTFqQ`](https://testnet.suivision.xyz/txblock/9SUDSAuSqZCZcwo1rRVH7pUUU1EuiA51BaLA8jbtTFqQ) |

Reproduce against the live demo:

```sh
curl -i https://sui-facilitator.onrender.com/signal/whales   # 402 + payment terms
```

or run your own: `npm run serve`, then `ASSET=USDC npm run e2e`.
