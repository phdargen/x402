import { describe, expect, it } from "vitest";
import * as rootBarrel from "../../src/index";
import * as v1Barrel from "../../src/v1";
import * as exactClient from "../../src/exact/client";
import * as exactServer from "../../src/exact/server";
import * as exactFacilitator from "../../src/exact/facilitator";
import * as exactV1Client from "../../src/exact/v1/client";
import * as exactV1Facilitator from "../../src/exact/v1/facilitator";
import * as uptoClient from "../../src/upto/client";
import * as uptoServer from "../../src/upto/server";
import * as uptoFacilitator from "../../src/upto/facilitator";
import * as batchRoot from "../../src/batch-settlement";
import * as batchClient from "../../src/batch-settlement/client";
import * as batchClientFile from "../../src/batch-settlement/client/file-storage";
import * as batchServer from "../../src/batch-settlement/server";
import * as batchServerFile from "../../src/batch-settlement/server/file-storage";
import * as batchServerRedis from "../../src/batch-settlement/server/redis-storage";
import * as batchFacilitator from "../../src/batch-settlement/facilitator";
import * as authCaptureClient from "../../src/auth-capture/client";
import * as authCaptureServer from "../../src/auth-capture/server";
import * as authCaptureFacilitator from "../../src/auth-capture/facilitator";
import * as clearingRoot from "../../src/clearing";
import * as clearingClient from "../../src/clearing/client";
import * as clearingServer from "../../src/clearing/server";

describe("@x402/base barrels", () => {
  it("re-exports @x402/evm root and clearing symbols", () => {
    expect(rootBarrel.ExactEvmScheme).toBeDefined();
    expect(rootBarrel.toClientEvmSigner).toBeDefined();
    expect(rootBarrel.findDefaultAsset).toBeDefined();
    expect(rootBarrel.ClearingEvmScheme).toBe(clearingRoot.ClearingEvmScheme);
    expect(rootBarrel.CLEARING_SCHEME).toBe("clearing");
  });

  it("re-exports all @x402/evm subpath barrels", () => {
    expect(v1Barrel.NETWORKS).toBeDefined();
    expect(exactClient.ExactEvmScheme).toBeDefined();
    expect(exactServer.ExactEvmScheme).toBeDefined();
    expect(exactFacilitator.ExactEvmScheme).toBeDefined();
    expect(exactV1Client.ExactEvmSchemeV1).toBeDefined();
    expect(exactV1Facilitator.ExactEvmSchemeV1).toBeDefined();
    expect(uptoClient.UptoEvmScheme).toBeDefined();
    expect(uptoServer.UptoEvmScheme).toBeDefined();
    expect(uptoFacilitator.UptoEvmScheme).toBeDefined();
    expect(batchRoot.BatchSettlementEvmScheme).toBeDefined();
    expect(batchClient.BatchSettlementEvmScheme).toBeDefined();
    expect(batchClientFile.FileClientChannelStorage).toBeDefined();
    expect(batchServer.BatchSettlementEvmScheme).toBeDefined();
    expect(batchServerFile.FileChannelStorage).toBeDefined();
    expect(batchServerRedis.RedisChannelStorage).toBeDefined();
    expect(batchFacilitator.BatchSettlementEvmScheme).toBeDefined();
    expect(authCaptureClient.AuthCaptureEvmScheme).toBeDefined();
    expect(authCaptureServer.AuthCaptureEvmScheme).toBeDefined();
    expect(authCaptureFacilitator.AuthCaptureEvmScheme).toBeDefined();
  });

  it("exports clearing client and server barrels", () => {
    expect(clearingClient.ClearingEvmScheme).toBeDefined();
    expect(clearingClient.fetchClearingDeployment).toBeDefined();
    expect(clearingClient.PaymentInFlightError).toBeDefined();
    expect(clearingClient.CLEARING_SCHEME).toBe("clearing");
    expect(clearingServer.ClearingEvmScheme).toBeDefined();
    expect(clearingServer.CLEARING_SCHEME).toBe("clearing");
  });
});
