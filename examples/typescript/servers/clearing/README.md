# Clearing CDP Production Server Example

An Express resource server that offers the `clearing` payment scheme on **Base Sepolia** and sends facilitator requests to the **CDP production x402 facilitator**. The CDP environment and chain are independent: this example intentionally uses production facilitator credentials with the Base Sepolia network.

## Prerequisites

- Node.js 22+ and pnpm 11.1.1
- CDP production API key ID and secret authorized for the x402 facilitator
- A Base Sepolia recipient address enabled for clearing by the operator advertised by CDP
- A client payer with Base Sepolia test USDC and ETH

The server uses Base Sepolia USDC at `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (6 decimals). The recipient is configured through `EVM_ADDRESS`; set `PRICE` to change the default `$0.01` route price.

## Setup

```bash
cp .env.example .env
# Set CDP_API_KEY_ID, CDP_API_KEY_SECRET, and EVM_ADDRESS in .env.

cd ../..
pnpm install && pnpm build
cd servers/clearing
pnpm dev
```

The server listens on `http://localhost:4021` by default. It calls `https://api.cdp.coinbase.com/platform/v2/x402` and starts only if the facilitator advertises `clearing` on `eip155:84532`. The production script routes CDP HTTP through `curl` for compatibility with corporate VPNs.

## Configuration

| Variable             | Description                                                             |
| -------------------- | ----------------------------------------------------------------------- |
| `CDP_API_KEY_ID`     | CDP production API key ID                                               |
| `CDP_API_KEY_SECRET` | CDP production API key secret; literal `\\n` line breaks are normalized |
| `EVM_ADDRESS`        | Base Sepolia clearing recipient address                                 |
| `PRICE`              | Resource price, default `$0.01`                                         |
| `PORT`               | HTTP listen port, default `4021`                                        |

After starting the server, run the [clearing client](../../clients/clearing/README.md). Configure its `CLEARING_OPERATOR_URL` to the `extra.operatorUrl` advertised by CDP for Base Sepolia; do not use the facilitator URL as the operator URL.
