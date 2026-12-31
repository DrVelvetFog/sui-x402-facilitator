/**
 * Sui `exact` scheme verify/settle core (scheme_exact_sui.md).
 *
 * Non-custodial by construction: the payload carries the payer's complete
 * signed transaction; we can only simulate it (verify) or broadcast it
 * verbatim (settle). There is no key material in this service and no way to
 * redirect funds — the payer signed the exact bytes we relay.
 *
 * verify = one dry-run RPC + local signature check + balance-change assertion.
 * settle = re-verify (the verify→settle gap: coins may have been consumed or
 * object versions gone stale since the resource server called /verify) →
 * broadcast → re-assert effects + balance changes from execution truth.
 * Idempotency: settles are deduped on the exact transaction bytes (same bytes
 * ⇒ same digest), with the in-flight promise cached so concurrent settles of
 * the same payment collapse into one broadcast.
 */
import { TransactionDataBuilder } from "@mysten/sui/transactions";
import { verifyTransactionSignature } from "@mysten/sui/verify";
import { fromBase58, fromBase64, normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";
import { NETWORKS, networkById, type NetworkConfig } from "./config.js";
import { FailoverRpc, NodeRejected } from "./rpc.js";
import { ERR, type PaymentRequirements, type SettleResponse, type VerifySettleRequest, type VerifyResponse } from "./x402.js";

const clients = new Map<string, FailoverRpc>();
function rpc(net: NetworkConfig): FailoverRpc {
  let c = clients.get(net.id);
  if (!c) { c = new FailoverRpc(net.rpcUrls, net.id.split(":")[1]); clients.set(net.id, c); }
  return c;
}

class Invalid extends Error {
  constructor(public reason: string, public payer?: string, detail?: string) {
    super(detail ?? reason);
  }
}

/**
 * Is this "coin" a stand-in for SUI held in the payer's address balance? Sui marks
 * those with a digest that ends in twenty 0xac bytes. No such object is on chain;
 * the simulation checks the balance itself, as it is now.
 */
const isAddressBalance = (ref: { digest: string }) => {
  const digest = fromBase58(ref.digest);
  return digest.length === 32 && digest.subarray(12).every((b) => b === 0xac);
};

/** Sum of balance changes credited to `payTo` in `asset` (atomic units). */
function receivedBy(balanceChanges: any[], payTo: string, asset: string): bigint | null {
  const to = normalizeSuiAddress(payTo);
  const coin = normalizeStructTag(asset);
  let found = false;
  let sum = 0n;
  for (const bc of balanceChanges ?? []) {
    const owner = bc?.owner?.AddressOwner;
    if (typeof owner !== "string" || normalizeSuiAddress(owner) !== to) continue;
    if (normalizeStructTag(bc.coinType) !== coin) continue;
    found = true;
    sum += BigInt(bc.amount);
  }
  return found ? sum : null;
}

/** Reconstruct a settle outcome from an already-executed transaction. */
function executedResult(r: any, req: PaymentRequirements, networkId: string): SettleResponse {
  const payer = r.transaction?.data?.sender;
  if (r.effects?.status?.status !== "success") {
    return { success: false, errorReason: ERR.transactionFailed, ...(payer ? { payer } : {}), transaction: r.digest, network: networkId };
  }
  const received = receivedBy(r.balanceChanges ?? [], req.payTo, req.asset);
  if (received === null || received !== BigInt(req.amount)) {
    return { success: false, errorReason: ERR.settlementMismatch, ...(payer ? { payer } : {}), transaction: r.digest, network: networkId };
  }
  return { success: true, payer, transaction: r.digest, network: networkId, amount: received.toString() };
}

function checkStructure(body: VerifySettleRequest): { req: PaymentRequirements; net: NetworkConfig; txBytes: Uint8Array; signature: string } {
  const { x402Version, paymentPayload, paymentRequirements: req } = body ?? ({} as VerifySettleRequest);
  if (x402Version !== 2 || paymentPayload?.x402Version !== 2) throw new Invalid(ERR.invalidVersion);
  if (!req || typeof req !== "object") throw new Invalid(ERR.invalidRequirements);
  if (req.scheme !== "exact") throw new Invalid(ERR.unsupportedScheme);
  const net = networkById(req.network);
  if (!net) throw new Invalid(ERR.invalidNetwork);
  // A positive integer string, exactly: BigInt() alone also takes " 1 ", "0x1", "+1" and 1.
  if (typeof req.amount !== "string" || !/^[1-9][0-9]*$/.test(req.amount) || typeof req.payTo !== "string" || typeof req.asset !== "string") {
    throw new Invalid(ERR.invalidRequirements);
  }
  // The payload's `accepted` must be the requirements we're asked to enforce —
  // a mismatch means the client agreed to different terms than the server sent us.
  // A differing network gets its own code (verification step 1).
  const acc = paymentPayload.accepted;
  if (acc && acc.network !== req.network) throw new Invalid(ERR.networkMismatch);
  if (!acc || acc.scheme !== req.scheme ||
      acc.amount !== req.amount || normalizeStructTag(acc.asset) !== normalizeStructTag(req.asset) ||
      normalizeSuiAddress(acc.payTo) !== normalizeSuiAddress(req.payTo)) {
    throw new Invalid(ERR.invalidRequirements);
  }
  const { transaction, signature } = paymentPayload.payload ?? ({} as any);
  if (typeof transaction !== "string" || typeof signature !== "string" ||
      transaction.length === 0 || transaction.length > 120_000) {
    throw new Invalid(ERR.invalidPayload);
  }
  let txBytes: Uint8Array;
  try { txBytes = fromBase64(transaction); } catch { throw new Invalid(ERR.txUndecodable); }
  return { req, net, txBytes, signature };
}

/** Offline expiration check (verification step 4): variant, epochs, span —
 * never timestamps, which only simulation judges. Returns the epoch window
 * for settle's step-2 recheck. */
function checkExpiration(data: any, sender: string): { minEpoch: bigint; maxEpoch: bigint } {
  const exp = data.expiration;
  const kind = exp?.$kind;
  if (kind !== "ValidDuring" && kind !== "Validity") {
    throw new Invalid(ERR.invalidExpiration, sender, `expiration is ${kind ?? "unset"}, need ValidDuring or Validity`);
  }
  const e = kind === "ValidDuring" ? exp.ValidDuring : exp.Validity;
  if (e?.minEpoch === null || e?.minEpoch === undefined || e?.maxEpoch === null || e?.maxEpoch === undefined) {
    throw new Invalid(ERR.invalidExpiration, sender, "both minEpoch and maxEpoch must be set");
  }
  const minEpoch = BigInt(e.minEpoch), maxEpoch = BigInt(e.maxEpoch);
  if (maxEpoch < minEpoch || maxEpoch - minEpoch > 1n) {
    throw new Invalid(ERR.invalidExpiration, sender, `epoch span ${minEpoch}..${maxEpoch} exceeds one`);
  }
  return { minEpoch, maxEpoch };
}

/** Sui's own functions that only move coins the caller already holds. */
const SUI_FRAMEWORK = normalizeSuiAddress("0x2");
const COIN_MODULES = new Set(["coin", "balance", "pay"]);

/**
 * The money must come from the payer. The credit to payTo alone doesn't show
 * that: a contract can hold money owed to payTo and let anyone release it. So
 * a payment may only move the payer's coins, or call a listed swap function.
 */
function checkCommands(data: any, net: NetworkConfig, payer: string): void {
  for (const command of data.commands ?? []) {
    const call = command.MoveCall;
    if (!call) {
      if (["SplitCoins", "MergeCoins", "TransferObjects", "MakeMoveVec"].includes(command.$kind)) continue;
      throw new Invalid(ERR.invalidPayload, payer, `a payment can't contain ${command.$kind}`);
    }
    const pkg = normalizeSuiAddress(call.package);
    if (pkg === SUI_FRAMEWORK && (COIN_MODULES.has(call.module) || (call.module === "transfer" && call.function === "public_transfer"))) continue;
    if (net.swapCalls.includes(`${pkg}::${call.module}::${call.function}`)) continue;
    throw new Invalid(ERR.invalidPayload, payer, `a payment can't call ${pkg}::${call.module}::${call.function}`);
  }
}

/**
 * Full verification per the scheme spec (#3081 rebase), steps in spec order:
 * envelope → decode → sender → allowed commands → signature → nonce → expiration → not already
 * executed → dry-run unchanged → effects credit payTo with EXACTLY `amount` →
 * (verify only) every coin it uses is still unspent.
 * Returns the payer and the epoch window for settle's recheck.
 */
async function verifyCore(body: VerifySettleRequest, opts: { skipExecutedCheck?: boolean } = {}): Promise<{ payer: string; received: bigint; net: NetworkConfig; txBytes: Uint8Array; signature: string; req: PaymentRequirements; minEpoch: bigint; maxEpoch: bigint }> {
  const { req, net, txBytes, signature } = checkStructure(body);

  let data: any;
  try {
    data = TransactionDataBuilder.fromBytes(txBytes);
  } catch {
    throw new Invalid(ERR.txUndecodable);
  }
  const sender: string | null = data.sender;
  if (!sender) throw new Invalid(ERR.missingSender);
  const payer = normalizeSuiAddress(sender);

  // Sponsored transactions (gas owned by someone other than the sender) need
  // the sponsor's signature too, and settle broadcasts only the payer's. Such a
  // payment would verify and then fail to settle, so refuse it here.
  const gasOwner: string | null = data.gasData?.owner;
  if (gasOwner && normalizeSuiAddress(gasOwner) !== payer) {
    throw new Invalid(ERR.invalidPayload, payer, "sponsored transactions are not supported");
  }

  checkCommands(data, net, payer);

  // Step 2: the signature must be the payer's, over exactly these bytes.
  try {
    const pk = await verifyTransactionSignature(txBytes, signature, { address: payer });
    if (normalizeSuiAddress(pk.toSuiAddress()) !== payer) throw new Error("signer != sender");
  } catch (e: any) {
    throw new Invalid(ERR.suiSignature, payer, `signature: ${e?.message ?? e}`);
  }

  // Step 3: a declared server nonce must appear as a Pure input holding
  // exactly the decoded bytes.
  const nonce = req.extra?.nonce;
  if (nonce !== undefined) {
    let nb: Uint8Array;
    try {
      if (typeof nonce !== "string") throw new Error("not a string");
      nb = fromBase64(nonce);
    } catch {
      throw new Invalid(ERR.missingNonce, payer, "extra.nonce is not valid Base64");
    }
    const inputs: any[] = data.inputs ?? [];
    const match = inputs.some((inp) => {
      if (inp?.$kind !== "Pure" || typeof inp.Pure?.bytes !== "string") return false;
      try {
        const b = fromBase64(inp.Pure.bytes);
        return b.length === nb.length && b.every((v: number, i: number) => v === nb[i]);
      } catch { return false; }
    });
    if (!match) throw new Invalid(ERR.missingNonce, payer, "no Pure input equals extra.nonce");
  }

  // Step 4: expiration — variant, epochs, span.
  const { minEpoch, maxEpoch } = checkExpiration(data, payer);

  const client = rpc(net);

  // Step 6 ("not already executed"): dry-run alone can't catch this — the
  // fullnode simulates against LATEST object versions, so a spent
  // address-balance payment still simulates cleanly. The tx digest is
  // deterministic from the bytes; if the chain already knows it, this payment
  // is used up.
  if (!opts.skipExecutedCheck) {
    const digest = TransactionDataBuilder.getDigestFromBytes(txBytes);
    // null = never committed (gRPC NOT_FOUND); a transport error THROWS and
    // fails verify closed — we must not pass a payment we couldn't check.
    const known = await client.getTransactionBlock({ digest });
    if (known) throw new Invalid(ERR.alreadyExecuted, payer, `already executed: ${digest}`);
  }

  // Step 7: simulate the signed bytes unchanged.
  let dry: any;
  try {
    dry = await client.dryRunTransactionBlock({ transactionBlock: txBytes });
  } catch (e: any) {
    // Only a node's refusal is about the payment. If no node could answer, let
    // it surface as our error, so the buyer can tell that a retry may work.
    if (!(e instanceof NodeRejected)) throw e;
    throw new Invalid(ERR.simulationFailed, payer, `dry run failed: ${e.message}`);
  }
  if (dry.effects?.status?.status !== "success") {
    throw new Invalid(ERR.simulationFailed, payer, `simulation: ${dry.effects?.status?.error ?? dry.executionErrorSource ?? "failed"}`);
  }

  // Step 8: effects — payTo must receive EXACTLY `amount` of `asset`
  // (overpayment is a mismatch, not a margin).
  const received = receivedBy(dry.balanceChanges, req.payTo, req.asset);
  if (received === null || received !== BigInt(req.amount)) {
    throw new Invalid(ERR.transferMismatch, payer, `payTo credited ${received ?? "nothing"}, require exactly ${req.amount}`);
  }

  // The simulation loads each coin at the version that was signed, so it still
  // passes when another transaction has spent that coin since. Settle doesn't
  // need this: the broadcast itself is refused, and on a retry the transaction
  // that moved the coins may be this very payment.
  if (!opts.skipExecutedCheck) {
    const signed: any[] = [...(data.gasData?.payment ?? [])];
    for (const input of data.inputs ?? []) {
      const ref = input?.Object?.ImmOrOwnedObject ?? input?.Object?.Receiving;
      if (ref) signed.push(ref);
    }
    const spent = await client.findSpent(signed.filter((ref) => !isAddressBalance(ref)));
    if (spent) throw new Invalid(ERR.simulationFailed, payer, `coin ${spent} was already spent`);
  }
  return { payer, received, net, txBytes, signature, req, minEpoch, maxEpoch };
}

export async function verify(body: VerifySettleRequest): Promise<VerifyResponse> {
  try {
    const { payer } = await verifyCore(body);
    return { isValid: true, payer };
  } catch (e: any) {
    if (e instanceof Invalid) {
      if (e.message !== e.reason) console.log(`verify rejected (${e.reason}): ${e.message}`);
      return { isValid: false, invalidReason: e.reason, ...(e.payer ? { payer: e.payer } : {}) };
    }
    console.error("verify error:", e);
    return { isValid: false, invalidReason: ERR.verificationError };
  }
}

// The settlement claim (scheme spec, settlement step 3): the entry goes in
// before the broadcast, so a concurrent settle of the same payment sees the
// claim and returns `duplicate_settlement` instead of double-broadcasting
// (the second broadcast would fail on consumed coins anyway — Sui's digest
// uniqueness is the real replay protection). A resolved success stays
// claimed — the spec reads a repeat of an already-successful settle as
// `duplicate_settlement` too — while non-final failures release the claim.
const SETTLE_CACHE_MAX = 10_000;
interface Claim { done: boolean; promise: Promise<SettleResponse> }
const settled = new Map<string, Claim>();

// Payments this facilitator answered with settlement_pending, by settle key.
// The resource server retries such a settle once (x402 #3214); if the tx has
// landed by then, that one retry must get the success back, not
// duplicate_settlement. Consumed on the first retry; expires like core's
// in-memory PendingSettlementStore (5 minutes). `since` is when the first of
// those settles began, for executedBefore() below.
const PENDING_TTL_MS = 5 * 60_000;
const pendingSettles = new Map<string, { at: number; since: number }>();
function takePending(key: string): number | undefined {
  const p = pendingSettles.get(key);
  if (p === undefined) return undefined;
  pendingSettles.delete(key);
  return Date.now() - p.at <= PENDING_TTL_MS ? p.since : undefined;
}
function markPending(key: string, since: number): void {
  pendingSettles.set(key, { at: Date.now(), since });
  if (pendingSettles.size > SETTLE_CACHE_MAX) {
    const oldest = pendingSettles.keys().next().value;
    if (oldest !== undefined && oldest !== key) pendingSettles.delete(oldest);
  }
}

/**
 * Was this transaction already on-chain before our settle began?
 *
 * A node that hasn't indexed a transaction says "not found", then answers the
 * broadcast with the original success (seen on testnet, for up to ~150 ms). The
 * claims above catch that repeat, but they are gone after a restart. The
 * transaction's own checkpoint time survives one, so a payment that executed
 * before we were asked to settle it is a repeat, however fresh the node makes
 * it look. The margin allows for clock differences between us and the chain;
 * it also means a second process settling within it is NOT caught here, which
 * is what the startup hold below is for.
 */
const CLOCK_MARGIN_MS = 5_000;
function executedBefore(r: any, since: number): boolean {
  if (r?.timestampMs === null || r?.timestampMs === undefined) {
    console.warn(`settle: no on-chain time for ${r?.digest}, cannot rule out a repeat`);
    return false;
  }
  return Number(r.timestampMs) < since - CLOCK_MARGIN_MS;
}

/**
 * A deploy or restart overlaps two processes: the old one may have just settled
 * a payment that is then presented to the new one, which has no claim for it.
 * So for its first minute a process holds each settle a little longer than the
 * margin before looking at the chain. By then the old one's payment is indexed,
 * or old enough for executedBefore() to recognise. STARTUP_HOLD_MS=0 turns it off.
 */
const STARTUP_HOLD_MS = Number(process.env.STARTUP_HOLD_MS ?? CLOCK_MARGIN_MS + 1_000);
if (!Number.isFinite(STARTUP_HOLD_MS) || STARTUP_HOLD_MS < 0) {
  throw new Error("STARTUP_HOLD_MS must be zero or a positive number");
}
const STARTUP_WINDOW_MS = 60_000;
const startedAt = Date.now();

export async function settle(body: VerifySettleRequest): Promise<SettleResponse> {
  const network = body?.paymentRequirements?.network ?? "";
  const rawTx = body?.paymentPayload?.payload?.transaction;
  if (typeof rawTx !== "string" || rawTx.length === 0) {
    return { success: false, errorReason: ERR.invalidPayload, transaction: "", network };
  }
  // Idempotency key = the 32-byte tx digest (not the full base64, ≤120 KB)
  // PLUS the terms it settles against. A digest alone would hand one seller's
  // cached success to a second seller presenting the same signed bytes, since
  // the response carries no payTo. Only structurally valid requests are keyed;
  // a structural rejection is reported by run() and never cached.
  let key: string | undefined;
  try {
    const { req, net, txBytes } = checkStructure(body);
    key = [
      TransactionDataBuilder.getDigestFromBytes(txBytes),
      net.id,
      normalizeSuiAddress(req.payTo),
      normalizeStructTag(req.asset),
      BigInt(req.amount).toString(),
    ].join("|");
  } catch { /* run() returns the structural error */ }
  const hit = key === undefined ? undefined : settled.get(key);
  if (hit) {
    // In flight, or already settled successfully: `duplicate_settlement`
    // (spec settlement step 3), with the digest so the seller can reconcile.
    if (!hit.done) {
      return { success: false, errorReason: ERR.duplicateSettlement, transaction: key!.split("|")[0], network };
    }
    const prev = await hit.promise;
    if (prev.success) {
      return { success: false, errorReason: ERR.duplicateSettlement, ...(prev.payer ? { payer: prev.payer } : {}), transaction: prev.transaction, network };
    }
    return prev;
  }

  // Set just before the broadcast, so any later failure can still report it
  // (and its payer). A submit that threw may have reached a validator anyway.
  let broadcastDigest = "";
  let broadcastPayer = "";
  // Set when a broadcast didn't settle the payment as far as we know: refused,
  // or its outcome could not be determined even by digest lookup. The claim is
  // then released (spec failure path).
  let release = false;
  const run = (async (): Promise<SettleResponse> => {
    const pendingSince = key === undefined ? undefined : takePending(key);
    let since = pendingSince ?? Date.now();
    const duplicate = (res: SettleResponse): SettleResponse =>
      ({ success: false, errorReason: ERR.duplicateSettlement, ...(res.payer ? { payer: res.payer } : {}), transaction: res.transaction, network });
    try {
      const { req, net, txBytes } = checkStructure(body);
      const client = rpc(net);

      // Decode before touching the RPC, so a body that isn't a Sui transaction
      // is refused without costing a digest lookup. Anything already on-chain
      // decodes, so the idempotent retry below is unaffected.
      try { TransactionDataBuilder.fromBytes(txBytes); } catch { throw new Invalid(ERR.txUndecodable); }

      // A retry of our own pending settle isn't the old process's payment.
      if (STARTUP_HOLD_MS > 0 && pendingSince === undefined && Date.now() - startedAt < STARTUP_WINDOW_MS) {
        await new Promise((r) => setTimeout(r, STARTUP_HOLD_MS));
        since = Date.now();
      }

      // Durable idempotency: a settle retry after a restart (cache gone) finds
      // the payment already on-chain and gets the original outcome back
      // instead of an error — reconstructed from execution truth.
      const digest = TransactionDataBuilder.getDigestFromBytes(txBytes);
      // null = no node knows it (gRPC NOT_FOUND); a transport error THROWS to
      // the outer catch (fail closed) rather than reading as "no prior" and
      // risking a double broadcast.
      const prior = await client.getTransactionBlock({ digest });
      if (prior) {
        console.log(`settle: ${digest} already on-chain`);
        const res = executedResult(prior, req, net.id);
        // Already settled successfully = duplicate_settlement (spec step 3),
        // except for the one retry of a settle we answered settlement_pending:
        // that retry reconciles to the real outcome, unless the payment was
        // already on-chain when that settle began. An on-chain failure reports
        // as what it is.
        return res.success && (pendingSince === undefined || executedBefore(prior, since)) ? duplicate(res) : res;
      }

      // Re-verify immediately before broadcast — the verify→settle gap.
      const { payer, signature, minEpoch, maxEpoch } = await verifyCore(body, { skipExecutedCheck: true });

      // Settlement step 2: the current epoch must be inside the window — a
      // fullnode returns the cached result of an executed tx without
      // rechecking expiration, so without this a claim would live forever.
      const epoch = await client.getCurrentEpoch();
      if (epoch < minEpoch || epoch > maxEpoch) {
        throw new Invalid(ERR.invalidExpiration, payer, `current epoch ${epoch} outside ${minEpoch}..${maxEpoch}`);
      }

      broadcastDigest = digest;
      broadcastPayer = payer;
      const r = await client.executeTransactionBlock({
        transactionBlock: txBytes,
        signature,
      });
      const final = await client.waitForTransaction({ digest: r.digest, timeout: req.maxTimeoutSeconds > 0 ? req.maxTimeoutSeconds * 1000 : 60_000 });
      if (r.effects?.status?.status !== "success") {
        console.log(`settle failed on-chain ${r.digest}: ${r.effects?.status?.error}`);
        return { success: false, errorReason: ERR.transactionFailed, payer, transaction: r.digest, network: net.id };
      }
      // Execution truth beats simulation: re-assert what payTo actually got,
      // and require EXACTLY the amount (settlement_effects_mismatch).
      const received = receivedBy(r.balanceChanges ?? [], req.payTo, req.asset);
      if (received === null || received !== BigInt(req.amount)) {
        console.error(`settle ${r.digest}: executed but payTo received ${received ?? "nothing"}, require exactly ${req.amount}`);
        return { success: false, errorReason: ERR.settlementMismatch, payer, transaction: r.digest, network: net.id };
      }
      if (executedBefore(final, since)) {
        console.log(`settle: ${r.digest} was on-chain before this settle began`);
        return duplicate({ success: true, payer, transaction: r.digest, network: net.id });
      }
      console.log(`settled ${r.digest}: ${payer.slice(0, 10)}… paid ${received} ${req.asset.split("::").pop()} on ${net.id}`);
      return { success: true, payer, transaction: r.digest, network: net.id, amount: received.toString() };
    } catch (e: any) {
      if (e instanceof Invalid) {
        if (e.message !== e.reason) console.log(`settle rejected (${e.reason}): ${e.message}`);
        return { success: false, errorReason: e.reason, ...(e.payer ? { payer: e.payer } : {}), transaction: "", network };
      }
      console.error("settle error:", e);
      if (broadcastDigest) {
        // Submitting or waiting failed, so the outcome is unknown: look the tx up and
        // report what actually happened (spec settlement, failure path).
        try {
          const found = await rpc(networkById(network)!).getTransactionBlock({ digest: broadcastDigest });
          if (found) {
            const res = executedResult(found, body.paymentRequirements, network);
            return res.success && executedBefore(found, since) ? duplicate(res) : res;
          }
        } catch { /* fall through to settlement_pending */ }
        release = true;
        // The node refused the transaction as invalid, so there is nothing to
        // wait for. A retry of a pending settle stays pending: its first
        // broadcast may still land.
        if (e instanceof NodeRejected && pendingSince === undefined) {
          return { success: false, errorReason: ERR.transactionFailed, ...(broadcastPayer ? { payer: broadcastPayer } : {}), transaction: broadcastDigest, network };
        }
        // Still not established, and the transaction may yet execute, so report
        // settlement_pending with the digest: the x402 resource server then
        // retries settle once with the same signed bytes (#3214), matching
        // @x402/sui (#3082) and the EVM/SVM mechanisms. The claim is released
        // below so that retry rebuilds the outcome from chain.
        if (key !== undefined) markPending(key, since);
        return { success: false, errorReason: ERR.settlementPending, ...(broadcastPayer ? { payer: broadcastPayer } : {}), transaction: broadcastDigest, network };
      }
      // Nothing was broadcast this time, so a pending settle is still pending.
      if (key !== undefined && pendingSince !== undefined) markPending(key, since);
      return { success: false, errorReason: ERR.unexpectedSettle, transaction: "", network };
    }
  })();

  if (key === undefined) return run;
  const claim: Claim = { done: false, promise: run };
  settled.set(key, claim);
  if (settled.size > SETTLE_CACHE_MAX) {
    const oldest = settled.keys().next().value;
    if (oldest !== undefined && oldest !== key) settled.delete(oldest);
  }
  const result = await run;
  claim.done = true;
  // A rejection that never broadcast isn't a settlement — let the client fix
  // the payment and retry with the same bytes (e.g. after topping up gas).
  // A refused or unknown outcome isn't final either: releasing the claim lets a
  // retry rebuild the result from chain (the durable getTransactionBlock path).
  if (!result.success && (result.transaction === "" || release)) {
    settled.delete(key);
  }
  return result;
}

export function supported() {
  return {
    kinds: NETWORKS.map((n) => ({
      x402Version: 2,
      scheme: "exact",
      network: n.id,
      extra: { usdc: n.usdc, decimals: 6 },
    })),
    extensions: [],
    // No signers and no `extra.feePayer` advertised: the facilitator never
    // co-signs (no gas sponsorship) and holds no keys. Default-asset rows
    // live upstream in @x402/sui's defaultAssets table, not here.
    signers: { "sui:*": [] },
  };
}
