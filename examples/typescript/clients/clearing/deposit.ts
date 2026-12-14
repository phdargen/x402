import "./client.js";
import { parseAbi } from "viem";
import { baseSepolia } from "viem/chains";
import {
  confirmTransaction,
  createLedgerContext,
  parseHumanUsdcAmount,
  readOpenAccount,
  requireCliAmountArgument,
  waitForSpendable,
} from "./ledger.js";

/** Deposits human-readable USDC into the clearing settlement contract and waits for spendable balance. */
async function main(): Promise<void> {
  const amountHuman = requireCliAmountArgument(
    "Usage: pnpm dev:deposit -- <amountUSDC> (e.g. 1.01)",
  );
  const amount = parseHumanUsdcAmount(amountHuman);
  const { account, deployment, publicClient, walletClient } = await createLedgerContext();

  const before = BigInt((await readOpenAccount(deployment, account.address)).spendable);
  const target = before + amount;

  console.log(`Depositing ${amountHuman} USDC for ${account.address}`);
  console.log(`Settlement: ${deployment.settlement}`);
  console.log(`USDC: ${deployment.asset}`);
  console.log(`Spendable before: ${before}`);

  const approveHash = await walletClient.writeContract({
    chain: baseSepolia,
    address: deployment.asset,
    abi: parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]),
    functionName: "approve",
    args: [deployment.settlement, amount],
  });
  await confirmTransaction(publicClient, approveHash);
  console.log(`approve: ${approveHash}`);

  const depositHash = await walletClient.writeContract({
    chain: baseSepolia,
    address: deployment.settlement,
    abi: parseAbi(["function deposit(uint64 amount)"]),
    functionName: "deposit",
    args: [amount],
  });
  await confirmTransaction(publicClient, depositHash);
  console.log(`deposit: ${depositHash}`);

  console.log("Waiting for operator spendable balance…");
  const spendable = await waitForSpendable(deployment, account.address, target);
  console.log(`Spendable now: ${spendable} (atomic USDC)`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
