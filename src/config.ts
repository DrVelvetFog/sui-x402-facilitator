/**
 * Network registry. `sui:mainnet` is the only Sui id in the x402 spec; the
 * testnet id is our proposal (`sui:testnet`, CAIP-2 style) — flagged in the
 * README and to be raised in the foundation directory PR.
 *
 * USDC coin types are Circle's official deployments
 * (https://developers.circle.com/stablecoins/usdc-contract-addresses),
 * 6 decimals — verified against on-chain coin metadata 2026-06-12.
 */
export interface NetworkConfig {
  /** CAIP-2 style id, e.g. "sui:testnet" */
  id: string;
  /**
   * Failover list, first = primary. Comma-separated in env. Defaults stay
   * OFFICIAL-ONLY on purpose: verification trusts the RPC's answers (dry-run
   * results, balance changes, digest lookups), so a malicious endpoint could
   * falsely validate a payment — only add endpoints you trust.
   */
  rpcUrls: string[];
  /** Canonical USDC coin type, advertised in /supported as a courtesy. */
  usdc: string;
  /**
   * Contract functions a payment may call besides Sui's own coin functions,
   * as "package::module::function". A listed function must never pay a third
   * party out of money the caller doesn't own: see checkCommands().
   */
  swapCalls: string[];
}

// Cetus: swap SUI for the shop's coin in the payment itself.
const cetus = (pkg: string) => ["flash_swap", "swap_pay_amount", "repay_flash_swap"].map((f) => `${pkg}::pool::${f}`);

// A declared-but-blank variable (a common platform mistake) must fail at
// startup, not leave a network advertised with no RPC behind it.
function urls(name: string, fallback: string): string[] {
  const list = (process.env[name] ?? fallback).split(",").map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) throw new Error(`${name} is set but lists no RPC URLs`);
  return list;
}

const TESTNET: NetworkConfig = {
  id: "sui:testnet",
  rpcUrls: urls("SUI_TESTNET_RPC", "https://fullnode.testnet.sui.io:443"),
  usdc: "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC",
  swapCalls: cetus("0x0c7ae833c220aa73a3643a0d508afa4ac5d50d97312ea4584e35f9eb21b9df12"),
};

const MAINNET: NetworkConfig = {
  id: "sui:mainnet",
  rpcUrls: urls("SUI_MAINNET_RPC", "https://fullnode.mainnet.sui.io:443"),
  usdc: "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC",
  swapCalls: cetus("0x276cc3060ce52f746c711627dcc72fb859d75f0f31f6a0ed4cfe0ff32c7fdacd"),
};

/** Mainnet stays off until the deliberate hardening pass (FACILITATOR_PLAN.md). */
export const NETWORKS: NetworkConfig[] =
  process.env.ENABLE_MAINNET === "1" ? [TESTNET, MAINNET] : [TESTNET];

export const PORT = Number(process.env.PORT ?? 4402);

export function networkById(id: string): NetworkConfig | undefined {
  return NETWORKS.find((n) => n.id === id);
}
