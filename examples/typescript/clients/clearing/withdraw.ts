import "./client.js";
import { parseAbi } from "viem";
import { baseSepolia } from "viem/chains";
import {
  confirmTransaction,
  createLedgerContext,
  operatorPost,
  parseHumanUsdcAmount,
  pollOperatorGet,
  readOpenAccount,
  requireCliAmountArgument,
  type OperatorPayout,
  type OperatorWithdrawal,
  waitForWithdrawalReady,
  WITHDRAW_ALL_ATOMIC_AMOUNT,
} from "./ledger.js";

const CHAIN_ID = 84532n;

/** Requests a withdrawal from the operator and claims the payout on Base Sepolia. */
async function main(): Promise<void> {
  const cliArg = requireCliAmountArgument(
    "Usage: pnpm dev:withdraw -- <amountUSDC> | all (e.g. 0.5 or all)",
  );
  const withdrawAll = cliArg.toLowerCase() === "all";
  const { account, deployment, publicClient, walletClient } = await createLedgerContext();
  const open = await readOpenAccount(deployment, account.address);
  const spendable = BigInt(open.spendable);

  const amount = withdrawAll ? WITHDRAW_ALL_ATOMIC_AMOUNT : parseHumanUsdcAmount(cliArg);
  if (!withdrawAll && spendable < amount) {
    throw new Error(`only ${open.spendable} atomic USDC is spendable; requested ${amount}`);
  }
  if (spendable === 0n) {
    throw new Error("spendable balance is zero; nothing to withdraw");
  }

  console.log(`Withdrawing for ${account.address}`);
  console.log(`Open epoch: ${open.epoch}, spendable: ${open.spendable}`);

  const signature = await account.signTypedData({
    domain: {
      name: "Base Micropayments",
      version: "1",
      chainId: CHAIN_ID,
      verifyingContract: deployment.settlement,
      salt: deployment.salt,
    },
    types: {
      Withdrawal: [
        { name: "epoch", type: "uint64" },
        { name: "account", type: "address" },
        { name: "amount", type: "uint64" },
        { name: "tag", type: "uint64" },
      ],
    },
    primaryType: "Withdrawal",
    message: {
      epoch: BigInt(open.epoch),
      account: account.address,
      amount,
      tag: 0n,
    },
  });

  const requested = await operatorPost<OperatorWithdrawal>(
    deployment,
    "/v1/withdrawals",
    withdrawAll
      ? {
          account: account.address,
          withdrawal: {
            action: "all",
            deployment: open.deploymentId,
            epoch: open.epoch,
            tag: "0",
          },
          signature,
        }
      : {
          account: account.address,
          withdrawal: {
            action: "amount",
            deployment: open.deploymentId,
            amount: amount.toString(),
            epoch: open.epoch,
            tag: "0",
          },
          signature,
        },
  );
  console.log({
    id: requested.id,
    epoch: requested.epoch,
    status: requested.status,
  });

  console.log("Waiting for withdrawal to become ready…");
  const ready = await waitForWithdrawalReady(deployment, requested.id);
  if (BigInt(ready.released) === 0n) {
    throw new Error("withdrawal released zero USDC");
  }

  const payout = await pollOperatorGet<OperatorPayout>(
    deployment,
    `/v1/epochs/${ready.epoch}/payouts/${ready.account}`,
    "unknown_epoch",
  );

  const claimHash = await walletClient.writeContract({
    chain: baseSepolia,
    address: deployment.settlement,
    abi: parseAbi(["function withdrawPayout(uint64 epoch, bytes proof)"]),
    functionName: "withdrawPayout",
    args: [BigInt(payout.epoch), payout.proof],
  });
  await confirmTransaction(publicClient, claimHash);

  console.log({
    released: ready.released,
    transaction: claimHash,
  });
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
