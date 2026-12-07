import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { x402ResourceServer, type FacilitatorClient } from "@x402/core/server";
import type { Network, Price, SupportedResponse } from "@x402/core/types";

import { ClearingEvmScheme } from "../../../src/clearing/server/scheme";

const NETWORK: Network = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
const SUPPORTED_EXTRA = {
  operatorUrl: "https://operator.example",
  operator: "0x6473E0E83Eb43fA19c144f09d08D5165F64F30F2",
  feeAccount: "0xdAe9B270DE0B9101De8f4d59Dd06F95f954B5d2D",
};

const makeServer = () => new ClearingEvmScheme({ network: NETWORK, asset: USDC });

const fakeFacilitator = (extra: Record<string, unknown> | undefined): FacilitatorClient => ({
  verify: () => Promise.reject(new Error("unused")),
  settle: () => Promise.reject(new Error("unused")),
  getSupported: async (): Promise<SupportedResponse> => ({
    kinds: [{ x402Version: 2, scheme: "clearing", network: NETWORK, extra }],
    extensions: [],
    signers: {},
  }),
});

describe("ClearingEvmScheme server", () => {
  it("validates constructor deployment parameters", () => {
    expect(() => new ClearingEvmScheme({ network: "solana:mainnet", asset: USDC })).toThrow();
    expect(
      () =>
        new ClearingEvmScheme({
          network: NETWORK,
          asset: "0x0000000000000000000000000000000000000000",
        }),
    ).toThrow(/non-zero/);
  });

  it("declares only the upfront payment flow and returns 6 decimals for configured USDC", () => {
    const s = makeServer();
    expect(s.paymentFlows).toEqual({
      default: { supported: ["upfront"], default: "upfront" },
    });
    expect(s.getAssetDecimals(USDC, NETWORK)).toBe(6);
    expect(s.getAssetDecimals(USDC.toLowerCase(), NETWORK)).toBe(6);
    expect(s.getAssetDecimals(USDC, "eip155:8453")).toBeUndefined();
    expect(
      s.getAssetDecimals("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", NETWORK),
    ).toBeUndefined();
  });

  it("parses all valid price forms", async () => {
    const s = makeServer();
    const cases: Array<[Price, string]> = [
      ["$0.001", "1000"],
      ["0.01", "10000"],
      ["0.002 USDC", "2000"],
      ["1.5 USD", "1500000"],
      [0.001, "1000"],
      [2, "2000000"],
      ["$0.000001", "1"],
      [{ amount: "1000", asset: USDC }, "1000"],
      [{ amount: "7", asset: USDC.toLowerCase() }, "7"],
    ];
    for (const [price, expected] of cases) {
      expect(await s.parsePrice(price, NETWORK)).toEqual({ asset: USDC, amount: expected });
    }

    const withExtra = await s.parsePrice(
      { amount: "1000", asset: USDC, extra: { tier: "gold" } },
      NETWORK,
    );
    expect(withExtra.extra).toEqual({ tier: "gold" });
  });

  it("refuses invalid networks, assets, tickers, and amounts", async () => {
    const s = makeServer();
    const cases: Array<[Price, Network, RegExp]> = [
      ["$0.001", "eip155:8453", /network/],
      ["$0.001", "eip155:*", /network/],
      [{ amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, NETWORK, /asset/],
      [{ amount: "1000", asset: "USDC" }, NETWORK, /asset/],
      ["0.001 USDT", NETWORK, /USD or USDC/],
      ["$0", NETWORK, /positive/],
      [0, NETWORK, /positive/],
      [{ amount: "0", asset: USDC }, NETWORK, /positive/],
      [{ amount: "-1", asset: USDC }, NETWORK, /whole number/],
      [{ amount: "0.5", asset: USDC }, NETWORK, /whole number/],
      [{ amount: "18446744073709551616", asset: USDC }, NETWORK, /whole number/],
      ["$0.0000001", NETWORK, /decimal places/],
      [-0.001, NETWORK, /Invalid money/],
      ["free", NETWORK, /Invalid money/],
    ];
    for (const [price, net, pattern] of cases) {
      await expect(s.parsePrice(price, net)).rejects.toThrow(pattern);
    }
  });

  it("validates facilitator /supported extra on initialize()", async () => {
    const s = makeServer();
    expect(
      s.validateFacilitatorSupport(
        NETWORK,
        { x402Version: 2, scheme: "clearing", network: NETWORK, extra: SUPPORTED_EXTRA },
        [],
      ),
    ).toBeUndefined();
    expect(
      s.validateFacilitatorSupport(
        NETWORK,
        { x402Version: 2, scheme: "clearing", network: NETWORK },
        [],
      ),
    ).toMatch(/missing extra/);
    expect(
      s.validateFacilitatorSupport(
        NETWORK,
        {
          x402Version: 2,
          scheme: "clearing",
          network: NETWORK,
          extra: { ...SUPPORTED_EXTRA, operatorUrl: "" },
        },
        [],
      ),
    ).toMatch(/operatorUrl/);
    expect(
      s.validateFacilitatorSupport(
        NETWORK,
        {
          x402Version: 2,
          scheme: "clearing",
          network: NETWORK,
          extra: { ...SUPPORTED_EXTRA, operator: "0x0000000000000000000000000000000000000000" },
        },
        [],
      ),
    ).toMatch(/non-zero/);
    expect(
      s.validateFacilitatorSupport(
        "eip155:8453",
        { x402Version: 2, scheme: "clearing", network: "eip155:8453", extra: SUPPORTED_EXTRA },
        [],
      ),
    ).toMatch(/configured for/);
    expect(
      s.validateFacilitatorSupport(
        NETWORK,
        {
          x402Version: 2,
          scheme: "clearing",
          network: NETWORK,
          extra: { ...SUPPORTED_EXTRA, feeAccount: "not-an-address" },
        },
        [],
      ),
    ).toMatch(/valid EVM addresses/);
    expect(
      () =>
        new ClearingEvmScheme({
          network: NETWORK,
          asset: "0x1111111111111111111111111111111111111111",
        }),
    ).toThrow(/decimals/);
    await expect(
      s.parsePrice({ amount: 1000 as unknown as string, asset: USDC }, NETWORK),
    ).rejects.toThrow(/must be a string/);
  });

  it("overwrites spoofed route extra.operatorUrl with facilitator /supported extra", async () => {
    const resourceServer = new x402ResourceServer(fakeFacilitator(SUPPORTED_EXTRA)).register(
      NETWORK,
      makeServer(),
    );
    await resourceServer.initialize();
    const [requirement] = await resourceServer.buildPaymentRequirements({
      scheme: "clearing",
      network: NETWORK,
      payTo: "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c",
      price: {
        amount: "1000",
        asset: USDC,
        extra: { operatorUrl: "https://spoofed.example", tier: "gold" },
      },
    });
    expect(requirement.extra).toEqual({
      tier: "gold",
      ...SUPPORTED_EXTRA,
      paymentFlow: "upfront",
    });
  });

  it("matches the cross-language ts_server_requirements.json fixture through x402ResourceServer", async () => {
    const fixtureExtra = {
      operatorUrl: "https://operator.example",
      operator: "0xBCa9eDcB7a1929006CFD80AacDDF8bd1f8965A5c",
      feeAccount: SUPPORTED_EXTRA.feeAccount,
    };
    const resourceServer = new x402ResourceServer(fakeFacilitator(fixtureExtra)).register(
      NETWORK,
      makeServer(),
    );
    await resourceServer.initialize();
    const [requirement, ...rest] = await resourceServer.buildPaymentRequirements({
      scheme: "clearing",
      network: NETWORK,
      payTo: "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c",
      price: { amount: "1000", asset: USDC, extra: { tier: "gold" } },
    });
    expect(rest).toHaveLength(0);
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/ts_server_requirements.json", import.meta.url), "utf8"),
    );
    expect(requirement).toEqual(fixture);
  });
});
