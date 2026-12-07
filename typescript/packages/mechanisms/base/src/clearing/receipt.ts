import { decodeEntryReceipt, payRequestDigest } from "./encoding";
import { recoverOperatorAck } from "./signature";
import { creditsRoot, verifyOpening } from "./tree";
import {
  type ClearingAck,
  type ClearingDeployment,
  type ClearingPayRequest,
  type ClearingPayResponse,
  type ClearingReceipt,
  type ClearingState,
} from "./types";

/**
 * Computes the fallback next-epoch state signed by `req.nextSignature`.
 *
 * @param req - Signed payment request
 * @returns Fallback next-epoch state
 */
export function nextStateForRequest(req: ClearingPayRequest): ClearingState {
  return {
    epoch: (BigInt(req.payerState.epoch) + 1n).toString(),
    account: req.payerState.account,
    payments: creditsRoot(req.credits),
    previous: req.latest,
  };
}

/**
 * Checks whether two `ClearingState` values are field-for-field equal.
 *
 * @param a - First state
 * @param b - Second state
 * @returns True when all four state fields match
 */
export function statesEqual(a: ClearingState, b: ClearingState): boolean {
  return (
    a.epoch === b.epoch &&
    a.account.toLowerCase() === b.account.toLowerCase() &&
    a.payments.toLowerCase() === b.payments.toLowerCase() &&
    a.previous.toLowerCase() === b.previous.toLowerCase()
  );
}

/**
 * Extracts the `ClearingState` fields from an operator `ClearingAck`.
 *
 * @param ack - Operator acknowledgement
 * @returns State committed by `ack`
 */
export function ackState(ack: ClearingAck): ClearingState {
  return {
    epoch: ack.epoch,
    account: ack.account,
    payments: ack.payments,
    previous: ack.previous,
  };
}

/**
 * Verifies an operator response against `req`, `deployment`, `payTo`, and `amount`.
 * Returns `payTo`'s verified receipt on success, or throws on any mismatch.
 *
 * @param deployment - Pinned clearing deployment
 * @param req - Signed payment request
 * @param resp - Operator pay response (or reconstructed settlement extra)
 * @param payTo - Expected recipient address
 * @param amount - Expected minimum cumulative payment amount
 * @returns Verified recipient `ClearingReceipt`
 */
export async function verifyReceipt(
  deployment: ClearingDeployment,
  req: ClearingPayRequest,
  resp: ClearingPayResponse,
  payTo: `0x${string}`,
  amount: bigint,
): Promise<ClearingReceipt> {
  if (resp.requestDigest.toLowerCase() !== payRequestDigest(req).toLowerCase()) {
    throw new Error("clearing: invalid receipt: requestDigest is not the request's digest");
  }

  const state = ackState(resp.ack);
  let wantSig: `0x${string}`;
  if (statesEqual(state, req.payerState)) {
    wantSig = req.signature;
  } else if (statesEqual(state, nextStateForRequest(req))) {
    wantSig = req.nextSignature;
  } else {
    throw new Error("clearing: invalid receipt: ack state is neither of the request's states");
  }

  if (resp.ack.payerSignature.toLowerCase() !== wantSig.toLowerCase()) {
    throw new Error("clearing: invalid receipt: ack payer signature differs from the request's");
  }

  let recoveredOperator: `0x${string}`;
  try {
    recoveredOperator = await recoverOperatorAck(deployment, state, resp.ack.operatorSignature);
  } catch {
    throw new Error("clearing: invalid receipt: operator signature");
  }
  if (recoveredOperator.toLowerCase() !== deployment.operator.toLowerCase()) {
    throw new Error("clearing: invalid receipt: operator signature");
  }

  const matching = resp.receipts.filter(r => r.recipient.toLowerCase() === payTo.toLowerCase());
  if (matching.length !== 1) {
    throw new Error("clearing: invalid receipt: no single receipt for payTo");
  }
  const receipt = matching[0];

  const decoded = decodeEntryReceipt(receipt.entryReceipt);
  if (
    !statesEqual(decoded.state, state) ||
    decoded.signature.toLowerCase() !== resp.ack.payerSignature.toLowerCase() ||
    decoded.acknowledgement.toLowerCase() !== resp.ack.operatorSignature.toLowerCase()
  ) {
    throw new Error("clearing: invalid receipt: entry receipt state differs from the ack");
  }

  const o = decoded.opening;
  const p = receipt.opening;
  const siblingsMatch =
    o.siblings.length === p.siblings.length &&
    o.siblings.every((s, idx) => s.toLowerCase() === p.siblings[idx].toLowerCase());

  if (
    decoded.entry.recipient.toLowerCase() !== payTo.toLowerCase() ||
    decoded.entry.cumulative !== receipt.cumulative ||
    o.position !== p.position ||
    o.leafCount !== p.leafCount ||
    !siblingsMatch
  ) {
    throw new Error("clearing: invalid receipt: receipt fields differ from the entry receipt");
  }

  if (BigInt(receipt.cumulative) < amount) {
    throw new Error("clearing: invalid receipt: entry does not cover the amount");
  }

  verifyOpening(decoded.entry, decoded.opening, state.payments);
  return receipt;
}
