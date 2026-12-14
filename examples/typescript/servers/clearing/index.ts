import { ClearingEvmScheme, fetchClearingDeployment } from "@x402/base/clearing/server";
import { HTTPFacilitatorClient } from "@x402/core/server";
import type { Network } from "@x402/core/types";
import {
  paymentMiddlewareFromHTTPServer,
  x402HTTPResourceServer,
  x402ResourceServer,
} from "@x402/express";
import { config } from "dotenv";
import express from "express";
import { createCdpProdFacilitatorClient, CDP_PROD_FACILITATOR_URL } from "./facilitatorConfig.js";
import { installFacilitatorHttpTransport } from "./facilitatorHttpTransport.js";

config();
installFacilitatorHttpTransport();

const NETWORK = "eip155:84532" as Network;
const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;

/**
 * Reads a required environment variable and trims whitespace.
 *
 * @param name - Environment variable name.
 * @returns Non-empty environment variable value.
 */
function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

/**
 * Validates the resource server's Base Sepolia pay-to address.
 *
 * @returns A checksummed-address-compatible EVM address string.
 */
function getPayToAddress(): `0x${string}` {
  const address = requireEnv("EVM_ADDRESS");
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error("EVM_ADDRESS must be a 20-byte 0x-prefixed address");
  }
  return address as `0x${string}`;
}

/**
 * Parses and validates the HTTP listen port.
 *
 * @returns A valid TCP port number.
 */
function getPort(): number {
  const port = Number(process.env.PORT ?? "4021");
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error("PORT must be an integer from 1 to 65535");
  }
  return port;
}

/** Initializes the CDP-backed clearing resource server and starts Express. */
async function main(): Promise<void> {
  const payTo = getPayToAddress();
  const price = process.env.PRICE?.trim() || "$0.01";
  const facilitatorClient: HTTPFacilitatorClient = createCdpProdFacilitatorClient();
  const operatorUrl = process.env.CLEARING_OPERATOR_URL?.trim();
  const accessKey = process.env.CLEARING_ACCESS_KEY?.trim();
  const deployment = await fetchClearingDeployment(NETWORK, {
    ...(operatorUrl ? { operatorUrl } : {}),
    ...(accessKey ? { accessKey } : {}),
  });
  if (deployment.asset.toLowerCase() !== BASE_SEPOLIA_USDC.toLowerCase()) {
    throw new Error(`Clearing deployment asset ${deployment.asset} is not Base Sepolia USDC`);
  }
  const resourceServer = new x402ResourceServer(facilitatorClient).register(
    NETWORK,
    new ClearingEvmScheme({ ...deployment, decimals: 6 }),
  );
  const httpServer = new x402HTTPResourceServer(resourceServer, {
    "GET /weather": {
      accepts: [
        {
          scheme: "clearing",
          price,
          network: NETWORK,
          payTo,
        },
      ],
      description: "Weather data",
      mimeType: "application/json",
    },
  });

  try {
    await httpServer.initialize();
  } catch (error) {
    console.error(
      `Failed to initialize clearing against the CDP production facilitator at ${CDP_PROD_FACILITATOR_URL}. ` +
        `Confirm it advertises clearing on ${NETWORK}.`,
    );
    throw error;
  }

  const app = express();
  app.use(paymentMiddlewareFromHTTPServer(httpServer, undefined, undefined, false));
  app.get("/weather", (_request, response) => {
    response.json({ report: { weather: "sunny", temperature: 70 } });
  });

  const port = getPort();
  app.listen(port, () => {
    console.log(`CDP production clearing server listening at http://localhost:${port}`);
    console.log(`Network: Base Sepolia (${NETWORK})`);
    console.log(`USDC asset: ${BASE_SEPOLIA_USDC}`);
    console.log(`Pay to: ${payTo}`);
    console.log(`Price: ${price}`);
    console.log(`Facilitator: ${CDP_PROD_FACILITATOR_URL}`);
    console.log("  GET /weather — clearing payment required");
  });
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
