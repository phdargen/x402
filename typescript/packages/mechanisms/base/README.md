# @x402/base

Base implementation for the x402 Payment Protocol. `@x402/base` re-exports all `@x402/evm` entrypoints so Base applications can swap `@x402/evm` for `@x402/base`, and adds the Base `clearing` payment scheme (`client` and `server` roles).

## Installation

```bash
npm install @x402/base
```

## Clearing Scheme (`@x402/base/clearing/*`)

The `clearing` scheme settles payments through Base's offchain clearing operator, which countersigns dual-epoch EIP-712 states and posts netted epoch closes to Base. It supports the `upfront` payment flow (`client` and `server` roles).

For Base Sepolia testing, get testnet ETH from the [CDP Base Sepolia Faucet](https://portal.cdp.coinbase.com/products/faucet) and test USDC from the [Circle USDC Faucet](https://faucet.circle.com/), then deposit USDC into the clearing settlement contract before paying.

```typescript
import { x402Client } from "@x402/core/client";
import { x402ResourceServer } from "@x402/core/server";
import { ClearingEvmScheme, fetchClearingDeployment } from "@x402/base/clearing/client";
import { ClearingEvmScheme as ClearingEvmServerScheme } from "@x402/base/clearing/server";

// Client (Node 22+ and edge runtimes; browser fetch requires operator CORS)
const deployment = await fetchClearingDeployment(operatorUrl, "eip155:84532");
const client = new x402Client().register(
  deployment.network,
  new ClearingEvmScheme({
    signer,
    deployments: { [deployment.network]: deployment },
    maxPerPayment: "1000000", // required atomic cap covering amount + operator fee
  }),
);

// Resource server
const server = new x402ResourceServer(facilitatorClient).register(
  "eip155:84532",
  new ClearingEvmServerScheme({ network: "eip155:84532", asset: usdcAddress }),
);
```

Notes:
- `maxPerPayment` is required and caps `amount + fee` (tighter than core spend controls, which cap `amount` alone).
- When a seller advertises both `authorization` schemes (such as `exact`) and `clearing` (`upfront`), `x402Client` prefers `authorization` by default; register only `clearing` for that network or supply a custom selector/policy to prefer `clearing`.
- Thrown network errors from `@x402/fetch` or `@x402/axios` do not invoke `onPaymentResponse`; an unanswered payment remains in flight until `inFlightLimitMs` (default 60 s) elapses and is then resolved on the next prepare.

## Re-exported `@x402/evm` Schemes

Every `@x402/evm` subpath (`exact`, `upto`, `batch-settlement`, `auth-capture`, `v1`, and the root barrel) is re-exported under `@x402/base` with identical paths.

## Development

```bash
pnpm --filter @x402/base build
pnpm --filter @x402/base test
pnpm --filter @x402/base lint:check
pnpm --filter @x402/base format:check
```
