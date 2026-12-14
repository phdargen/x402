# Clearing CDP Production Client Example

A fetch-based client for the [`clearing` server](../../servers/clearing). It pays in USDC on Base Sepolia using the clearing operator advertised by the CDP production facilitator. The client talks to the clearing operator; only the resource server talks to the CDP facilitator.

## Prerequisites

- Node.js 22+ and pnpm 11.1.1
- A running [clearing server](../../servers/clearing) configured for Base Sepolia
- A funded Base Sepolia payer with test USDC and ETH
- The Base Sepolia `operatorUrl` advertised by the CDP production facilitator

## Setup

```bash
cp .env.example .env
# Set EVM_PRIVATE_KEY and CLEARING_OPERATOR_URL in .env.

cd ../..
pnpm install && pnpm build
cd clients/clearing
```

`CLEARING_OPERATOR_URL` is the clearing operator endpoint, not the facilitator URL. Use the `extra.operatorUrl` advertised for `eip155:84532` by CDP's production facilitator. If the operator requires a key, set `CLEARING_ACCESS_KEY` as well.

The `pnpm dev` scripts set `CLEARING_HTTP_USE_CURL=1` so operator calls use `curl` when Node `fetch` hits `UND_ERR_CONNECT_TIMEOUT` through a local HTTP proxy. `curl` to `GET /v1/deployment` succeeding while Node `fetch` fails is the usual signal.

`MAX_PER_PAYMENT` is an atomic USDC amount and caps the payment amount plus operator fee. The default is `1000000` (1 USDC).

## Examples

| Command               | Description                                                  |
| --------------------- | ------------------------------------------------------------ |
| `pnpm dev`            | Sequential requests using `EVM_PRIVATE_KEY`                  |
| `pnpm dev:deposit`    | Approve and deposit USDC into clearing (`-- <amount>`)       |
| `pnpm dev:withdraw`   | Withdraw spendable USDC to wallet (`-- <amount>` or `all`)   |
| `pnpm dev:concurrent` | Parallel requests, each worker using its own payer key       |
| `pnpm dev:race`       | Sends one signed payment header on several parallel requests |

Fund the payer before `pnpm dev`:

```bash
pnpm dev:deposit -- 1.01
```

The Sepolia deployment's `minimumDeposit()` is 1 USDC. Amounts are human-readable USDC; the script waits until the operator shows the deposit under `open.spendable` (usually within a couple of minutes).

```bash
pnpm dev:withdraw -- 0.5
pnpm dev:withdraw -- all
```

Withdrawals request a signed payout from the operator, wait until the epoch is `ready`, then send `withdrawPayout` on Base Sepolia (gas in ETH).

```bash
pnpm dev
```

For concurrent payments, provide at least two different funded payer keys in `EVM_PRIVATE_KEYS` (comma-separated). The client serializes payments for a payer, so a single key must not be shared by concurrent workers.

```bash
CONCURRENT_WORKERS=2 NUMBER_OF_REQUESTS=3 pnpm dev:concurrent
```

The race example intentionally reuses one signed header to exercise replay handling. It can make one paid request; run it only against a test resource server.

```bash
RACE_COUNT=4 pnpm dev:race
```
