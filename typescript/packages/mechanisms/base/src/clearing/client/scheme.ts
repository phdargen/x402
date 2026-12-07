import type {
  Network,
  PaymentPayloadContext,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeClientHooks,
  SchemeNetworkClient,
} from "@x402/core/types";
import { bytesToHex, hexToBytes } from "viem";
import { findDefaultAsset } from "@x402/evm";
import type { ClientEvmSigner } from "@x402/evm";
import {
  CLEARING_DEFAULT_IN_FLIGHT_LIMIT_MS,
  CLEARING_DEFAULT_OPERATOR_TIMEOUT_MS,
  CLEARING_EMPTY_ROOT,
  CLEARING_MAX_UNRESOLVED,
  CLEARING_SCHEME,
} from "../constants";
import { payRequestDigest } from "../encoding";
import { ClearingOperatorClient } from "../operator";
import { nextStateForRequest, statesEqual } from "../receipt";
import { buildStateTypedData, recoverStateSigner, validateDeployment } from "../signature";
import {
  type ClearingDeployment,
  type ClearingEntry,
  type ClearingPayRequest,
  type ClearingState,
  type PrepareResponse,
  type PreviousState,
  decodePayRequestPayload,
  parseStrictAddress,
  parseU64String,
  validateSignatureBytes,
} from "../types";
import {
  type CountersignedState,
  type ParsedClearingPayment,
  checkPrepare,
  countersignedMatchesPrevious,
  parseRequirements,
  verifySettlementExtra,
} from "./checks";

const SETTLEMENT_PENDING_REASON = "settlement_pending";

/** Error thrown when a caller starts a new clearing payment while another is still in flight. */
export class PaymentInFlightError extends Error {
  /** Creates a `PaymentInFlightError` error instance. */
  constructor() {
    super("clearing client: a payment is in flight");
    this.name = "PaymentInFlightError";
  }
}

/** Configuration for the EVM `clearing` client scheme. */
export interface ClearingClientConfig {
  /** EVM signer providing `address` and EIP-712 `signTypedData` (including domain `salt`). */
  signer: ClientEvmSigner;
  /** Pinned operator deployments keyed by CAIP-2 network (e.g. `eip155:84532`). */
  deployments: Partial<Record<Network, ClearingDeployment>>;
  /**
   * Required maximum spend per payment in atomic USDC base units, inclusive of the operator fee.
   * When `@x402/core` also supplies `context.maxAmountPerPayment`, the smaller cap applies to `amount + fee`.
   */
  maxPerPayment: bigint | string;
  /** Optional static access key or async supplier sent as `Micropayments-Key`. */
  accessKey?: string | (() => string | Promise<string>);
  /** Optional custom `fetch` implementation for operator calls. */
  fetch?: typeof globalThis.fetch;
  /** Optional maximum milliseconds before an unanswered payment becomes unresolved (default 60,000). */
  inFlightLimitMs?: number;
  /** Optional operator HTTP request timeout in milliseconds (default 15,000). */
  operatorTimeoutMs?: number;
}

/** Counters tracking payment outcomes since client construction. */
export interface ClearingClientStats {
  /** Payments whose operator receipt verified. */
  paid: number;
  /** `settlement_pending` answers that triggered a verbatim resend. */
  recovered: number;
  /** Payments taken by the operator whose resource request did not succeed. */
  chargedNotServed: number;
  /** Payments that could no longer settle before their outcome was observed. */
  unknown: number;
}

type PaymentPhase = "idle" | "inFlight" | "recovering" | "resent" | "unresolved";
type UnresolvedOutcome = "open" | "taken" | "dropped" | "unknown";

interface SignedRequestRecord {
  req: ClearingPayRequest;
  digest: `0x${string}`;
  entries: ClearingEntry[];
}

interface PendingPayment {
  record: SignedRequestRecord;
  payment: ParsedClearingPayment;
  payload: Record<string, unknown>;
}

interface AccountState {
  deployment: ClearingDeployment;
  operator: ClearingOperatorClient;
  lock: Promise<void>;
  last: CountersignedState | null;
  pending: PendingPayment | null;
  phase: PaymentPhase;
  sinceMs: number;
  unresolved: SignedRequestRecord[];
}

/**
 * Builds the current-epoch `CountersignedState` view for a signed request.
 *
 * @param record - Signed request record
 * @returns Current-epoch countersigned state
 */
function currentCountersigned(record: SignedRequestRecord): CountersignedState {
  return {
    state: record.req.payerState,
    signature: record.req.signature,
    entries: record.entries,
  };
}

/**
 * Builds the fallback next-epoch `CountersignedState` view for a signed request.
 *
 * @param record - Signed request record
 * @returns Fallback next-epoch countersigned state
 */
function nextCountersigned(record: SignedRequestRecord): CountersignedState {
  return {
    state: nextStateForRequest(record.req),
    signature: record.req.nextSignature,
    entries: record.req.credits.map(c => ({ recipient: c.recipient, cumulative: c.amount })),
  };
}

/**
 * Resolves the status of one unresolved signed request against a newer prepare response.
 *
 * @param record - Unresolved signed request
 * @param msg - Current open-epoch state from prepare
 * @param prev - Previous state from prepare
 * @returns Classified outcome (`open`, `taken`, `dropped`, or `unknown`)
 */
function classifyOutcome(
  record: SignedRequestRecord,
  msg: ClearingState,
  prev: PreviousState,
): UnresolvedOutcome {
  const reqEpoch = BigInt(record.req.payerState.epoch);
  const msgEpoch = BigInt(msg.epoch);
  const cur = currentCountersigned(record);
  const next = nextCountersigned(record);

  if (msgEpoch < reqEpoch) {
    return "open";
  }
  if (msgEpoch === reqEpoch) {
    return countersignedMatchesPrevious(cur, prev) ? "taken" : "open";
  }
  if (msgEpoch === reqEpoch + 1n) {
    if (
      countersignedMatchesPrevious(next, prev) ||
      msg.previous.toLowerCase() === record.req.payerState.payments.toLowerCase()
    ) {
      return "taken";
    }
    if (msg.previous.toLowerCase() === record.req.latest.toLowerCase()) {
      return "open";
    }
    return "dropped";
  }
  if (msgEpoch === reqEpoch + 2n) {
    if (msg.previous.toLowerCase() === next.state.payments.toLowerCase()) {
      return "taken";
    }
  }
  return "unknown";
}

/**
 * Parses and validates the required positive u64 `maxPerPayment` configuration value.
 *
 * @param raw - Caller-provided bigint or decimal string
 * @returns Positive `bigint` cap in atomic USDC units
 */
function parseMaxPerPayment(raw: bigint | string): bigint {
  let cap: bigint;
  if (typeof raw === "bigint") {
    cap = raw;
  } else {
    cap = parseU64String(raw);
  }
  if (cap <= 0n || cap > (1n << 64n) - 1n) {
    throw new Error("clearing client: maxPerPayment must be a positive u64");
  }
  return cap;
}

/**
 * Client-side EVM implementation of the x402 `clearing` scheme.
 *
 * Prepares dual-epoch payment states with the pinned clearing operator, verifies every field
 * before signing, serializes in-flight payments per deployment, resends verbatim on a first
 * `settlement_pending` recovery, and resolves unanswered payments against subsequent prepares.
 */
export class ClearingEvmScheme implements SchemeNetworkClient {
  readonly scheme = CLEARING_SCHEME;
  readonly schemeHooks: SchemeClientHooks;
  findDefaultAsset = findDefaultAsset;

  private readonly signer: ClientEvmSigner;
  private readonly payer: `0x${string}`;
  private readonly maxPerPayment: bigint;
  private readonly inFlightLimitMs: number;
  private readonly deployments: Map<Network, ClearingDeployment>;
  private readonly accounts: Map<Network, AccountState>;

  private paidCount = 0;
  private recoveredCount = 0;
  private chargedNotServedCount = 0;
  private unknownCount = 0;

  /**
   * Constructs a `ClearingEvmScheme` client bound to `config.signer` and pinned deployments.
   *
   * @param config - Signer, pinned deployments, and required per-payment cap
   */
  constructor(config: ClearingClientConfig) {
    if (!config.signer) {
      throw new Error("clearing client: no signer");
    }
    this.signer = config.signer;
    try {
      this.payer = parseStrictAddress(config.signer.address);
    } catch {
      throw new Error("clearing client: the signer's address is invalid");
    }
    this.maxPerPayment = parseMaxPerPayment(config.maxPerPayment);
    this.inFlightLimitMs = config.inFlightLimitMs ?? CLEARING_DEFAULT_IN_FLIGHT_LIMIT_MS;
    if (!Number.isFinite(this.inFlightLimitMs) || this.inFlightLimitMs < 0) {
      throw new Error("clearing client: invalid inFlightLimitMs");
    }
    const operatorTimeoutMs = config.operatorTimeoutMs ?? CLEARING_DEFAULT_OPERATOR_TIMEOUT_MS;
    if (!Number.isFinite(operatorTimeoutMs) || operatorTimeoutMs <= 0) {
      throw new Error("clearing client: invalid operatorTimeoutMs");
    }

    const entries = Object.entries(config.deployments) as Array<
      [Network, ClearingDeployment | undefined]
    >;
    this.deployments = new Map();
    this.accounts = new Map();

    for (const [network, rawDeployment] of entries) {
      if (!rawDeployment) {
        continue;
      }
      if (rawDeployment.network !== network) {
        throw new Error("clearing client: a deployment is keyed by another network");
      }
      const deployment = validateDeployment(rawDeployment);
      this.deployments.set(network, deployment);
      this.accounts.set(network, {
        deployment,
        operator: new ClearingOperatorClient(
          deployment.operatorUrl,
          config.accessKey,
          config.fetch,
          operatorTimeoutMs,
        ),
        lock: Promise.resolve(),
        last: null,
        pending: null,
        phase: "idle",
        sinceMs: 0,
        unresolved: [],
      });
    }

    if (this.accounts.size === 0) {
      throw new Error("clearing client: no deployments");
    }

    this.schemeHooks = {
      onPaymentResponse: async ctx => {
        const { deployment, payment } = parseRequirements(
          ctx.requirements,
          this.deployments,
          this.payer,
        );
        const account = this.accounts.get(deployment.network)!;
        const req = decodePayRequestPayload(ctx.paymentPayload.payload);
        const digest = payRequestDigest(req);

        return this.withAccountLock(account, async () => {
          const isPending = account.pending !== null && account.pending.record.digest === digest;
          const settle = ctx.settleResponse;

          if (settle?.success) {
            let countersigned: ClearingState;
            try {
              countersigned = await verifySettlementExtra(deployment, req, payment, settle.extra);
            } catch (err) {
              if (isPending) {
                account.phase = "unresolved";
              }
              throw err;
            }
            this.paidCount += 1;
            if (isPending && account.pending) {
              this.acceptState(
                account,
                this.selectCountersigned(account.pending.record, countersigned),
              );
            } else {
              const found = account.unresolved.find(r => r.digest === digest);
              if (found) {
                this.acceptState(account, this.selectCountersigned(found, countersigned));
              }
            }
            return;
          }

          if (!isPending) {
            return;
          }

          if (
            settle &&
            settle.errorReason === SETTLEMENT_PENDING_REASON &&
            account.phase === "inFlight"
          ) {
            account.phase = "recovering";
            account.sinceMs = Date.now();
            this.recoveredCount += 1;
            return { recovered: true as const };
          }

          // Any other outcome (including a second settlement_pending or headerless 5xx):
          // mark unresolved and attempt best-effort resolution through prepare.
          account.phase = "unresolved";
          try {
            const prep = await account.operator.prepare(this.payer, [
              { recipient: payment.payTo, amount: payment.amount.toString() },
            ]);
            this.resolveUnresolved(account, prep);
          } catch {
            // Next createPaymentPayload resolves it once the operator answers.
          }
        });
      },
    };
  }

  /**
   * Returns payment outcome counters observed since construction.
   *
   * @returns Snapshot of client payment statistics
   */
  stats(): ClearingClientStats {
    return {
      paid: this.paidCount,
      recovered: this.recoveredCount,
      chargedNotServed: this.chargedNotServedCount,
      unknown: this.unknownCount,
    };
  }

  /**
   * Prepares, checks, and signs a dual-epoch `clearing` payment payload.
   * On recovery after a `settlement_pending` response, returns the pending payload verbatim.
   *
   * @param x402Version - Protocol version (must be `2`)
   * @param paymentRequirements - Server-advertised payment requirements
   * @param context - Optional payload creation context carrying spend-control caps
   * @returns Signed `PaymentPayloadResult`
   */
  async createPaymentPayload(
    x402Version: number,
    paymentRequirements: PaymentRequirements,
    context?: PaymentPayloadContext,
  ): Promise<PaymentPayloadResult> {
    if (x402Version !== 2) {
      throw new Error(`Unsupported x402Version: ${x402Version}. Only version 2 is supported.`);
    }

    const { deployment, payment } = parseRequirements(
      paymentRequirements,
      this.deployments,
      this.payer,
    );
    const effectiveCap = this.resolveEffectiveCap(context?.maxAmountPerPayment);
    if (payment.amount > effectiveCap) {
      throw new Error("clearing client: amount and fee exceed maxPerPayment");
    }

    const account = this.accounts.get(deployment.network)!;
    return this.withAccountLock(account, async () => {
      if (account.pending !== null && account.phase !== "unresolved") {
        if (Date.now() - account.sinceMs >= this.inFlightLimitMs) {
          account.phase = "unresolved";
        } else if (
          account.phase === "recovering" &&
          account.pending.payment.payTo.toLowerCase() === payment.payTo.toLowerCase() &&
          account.pending.payment.amount === payment.amount
        ) {
          account.phase = "resent";
          account.sinceMs = Date.now();
          return { x402Version: 2, payload: account.pending.payload };
        } else {
          throw new PaymentInFlightError();
        }
      }

      const prep = await account.operator.prepare(this.payer, [
        { recipient: payment.payTo, amount: payment.amount.toString() },
      ]);
      this.resolveUnresolved(account, prep);
      await checkPrepare(prep, deployment, this.payer, payment, effectiveCap, account.last);

      const latest = prep.previous.payments ?? CLEARING_EMPTY_ROOT;
      const baseReq: Omit<ClearingPayRequest, "signature" | "nextSignature"> = {
        payerState: prep.typedData.message,
        credits: prep.credits,
        latest,
      };
      const nextState: ClearingState = {
        epoch: (BigInt(baseReq.payerState.epoch) + 1n).toString(),
        account: baseReq.payerState.account,
        payments: prep.next.typedData.message.payments,
        previous: latest,
      };

      const signature = await this.signState(deployment, baseReq.payerState);
      const nextSignature = await this.signState(deployment, nextState);
      const req: ClearingPayRequest = {
        payerState: baseReq.payerState,
        signature,
        credits: baseReq.credits,
        nextSignature,
        latest: baseReq.latest,
      };

      const payload: Record<string, unknown> = JSON.parse(
        JSON.stringify({ payRequest: req }),
      ) as Record<string, unknown>;
      const record: SignedRequestRecord = {
        req,
        digest: payRequestDigest(req),
        entries: prep.entries,
      };
      account.pending = { record, payment, payload };
      account.phase = "inFlight";
      account.sinceMs = Date.now();

      return { x402Version: 2, payload };
    });
  }

  /**
   * Computes the tighter of `config.maxPerPayment` and an optional core spend-control atomic cap.
   *
   * @param coreMaxAmount - Optional atomic cap string passed by `@x402/core`
   * @returns Effective cap for `amount + fee`
   */
  private resolveEffectiveCap(coreMaxAmount?: string): bigint {
    if (coreMaxAmount === undefined) {
      return this.maxPerPayment;
    }
    const coreCap = parseU64String(coreMaxAmount);
    return coreCap < this.maxPerPayment ? coreCap : this.maxPerPayment;
  }

  /**
   * Serializes all state transitions and prepare calls for one deployment account.
   *
   * @param account - Per-network account state
   * @param fn - Async critical section
   * @returns Result of `fn`
   */
  private async withAccountLock<T>(account: AccountState, fn: () => Promise<T>): Promise<T> {
    const prev = account.lock;
    let release!: () => void;
    account.lock = new Promise<void>(resolve => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Signs `state` via `ClientEvmSigner.signTypedData`, normalizes `v`, and verifies recovery.
   *
   * @param deployment - Pinned clearing deployment
   * @param state - State to sign
   * @returns Canonical 65-byte signature hex string
   */
  private async signState(
    deployment: ClearingDeployment,
    state: ClearingState,
  ): Promise<`0x${string}`> {
    const typedData = buildStateTypedData(deployment, state);
    const rawSig = await this.signer.signTypedData({
      domain: { ...typedData.domain },
      types: { State: [...typedData.types.State] },
      primaryType: typedData.primaryType,
      message: { ...typedData.message },
    });

    if (typeof rawSig !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(rawSig)) {
      throw new Error("clearing client: the signer's signature does not recover to it");
    }
    const bytes = hexToBytes(rawSig as `0x${string}`);
    if (bytes[64] === 0 || bytes[64] === 1) {
      bytes[64] += 27;
    }
    try {
      validateSignatureBytes(bytes);
    } catch {
      throw new Error("clearing client: the signer's signature does not recover to it");
    }

    const sig = bytesToHex(bytes);
    let recovered: `0x${string}`;
    try {
      recovered = await recoverStateSigner(deployment, state, sig);
    } catch {
      throw new Error("clearing client: the signer's signature does not recover to it");
    }
    if (recovered.toLowerCase() !== this.payer.toLowerCase()) {
      throw new Error("clearing client: the signer's signature does not recover to it");
    }
    return sig;
  }

  /**
   * Resolves unresolved signed payments against a prepare response and updates stats/state.
   *
   * @param account - Per-network account state
   * @param prep - Operator prepare response
   */
  private resolveUnresolved(account: AccountState, prep: PrepareResponse): void {
    if (account.phase === "unresolved" && account.pending !== null) {
      account.unresolved.push(account.pending.record);
      account.pending = null;
      account.phase = "idle";
    }
    if (account.unresolved.length > CLEARING_MAX_UNRESOLVED) {
      const dropped = account.unresolved.length - CLEARING_MAX_UNRESOLVED;
      this.unknownCount += dropped;
      account.unresolved = account.unresolved.slice(dropped);
    }

    const msg = prep.typedData.message;
    const kept: SignedRequestRecord[] = [];
    let latest: CountersignedState | null = null;

    for (const record of account.unresolved) {
      const outcome = classifyOutcome(record, msg, prep.previous);
      if (outcome === "open") {
        kept.push(record);
      } else if (outcome === "taken") {
        this.chargedNotServedCount += 1;
        for (const candidate of [currentCountersigned(record), nextCountersigned(record)]) {
          if (
            candidate.state.epoch === msg.epoch &&
            countersignedMatchesPrevious(candidate, prep.previous)
          ) {
            latest = candidate;
          }
        }
      } else if (outcome === "unknown") {
        this.unknownCount += 1;
      }
    }

    account.unresolved = kept;
    if (latest !== null) {
      this.acceptState(account, latest);
    }
  }

  /**
   * Selects whichever of a signed request's two states matches `countersigned`.
   *
   * @param record - Signed request record
   * @param countersigned - Verified state from the operator receipt
   * @returns Matching `CountersignedState`
   */
  private selectCountersigned(
    record: SignedRequestRecord,
    countersigned: ClearingState,
  ): CountersignedState {
    if (statesEqual(countersigned, record.req.payerState)) {
      return currentCountersigned(record);
    }
    return nextCountersigned(record);
  }

  /**
   * Advances `account.last` to `countersigned` and clears stale pending/unresolved entries.
   *
   * @param account - Per-network account state
   * @param countersigned - Verified countersigned state
   */
  private acceptState(account: AccountState, countersigned: CountersignedState): void {
    if (account.pending !== null) {
      const cur = currentCountersigned(account.pending.record).state;
      const next = nextCountersigned(account.pending.record).state;
      if (statesEqual(cur, countersigned.state) || statesEqual(next, countersigned.state)) {
        account.pending = null;
        account.phase = "idle";
      }
    }
    account.last = countersigned;
    account.unresolved = [];
  }
}
