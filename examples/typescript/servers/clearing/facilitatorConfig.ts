import { generateJwt } from "@coinbase/cdp-sdk/auth";
import { HTTPFacilitatorClient, type FacilitatorConfig } from "@x402/core/server";

const CDP_PROD_API_ENDPOINT = "https://api.cdp.coinbase.com/platform";
export const CDP_PROD_FACILITATOR_URL = `${CDP_PROD_API_ENDPOINT}/v2/x402`;

/**
 * Reads a required environment variable and trims whitespace.
 *
 * @param name - Environment variable name.
 * @returns Non-empty environment variable value.
 */
function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required for the CDP production facilitator`);
  }
  return value;
}

/**
 * Creates an authenticated HTTP client for the CDP production x402 facilitator.
 *
 * @returns CDP production HTTP facilitator client.
 */
export function createCdpProdFacilitatorClient(): HTTPFacilitatorClient {
  const apiKeyId = requireEnv("CDP_API_KEY_ID");
  const apiKeySecret = requireEnv("CDP_API_KEY_SECRET").replace(/\\n/g, "\n");
  const facilitatorUrl = new URL(CDP_PROD_FACILITATOR_URL);
  const requestHost = facilitatorUrl.host;
  const routePrefix = facilitatorUrl.pathname.replace(/\/+$/, "");
  const correlationContext = "sdk_language=typescript,source=x402,source_version=2.33.0";

  const createAuthHeaders: NonNullable<FacilitatorConfig["createAuthHeaders"]> = async () => {
    const createHeaders = async (requestMethod: "GET" | "POST", path: string) => ({
      Authorization: `Bearer ${await generateJwt({
        apiKeyId,
        apiKeySecret,
        requestMethod,
        requestHost,
        requestPath: `${routePrefix}/${path}`,
      })}`,
      "Correlation-Context": correlationContext,
    });

    const [verify, settle, supported] = await Promise.all([
      createHeaders("POST", "verify"),
      createHeaders("POST", "settle"),
      createHeaders("GET", "supported"),
    ]);
    return { verify, settle, supported };
  };

  return new HTTPFacilitatorClient({
    url: CDP_PROD_FACILITATOR_URL,
    createAuthHeaders,
  });
}
