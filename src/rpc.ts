/**
 * RPC failover over Sui **gRPC**. Wraps an ordered list of Sui fullnode gRPC
 * endpoints: each call tries the primary, and on a *transport* failure
 * (unavailable, deadline, network error) falls through to the next. A
 * deterministic gRPC status (NOT_FOUND, INVALID_ARGUMENT — a real protocol
 * rejection) is NOT retried: every honest node answers the same, so failing
 * over would only hide the real reason.
 *
 * Transport note: gRPC replaced JSON-RPC because Mysten retired the public
 * JSON-RPC endpoints on fullnode.*.sui.io (testnet week of 2026-07-06, mainnet
 * week of 07-20) — gRPC on the same hosts is unaffected. Each method adapts the
 * gRPC result back into the small JSON-RPC response shape facilitator.ts already
 * consumes (`effects.status`, `balanceChanges[].owner.AddressOwner`,
 * `input.sender` / `transaction.data.sender`), so verify/settle stay
 * transport-agnostic.
 *
 * Only the four methods the facilitator uses are exposed. A per-call timeout
 * turns a hung endpoint into a fast failover instead of a stuck settle.
 */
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

/** gRPC statuses every honest node answers identically — a protocol rejection,
 * not a transport hiccup. Don't fail over on these. */
const DETERMINISTIC = new Set([
  "NOT_FOUND", "INVALID_ARGUMENT", "FAILED_PRECONDITION", "OUT_OF_RANGE",
  "ALREADY_EXISTS", "PERMISSION_DENIED", "UNAUTHENTICATED",
]);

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
/** A tx-lookup MISS: the digest was never committed (or pruned from this
 * node's retention). Two real shapes, verified live: the fullnode answers
 * gRPC NOT_FOUND, and the SDK's own empty-response guard throws a plain
 * `Transaction <digest> not found` Error with no code (grpc/core.ts). Only
 * those — keyed to the digest we asked about — read as a miss. Anything else
 * (proxy 404, retired-method error) must NOT read as "not executed": that
 * would let the replay guard pass an already-settled payment. */
function isTxNotFound(err: any, digest: string): boolean {
  if (grpcCode(err) === "NOT_FOUND") return true;
  return err?.message === `Transaction ${digest} not found`;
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
   * Run `op` against each endpoint until one answers or a deterministic error
   * stops us. Every attempt gets its own deadline; `op` must pass `signal` to
   * the SDK call, which is the only per-call limit the SDK honours (it ignores
   * a `timeout` given to the client constructor).
   */
  private async run<T>(op: (c: SuiGrpcClient, signal: AbortSignal) => Promise<T>): Promise<T> {
    const now = Date.now();
    const hung = (i: number) => Number(this.hungUntil[i] > now);
    const order = this.clients.map((_, i) => i).sort((a, b) => hung(a) - hung(b));
    let lastErr: unknown;
    for (const i of order) {
      const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
      try {
        return await op(this.clients[i], signal);
      } catch (err) {
        lastErr = err;
        if (signal.aborted) this.hungUntil[i] = Date.now() + HUNG_COOLDOWN_MS;
        if (isDeterministic(err) || i === order[order.length - 1]) throw err;
        console.warn(`rpc endpoint ${i} failed (${(err as any)?.message ?? err}); trying next`);
      }
    }
    throw lastErr;
  }

  /**
   * Replay guard + idempotent-settle reconstruction. Returns the executed tx
   * adapted to the JSON-RPC shape, or `null` if the digest was never committed
   * (gRPC NOT_FOUND). A *transport* failure THROWS — the caller must fail
   * closed, never read an unreachable node as "not executed".
   */
  async getTransactionBlock(input: { digest: string }): Promise<SuiTransactionBlockResponse | null> {
    const r = await this.run(async (c, signal) => {
      try {
        return await c.getTransaction({
          digest: input.digest,
          signal,
          include: { balanceChanges: true, transaction: true },
        });
      } catch (err) {
        // A miss is an answer, not a failure, and the usual one for a new
        // payment. Settle it here: the SDK's plain Error has no code, so run()
        // would fail over and a broken backup would sink every new payment.
        if (isTxNotFound(err, input.digest)) return null;
        throw err;
      }
    });
    if (r === null) return null;
    const tx = txOf(r);
    return {
      digest: tx.digest,
      transaction: { data: { sender: tx.transaction?.sender } },
      effects: { status: statusOf(tx) },
      balanceChanges: balanceChangesOf(tx),
    } as unknown as SuiTransactionBlockResponse;
  }

  async dryRunTransactionBlock(input: { transactionBlock: Uint8Array }): Promise<DryRunTransactionBlockResponse> {
    const r = await this.run((c, signal) => c.simulateTransaction({
      transaction: input.transactionBlock,
      signal,
      include: { balanceChanges: true, transaction: true },
    }));
    const tx = txOf(r);
    return {
      input: { sender: tx.transaction?.sender },
      effects: { status: statusOf(tx) },
      balanceChanges: balanceChangesOf(tx),
    } as unknown as DryRunTransactionBlockResponse;
  }

  async executeTransactionBlock(input: { transactionBlock: Uint8Array; signature: string }): Promise<SuiTransactionBlockResponse> {
    // Re-broadcasting an already-executed gasless tx over gRPC returns CACHED
    // SUCCESS effects — no throw, no TransactionAlreadyExecuted (verified on
    // testnet gRPC, both include masks; x402 #2615). So execute does NOT
    // self-guard by erroring: settle()'s executed-first getTransactionBlock
    // check is LOAD-BEARING — it dedups an already-committed digest before we
    // call execute, so a replayed settle can't observe a fresh success and
    // re-release the resource.
    // The same property makes failover safe here: if the first endpoint timed
    // out but did submit, the next one returns that same transaction's result.
    const r = await this.run((c, signal) => c.executeTransaction({
      transaction: input.transactionBlock,
      signal,
      signatures: [input.signature],
      include: { balanceChanges: true },
    }));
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
    return { digest: tx.digest, effects: { status: statusOf(tx) } } as unknown as SuiTransactionBlockResponse;
  }
}
