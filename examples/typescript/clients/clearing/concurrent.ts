import {
  createClearingClient,
  getResourceUrl,
  loadClearingDeployment,
  parsePositiveInteger,
  requireEnv,
} from "./client.js";

/** Runs several paid requests at once, isolating each concurrent worker by payer. */
async function main(): Promise<void> {
  const rawKeys = (process.env.EVM_PRIVATE_KEYS?.trim() || requireEnv("EVM_PRIVATE_KEY"))
    .split(",")
    .map(key => key.trim())
    .filter(Boolean);
  const requestCount = parsePositiveInteger("NUMBER_OF_REQUESTS", 3);
  const configuredWorkers = parsePositiveInteger("CONCURRENT_WORKERS", 2);
  const workerCount = Math.min(configuredWorkers, requestCount);

  if (workerCount < 2) {
    throw new Error("Concurrent clearing needs at least two requests and two distinct payer keys");
  }
  if (rawKeys.length < workerCount) {
    throw new Error(
      `EVM_PRIVATE_KEYS must contain at least ${workerCount} comma-separated payer keys for ` +
        "CONCURRENT_WORKERS",
    );
  }

  const deployment = await loadClearingDeployment();
  const contexts = await Promise.all(
    rawKeys.slice(0, workerCount).map(key => createClearingClient(key, deployment)),
  );
  const uniquePayers = new Set(contexts.map(context => context.address.toLowerCase()));
  if (uniquePayers.size !== contexts.length) {
    throw new Error("Concurrent clearing requires a different payer address for every worker");
  }

  const url = getResourceUrl();
  let nextRequest = 0;
  console.log(
    `Running ${requestCount} requests with ${workerCount} independent Base Sepolia payers against ${url}`,
  );

  await Promise.all(
    contexts.map(async context => {
      while (true) {
        const requestIndex = nextRequest++;
        if (requestIndex >= requestCount) {
          return;
        }

        const startedAt = performance.now();
        const response = await context.fetchWithPayment(url, { method: "GET" });
        const result = await context.httpClient.processResponse(response);
        console.log(
          `Request ${requestIndex + 1} — payer ${context.address} — HTTP ${response.status} — ` +
            `${result.paymentStatus ?? "unsettled"} — ` +
            `${((performance.now() - startedAt) / 1000).toFixed(3)}s`,
        );
        console.log(JSON.stringify(result.body, null, 2));
      }
    }),
  );
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
