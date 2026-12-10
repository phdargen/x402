import { toClientEvmSigner } from "@x402/base";
import {
  ClearingEvmScheme,
  fetchClearingDeployment,
  type ClearingDeployment,
} from "@x402/base/clearing/client";
import { x402Client, wrapFetchWithPayment, x402HTTPClient } from "@x402/fetch";
import { config } from "dotenv";
import { privateKeyToAccount } from "viem/accounts";
import { installOperatorHttpTransport } from "./operatorHttpTransport.js";

config();
installOperatorHttpTransport();

export const NETWORK = "eip155:84532";

const clearingAccessKey = process.env.CLEARING_ACCESS_KEY?.trim();
let deploymentPromise: Promise<ClearingDeployment> | undefined;

/**
 * Reads a required environment variable and trims whitespace.
 *
 * @param name - Environment variable name.
 * @returns Non-empty environment variable value.
 */
export function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

/**
 * Parses a positive integer environment variable.
 *
 * @param name - Environment variable name.
 * @param fallback - Value used when the variable is unset.
 * @returns A positive integer.
 */
export function parsePositiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * Validates and normalizes an EVM private key.
 *
 * @param raw - Candidate private key.
 * @returns A 32-byte hex private key.
 */
export function normalizePrivateKey(raw: string): `0x${string}` {
  const privateKey = raw.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("EVM private keys must be 32-byte 0x-prefixed hex strings");
  }
  return privateKey as `0x${string}`;
}

/**
 * Loads and caches the Base Sepolia clearing deployment from the configured operator.
 *
 * @returns The validated Base Sepolia deployment.
 */
export function loadClearingDeployment(): Promise<ClearingDeployment> {
  const operatorUrl = requireEnv("CLEARING_OPERATOR_URL");
  return (deploymentPromise ??= fetchClearingDeployment(
    operatorUrl,
    NETWORK,
    clearingAccessKey ? { accessKey: clearingAccessKey } : {},
  ));
}

/**
 * Creates an independent clearing client context for one payer.
 *
 * @param rawPrivateKey - Payer's EVM private key.
 * @param deployment - Optional deployment shared with other payer contexts.
 * @returns Client, scheme, HTTP wrapper, and paid-fetch helper.
 */
export async function createClearingClient(
  rawPrivateKey: string,
  deployment?: ClearingDeployment,
): Promise<{
  address: string;
  client: x402Client;
  scheme: ClearingEvmScheme;
  httpClient: x402HTTPClient;
  fetchWithPayment: typeof fetch;
}> {
  const account = privateKeyToAccount(normalizePrivateKey(rawPrivateKey));
  const signer = toClientEvmSigner(account);
  const clearingDeployment = deployment ?? (await loadClearingDeployment());
  const scheme = new ClearingEvmScheme({
    signer,
    deployments: { [NETWORK]: clearingDeployment },
    maxPerPayment: process.env.MAX_PER_PAYMENT?.trim() || "1000000",
    ...(clearingAccessKey ? { accessKey: clearingAccessKey } : {}),
  });
  const client = new x402Client().register(NETWORK, scheme);
  const httpClient = new x402HTTPClient(client);

  return {
    address: signer.address,
    client,
    scheme,
    httpClient,
    fetchWithPayment: wrapFetchWithPayment(fetch, httpClient),
  };
}

/**
 * Resolves the protected resource URL from environment variables.
 *
 * @returns Fully-qualified resource URL.
 */
export function getResourceUrl(): string {
  const baseUrl = process.env.RESOURCE_SERVER_URL?.trim() || "http://localhost:4021";
  const endpointPath = process.env.ENDPOINT_PATH?.trim() || "/weather";
  const normalizedBaseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(endpointPath, normalizedBaseUrl).toString();
}
