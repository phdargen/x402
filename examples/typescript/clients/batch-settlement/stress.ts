import { PERMIT2_ADDRESS, toClientEvmSigner } from "@x402/evm";
import { config as loadDotenv } from "dotenv";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWalletClient, erc20Abi, formatEther, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { AtomicBudget } from "./stress/budget";
import {
  createBaseSepoliaClient,
  isBacklogDrained,
  pollBacklog,
  snapshotBacklog,
  type BacklogChannel,
  type BacklogSnapshot,
  type BacklogTimelineEntry,
} from "./stress/chain";
import { StressChannel, type StressServerConfig } from "./stress/channel";
import {
  evaluateRunChecks,
  evaluateStopRules,
  formatStageTable,
  type CheckResult,
  type ServerChargeDelta,
  type StopRuleLimits,
  type StopRuleTrip,
} from "./stress/checks";
import { loadConfig, NETWORK, tokenKeyForChannel, type StressConfig } from "./stress/config";
import { StressFailureRecorder } from "./stress/failures";
import { ChannelSampler, exponentialIntervalMs, sleep } from "./stress/random";
import {
  readSignerBalances,
  signerBalanceReport,
  type SignerBalanceReport,
} from "./stress/signers";
import {
  distributionReport,
  formatAtomic,
  formatTokenAtomic,
  StressStats,
  type PhaseReportSummary,
} from "./stress/stats";

loadDotenv();

/**
 * Batch-settlement stress client.
 *
 * One funded payer, many channels. Channel `i` has its own unfunded voucher signer
 * (derived from the seed) and salt `i`, so a single `EVM_PRIVATE_KEY` can hold thousands of
 * distinct channels. Supports a decoupled warmup phase, open-loop Poisson steady or stepped
 * rate-ladder phases, mid-run and post-run onchain backlog polling, and automated pass/fail
 * checks.
 */

const PENDING_GRACE_MS = 120_000;
const SLEEP_SLICE_MS = 100;
const SAMPLE_PREVIEW = 5;

let stopRequested = false;
let backlogWaitActive = false;
let backlogWaitStopped = false;
let sigintCount = 0;

/**
 * First Ctrl-C stops sending and snapshots the remaining backlog. While the post-run backlog
 * wait is running, the next Ctrl-C ends the wait and writes the report.
 * A further Ctrl-C exits immediately.
 */
function installSignalHandler(): void {
  process.on("SIGINT", () => {
    if (backlogWaitActive && !backlogWaitStopped) {
      backlogWaitStopped = true;
      console.log("\nInterrupt: ending the backlog wait and writing the report.");
      return;
    }
    sigintCount += 1;
    if (sigintCount >= 2) {
      console.log("\nSecond interrupt: exiting immediately.");
      process.exit(130);
    }
    console.log(
      "\nInterrupt: stopping the load and reporting backlog. Press again to exit immediately.",
    );
    stopRequested = true;
  });
}

/**
 * Fetches the receiver and token set published by the stress server.
 *
 * @param baseUrl - Stress server base URL.
 * @returns The server configuration.
 */
async function fetchServerConfig(baseUrl: string): Promise<StressServerConfig> {
  const response = await fetch(`${baseUrl}/stress/config`);
  if (!response.ok) {
    throw new Error(`GET ${baseUrl}/stress/config failed with HTTP ${response.status}`);
  }
  return (await response.json()) as StressServerConfig;
}

/**
 * Sleeps until `deadline`, waking early if a stop was requested.
 *
 * @param deadline - Target time from `performance.now()`.
 */
async function sleepUntil(deadline: number): Promise<void> {
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0 || stopRequested) return;
    await sleep(Math.min(SLEEP_SLICE_MS, remaining));
  }
}

/**
 * Picks a channel that is not already in flight, retrying a few draws.
 *
 * @param channels - All channels.
 * @param sampler - Hot/cold channel sampler.
 * @param openedOnly - Whether to select only channels that already have a deposit.
 * @returns A free channel, or undefined if every draw hit a busy channel.
 */
function pickFreeChannel(
  channels: StressChannel[],
  sampler: ChannelSampler,
  openedOnly: boolean,
): StressChannel | undefined {
  for (let attempt = 0; attempt < (openedOnly ? 20 : 5); attempt++) {
    const channel = channels[sampler.next()];
    if (!channel.exhausted && !channel.busy && (!openedOnly || channel.opened)) return channel;
  }
  if (openedOnly) {
    const startIndex = Math.floor(Math.random() * channels.length);
    for (let offset = 0; offset < channels.length; offset++) {
      const channel = channels[(startIndex + offset) % channels.length];
      if (!channel.exhausted && !channel.busy && channel.opened) return channel;
    }
  }
  return undefined;
}

/**
 * Picks an unopened channel in round-robin order.
 *
 * @param channels - All channels.
 * @param startIndex - Index at which to begin scanning.
 * @returns A free unopened channel and the next scan index.
 */
function pickFreeUnopenedChannel(
  channels: StressChannel[],
  startIndex: number,
): { channel: StressChannel; nextIndex: number } | undefined {
  for (let offset = 0; offset < channels.length; offset++) {
    const index = (startIndex + offset) % channels.length;
    const channel = channels[index];
    if (!channel.exhausted && !channel.busy && !channel.opened) {
      return { channel, nextIndex: (index + 1) % channels.length };
    }
  }
  return undefined;
}

/**
 * Returns how many channels are either open or currently opening.
 *
 * @param channels - All channels.
 * @returns Number of started channels.
 */
function startedChannelCount(channels: StressChannel[]): number {
  return channels.filter(channel => channel.opened || channel.busy).length;
}

/**
 * Returns how many initial deposits are currently in flight.
 *
 * @param channels - All channels.
 * @returns Number of opening requests in flight.
 */
function openingChannelCount(channels: StressChannel[]): number {
  return channels.filter(channel => !channel.exhausted && !channel.opened && channel.busy).length;
}

/**
 * Computes the number of channels that should have been started by this point in a phase.
 *
 * @param elapsedMs - Milliseconds since the phase started.
 * @param durationMs - Duration of the phase.
 * @param initialStarted - Channels already started before this phase.
 * @param totalChannels - Total configured channels.
 * @returns Target number of started channels.
 */
function openingTargetCount(
  elapsedMs: number,
  durationMs: number,
  initialStarted: number,
  totalChannels: number,
): number {
  const remaining = Math.max(0, totalChannels - initialStarted);
  if (remaining === 0 || durationMs <= 0) return totalChannels;
  const newlyTarget = Math.min(remaining, Math.ceil((elapsedMs / durationMs) * remaining));
  return Math.min(totalChannels, Math.max(1, initialStarted + newlyTarget));
}

/**
 * Opens an initial cohort of channels before steady-state or ladder measurement begins.
 *
 * @param channels - All channels.
 * @param targetCount - Number of channels to open during warmup.
 * @param cfg - Stress configuration.
 * @param stats - Shared stats.
 */
async function warmupPhase(
  channels: StressChannel[],
  targetCount: number,
  cfg: StressConfig,
  stats: StressStats,
): Promise<void> {
  console.log(
    `Warmup phase: opening ${targetCount}/${channels.length} channels ` +
      `(concurrency ${cfg.openConcurrency}, timeout ${Math.round(cfg.warmupTimeoutMs / 1000)}s)`,
  );
  const deadline = performance.now() + cfg.warmupTimeoutMs;
  const targets = channels.slice(0, targetCount);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (!stopRequested && performance.now() < deadline) {
      const index = cursor;
      cursor += 1;
      if (index >= targets.length) return;
      const channel = targets[index];
      if (channel.opened || channel.exhausted || channel.busy) continue;
      stats.recordOffered();
      channel.busy = true;
      stats.adjustInflight(1);
      const startedAt = performance.now();
      try {
        await channel.pay();
      } finally {
        stats.recordOccupancy(performance.now() - startedAt);
        channel.busy = false;
        stats.adjustInflight(-1);
      }
    }
  };

  const workers = Array.from({ length: Math.min(cfg.openConcurrency, targetCount) }, () =>
    worker(),
  );
  await Promise.all(workers);
  const opened = channels.filter(channel => channel.opened).length;
  console.log(`Warmup phase ended with ${opened}/${channels.length} channels opened`);
}

/**
 * Runs one open-loop Poisson rate phase (steady or ladder step).
 *
 * @param options - Phase execution parameters.
 * @param options.phaseName - Name for logging.
 * @param options.channels - All channels.
 * @param options.rps - Target offered requests per second.
 * @param options.durationMs - Phase duration in milliseconds.
 * @param options.openRemaining - Whether to progressively open remaining unopened channels.
 * @param options.cfg - Stress configuration.
 * @param options.stats - Shared stats.
 * @returns The promises of requests still in flight when the phase ended.
 */
async function runRatePhase(options: {
  phaseName: string;
  channels: StressChannel[];
  rps: number;
  durationMs: number;
  openRemaining: boolean;
  cfg: StressConfig;
  stats: StressStats;
}): Promise<Set<Promise<void>>> {
  const { phaseName, channels, rps, durationMs, openRemaining, cfg, stats } = options;
  console.log(
    `Phase ${phaseName}: open-loop ${rps}/s for ${Math.round(durationMs / 1000)}s ` +
      `(openRemaining=${openRemaining}, hot ${Math.round(cfg.hotShare * 100)}%, zipf s=${cfg.zipfS}, ` +
      `max inflight ${cfg.maxInflight}, refund probability ${cfg.refundProbability})`,
  );
  const sampler = new ChannelSampler(channels.length, cfg.hotShare, cfg.zipfS);
  const pending = new Set<Promise<void>>();
  let nextUnopenedIndex = 0;
  const initialStarted = startedChannelCount(channels);
  const startedAt = performance.now();
  const endAt = startedAt + durationMs;
  let nextAt = startedAt;

  while (!stopRequested) {
    nextAt += exponentialIntervalMs(rps);
    if (nextAt >= endAt) break;
    await sleepUntil(nextAt);
    if (stopRequested) break;
    // When the loop is behind schedule, still yield so responses and timers can run.
    if (nextAt <= performance.now()) await sleep(0);

    stats.recordOffered();
    const saturated = stats.inflightCount >= cfg.maxInflight;
    stats.recordTick(saturated);
    if (saturated) {
      stats.recordSkippedInflight();
      continue;
    }

    const elapsedMs = performance.now() - startedAt;
    const targetStarted = openRemaining
      ? openingTargetCount(elapsedMs, durationMs, initialStarted, channels.length)
      : initialStarted;
    const canStartOpening = openRemaining && openingChannelCount(channels) < cfg.openConcurrency;
    let channel: StressChannel | undefined;

    if (openRemaining && startedChannelCount(channels) < targetStarted && canStartOpening) {
      const candidate = pickFreeUnopenedChannel(channels, nextUnopenedIndex);
      if (candidate) {
        channel = candidate.channel;
        nextUnopenedIndex = candidate.nextIndex;
      }
    }
    if (!channel) {
      channel = pickFreeChannel(channels, sampler, true);
    }
    // Keep arrivals flowing while the first deposits are still confirming. This is also a
    // fallback when all currently-open channels are busy.
    if (!channel && canStartOpening) {
      const candidate = pickFreeUnopenedChannel(channels, nextUnopenedIndex);
      if (candidate) {
        channel = candidate.channel;
        nextUnopenedIndex = candidate.nextIndex;
      }
    }
    if (!channel) {
      if (channels.every(candidate => candidate.exhausted)) {
        stats.recordSkippedBudget();
      } else {
        stats.recordSkippedBusy();
      }
      continue;
    }
    channel.busy = true;
    stats.adjustInflight(1);
    const dispatchedAt = performance.now();
    const request: Promise<void> = channel
      .pay()
      .then(async outcome => {
        if (outcome.ok && outcome.kind === "voucher" && Math.random() < cfg.refundProbability) {
          await channel.requestPartialRefund(cfg.refundFraction, cfg.refundMinAtomic);
        }
      })
      .then(() => undefined)
      .finally(() => {
        stats.recordOccupancy(performance.now() - dispatchedAt);
        channel.busy = false;
        stats.adjustInflight(-1);
        pending.delete(request);
      });
    pending.add(request);
  }
  const opened = channels.filter(channel => channel.opened).length;
  console.log(`Phase ${phaseName} ended with ${opened}/${channels.length} channels opened`);
  return pending;
}

/**
 * Waits for in-flight requests, bounded so a stuck request cannot hang the run.
 *
 * @param pending - In-flight request promises.
 * @param stats - Shared stats to record aborted requests if the grace window expires.
 */
async function settlePending(pending: Set<Promise<void>>, stats: StressStats): Promise<void> {
  if (pending.size === 0) return;
  console.log(`Waiting for ${pending.size} in-flight requests...`);
  await Promise.race([Promise.allSettled([...pending]), sleep(PENDING_GRACE_MS)]);
  if (pending.size > 0) {
    console.warn(`Grace period expired with ${pending.size} requests still in flight (aborted).`);
    stats.recordAborted(pending.size);
  }
}

/**
 * Collects channels with locally charged payments for one onchain backlog read.
 *
 * @param channels - All stress channels.
 * @returns Charged channels suitable for an onchain snapshot.
 */
async function collectBacklogChannels(channels: StressChannel[]): Promise<BacklogChannel[]> {
  const backlogChannels: BacklogChannel[] = [];
  for (const channel of channels) {
    const state = await channel.chargedState();
    if (state && state.charged > 0n) {
      backlogChannels.push({
        channelId: state.channelId,
        receiver: channel.receiver,
        tokenKey: channel.token.key,
        tokenAsset: channel.token.asset,
        charged: state.charged,
      });
    }
  }
  return backlogChannels;
}

/**
 * Keeps re-reading the onchain backlog after the load so slow claim and settle schedules show up
 * as a timeline instead of a single early snapshot.
 *
 * @param publicClient - Viem client for Base Sepolia.
 * @param backlogChannels - Charged channels to check.
 * @param cfg - Stress configuration.
 * @returns The recorded timeline.
 */
async function waitForBacklog(
  publicClient: ReturnType<typeof createBaseSepoliaClient>,
  backlogChannels: BacklogChannel[],
  cfg: StressConfig,
): Promise<BacklogTimelineEntry[]> {
  console.log(
    `Waiting up to ${Math.round(cfg.backlogWaitMs / 1000)}s for the facilitator to claim and settle ` +
      `(polling every ${Math.round(cfg.backlogPollIntervalMs / 1000)}s). Ctrl-C ends the wait.`,
  );
  sigintCount = 0;
  backlogWaitActive = true;
  try {
    return await pollBacklog({
      publicClient,
      channels: backlogChannels,
      waitMs: cfg.backlogWaitMs,
      intervalMs: cfg.backlogPollIntervalMs,
      shouldStop: () => backlogWaitStopped,
      onSample: entry =>
        console.log(`backlog +${entry.elapsedSecs}s ${JSON.stringify(entry.snapshot)}`),
    });
  } finally {
    backlogWaitActive = false;
  }
}

/**
 * Reads the server-side verify/settle failure reasons and charged totals.
 *
 * @param baseUrl - Stress server base URL.
 * @returns The server stats, or an error note.
 */
async function fetchServerStats(baseUrl: string): Promise<Record<string, unknown>> {
  try {
    const response = await fetch(`${baseUrl}/stress/stats`);
    return response.ok
      ? ((await response.json()) as Record<string, unknown>)
      : { error: `HTTP ${response.status}` };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Extracts `chargedAtomic` from a `/stress/stats` payload when present and valid.
 *
 * @param raw - Raw `/stress/stats` JSON object.
 * @returns Parsed atomic totals, or undefined if unavailable.
 */
function parseServerChargedAtomic(raw: Record<string, unknown>): ServerChargeDelta | undefined {
  const charged = raw.chargedAtomic as Record<string, unknown> | undefined;
  if (!charged || typeof charged.usdc !== "string" || typeof charged.cbbtc !== "string") {
    return undefined;
  }
  if (!/^\d+$/.test(charged.usdc) || !/^\d+$/.test(charged.cbbtc)) {
    return undefined;
  }
  return { usdc: BigInt(charged.usdc), cbbtc: BigInt(charged.cbbtc) };
}

/**
 * Warns at startup if expected traffic on the hottest channel will trigger frequent top-ups.
 *
 * @param cfg - Stress configuration.
 */
function warnOnScaleAssumptions(cfg: StressConfig): void {
  const totalRequests =
    cfg.rates.length > 0
      ? cfg.rates.reduce((sum, r) => sum + r * (cfg.stepDurationMs / 1000), 0)
      : cfg.rps * (cfg.durationMs / 1000);
  const vouchersPerDeposit = cfg.depositMultiplier * 2;
  const approxHotChannelRequests =
    totalRequests * cfg.hotShare * (1 / Math.max(1, Math.log(cfg.channels + 1)));
  if (approxHotChannelRequests > vouchersPerDeposit * 3) {
    console.warn(
      `Warning: hottest channel may see ~${Math.round(approxHotChannelRequests)} requests ` +
        `(>= 3x ~${vouchersPerDeposit} vouchers/deposit at DEPOSIT_MULTIPLIER=${cfg.depositMultiplier}), ` +
        "which will trigger repeated onchain top-ups.",
    );
  }
}

/**
 * Prints a compact version of the final report.
 *
 * @param report - The full report object.
 * @param stageTable - Pre-rendered Markdown stage table.
 * @param checks - Automated verdict checks.
 * @param stopRule - Tripped stop rule, if any.
 */
function printReport(
  report: Record<string, unknown>,
  stageTable: string,
  checks: CheckResult[],
  stopRule: StopRuleTrip | undefined,
): void {
  const line = "=".repeat(80);
  console.log(`\n${line}\nSTRESS CLIENT REPORT\n${line}`);
  console.log(stageTable);
  const overall = report.overall as PhaseReportSummary;
  console.log(
    `overall  ${overall.durationSecs}s offered=${overall.offeredPerSec}/s ` +
      `achieved=${overall.achievedPerSec}/s (${(overall.achievedFraction * 100).toFixed(1)}%) ` +
      `deposits=${overall.depositsPerSec}/s topups=${overall.topupsPerSec}/s ` +
      `vouchers=${overall.vouchersPerSec}/s refunds=${overall.refundsPerSec}/s ` +
      `failures=${overall.failuresPerSec}/s aborted=${overall.aborted} ` +
      `sat=${overall.saturatedPct}% meanOcc=${overall.meanOccupancyMs}ms cpu=${overall.cpuSecs}s`,
  );
  console.log(
    `         charged ${JSON.stringify(overall.charged)} (${JSON.stringify(overall.chargedPerSec)} per s)`,
  );
  console.log(`         latency ${JSON.stringify(overall.latency)}`);
  for (const [reason, count] of Object.entries(overall.errors).slice(0, SAMPLE_PREVIEW)) {
    console.log(`         error x${count}: ${reason}`);
  }
  if (stopRule) {
    console.log(`stopRule ${stopRule.rule} in ${stopRule.phase}: ${stopRule.detail}`);
  }
  for (const check of checks) {
    console.log(`check    [${check.state}] ${check.name}: ${check.detail}`);
  }
  console.log(`endBacklog ${JSON.stringify(report.endBacklog)}`);
  const signerReport = report.facilitatorSignerBalances as SignerBalanceReport;
  if (signerReport.signers.length > 0) {
    console.log(`facilitator signers (ETH, ${signerReport.network}):`);
    for (const signer of signerReport.signers) {
      console.log(
        "error" in signer
          ? `  ${signer.address} ${signer.error}`
          : `  ${signer.address} start=${signer.startEth} end=${signer.endEth} delta=${signer.deltaEth}`,
      );
    }
    console.log(`  total delta ${signerReport.totalDeltaEth} ETH`);
  }
  const timeline = report.backlogTimeline as BacklogTimelineEntry[];
  if (timeline.length > 0) {
    const last = timeline[timeline.length - 1];
    console.log(
      `backlogTimeline ${timeline.length} samples over ${last.elapsedSecs}s, last ${JSON.stringify(last.snapshot)}`,
    );
  }
  console.log(`errors    ${JSON.stringify(report.errors)}`);
  console.log(`channels ${JSON.stringify(report.distribution)}`);
  console.log(line);
}

/**
 * Runs warmup + steady or ladder phases, samples backlog, evaluates checks, and writes the report.
 */
async function main(): Promise<void> {
  const cfg = loadConfig();
  installSignalHandler();

  const serverConfig = await fetchServerConfig(cfg.baseUrl);
  const serverStatsBefore = await fetchServerStats(cfg.baseUrl);
  const serverChargedBefore = parseServerChargedAtomic(serverStatsBefore);
  const tokens = new Map(serverConfig.tokens.map(token => [token.key, token]));

  const account = privateKeyToAccount(cfg.evmPrivateKey);
  const publicClient = createBaseSepoliaClient(cfg.rpcUrl);
  const payer = toClientEvmSigner(account, publicClient);
  const warmupCount = Math.round(cfg.channels * cfg.warmupShare);
  const initialPhase = warmupCount > 0 ? "warmup" : cfg.rates.length > 0 ? "step-1" : "steady";
  const stats = new StressStats(initialPhase);
  const failureRecorder = new StressFailureRecorder(cfg.reportDir);
  const maxAmountsAtomic = serverConfig.maxAmountAtomicByToken ?? {
    usdc: serverConfig.maxAmountAtomic,
    cbbtc: serverConfig.maxAmountAtomic,
  };
  const usdcDepositAtomic = BigInt(maxAmountsAtomic.usdc) * BigInt(cfg.depositMultiplier);
  const cbbtcDepositAtomic = BigInt(maxAmountsAtomic.cbbtc) * BigInt(cfg.depositMultiplier);
  const cbbtcChannelCount = Array.from({ length: cfg.channels }, (_, index) =>
    tokenKeyForChannel(index, cfg.cbbtcShare),
  ).filter(token => token === "cbbtc").length;
  const maximumCbbtcDeposits = cbbtcDepositAtomic * BigInt(cbbtcChannelCount);
  if (maximumCbbtcDeposits > cfg.cbbtcBudgetAtomic) {
    throw new Error(
      `cbBTC deposit budget exceeded: worst-case initial deposits are ` +
        `${maximumCbbtcDeposits} atomic units, budget is ${cfg.cbbtcBudgetAtomic}`,
    );
  }
  const cbbtcBudget = new AtomicBudget(cfg.cbbtcBudgetAtomic);
  const cbbtcToken = tokens.get("cbbtc");
  if (cbbtcChannelCount > 0 && cbbtcToken) {
    const allowance = await publicClient.readContract({
      address: cbbtcToken.asset,
      abi: erc20Abi,
      functionName: "allowance",
      args: [account.address, PERMIT2_ADDRESS],
    });
    if (allowance < cfg.cbbtcBudgetAtomic) {
      const walletClient = createWalletClient({
        account,
        chain: baseSepolia,
        transport: http(cfg.rpcUrl),
      });
      console.log(
        `Approving ${formatTokenAtomic("cbbtc", cfg.cbbtcBudgetAtomic)} cbBTC for Permit2...`,
      );
      const approvalHash = await walletClient.writeContract({
        account,
        address: cbbtcToken.asset,
        abi: erc20Abi,
        functionName: "approve",
        args: [PERMIT2_ADDRESS, cfg.cbbtcBudgetAtomic],
      });
      await publicClient.waitForTransactionReceipt({ hash: approvalHash });
    }
  }

  const channels = Array.from({ length: cfg.channels }, (_, index) => {
    const receiverIndex = index % serverConfig.receivers.length;
    const token = tokens.get(tokenKeyForChannel(index, cfg.cbbtcShare));
    if (!token) throw new Error("server config is missing a stress token");
    return new StressChannel(index, {
      seed: cfg.seed,
      baseUrl: cfg.baseUrl,
      receiverIndex,
      receiver: serverConfig.receivers[receiverIndex],
      token,
      payer,
      maxAmountAtomic: maxAmountsAtomic[token.key],
      depositMultiplier: cfg.depositMultiplier,
      depositBudget: token.key === "cbbtc" ? cbbtcBudget : undefined,
      failureRecorder,
      requestTimeoutMs: cfg.requestTimeoutMs,
      stats,
    });
  });

  const cbbtcChannels = channels.filter(channel => channel.token.key === "cbbtc").length;
  console.log(
    `Stress server: ${cfg.baseUrl} (${serverConfig.receivers.length} receivers, ` +
      `facilitator target ${serverConfig.target ?? "unknown"})`,
  );
  console.log(`Payer: ${account.address}`);
  console.log(
    `Channels: ${cfg.channels} (${cbbtcChannels} cbBTC, warmup ${warmupCount}), worst-case deposit per channel ` +
      `${formatAtomic(usdcDepositAtomic, tokens.get("usdc")?.decimals ?? 6)} USDC or ` +
      `${formatTokenAtomic("cbbtc", cbbtcDepositAtomic)} cbBTC; max cbBTC budget ` +
      `${formatTokenAtomic("cbbtc", cfg.cbbtcBudgetAtomic)} cbBTC`,
  );
  warnOnScaleAssumptions(cfg);
  for (const token of serverConfig.tokens) {
    const balance = await publicClient.readContract({
      address: token.asset,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account.address],
    });
    console.log(`  ${token.symbol} balance: ${formatAtomic(balance, token.decimals)}`);
  }

  const facilitatorSigners = serverConfig.facilitatorSigners ?? [];
  const signerStart = await readSignerBalances(publicClient, facilitatorSigners);
  if (facilitatorSigners.length > 0) {
    console.log(`Facilitator signers (${facilitatorSigners.length}) ETH at start:`);
    for (const [address, balance] of signerStart) {
      console.log(`  ${address} ${balance === undefined ? "read failed" : formatEther(balance)}`);
    }
  }

  const limits: StopRuleLimits = {
    maxErrorRate: cfg.maxErrorRate,
    minAchievedFraction: cfg.minAchievedFraction,
    maxP99Ms: cfg.maxP99Ms,
  };
  const startedAt = new Date();
  const runStartPerf = performance.now();
  const progress = setInterval(() => console.log(stats.progressLine()), cfg.progressIntervalMs);
  const midRunBacklogTimeline: BacklogTimelineEntry[] = [];
  let midRunSampling = false;
  const midRunTimer =
    cfg.backlogSampleIntervalMs > 0
      ? setInterval(() => {
          if (midRunSampling || stopRequested) return;
          midRunSampling = true;
          void (async () => {
            try {
              const backlogChannels = await collectBacklogChannels(channels);
              if (backlogChannels.length === 0) return;
              const snapshot = await snapshotBacklog(publicClient, backlogChannels);
              const entry: BacklogTimelineEntry = {
                at: new Date().toISOString(),
                elapsedSecs: Math.round((performance.now() - runStartPerf) / 1000),
                snapshot,
              };
              midRunBacklogTimeline.push(entry);
              console.log(`mid-run backlog +${entry.elapsedSecs}s ${JSON.stringify(snapshot)}`);
            } catch (error) {
              midRunBacklogTimeline.push({
                at: new Date().toISOString(),
                elapsedSecs: Math.round((performance.now() - runStartPerf) / 1000),
                snapshot: { error: error instanceof Error ? error.message : String(error) },
              });
            } finally {
              midRunSampling = false;
            }
          })();
        }, cfg.backlogSampleIntervalMs)
      : undefined;

  let endBacklog: BacklogSnapshot | { error: string } = { error: "not sampled" };
  let backlogTimeline: BacklogTimelineEntry[] = [];
  let stopRule: StopRuleTrip | undefined;
  const scoredPhaseNames: string[] = [];

  try {
    if (warmupCount > 0 && !stopRequested) {
      await warmupPhase(channels, warmupCount, cfg, stats);
      stats.endPhase();
    }

    if (!stopRequested) {
      if (cfg.rates.length > 0) {
        for (let i = 0; i < cfg.rates.length && !stopRequested; i++) {
          const rps = cfg.rates[i];
          const phaseName = `step-${i + 1}-${rps}rps`;
          if (i > 0 || warmupCount > 0) {
            stats.startPhase(phaseName);
          }
          scoredPhaseNames.push(phaseName);
          const pending = await runRatePhase({
            phaseName,
            channels,
            rps,
            durationMs: cfg.stepDurationMs,
            openRemaining: false,
            cfg,
            stats,
          });
          await settlePending(pending, stats);
          stats.endPhase();
          const tripped = evaluateStopRules(phaseName, stats.phaseReportFor(phaseName), limits);
          if (tripped) {
            stopRule = tripped;
            console.log(`Stop rule tripped in ${phaseName}: ${tripped.rule} (${tripped.detail})`);
            break;
          }
          if (i + 1 < cfg.rates.length && cfg.restDurationMs > 0 && !stopRequested) {
            console.log(`Resting ${Math.round(cfg.restDurationMs / 1000)}s before next step...`);
            await sleepUntil(performance.now() + cfg.restDurationMs);
          }
        }
      } else {
        if (warmupCount > 0) {
          stats.startPhase("steady");
        }
        scoredPhaseNames.push("steady");
        const pending = await runRatePhase({
          phaseName: "steady",
          channels,
          rps: cfg.rps,
          durationMs: cfg.durationMs,
          openRemaining: true,
          cfg,
          stats,
        });
        await settlePending(pending, stats);
        stats.endPhase();
        stopRule = evaluateStopRules("steady", stats.phaseReportFor("steady"), limits);
      }
    }

    if (midRunTimer) clearInterval(midRunTimer);
    try {
      const backlogChannels = await collectBacklogChannels(channels);
      const snapshot = await snapshotBacklog(publicClient, backlogChannels);
      endBacklog = snapshot;
      if (cfg.backlogWaitMs > 0 && !isBacklogDrained(snapshot)) {
        clearInterval(progress);
        backlogTimeline = await waitForBacklog(publicClient, backlogChannels, cfg);
      }
    } catch (error) {
      endBacklog = { error: error instanceof Error ? error.message : String(error) };
    }
  } finally {
    clearInterval(progress);
    if (midRunTimer) clearInterval(midRunTimer);
    await failureRecorder.close();
  }

  const signerEnd = await readSignerBalances(publicClient, facilitatorSigners);
  const facilitatorSignerBalances = signerBalanceReport(NETWORK, signerStart, signerEnd);
  const serverStatsAfter = await fetchServerStats(cfg.baseUrl);
  const serverChargedAfter = parseServerChargedAtomic(serverStatsAfter);
  const serverChargeDelta =
    serverChargedBefore && serverChargedAfter
      ? {
          usdc: serverChargedAfter.usdc - serverChargedBefore.usdc,
          cbbtc: serverChargedAfter.cbbtc - serverChargedBefore.cbbtc,
        }
      : undefined;

  const phaseReports = stats.phaseReports();
  const overall = stats.overallReport();
  const orderedPhases = stats.phaseNames().map(name => ({ name, summary: phaseReports[name] }));
  const scoredPhases = scoredPhaseNames.map(name => ({ name, summary: phaseReports[name] }));
  const verdict = evaluateRunChecks({
    overall,
    scoredPhases,
    limits,
    backlogWaitMs: cfg.backlogWaitMs,
    endBacklog,
    backlogTimeline,
    clientChargedAtomic: stats.totalChargedAtomic,
    serverChargeDelta,
  });
  const stageTable = formatStageTable(orderedPhases);

  const report = {
    schemaVersion: 2,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    passed: verdict.passed,
    stopRule: stopRule ?? null,
    checks: verdict.checks,
    config: {
      target: serverConfig.target ?? "unknown",
      facilitatorHost: serverConfig.facilitatorHost ?? "unknown",
      backlogWaitMs: cfg.backlogWaitMs,
      backlogSampleIntervalMs: cfg.backlogSampleIntervalMs,
      baseUrl: cfg.baseUrl,
      channels: cfg.channels,
      warmupShare: cfg.warmupShare,
      warmupTimeoutMs: cfg.warmupTimeoutMs,
      rps: cfg.rps,
      durationMs: cfg.durationMs,
      rates: cfg.rates,
      stepDurationMs: cfg.stepDurationMs,
      restDurationMs: cfg.restDurationMs,
      requestTimeoutMs: cfg.requestTimeoutMs,
      openConcurrency: cfg.openConcurrency,
      maxInflight: cfg.maxInflight,
      cbbtcShare: cfg.cbbtcShare,
      cbbtcBudgetAtomic: cfg.cbbtcBudgetAtomic.toString(),
      cbbtcReservedAtomic: cbbtcBudget.reserved.toString(),
      hotShare: cfg.hotShare,
      zipfS: cfg.zipfS,
      depositMultiplier: cfg.depositMultiplier,
      refundProbability: cfg.refundProbability,
      refundFraction: cfg.refundFraction,
      refundMinAtomic: cfg.refundMinAtomic.toString(),
      maxErrorRate: cfg.maxErrorRate,
      minAchievedFraction: cfg.minAchievedFraction,
      maxP99Ms: cfg.maxP99Ms ?? null,
      maxAmountAtomicByToken: maxAmountsAtomic,
      receivers: serverConfig.receivers.length,
      payer: account.address,
    },
    phases: phaseReports,
    overall,
    stageTable,
    distribution: distributionReport(channels.map(channel => channel.successes)),
    midRunBacklogTimeline,
    endBacklog,
    backlogTimeline,
    facilitatorSignerBalances,
    errors: stats.failureReport(),
    failureLog: failureRecorder.path,
    droppedFailureLogs: failureRecorder.dropped,
    server: serverStatsAfter,
  };
  printReport(report, stageTable, verdict.checks, stopRule);

  mkdirSync(cfg.reportDir, { recursive: true });
  const path = join(cfg.reportDir, `batch-settlement-stress-${Date.now()}.json`);
  writeFileSync(path, JSON.stringify(report, null, 2));
  console.log(`JSON report written to ${path}`);
  if (!verdict.passed) {
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
