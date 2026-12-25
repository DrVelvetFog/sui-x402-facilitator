/**
 * RPC failover over Sui **gRPC**. Wraps an ordered list of Sui fullnode gRPC
 * endpoints: each call tries the primary, and on a *transport* failure
 * (unavailable, deadline, network error, access refused) falls through to the
 * next. A deterministic gRPC status (INVALID_ARGUMENT — a real protocol
 * rejection) is NOT retried: every honest node answers the same, so failing
 * over would only hide the real reason. Digest lookups are the exception:
 * "not found" may only mean that node is behind, so they ask every endpoint.
 *
 * Transport note: gRPC replaced JSON-RPC because Mysten retired the public
 * JSON-RPC endpoints on fullnode.*.sui.io (testnet week of 2026-07-06, mainnet
 * week of 07-20) — gRPC on the same hosts is unaffected. Each method adapts the
 * gRPC result back into the small JSON-RPC response shape facilitator.ts already
 * consumes (`effects.status`, `balanceChanges[].owner.AddressOwner`,
 * `input.sender` / `transaction.data.sender`), so verify/settle stay
 * transport-agnostic.
 *
 * Only the methods the facilitator uses are exposed. A per-call timeout
 * turns a hung endpoint into a fast failover instead of a stuck settle.
 */
import type { ObjectError } from "@mysten/sui/client";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import type {
  DryRunTransactionBlockResponse, SuiTransactionBlockResponse,
} from "@mysten/sui/jsonRpc";

const CALL_TIMEOUT_MS = Number(process.env.RPC_TIMEOUT_MS ?? 20_000);
// Zero or NaN would abort every call at once and read as bad payments: fail at startup.
if (!Number.isFinite(CALL_TIMEOUT_MS) || CALL_TIMEOUT_MS <= 0) {
  throw new Error("RPC_TIMEOUT_MS must be a positive number");
}
/** How long an endpoint that hung is tried last instead of first. A settle
 * makes several calls; without this each one would wait out the timeout again. */
const HUNG_COOLDOWN_MS = 30_000;

/** Once one endpoint has answered a digest lookup with a miss, how long the
 * others get to say they know it. Bounds what a hung backup costs a payment. */
const LOOKUP_GRACE_MS = 2_000;

/** How long to wait before looking again for a coin a node doesn't know. */
const MISSING_COIN_RETRY_MS = 1_000;

/** gRPC statuses every honest node answers identically — a protocol rejection,
 * not a transport hiccup. Don't fail over on these. PERMISSION_DENIED and
 * UNAUTHENTICATED are not here: they are about our access to that one node. Nor
 * is NOT_FOUND: outside a digest lookup it is what an HTTP 404 turns into. */
const DETERMINISTIC = new Set([
  "INVALID_ARGUMENT", "FAILED_PRECONDITION", "OUT_OF_RANGE", "ALREADY_EXISTS",
]);

/** The node judged the transaction and said no, as opposed to not answering. */
export class NodeRejected extends Error {}

function grpcCode(err: any): string | undefined {
  const c = err?.code ?? err?.status;
  return typeof c === "string" ? c.toUpperCase() : undefined;
}
/** A recognized deterministic status stops failover; anything else (no code =
 * network/timeout) falls through to the next endpoint. */
function isDeterministic(err: any): boolean {
  const c = grpcCode(err);
  return c ? DETERMINISTIC.has(c) : false;
}
/** Did a node judge the request, or did we never get an answer? A fullnode
 * reports an expired transaction as INTERNAL, the code the transport also uses
 * for a connection that failed; only a real answer carries response metadata. */
function isVerdict(err: any): boolean {
  return isDeterministic(err) || (grpcCode(err) === "INTERNAL" && Object.keys(err?.meta ?? {}).length > 0);
}
/** A tx-lookup MISS: the digest was never committed, not indexed yet, or pruned
 * from this node's retention. The SDK throws the same `Transaction <digest> not
 * found` Error for an empty response, a node's NOT_FOUND and an HTTP 404 from
 * something in between, so look at the cause too: a node names the digest we
 * asked about, a proxy's 404 doesn't. Anything else must NOT read as "not
 * executed": that would let the replay guard pass an already-settled payment. */
function isTxNotFound(err: any, digest: string): boolean {
  if (err?.message !== `Transaction ${digest} not found`) return false;
  return err.cause === undefined || String(err.cause?.message).includes(digest);
}

// --- adapters: gRPC TransactionResult -> the JSON-RPC shapes facilitator.ts reads ---
function txOf(r: any): any {
  return r?.$kind === "Transaction" ? r.Transaction : r.FailedTransaction;
}
function statusOf(tx: any): { status: "success" | "failure"; error?: string } {
  const ok = tx?.status?.success === true;
  return { status: ok ? "success" : "failure", error: tx?.status?.success === false ? tx?.status?.error?.message : undefined };
}
/** gRPC BalanceChange is per-address (`{ coinType, address, amount }`) — every
 * entry is an AddressOwner (the API surfaces no object/shared owner kind). */
function balanceChangesOf(tx: any): any[] {
  return (tx?.balanceChanges ?? []).map((b: any) => ({
    coinType: b.coinType, amount: b.amount, owner: { AddressOwner: b.address },
  }));
}

export class FailoverRpc {
  private clients: SuiGrpcClient[];
  private hungUntil: number[];
  constructor(urls: string[], network: string) {
    if (urls.length === 0) throw new Error("no RPC urls configured");
    this.clients = urls.map((baseUrl) => new SuiGrpcClient({ network, baseUrl }));
    this.hungUntil = urls.map(() => 0);
  }

  /**
   * One call to one endpoint, with its own deadline; `op` must pass `signal` to
   * the SDK call, which is the only per-call limit the SDK honours (it ignores
   * a `timeout` given to the client constructor).
   */
  private async attempt<T>(i: number, op: (c: SuiGrpcClient, signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
    try {
      return await op(this.clients[i], signal);
    } catch (err) {
      if (signal.aborted) this.hungUntil[i] = Date.now() + HUNG_COOLDOWN_MS;
      throw err;
    }
  }

  /** Run `op` against each endpoint until one answers or a deterministic error
   * stops us. */
  private async run<T>(op: (c: SuiGrpcClient, signal: AbortSignal) => Promise<T>): Promise<T> {
    const now = Date.now();
    const hung = (i: number) => Number(this.hungUntil[i] > now);
    const order = this.clients.map((_, i) => i).sort((a, b) => hung(a) - hung(b));
    let lastErr: unknown;
    for (const i of order) {
      try {
        return await this.attempt(i, op);
      } catch (err) {
        // Keep a node's verdict over a later endpoint's failure to answer.
        if (!isVerdict(lastErr)) lastErr = err;
        if (isDeterministic(err) || i === order[order.length - 1]) throw lastErr;
        console.warn(`rpc endpoint ${i} failed (${(err as any)?.message ?? err}); trying next`);
      }
    }
    throw lastErr;
  }

  /**
   * Replay guard + idempotent-settle reconstruction. Returns the executed tx
   * adapted to the JSON-RPC shape, or `null` if no endpoint knows the digest
   * (gRPC NOT_FOUND). A *transport* failure on all of them THROWS — the caller
   * must fail closed, never read an unreachable node as "not executed".
   *
   * Every endpoint is asked at once, because a miss is weak evidence: a
   * fullnode answers NOT_FOUND until it has indexed the transaction. One that
   * knows it wins. One that is down is passed over, so a broken backup can't
   * sink a new payment.
   */
  async getTransactionBlock(input: { digest: string }): Promise<SuiTransactionBlockResponse | null> {
    const lookup = async (c: SuiGrpcClient, signal: AbortSignal) => {
      try {
        return await c.getTransaction({
          digest: input.digest,
          signal,
          include: { balanceChanges: true, transaction: true },
        });
      } catch (err) {
        // A miss is an answer, not a failure, and the usual one for a new payment.
        if (isTxNotFound(err, input.digest)) return null;
        throw err;
      }
    };
    const all = this.clients.map((_, i) => i);
    const awake = all.filter((i) => this.hungUntil[i] <= Date.now());
    const ask = awake.length ? awake : all;
    const r = await new Promise<Awaited<ReturnType<typeof lookup>>>((resolve, reject) => {
      let left = ask.length;
      let lastErr: unknown;
      let grace: NodeJS.Timeout | undefined;
      for (const i of ask) {
        this.attempt(i, lookup).then((found) => {
          if (found) { clearTimeout(grace); resolve(found); }
          else grace ??= setTimeout(() => resolve(null), LOOKUP_GRACE_MS);
        }, (err) => {
          lastErr = err;
          console.warn(`rpc endpoint ${i} failed a digest lookup (${err?.message ?? err})`);
        }).then(() => {
          if (--left > 0) return;
          clearTimeout(grace);
          if (grace) resolve(null); else reject(lastErr); // no-op if already resolved
        });
      }
    });
    if (r === null) return null;
    const tx = txOf(r);
    return {
      digest: tx.digest,
      timestampMs: tx.timestampMs,
      transaction: { data: { sender: tx.transaction?.sender } },
      effects: { status: statusOf(tx) },
      balanceChanges: balanceChangesOf(tx),
    } as unknown as SuiTransactionBlockResponse;
  }

  /** Throws NodeRejected when a node refused to simulate the transaction, and
   * the transport's own error when none could be asked. */
  async dryRunTransactionBlock(input: { transactionBlock: Uint8Array }): Promise<DryRunTransactionBlockResponse> {
    const r = await this.run((c, signal) => c.simulateTransaction({
      transaction: input.transactionBlock,
      signal,
      include: { balanceChanges: true, transaction: true },
    })).catch((err) => {
      throw isVerdict(err) ? new NodeRejected(err?.message ?? String(err)) : err;
    });
    const tx = txOf(r);
    return {
      input: { sender: tx.transaction?.sender },
      effects: { status: statusOf(tx) },
      balanceChanges: balanceChangesOf(tx),
    } as unknown as DryRunTransactionBlockResponse;
  }

  /**
   * The first of these exact object versions that can't be used any more, or
   * undefined. Only a newer version proves that: a node that is behind shows an
   * older one, or nothing for a coin created moments ago, so a missing coin
   * gets a second look before it counts as gone.
   */
  async findSpent(refs: { objectId: string; version: string }[]): Promise<string | undefined> {
    let left = refs;
    for (let look = 0; look < 2 && left.length > 0; look++) {
      if (look > 0) await new Promise((r) => setTimeout(r, MISSING_COIN_RETRY_MS));
      const asked = left;
      const objects = await this.run(async (c, signal) => {
        const r = await c.getObjects({ objectIds: asked.map((o) => o.objectId), signal });
        for (const o of r.objects) if (o instanceof Error && (o as ObjectError).reason === "unknown") throw o;
        return r.objects;
      });
      const moved = asked.find((ref, i) => {
        const now = objects[i];
        return !(now instanceof Error) && BigInt(now.version) > BigInt(ref.version);
      });
      if (moved) return moved.objectId;
      left = asked.filter((_, i) => objects[i] instanceof Error);
    }
    return left[0]?.objectId;
  }

  /** Throws NodeRejected when the only endpoint asked refused the transaction
   * as invalid. If another was tried first it may have submitted it, so then the
   * original error is thrown and the outcome stays unknown. */
  async executeTransactionBlock(input: { transactionBlock: Uint8Array; signature: string }): Promise<SuiTransactionBlockResponse> {
    // Re-broadcasting an already-executed gasless tx over gRPC returns CACHED
    // SUCCESS effects — no throw, no TransactionAlreadyExecuted (verified on
    // testnet gRPC, both include masks; x402 #2615). So execute does NOT
    // self-guard by erroring: settle()'s executed-first getTransactionBlock
    // check is LOAD-BEARING, and settle() also compares the transaction's own
    // on-chain time (from waitForTransaction; this response carries none) with
    // when the settle began, for a node that hadn't indexed it yet.
    // The same property makes failover safe here: if the first endpoint timed
    // out but did submit, the next one returns that same transaction's result.
    let attempts = 0;
    const r = await this.run((c, signal) => {
      attempts++;
      return c.executeTransaction({
        transaction: input.transactionBlock,
        signal,
        signatures: [input.signature],
        include: { balanceChanges: true },
      });
    }).catch((err) => {
      throw attempts === 1 && grpcCode(err) === "INVALID_ARGUMENT" ? new NodeRejected(err.message) : err;
    });
    const tx = txOf(r);
    return {
      digest: tx.digest,
      effects: { status: statusOf(tx) },
      balanceChanges: balanceChangesOf(tx),
    } as unknown as SuiTransactionBlockResponse;
  }

  /** Current epoch, for the settle-time expiration window (scheme spec,
   * settlement step 2). A failure THROWS so settle fails closed. */
  async getCurrentEpoch(): Promise<bigint> {
    const r: any = await this.run((c, signal) =>
      (c as any).ledgerService.getEpoch({ readMask: { paths: ["epoch"] } }, { abort: signal }));
    const e = r?.response?.epoch?.epoch;
    if (e === null || e === undefined) throw new Error("epoch missing from getEpoch response");
    return BigInt(e);
  }

  /** waitForTransaction has its own poll semantics — the gRPC client's native
   * wait shares the base CoreClient poll. Patience per endpoint is `timeout` or
   * the per-call deadline, whichever is shorter. */
  async waitForTransaction(input: { digest: string; timeout?: number }): Promise<SuiTransactionBlockResponse> {
    const r = await this.run((c, signal) => c.waitForTransaction({ digest: input.digest, timeout: input.timeout, signal }));
    const tx = txOf(r);
    return { digest: tx.digest, timestampMs: tx.timestampMs, effects: { status: statusOf(tx) } } as unknown as SuiTransactionBlockResponse;
  }
}
