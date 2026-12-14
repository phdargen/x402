import {
  createClearingClient,
  getResourceUrl,
  loadClearingDeployment,
  parsePositiveInteger,
  requireEnv,
} from "./client.js";

/** Runs sequential paid requests against the clearing resource server. */
async function main(): Promise<void> {
  const requestCount = parsePositiveInteger("NUMBER_OF_REQUESTS", 3);
  const deployment = await loadClearingDeployment();
  const context = await createClearingClient(requireEnv("EVM_PRIVATE_KEY"), deployment);
  const url = getResourceUrl();

  console.log(`Base Sepolia clearing payer: ${context.address}`);
  console.log(`Clearing operator: ${deployment.operatorUrl}`);
  console.log(`Resource: ${url}\n`);

  for (let index = 0; index < requestCount; index++) {
    const startedAt = performance.now();
    const response = await context.fetchWithPayment(url, { method: "GET" });
    const result = await context.httpClient.processResponse(response);

    console.log(
      `Request ${index + 1} — HTTP ${response.status} — ${result.paymentStatus ?? "unsettled"}`,
    );
    console.log(JSON.stringify(result.body, null, 2));
    console.log(`Completed in ${((performance.now() - startedAt) / 1000).toFixed(3)}s\n`);
  }

  console.log("Clearing client stats:", context.scheme.stats());
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
