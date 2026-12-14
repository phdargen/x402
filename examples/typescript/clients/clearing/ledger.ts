import {
  createPublicClient,
  createWalletClient,
  http,
  type Hash,
  type Hex,
  type HttpTransport,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
  parseUnits,
} from "viem";
import { baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import type { ResolvedClearingDeployment } from "@x402/base/clearing/client";
import { loadClearingDeployment, normalizePrivateKey, requireEnv } from "./client.js";

const CLEARING_KEY_HEADER = "Micropayments-Key";
const DEFAULT_BASE_SEPOLIA_RPC = "https://sepolia.base.org";
const MAX_UINT64 = 18446744073709551615n;
const USDC_DECIMALS = 6;

/** Open epoch account view returned by `GET /v1/accounts/{address}`. */
export interface OperatorOpenAccount {
  epoch: string;
  spendable: string;
  received: string;
  deploymentId: string;
}

/** Withdrawal resource returned by the operator withdrawals API. */
export interface OperatorWithdrawal {
  id: string;
  epoch: string;
  account: Hex;
  status: string;
  released: string;
}

/** Payout proof bundle for `withdrawPayout`. */
export interface OperatorPayout {
  epoch: string;
  proof: Hex;
}

/**
 * Parses a human-readable USDC amount into atomic units (6 decimals).
 *
 * @param raw - Decimal USDC string (e.g. `1.01`).
 * @returns Atomic USDC amount.
 */
export function parseHumanUsdcAmount(raw: string): bigint {
  const trimmed = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error("amount must be a non-negative decimal USDC string (e.g. 1.01)");
  }
  const amount = parseUnits(trimmed, USDC_DECIMALS);
  if (amount <= 0n) {
    throw new Error("amount must be greater than zero");
  }
  if (amount > MAX_UINT64) {
    throw new Error("amount exceeds uint64 atomic USDC range for ledger calls");
  }
  return amount;
}

/**
 * Returns CLI positional arguments, skipping a `--` separator from pnpm/npm.
 *
 * @returns Arguments after the script name.
 */
export function readCliPositionalArguments(): string[] {
  const args = process.argv.slice(2);
  const separator = args.indexOf("--");
  if (separator >= 0) {
    return args.slice(separator + 1);
  }
  return args;
}

/**
 * Reads the first positional CLI argument or throws a usage error.
 *
 * @param usage - Usage text shown when the argument is missing.
 * @returns Trimmed argument string.
 */
export function requireCliAmountArgument(usage: string): string {
  const value = readCliPositionalArguments()
    .find(arg => !arg.startsWith("-"))
    ?.trim();
  if (!value) {
    throw new Error(usage);
  }
  return value;
}

/**
 * Loads wallet, deployment, and Base Sepolia clients for ledger scripts.
 *
 * @returns Ledger execution context.
 */
export async function createLedgerContext(): Promise<{
  account: LocalAccount;
  deployment: ResolvedClearingDeployment;
  publicClient: PublicClient;
  walletClient: WalletClient<HttpTransport, typeof baseSepolia, LocalAccount>;
}> {
  const deployment = await loadClearingDeployment();
  const account = privateKeyToAccount(normalizePrivateKey(requireEnv("EVM_PRIVATE_KEY")));
  const rpcUrl = process.env.BASE_SEPOLIA_RPC_URL?.trim() || DEFAULT_BASE_SEPOLIA_RPC;
  const transport = http(rpcUrl);
  const publicClient: PublicClient = createPublicClient({ transport });
  const walletClient = createWalletClient({ account, chain: baseSepolia, transport });
  return { account, deployment, publicClient, walletClient };
}

/**
 * Builds request headers for operator HTTP calls.
 *
 * @returns Headers including the optional Micropayments access key.
 */
function operatorHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const accessKey = process.env.CLEARING_ACCESS_KEY?.trim();
  if (accessKey) {
    headers[CLEARING_KEY_HEADER] = accessKey;
  }
  return headers;
}

/**
 * Normalizes the deployment operator URL for request paths.
 *
 * @param deployment - Pinned clearing deployment.
 * @returns Operator base URL without a trailing slash.
 */
function operatorBaseUrl(deployment: ResolvedClearingDeployment): string {
  return deployment.operatorUrl.replace(/\/+$/, "");
}

/**
 * Sends a JSON GET request to the clearing operator.
 *
 * @param deployment - Pinned clearing deployment.
 * @param path - Path beginning with `/`.
 * @returns Parsed JSON body.
 */
export async function operatorGet<T>(
  deployment: ResolvedClearingDeployment,
  path: string,
): Promise<T> {
  const response = await fetch(`${operatorBaseUrl(deployment)}${path}`, {
    method: "GET",
    headers: operatorHeaders(),
    redirect: "manual",
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${path} answered HTTP ${response.status}: ${text}`);
  }
  return JSON.parse(text) as T;
}

/**
 * Sends a JSON POST request to the clearing operator.
 *
 * @param deployment - Pinned clearing deployment.
 * @param path - Path beginning with `/`.
 * @param body - JSON-serializable body.
 * @returns Parsed JSON body.
 */
export async function operatorPost<T>(
  deployment: ResolvedClearingDeployment,
  path: string,
  body: unknown,
): Promise<T> {
  const response = await fetch(`${operatorBaseUrl(deployment)}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...operatorHeaders() },
    body: JSON.stringify(body),
    redirect: "manual",
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${path} answered HTTP ${response.status}: ${text}`);
  }
  return JSON.parse(text) as T;
}

/**
 * Reads the account's open epoch fields from the operator.
 *
 * @param deployment - Pinned clearing deployment.
 * @param address - Account address.
 * @returns Open epoch account view.
 */
export async function readOpenAccount(
  deployment: ResolvedClearingDeployment,
  address: Hex,
): Promise<OperatorOpenAccount> {
  const body = await operatorGet<{ open: OperatorOpenAccount }>(
    deployment,
    `/v1/accounts/${address}`,
  );
  return body.open;
}

/**
 * Waits until `open.spendable` reaches a target balance.
 *
 * @param deployment - Pinned clearing deployment.
 * @param address - Account address.
 * @param target - Required spendable atomic USDC.
 * @param pollMs - Poll interval in milliseconds.
 * @returns The spendable balance once it reaches the target.
 */
export async function waitForSpendable(
  deployment: ResolvedClearingDeployment,
  address: Hex,
  target: bigint,
  pollMs: number = 10_000,
): Promise<bigint> {
  for (;;) {
    const spendable = BigInt((await readOpenAccount(deployment, address)).spendable);
    if (spendable >= target) {
      return spendable;
    }
    await sleep(pollMs);
  }
}

/**
 * Waits for a transaction receipt and rejects reverted transactions.
 *
 * @param publicClient - Base Sepolia public client.
 * @param hash - Transaction hash.
 * @returns Successful transaction hash.
 */
export async function confirmTransaction(publicClient: PublicClient, hash: Hash): Promise<Hash> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`transaction ${hash} reverted`);
  }
  return hash;
}

/**
 * Polls an operator GET path until it succeeds or returns a non-retryable error.
 *
 * @param deployment - Pinned clearing deployment.
 * @param path - Operator path.
 * @param retryErrorCode - Optional operator error code to retry.
 * @returns Parsed JSON body.
 */
export async function pollOperatorGet<T>(
  deployment: ResolvedClearingDeployment,
  path: string,
  retryErrorCode?: string,
): Promise<T> {
  for (;;) {
    let response: Response;
    try {
      response = await fetch(`${operatorBaseUrl(deployment)}${path}`, {
        method: "GET",
        headers: operatorHeaders(),
        redirect: "manual",
      });
    } catch {
      await sleep(2_000);
      continue;
    }
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) {
      return body as T;
    }
    const errorCode =
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof (body as { error?: { code?: string } }).error?.code === "string"
        ? (body as { error: { code: string } }).error.code
        : undefined;
    if (response.status === 503 || (retryErrorCode && errorCode === retryErrorCode)) {
      await sleep(2_000);
      continue;
    }
    throw new Error(`${path} answered HTTP ${response.status}`);
  }
}

/**
 * Waits for a withdrawal to reach the `ready` status.
 *
 * @param deployment - Pinned clearing deployment.
 * @param withdrawalId - Withdrawal identifier.
 * @returns Ready withdrawal resource.
 */
export async function waitForWithdrawalReady(
  deployment: ResolvedClearingDeployment,
  withdrawalId: string,
): Promise<OperatorWithdrawal> {
  let withdrawal = await pollOperatorGet<OperatorWithdrawal>(
    deployment,
    `/v1/withdrawals/${withdrawalId}`,
  );
  while (withdrawal.status !== "ready") {
    await sleep(10_000);
    withdrawal = await pollOperatorGet<OperatorWithdrawal>(
      deployment,
      `/v1/withdrawals/${withdrawalId}`,
    );
  }
  return withdrawal;
}

/**
 * Sleeps for the given duration.
 *
 * @param ms - Duration in milliseconds.
 * @returns A promise that resolves after the delay.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

/** Maximum withdrawal amount sentinel for `action: "all"`. */
export const WITHDRAW_ALL_ATOMIC_AMOUNT = MAX_UINT64;
