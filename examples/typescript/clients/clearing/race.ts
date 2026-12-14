import {
  createClearingClient,
  getResourceUrl,
  loadClearingDeployment,
  NETWORK,
  parsePositiveInteger,
  requireEnv,
} from "./client.js";

/** Sends one signed clearing payment header with multiple simultaneous requests. */
async function main(): Promise<void> {
  const raceCount = parsePositiveInteger("RACE_COUNT", 4);
  const deployment = await loadClearingDeployment();
  const context = await createClearingClient(requireEnv("EVM_PRIVATE_KEY"), deployment);
  const url = getResourceUrl();

  console.log("Clearing replay/race demo");
  console.log(`Server: ${url}`);
  console.log(`Payer: ${context.address}`);
  console.log(`Operator: ${deployment.operatorUrl}`);
  console.log(`Race count: ${raceCount}\n`);

  const initialResponse = await fetch(url, { method: "GET" });
  if (initialResponse.status !== 402) {
    throw new Error(`Expected an initial HTTP 402, got ${initialResponse.status}`);
  }

  const initialBody = await initialResponse
    .clone()
    .json()
    .catch(() => undefined);
  const paymentRequired = context.httpClient.getPaymentRequiredResponse(
    name => initialResponse.headers.get(name),
    initialBody,
  );
  const clearingRequirement = paymentRequired.accepts.find(
    requirement => requirement.scheme === "clearing" && requirement.network === NETWORK,
  );
  if (!clearingRequirement) {
    throw new Error(`The server did not offer clearing on ${NETWORK}`);
  }

  const paymentPayload = await context.client.createPaymentPayload({
    ...paymentRequired,
    accepts: [clearingRequirement],
  });
  const paymentHeaders = context.httpClient.encodePaymentSignatureHeader(paymentPayload);

  console.log(`Sending the same signed payment header on ${raceCount} parallel requests...`);
  const responses = await Promise.all(
    Array.from({ length: raceCount }, () => fetch(url, { method: "GET", headers: paymentHeaders })),
  );

  const responseToProcess =
    responses.find(
      response =>
        response.headers.has("payment-response") || response.headers.has("x-payment-response"),
    ) ?? responses[0];
  if (responseToProcess) {
    await context.httpClient.processPaymentResult(
      paymentPayload,
      name => responseToProcess.headers.get(name),
      responseToProcess.status,
    );
  }

  const results = await Promise.all(
    responses.map(async (response, index) => {
      const rawBody = await response.clone().text();
      let body: unknown = rawBody;
      try {
        body = JSON.parse(rawBody);
      } catch {
        // Keep non-JSON response bodies as text for the diagnostic below.
      }
      const parsed = context.httpClient.parsePaymentResult({
        status: response.status,
        getHeader: name => response.headers.get(name),
        body,
      });
      return {
        index,
        status: response.status,
        paymentStatus: parsed.paymentStatus,
        header: parsed.header,
        body: parsed.body,
      };
    }),
  );

  for (const result of results) {
    console.log(
      `Request ${result.index + 1}: HTTP ${result.status} — ` +
        `${result.paymentStatus ?? "no payment status"}`,
    );
    if (result.header !== undefined) {
      console.log(`  Payment response: ${JSON.stringify(result.header)}`);
    }
    console.log(`  Body: ${JSON.stringify(result.body)}`);
  }

  const successful = results.filter(result => result.status >= 200 && result.status < 300).length;
  console.log(`\nSuccessful resource responses with one payment: ${successful}/${raceCount}`);
  if (successful > 1) {
    console.log(
      "More than one request succeeded; inspect facilitator replay handling and server logs.",
    );
  } else if (successful === 1) {
    console.log("At most one request succeeded for the replayed payment.");
  } else {
    console.log("No request succeeded; check server, facilitator support, and payer funding.");
  }
  console.log("Clearing client stats:", context.scheme.stats());
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
