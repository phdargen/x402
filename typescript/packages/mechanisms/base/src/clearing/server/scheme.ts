import type {
  AssetAmount,
  Network,
  PaymentFlowConfig,
  PaymentRequirements,
  Price,
  SchemeNetworkServer,
  SupportedKind,
} from "@x402/core/types";
import { convertToTokenAmount, parseMoney } from "@x402/core/utils";
import { findDefaultAsset } from "@x402/evm";
import { CLEARING_SCHEME } from "../constants";
import { deploymentChainId } from "../signature";
import {
  isRecord,
  isZeroAddress,
  normalizeOperatorUrl,
  parseStrictAddress,
  parseU64String,
} from "../types";

/** Clearing deployment network and ERC-20 asset configured on a resource server. */
export interface ClearingServerDeployment {
  /** CAIP-2 EVM network identifier (e.g. `eip155:84532`). */
  network: Network;
  /** ERC-20 token contract address on `network`. */
  asset: `0x${string}`;
  /**
   * Optional token decimals. Derived automatically from `DEFAULT_ASSETS` when `asset` is a
   * known default asset on `network`; required when configuring a non-default asset.
   */
  decimals?: number;
}

/**
 * Resource server EVM implementation of the x402 `clearing` scheme.
 *
 * Prices routes in the deployment's token, advertises only the `upfront` payment flow,
 * validates that the facilitator advertises operator details in `/supported`, and copies them
 * into every `PaymentRequirements.extra`.
 */
export class ClearingEvmScheme implements SchemeNetworkServer {
  readonly scheme = CLEARING_SCHEME;
  readonly defaultAssetTransferMethod = "default";
  readonly paymentFlows = {
    default: {
      supported: ["upfront"],
      default: "upfront",
    },
  } as const satisfies Record<string, PaymentFlowConfig>;

  private readonly network: Network;
  private readonly asset: `0x${string}`;
  private readonly decimals: number;

  /**
   * Constructs a `ClearingEvmScheme` server for one clearing deployment's network and asset.
   *
   * @param deployment - Target CAIP-2 EVM network and non-zero token contract address
   */
  constructor(deployment: ClearingServerDeployment) {
    deploymentChainId(deployment.network);
    const asset = parseStrictAddress(deployment.asset);
    if (isZeroAddress(asset)) {
      throw new Error("clearing server: asset must be a non-zero EVM address");
    }
    const resolvedDecimals =
      deployment.decimals ?? findDefaultAsset(asset, deployment.network)?.decimals;
    if (
      resolvedDecimals === undefined ||
      !Number.isInteger(resolvedDecimals) ||
      resolvedDecimals < 0 ||
      resolvedDecimals > 18
    ) {
      throw new Error("clearing server: decimals must be provided for non-default assets");
    }
    this.network = deployment.network;
    this.asset = asset;
    this.decimals = resolvedDecimals;
  }

  /**
   * Returns token decimals for the configured deployment `(asset, network)`, or undefined otherwise.
   *
   * @param asset - Token contract address
   * @param network - CAIP-2 network identifier
   * @returns Token decimals when matching the deployment asset and network; otherwise `undefined`
   */
  getAssetDecimals(asset: string, network: Network): number | undefined {
    if (network === this.network && asset.toLowerCase() === this.asset.toLowerCase()) {
      return this.decimals;
    }
    return undefined;
  }

  /**
   * Parses money (`"$0.001"`, `"0.001 USDC"`, `0.001`) or `{ amount, asset }` into atomic token units.
   *
   * @param price - Route price in dollar money form or explicit atomic `AssetAmount`
   * @param network - Target CAIP-2 network identifier
   * @returns Validated `AssetAmount` in atomic base units
   */
  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    if (network !== this.network) {
      throw new Error("clearing server: network is not the deployment's");
    }
    if (typeof price === "object") {
      if (typeof price.amount !== "string") {
        throw new Error("clearing server: asset amount must be a string");
      }
      return this.assetAmount(price.amount, price.asset, price.extra);
    }

    const { amount, symbol } = parseMoney(price);
    if (symbol !== undefined && symbol !== "USDC") {
      throw new Error("clearing server: price must be in USD or USDC");
    }
    if ((amount.split(".")[1] ?? "").length > this.decimals) {
      throw new Error(`clearing server: price has more than ${this.decimals} decimal places`);
    }
    return this.assetAmount(convertToTokenAmount(amount, this.decimals), this.asset);
  }

  /**
   * Validates that the facilitator's `/supported` kind carries non-empty `operatorUrl`, `operator`,
   * and `feeAccount` in `extra`.
   *
   * @param network - CAIP-2 network identifier
   * @param supportedKind - Kind advertised by the facilitator
   * @param _ - Unused facilitator extension keys
   * @returns Human-readable error message when incomplete, or undefined when valid
   */
  validateFacilitatorSupport(
    network: Network,
    supportedKind: SupportedKind,
    _: string[],
  ): string | void {
    if (network !== this.network) {
      return `clearing server configured for ${this.network}, not ${network}`;
    }
    const extra = supportedKind.extra;
    if (!isRecord(extra)) {
      return "clearing facilitator /supported kind is missing extra.operatorUrl, operator, and feeAccount";
    }
    if (
      typeof extra.operatorUrl !== "string" ||
      normalizeOperatorUrl(extra.operatorUrl.trim()) === ""
    ) {
      return "clearing facilitator /supported extra.operatorUrl must be a non-empty string";
    }
    try {
      const op = parseStrictAddress(extra.operator);
      const fee = parseStrictAddress(extra.feeAccount);
      if (isZeroAddress(op) || isZeroAddress(fee)) {
        return "clearing facilitator /supported extra.operator and feeAccount must be non-zero addresses";
      }
    } catch {
      return "clearing facilitator /supported extra.operator and feeAccount must be valid EVM addresses";
    }
  }

  /**
   * Copies every `/supported` extra key into `PaymentRequirements.extra` and sets the checksummed asset.
   *
   * @param requirements - Base payment requirements
   * @param supportedKind - Facilitator's `/supported` entry
   * @param _ - Unused facilitator extension keys
   * @returns Enhanced `PaymentRequirements`
   */
  async enhancePaymentRequirements(
    requirements: PaymentRequirements,
    supportedKind: SupportedKind,
    _: string[],
  ): Promise<PaymentRequirements> {
    return {
      ...requirements,
      asset: this.asset,
      extra: { ...requirements.extra, ...supportedKind.extra },
    };
  }

  /**
   * Validates an atomic base-unit amount and asset address against the deployment's asset.
   *
   * @param units - Integer decimal string in base units
   * @param asset - Candidate ERC-20 address
   * @param extra - Optional route extra metadata
   * @returns Normalized `AssetAmount`
   */
  private assetAmount(units: string, asset: unknown, extra?: Record<string, unknown>): AssetAmount {
    let parsedAsset: `0x${string}`;
    try {
      parsedAsset = parseStrictAddress(asset);
    } catch {
      throw new Error("clearing server: asset is not the deployment's USDC");
    }
    if (parsedAsset.toLowerCase() !== this.asset.toLowerCase()) {
      throw new Error("clearing server: asset is not the deployment's USDC");
    }
    let amount: bigint;
    try {
      amount = parseU64String(units);
    } catch {
      throw new Error("clearing server: amount must be a whole number of USDC base units");
    }
    if (amount === 0n) {
      throw new Error("clearing server: amount must be positive");
    }
    const normalized = amount.toString();
    return extra === undefined
      ? { asset: this.asset, amount: normalized }
      : { asset: this.asset, amount: normalized, extra };
  }
}
