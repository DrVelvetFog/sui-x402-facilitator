/**
 * x402 v2 wire types — transcribed from the spec
 * (x402-foundation/x402: specs/x402-specification-v2.md +
 * specs/schemes/exact/scheme_exact_sui.md, fetched 2026-06-12).
 */

export interface PaymentRequirements {
  scheme: string;            // "exact"
  network: string;           // CAIP-2 style, e.g. "sui:testnet"
  amount: string;            // atomic units of `asset`
  asset: string;             // Sui coin type, e.g. "0x…::usdc::USDC"
  payTo: string;             // recipient Sui address
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

/** Sui `exact` scheme payload: the payer's complete signed transaction. */
export interface SuiExactPayload {
  signature: string;         // base64 Sui serialized signature
  transaction: string;       // base64 Sui transaction bytes
}

export interface PaymentPayload {
  x402Version: number;
  resource?: { url: string; description?: string; mimeType?: string };
  accepted: PaymentRequirements;
  payload: SuiExactPayload;
  extensions?: Record<string, unknown>;
}

export interface VerifySettleRequest {
  x402Version: number;
  paymentPayload: PaymentPayload;
  paymentRequirements: PaymentRequirements;
}

export interface VerifyResponse {
  isValid: boolean;
  invalidReason?: string;
  payer?: string;
}

export interface SettleResponse {
  success: boolean;
  errorReason?: string;
  payer?: string;
  transaction: string;       // settlement digest; "" on failure
  network: string;
  amount?: string;           // actual atomic units received by payTo
}

/**
 * Reason codes from the Sui exact scheme's appendix table
 * (scheme_exact_sui.md as rebased in x402-foundation/x402#3081, fetched
 * 2026-10-30). The scheme now defines its own `invalid_exact_sui_payload_*`
 * family; the earlier analogues this service invented are gone.
 */
export const ERR = {
  invalidVersion: "invalid_x402_version",
  unsupportedScheme: "unsupported_scheme",
  networkMismatch: "network_mismatch",
  invalidNetwork: "invalid_network",
  invalidPayload: "invalid_payload",
  invalidRequirements: "invalid_payment_requirements",
  txUndecodable: "invalid_exact_sui_payload_transaction_could_not_be_decoded",
  missingSender: "invalid_exact_sui_payload_missing_sender",
  suiSignature: "invalid_exact_sui_payload_invalid_signature",
  missingNonce: "invalid_exact_sui_payload_missing_nonce",
  invalidExpiration: "invalid_exact_sui_payload_invalid_expiration",
  alreadyExecuted: "invalid_exact_sui_payload_already_executed",
  simulationFailed: "invalid_exact_sui_payload_simulation_failed",
  transferMismatch: "invalid_exact_sui_payload_transfer_mismatch",
  verificationError: "invalid_exact_sui_payload_verification_error",
  duplicateSettlement: "duplicate_settlement",
  transactionFailed: "transaction_failed",
  settlementPending: "settlement_pending",
  settlementMismatch: "settlement_effects_mismatch",
  unexpectedSettle: "unexpected_settle_error",
} as const;
