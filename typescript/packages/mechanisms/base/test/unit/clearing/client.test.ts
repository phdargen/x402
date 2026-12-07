import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes, sha256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type {
  Network,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
} from "@x402/core/types";

import { ClearingEvmScheme, PaymentInFlightError } from "../../../src/clearing/client/scheme";
import { CLEARING_EMPTY_ROOT } from "../../../src/clearing/constants";
import { payRequestDigest } from "../../../src/clearing/encoding";
import { nextStateForRequest } from "../../../src/clearing/receipt";
import { operatorAckDigest, validateDeployment } from "../../../src/clearing/signature";
import { creditsRoot, paymentsRoot } from "../../../src/clearing/tree";
import {
  type ClearingCredit,
  type ClearingDeployment,
  type ClearingEntry,
  type ClearingPayRequest,
  type ClearingPayResponse,
  type ClearingReceipt,
  type ClearingState,
  type PrepareResponse,
  compareAddress,
  decodePayRequestPayload,
} from "../../../src/clearing/types";
import type { ClientEvmSigner } from "@x402/evm";

const NETWORK: Network = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Hex;
const FEE_ACCOUNT = "0xdAe9B270DE0B9101De8f4d59Dd06F95f954B5d2D" as Hex;
const SELLER = "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c" as Hex;
const SELLER_2 = "0x1111111111111111111111111111111111111111" as Hex;
const STRANGER = "0x2222222222222222222222222222222222222222" as Hex;
const SETTLEMENT = "0x72e17233d28e5453B25a3A613220828678403aDf" as Hex;
const SALT = "0x053c6ef116fe7a29678a4fb3f89caa9c0b9cbe00e06a4d203d02952b43e8e46b" as Hex;

const PAYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const OP_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const STRANGER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;

/** Minimal fake clearing operator implementing prepare, accept, cut, and Merkle openings. */
class FakeClearingOperator {
  readonly opAccount = privateKeyToAccount(OP_KEY);
  readonly deployment: ClearingDeployment;
  epoch = 10n;
  fee = 10n;
  down = false;
  prepareCount = 0;
  editPrepare?: (resp: PrepareResponse) => void;

  private lastRowRoot: Hex = CLEARING_EMPTY_ROOT;
  private entries: ClearingEntry[] = [];
  private lastPaymentsRoot: Hex | null = null;
  private lastPayerSig: Hex | null = null;
  private cumulativeDebit = 0n;

  constructor() {
    this.deployment = validateDeployment({
      network: NETWORK,
      asset: USDC,
      operator: this.opAccount.address,
      feeAccount: FEE_ACCOUNT,
      operatorUrl: "https://operator.example",
      settlement: SETTLEMENT,
      salt: SALT,
    });
  }

  requirements(payTo: Hex = SELLER, amount = "1000"): PaymentRequirements {
    return {
      scheme: "clearing",
      network: NETWORK,
      asset: USDC,
      amount,
      payTo,
      maxTimeoutSeconds: 300,
      extra: {
        operatorUrl: this.deployment.operatorUrl,
        operator: this.deployment.operator,
        feeAccount: this.deployment.feeAccount,
        paymentFlow: "upfront",
      },
    };
  }

  cut(): void {
    this.lastRowRoot = this.lastPaymentsRoot ?? CLEARING_EMPTY_ROOT;
    this.epoch += 1n;
    this.entries = [];
    this.lastPaymentsRoot = null;
    this.lastPayerSig = null;
    this.cumulativeDebit = 0n;
  }

  fetchFn: typeof fetch = async (input, init) => {
    if (this.down) {
      throw new Error("operator down");
    }
    expect(String(input)).toBe("https://operator.example/v1/payments:prepare");
    this.prepareCount += 1;
    const body = JSON.parse(String(init?.body)) as { payer: Hex; credits: ClearingCredit[] };
    const credits: ClearingCredit[] = body.credits.map(c => ({ ...c }));
    if (this.fee > 0n) {
      credits.push({ recipient: FEE_ACCOUNT, amount: this.fee.toString() });
      credits.sort((a, b) => compareAddress(a.recipient, b.recipient));
    }
    const nextEntries = this.applyCredits(this.entries, credits);
    const payments = paymentsRoot(nextEntries);
    const latest = this.lastPaymentsRoot ?? CLEARING_EMPTY_ROOT;

    const currentState: ClearingState = {
      epoch: this.epoch.toString(),
      account: body.payer,
      payments,
      previous: this.lastRowRoot,
    };
    const nextState: ClearingState = {
      epoch: (this.epoch + 1n).toString(),
      account: body.payer,
      payments: creditsRoot(credits),
      previous: latest,
    };

    const makeTyped = (msg: ClearingState) => ({
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
          { name: "salt", type: "bytes32" },
        ],
        State: [
          { name: "epoch", type: "uint64" },
          { name: "account", type: "address" },
          { name: "payments", type: "bytes32" },
          { name: "previous", type: "bytes32" },
        ],
      },
      primaryType: "State",
      domain: {
        name: "Base Micropayments",
        version: "1",
        chainId: "84532",
        verifyingContract: SETTLEMENT,
        salt: SALT,
      },
      message: msg,
    });

    const resp: PrepareResponse = {
      typedData: makeTyped(currentState),
      next: { typedData: makeTyped(nextState) },
      credits,
      fee: { account: FEE_ACCOUNT, amount: this.fee.toString() },
      previous: {
        cumulativeDebit: this.cumulativeDebit.toString(),
        payments: this.lastPaymentsRoot,
        payerSignature: this.lastPayerSig,
        entries: this.entries.map(e => ({ ...e })),
      },
      entries: nextEntries,
      spendable: "10000000",
    };

    this.editPrepare?.(resp);
    return new Response(JSON.stringify(resp), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  async accept(req: ClearingPayRequest): Promise<ClearingPayResponse> {
    const isNext = BigInt(req.payerState.epoch) + 1n === this.epoch;
    const state = isNext ? nextStateForRequest(req) : req.payerState;
    const payerSig = isNext ? req.nextSignature : req.signature;

    if (isNext) {
      this.entries = req.credits.map(c => ({ recipient: c.recipient, cumulative: c.amount }));
      this.cumulativeDebit = req.credits.reduce((s, c) => s + BigInt(c.amount), 0n);
    } else {
      this.entries = this.applyCredits(this.entries, req.credits);
      this.cumulativeDebit = this.entries.reduce((s, e) => s + BigInt(e.cumulative), 0n);
    }
    this.lastPaymentsRoot = state.payments;
    this.lastPayerSig = payerSig;

    const opSig = await this.opAccount.sign({ hash: operatorAckDigest(this.deployment, state) });
    const receipts: ClearingReceipt[] = this.entries.map((entry, idx) => {
      const opening = this.buildOpening(this.entries, idx);
      const entryReceipt = this.encodeEntryReceipt(state, payerSig, opSig, entry, opening);
      return {
        recipient: entry.recipient,
        cumulative: entry.cumulative,
        opening,
        entryReceipt,
      };
    });

    return {
      requestDigest: payRequestDigest(req),
      ack: {
        epoch: state.epoch,
        account: state.account,
        cumulativeDebit: this.cumulativeDebit.toString(),
        payments: state.payments,
        previous: state.previous,
        payerSignature: payerSig,
        operatorSignature: opSig,
      },
      receipts,
    };
  }

  successSettle(resp: ClearingPayResponse, payTo: Hex): SettleResponse {
    const receipt = resp.receipts.find(r => r.recipient.toLowerCase() === payTo.toLowerCase())!;
    return {
      success: true,
      payer: resp.ack.account,
      transaction: resp.requestDigest,
      network: NETWORK,
      extra: {
        receipt,
        requestDigest: resp.requestDigest,
        epoch: resp.ack.epoch,
        finality: "preconfirmed",
      },
    };
  }

  private applyCredits(base: ClearingEntry[], credits: ClearingCredit[]): ClearingEntry[] {
    const map = new Map<string, { recipient: Hex; cumulative: bigint }>();
    for (const e of base) {
      map.set(e.recipient.toLowerCase(), {
        recipient: e.recipient,
        cumulative: BigInt(e.cumulative),
      });
    }
    for (const c of credits) {
      const key = c.recipient.toLowerCase();
      const prev = map.get(key);
      map.set(key, {
        recipient: c.recipient,
        cumulative: (prev?.cumulative ?? 0n) + BigInt(c.amount),
      });
    }
    return Array.from(map.values())
      .sort((a, b) => compareAddress(a.recipient, b.recipient))
      .map(e => ({ recipient: e.recipient, cumulative: e.cumulative.toString() }));
  }

  private buildOpening(entries: ClearingEntry[], position: number) {
    return buildOpeningSync(entries, position);
  }

  private encodeEntryReceipt(
    state: ClearingState,
    payerSig: Hex,
    opSig: Hex,
    entry: ClearingEntry,
    opening: { position: number; leafCount: number; siblings: Hex[] },
  ): Hex {
    const total = 104 + 130 + 32 + 8 + 4 + 4 + 1 + opening.siblings.length * 32;
    const buf = new Uint8Array(total);
    const dv = new DataView(buf.buffer);
    dv.setBigUint64(0, BigInt(state.epoch), false);
    buf.set(hexToBytes(state.account), 8 + 12);
    buf.set(hexToBytes(state.payments), 8 + 32);
    buf.set(hexToBytes(state.previous), 8 + 64);
    buf.set(hexToBytes(payerSig), 104);
    buf.set(hexToBytes(opSig), 104 + 65);
    buf.set(hexToBytes(entry.recipient), 104 + 130 + 12);
    dv.setBigUint64(104 + 130 + 32, BigInt(entry.cumulative), false);
    dv.setUint32(104 + 130 + 40, opening.position, false);
    dv.setUint32(104 + 130 + 44, opening.leafCount, false);
    buf[104 + 130 + 48] = opening.siblings.length;
    opening.siblings.forEach((s, idx) => {
      buf.set(hexToBytes(s), 104 + 130 + 49 + idx * 32);
    });
    return bytesToHex(buf);
  }
}

function buildOpeningSync(entries: ClearingEntry[], position: number) {
  let level: Uint8Array[] = entries.map((e, i) => {
    const lb = new Uint8Array(40);
    lb.set(hexToBytes(e.recipient), 12);
    new DataView(lb.buffer).setBigUint64(32, BigInt(e.cumulative), false);
    const leaf = sha256(lb, "bytes");
    const pb = new Uint8Array(36);
    new DataView(pb.buffer).setUint32(0, i, false);
    pb.set(leaf, 4);
    return sha256(pb, "bytes");
  });
  const siblings: Hex[] = [];
  let idx = position;
  while (level.length > 1) {
    if (!(idx % 2 === 0 && idx + 1 === level.length)) {
      const sib = idx % 2 === 0 ? level[idx + 1] : level[idx - 1];
      siblings.push(bytesToHex(sib));
    }
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const pair = new Uint8Array(64);
      pair.set(level[i], 0);
      pair.set(level[Math.min(i + 1, level.length - 1)], 32);
      next.push(sha256(pair, "bytes"));
    }
    level = next;
    idx = Math.floor(idx / 2);
  }
  return { position, leafCount: entries.length, siblings };
}

function makeSigner(key: Hex = PAYER_KEY, opts?: { lowV?: boolean }) {
  const account = privateKeyToAccount(key);
  let signs = 0;
  const signer: ClientEvmSigner & { signCount: () => number } = {
    address: account.address,
    signCount: () => signs,
    async signTypedData(msg) {
      signs += 1;
      const sig = await account.signTypedData(msg as Parameters<typeof account.signTypedData>[0]);
      if (opts?.lowV) {
        const b = hexToBytes(sig);
        b[64] -= 27;
        return bytesToHex(b);
      }
      return sig;
    },
  };
  return signer;
}

function makeScheme(
  op: FakeClearingOperator,
  signer: ClientEvmSigner = makeSigner(),
  overrides?: Partial<ConstructorParameters<typeof ClearingEvmScheme>[0]>,
) {
  return new ClearingEvmScheme({
    signer,
    deployments: { [NETWORK]: op.deployment },
    maxPerPayment: 10_000n,
    fetch: op.fetchFn,
    ...overrides,
  });
}

async function pay(
  scheme: ClearingEvmScheme,
  op: FakeClearingOperator,
  payTo: Hex = SELLER,
  amount = "1000",
): Promise<ClearingPayRequest> {
  const reqs = op.requirements(payTo, amount);
  const res = await scheme.createPaymentPayload(2, reqs);
  const req = decodePayRequestPayload(res.payload);
  const opResp = await op.accept(req);
  await scheme.schemeHooks.onPaymentResponse!({
    paymentPayload: { x402Version: 2, accepted: reqs, payload: res.payload },
    requirements: reqs,
    settleResponse: op.successSettle(opResp, payTo),
  });
  return req;
}

describe("ClearingEvmScheme client", () => {
  it("refuses incomplete constructor configs", () => {
    const op = new FakeClearingOperator();
    const signer = makeSigner();
    expect(() => makeScheme(op, signer, { maxPerPayment: 0n })).toThrow(/maxPerPayment/);
    expect(() => makeScheme(op, signer, { deployments: {} })).toThrow(/no deployments/);
    expect(() => makeScheme(op, signer, { deployments: { "eip155:8453": op.deployment } })).toThrow(
      /keyed by another network/,
    );
    expect(() => makeScheme(op, { ...signer, address: "0x01" as Hex })).toThrow(/signer's address/);
    expect(() => makeScheme(op, signer, { inFlightLimitMs: -1 })).toThrow(/inFlightLimitMs/);
  });

  it("chains multiple payments, normalizes low-v signatures, and supports mid-epoch restart", async () => {
    const op = new FakeClearingOperator();
    const signer = makeSigner(PAYER_KEY, { lowV: true });
    const scheme = makeScheme(op, signer);

    const r1 = await pay(scheme, op, SELLER, "1000");
    const r2 = await pay(scheme, op, SELLER, "2000");
    const r3 = await pay(scheme, op, SELLER_2, "3000");

    expect(r1.latest).toBe(CLEARING_EMPTY_ROOT);
    expect(r2.latest).toBe(r1.payerState.payments);
    expect(r3.latest).toBe(r2.payerState.payments);
    expect(scheme.stats()).toEqual({ paid: 3, recovered: 0, chargedNotServed: 0, unknown: 0 });
    expect(signer.signCount()).toBe(6);

    // Restarted client with the same key trusts its own signed previous state
    const restarted = makeScheme(op, makeSigner(PAYER_KEY));
    const r4 = await pay(restarted, op, SELLER, "500");
    expect(r4.latest).toBe(r3.payerState.payments);
  });

  it("refuses requirements off the pinned deployment before calling prepare", async () => {
    const op = new FakeClearingOperator();
    const signer = makeSigner();
    const scheme = makeScheme(op, signer);

    const cases: Array<[string, (r: PaymentRequirements) => void, RegExp]> = [
      [
        "wrong scheme",
        r => {
          r.scheme = "exact";
        },
        /clearing scheme/,
      ],
      [
        "wrong network",
        r => {
          r.network = "eip155:8453";
        },
        /pinned deployment/,
      ],
      [
        "wrong asset",
        r => {
          r.asset = STRANGER;
        },
        /USDC/,
      ],
      [
        "wrong operatorUrl",
        r => {
          r.extra.operatorUrl = "https://other.example";
        },
        /extra differs/,
      ],
      [
        "wrong operator",
        r => {
          r.extra.operator = STRANGER;
        },
        /extra differs/,
      ],
      [
        "wrong feeAccount",
        r => {
          r.extra.feeAccount = STRANGER;
        },
        /extra differs/,
      ],
      [
        "wrong paymentFlow",
        r => {
          r.extra.paymentFlow = "authorization";
        },
        /extra differs/,
      ],
      [
        "payTo zero",
        r => {
          r.payTo = "0x0000000000000000000000000000000000000000";
        },
        /payTo/,
      ],
      [
        "payTo self",
        r => {
          r.payTo = signer.address;
        },
        /payTo/,
      ],
      [
        "payTo feeAccount",
        r => {
          r.payTo = FEE_ACCOUNT;
        },
        /payTo/,
      ],
      [
        "zero amount",
        r => {
          r.amount = "0";
        },
        /positive whole number/,
      ],
      [
        "above maxPerPayment",
        r => {
          r.amount = "10001";
        },
        /maxPerPayment/,
      ],
    ];

    for (const [name, mutate, pattern] of cases) {
      const r = op.requirements();
      mutate(r);
      await expect(scheme.createPaymentPayload(2, r), name).rejects.toThrow(pattern);
    }
    expect(op.prepareCount).toBe(0);
    await expect(scheme.createPaymentPayload(1, op.requirements())).rejects.toThrow(/x402Version/);
  });

  it("caps amount + fee against both maxPerPayment and core context.maxAmountPerPayment", async () => {
    const op = new FakeClearingOperator();
    op.fee = 50n;
    const signer = makeSigner();
    const scheme = makeScheme(op, signer, { maxPerPayment: 5000n });

    // amount (1000) fits core cap (1020), but amount + fee (1050) exceeds core cap (1020)
    await expect(
      scheme.createPaymentPayload(2, op.requirements(SELLER, "1000"), {
        maxAmountPerPayment: "1020",
      }),
    ).rejects.toThrow(/maxPerPayment/);
    expect(signer.signCount()).toBe(0);
  });

  it("refuses tampered prepare responses before signing", async () => {
    const strangerSig = await privateKeyToAccount(STRANGER_KEY).signMessage({ message: "bad" });

    const cases: Array<[string, boolean, (p: PrepareResponse) => void, RegExp]> = [
      [
        "wrong domain name",
        false,
        p => {
          p.typedData.domain.name = "Other";
        },
        /typed data/,
      ],
      [
        "wrong salt in next",
        false,
        p => {
          p.next.typedData.domain.salt = CLEARING_EMPTY_ROOT;
        },
        /typed data/,
      ],
      [
        "extra type field",
        false,
        p => {
          p.typedData.types.State.push({ name: "x", type: "uint8" });
        },
        /typed data/,
      ],
      [
        "wrong payer",
        false,
        p => {
          p.typedData.message.account = STRANGER;
        },
        /another payer/,
      ],
      [
        "wrong fee account",
        false,
        p => {
          p.fee!.account = STRANGER;
        },
        /fee account/,
      ],
      [
        "extra credit",
        false,
        p => {
          p.credits.push({ recipient: STRANGER, amount: "1" });
        },
        /prepared credits/,
      ],
      [
        "altered entries",
        false,
        p => {
          p.entries[0].cumulative = "999999";
        },
        /prepared entries/,
      ],
      [
        "wrong payments root",
        false,
        p => {
          p.typedData.message.payments = CLEARING_EMPTY_ROOT;
        },
        /payments root/,
      ],
      [
        "wrong next epoch",
        false,
        p => {
          p.next.typedData.message.epoch = p.typedData.message.epoch;
        },
        /next state/,
      ],
      [
        "earlier epoch",
        true,
        p => {
          p.typedData.message.epoch = "9";
        },
        /before the last countersigned/,
      ],
      [
        "wrong previous state",
        true,
        p => {
          p.previous.entries = [];
        },
        /previous state/,
      ],
      [
        "forged restart signature",
        false,
        p => {
          const entries = [{ recipient: SELLER, cumulative: "500" }];
          p.previous = {
            cumulativeDebit: "500",
            payments: paymentsRoot(entries),
            payerSignature: strangerSig,
            entries,
          };
        },
        /previous state/,
      ],
    ];

    for (const [name, doFirst, mutate, pattern] of cases) {
      const op = new FakeClearingOperator();
      const signer = makeSigner();
      const scheme = makeScheme(op, signer);
      if (doFirst) {
        await pay(scheme, op, SELLER, "1000");
      }
      op.editPrepare = mutate;
      const beforeSigns = signer.signCount();
      await expect(
        scheme.createPaymentPayload(2, op.requirements(SELLER_2, "1000")),
        name,
      ).rejects.toThrow(pattern);
      expect(signer.signCount(), `${name} signed before refusing`).toBe(beforeSigns);
    }
  });

  it("recovers once on settlement_pending with verbatim payload and enforces one in-flight payment", async () => {
    const op = new FakeClearingOperator();
    const scheme = makeScheme(op);
    const reqs = op.requirements(SELLER, "1000");

    const first = await scheme.createPaymentPayload(2, reqs);
    await expect(scheme.createPaymentPayload(2, reqs)).rejects.toBeInstanceOf(PaymentInFlightError);

    const hookRes = await scheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: reqs, payload: first.payload },
      requirements: reqs,
      settleResponse: {
        success: false,
        errorReason: "settlement_pending",
        transaction: payRequestDigest(decodePayRequestPayload(first.payload)),
        network: NETWORK,
      },
    });
    expect(hookRes).toEqual({ recovered: true });

    // Different payment while recovering still throws PaymentInFlightError
    await expect(
      scheme.createPaymentPayload(2, op.requirements(SELLER_2, "1000")),
    ).rejects.toBeInstanceOf(PaymentInFlightError);

    // Matching payment returns identical cached payload without calling prepare again
    const resent = await scheme.createPaymentPayload(2, reqs);
    expect(JSON.stringify(resent.payload)).toBe(JSON.stringify(first.payload));
    expect(op.prepareCount).toBe(1);

    const opResp = await op.accept(decodePayRequestPayload(resent.payload));
    await scheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: reqs, payload: resent.payload },
      requirements: reqs,
      settleResponse: op.successSettle(opResp, SELLER),
    });
    expect(scheme.stats()).toEqual({ paid: 1, recovered: 1, chargedNotServed: 0, unknown: 0 });
  });

  it("handles headerless 5xx, next-epoch receipts, inFlightLimitMs expiry, and unresolved outcomes", async () => {
    const op = new FakeClearingOperator();
    const scheme = makeScheme(op, makeSigner(), { inFlightLimitMs: 0 });
    const reqs = op.requirements(SELLER, "1000");

    // Headerless 5xx (all optional fields undefined) marks unresolved and resolves taken via prepare
    const p1 = await scheme.createPaymentPayload(2, reqs);
    await op.accept(decodePayRequestPayload(p1.payload));
    await scheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: reqs, payload: p1.payload },
      requirements: reqs,
    });
    expect(scheme.stats()).toEqual({ paid: 0, recovered: 0, chargedNotServed: 1, unknown: 0 });

    // Next-epoch receipt after epoch cut succeeds
    const p2 = await scheme.createPaymentPayload(2, reqs);
    op.cut();
    const nextResp = await op.accept(decodePayRequestPayload(p2.payload));
    await scheme.schemeHooks.onPaymentResponse!({
      paymentPayload: { x402Version: 2, accepted: reqs, payload: p2.payload },
      requirements: reqs,
      settleResponse: op.successSettle(nextResp, SELLER),
    });
    expect(scheme.stats()).toEqual({ paid: 1, recovered: 0, chargedNotServed: 1, unknown: 0 });

    // Unanswered payment becomes unresolved after inFlightLimitMs (0 ms) and resolves as unknown after 2 cuts
    await scheme.createPaymentPayload(2, reqs);
    op.cut();
    op.cut();
    await pay(scheme, op, SELLER, "1000");
    expect(scheme.stats()).toEqual({ paid: 2, recovered: 0, chargedNotServed: 1, unknown: 1 });
  });

  it("rejects bad receipts in onPaymentResponse and marks them unresolved", async () => {
    const op = new FakeClearingOperator();
    const scheme = makeScheme(op);
    const reqs = op.requirements(SELLER, "1000");

    const p = await scheme.createPaymentPayload(2, reqs);
    const opResp = await op.accept(decodePayRequestPayload(p.payload));
    const badSettle = op.successSettle(opResp, SELLER);
    delete badSettle.extra!.receipt;

    await expect(
      scheme.schemeHooks.onPaymentResponse!({
        paymentPayload: { x402Version: 2, accepted: reqs, payload: p.payload },
        requirements: reqs,
        settleResponse: badSettle,
      }),
    ).rejects.toThrow(/extra has no receipt/);
    expect(scheme.stats().paid).toBe(0);

    // Next payment resolves the taken one as chargedNotServed
    await pay(scheme, op, SELLER, "1000");
    expect(scheme.stats()).toEqual({ paid: 1, recovered: 0, chargedNotServed: 1, unknown: 0 });
  });

  it("integrates with x402Client + x402HTTPClient for settlement_pending recovery", async () => {
    const op = new FakeClearingOperator();
    const scheme = makeScheme(op);
    const coreClient = new x402Client().register(NETWORK, scheme);
    const httpClient = new x402HTTPClient(coreClient);

    const paymentRequired: PaymentRequired = {
      x402Version: 2,
      resource: {
        url: "https://seller.example/data",
        description: "data",
        mimeType: "application/json",
      },
      accepts: [op.requirements(SELLER, "1000")],
    };

    const firstPayload = await httpClient.createPaymentPayload(paymentRequired);
    const firstHeader = httpClient.encodePaymentSignatureHeader(firstPayload)["PAYMENT-SIGNATURE"];
    const pendingSettle: SettleResponse = {
      success: false,
      errorReason: "settlement_pending",
      transaction: payRequestDigest(decodePayRequestPayload(firstPayload.payload)),
      network: NETWORK,
    };
    const pendingHeader = Buffer.from(JSON.stringify(pendingSettle)).toString("base64");

    const res1 = await httpClient.processPaymentResult(
      firstPayload,
      name => (name.toLowerCase() === "payment-response" ? pendingHeader : null),
      402,
    );
    expect(res1.recovered).toBe(true);

    const retryPayload = await httpClient.createPaymentPayload(paymentRequired);
    const retryHeader = httpClient.encodePaymentSignatureHeader(retryPayload)["PAYMENT-SIGNATURE"];
    expect(retryHeader).toBe(firstHeader);

    const opResp = await op.accept(decodePayRequestPayload(retryPayload.payload));
    const okHeader = Buffer.from(JSON.stringify(op.successSettle(opResp, SELLER))).toString(
      "base64",
    );
    const res2 = await httpClient.processPaymentResult(
      retryPayload,
      name => (name.toLowerCase() === "payment-response" ? okHeader : null),
      200,
    );
    expect(res2.recovered).toBe(false);
    expect(scheme.stats()).toEqual({ paid: 1, recovered: 1, chargedNotServed: 0, unknown: 0 });
  });

  it("covers second settlement_pending, concurrent lock rejection, >16 unresolved eviction, fee-free payments, and wrong signer", async () => {
    // (a) Second settlement_pending does not recover again
    const op1 = new FakeClearingOperator();
    const s1 = makeScheme(op1);
    const reqs1 = op1.requirements(SELLER, "1000");
    const first = await s1.createPaymentPayload(2, reqs1);
    const pendingResp = (p: Record<string, unknown>): SettleResponse => ({
      success: false,
      errorReason: "settlement_pending",
      transaction: payRequestDigest(decodePayRequestPayload(p)),
      network: NETWORK,
    });
    expect(
      await s1.schemeHooks.onPaymentResponse!({
        paymentPayload: { x402Version: 2, accepted: reqs1, payload: first.payload },
        requirements: reqs1,
        settleResponse: pendingResp(first.payload),
      }),
    ).toEqual({ recovered: true });
    const again = await s1.createPaymentPayload(2, reqs1);
    await op1.accept(decodePayRequestPayload(again.payload));
    expect(
      await s1.schemeHooks.onPaymentResponse!({
        paymentPayload: { x402Version: 2, accepted: reqs1, payload: again.payload },
        requirements: reqs1,
        settleResponse: pendingResp(again.payload),
      }),
    ).toBeUndefined();
    expect(s1.stats()).toEqual({ paid: 0, recovered: 1, chargedNotServed: 1, unknown: 0 });

    // (b) Prepare failure inside onPaymentResponse is swallowed and resolved on next payment
    const op2 = new FakeClearingOperator();
    const s2 = makeScheme(op2);
    const p2 = await s2.createPaymentPayload(2, op2.requirements(SELLER, "1000"));
    await op2.accept(decodePayRequestPayload(p2.payload));
    op2.down = true;
    await s2.schemeHooks.onPaymentResponse!({
      paymentPayload: {
        x402Version: 2,
        accepted: op2.requirements(SELLER, "1000"),
        payload: p2.payload,
      },
      requirements: op2.requirements(SELLER, "1000"),
    });
    expect(s2.stats().chargedNotServed).toBe(0);
    op2.down = false;
    await pay(s2, op2, SELLER, "1000");
    expect(s2.stats()).toEqual({ paid: 1, recovered: 0, chargedNotServed: 1, unknown: 0 });

    // (c) Concurrent createPaymentPayload across await rejects second with PaymentInFlightError
    const op3 = new FakeClearingOperator();
    let releasePrepare!: () => void;
    const gate = new Promise<void>(r => {
      releasePrepare = r;
    });
    let calls = 0;
    const slowFetch: typeof fetch = async (input, init) => {
      calls += 1;
      if (calls === 1) {
        await gate;
      }
      return op3.fetchFn(input, init);
    };
    const s3 = makeScheme(op3, makeSigner(), { fetch: slowFetch });
    const pFirst = s3.createPaymentPayload(2, op3.requirements(SELLER, "1000"));
    const pSecond = s3.createPaymentPayload(2, op3.requirements(SELLER, "1000"));
    releasePrepare();
    await expect(pFirst).resolves.toBeDefined();
    await expect(pSecond).rejects.toBeInstanceOf(PaymentInFlightError);

    // (d) >16 unresolved payments evict oldest into unknown + findDefaultAsset check + fee-free payment
    const op4 = new FakeClearingOperator();
    op4.fee = 0n;
    const s4 = makeScheme(op4, makeSigner(), { inFlightLimitMs: 0 });
    expect(s4.findDefaultAsset(USDC, NETWORK)?.decimals).toBe(6);
    for (let i = 0; i < 18; i++) {
      await s4.createPaymentPayload(2, op4.requirements(SELLER, "100"));
    }
    expect(s4.stats().unknown).toBe(1);

    // (e) Signer returning wrong key's signature or malformed signature is rejected
    const op5 = new FakeClearingOperator();
    const wrongAcct = privateKeyToAccount(STRANGER_KEY);
    const badSigner: ClientEvmSigner = {
      address: privateKeyToAccount(PAYER_KEY).address,
      signTypedData: msg =>
        wrongAcct.signTypedData(msg as Parameters<typeof wrongAcct.signTypedData>[0]),
    };
    const s5 = makeScheme(op5, badSigner);
    await expect(s5.createPaymentPayload(2, op5.requirements(SELLER, "100"))).rejects.toThrow(
      /does not recover/,
    );

    const malformedSigner: ClientEvmSigner = {
      address: privateKeyToAccount(PAYER_KEY).address,
      signTypedData: async () => "0x1234",
    };
    const s6 = makeScheme(op5, malformedSigner);
    await expect(s6.createPaymentPayload(2, op5.requirements(SELLER, "100"))).rejects.toThrow(
      /does not recover/,
    );
  });
});
