import { LatencyHistogram } from "./histogram";

export type PhaseName = string;
export type RequestKind = "deposit" | "topup" | "voucher";
export type FailureKind = RequestKind | "refund";
export type TokenKey = "usdc" | "cbbtc";

const KINDS: RequestKind[] = ["deposit", "topup", "voucher"];
const TOKENS: TokenKey[] = ["usdc", "cbbtc"];
const TOKEN_DECIMALS: Record<TokenKey, number> = { usdc: 6, cbbtc: 8 };

export type LatencySummary = {
  count: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
};

export type PhaseReportSummary = {
  durationSecs: number;
  offered: number;
  offeredPerSec: number;
  achieved: number;
  achievedPerSec: number;
  achievedFraction: number;
  depositsPerSec: number;
  topupsPerSec: number;
  vouchersPerSec: number;
  failuresPerSec: number;
  refundsPerSec: number;
  refundFailuresPerSec: number;
  requests: Record<RequestKind, number>;
  failed: number;
  aborted: number;
  skippedBusy: number;
  skippedInflight: number;
  skippedBudget: number;
  saturatedPct: number;
  meanOccupancyMs: number;
  cpuSecs: number;
  corrective402: number;
  refunds: number;
  refundFailures: number;
  refundSkipped: number;
  latency: Record<RequestKind, LatencySummary>;
  refundLatency: LatencySummary;
  charged: Record<TokenKey, string>;
  chargedAtomic: Record<TokenKey, string>;
  chargedPerSec: Record<TokenKey, string>;
  errors: Record<string, number>;
  refundErrors: Record<string, number>;
};

type PhaseStats = {
  startedAt: number;
  endedAt: number | undefined;
  startCpu: NodeJS.CpuUsage;
  cpuMicros: number | undefined;
  offered: number;
  aborted: number;
  skippedBusy: number;
  skippedInflight: number;
  skippedBudget: number;
  ticksTotal: number;
  ticksSaturated: number;
  occupancyMsSum: number;
  released: number;
  ok: Record<RequestKind, number>;
  failed: number;
  corrective402: number;
  errors: Map<string, number>;
  refunds: number;
  refundFailures: number;
  refundSkipped: number;
  refundErrors: Map<string, number>;
  charged: Record<TokenKey, bigint>;
  latency: Record<RequestKind, LatencyHistogram>;
  refundLatency: LatencyHistogram;
};

export type FailureEvent = {
  ts: number;
  token: TokenKey;
  kind: FailureKind;
  channelIndex: number;
  reason: string;
};

export type ProgressSnapshot = {
  offered: number;
  ok: number;
  deposits: number;
  topups: number;
  vouchers: number;
  refunds: number;
  refundFailures: number;
  failed: number;
};

type ChannelFailureSummary = {
  channelIndex: number;
  token: TokenKey;
  count: number;
  reasons: Record<string, number>;
};

/**
 * Computes a percentile with the nearest-rank method.
 *
 * @param sorted - Ascending sorted samples.
 * @param p - Percentile in [0, 100].
 * @returns The percentile value, or 0 for no samples.
 */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

/**
 * Creates empty stats for one phase.
 *
 * @param now - Phase start time in milliseconds.
 * @returns Zeroed phase stats.
 */
function emptyPhase(now: number): PhaseStats {
  return {
    startedAt: now,
    endedAt: undefined,
    startCpu: process.cpuUsage(),
    cpuMicros: undefined,
    offered: 0,
    aborted: 0,
    skippedBusy: 0,
    skippedInflight: 0,
    skippedBudget: 0,
    ticksTotal: 0,
    ticksSaturated: 0,
    occupancyMsSum: 0,
    released: 0,
    ok: { deposit: 0, topup: 0, voucher: 0 },
    failed: 0,
    corrective402: 0,
    errors: new Map(),
    refunds: 0,
    refundFailures: 0,
    refundSkipped: 0,
    refundErrors: new Map(),
    charged: { usdc: 0n, cbbtc: 0n },
    latency: {
      deposit: new LatencyHistogram(),
      topup: new LatencyHistogram(),
      voucher: new LatencyHistogram(),
    },
    refundLatency: new LatencyHistogram(),
  };
}

/**
 * Formats an atomic amount as a decimal string.
 *
 * @param atomic - Atomic amount.
 * @param decimals - Number of fractional digits.
 * @returns Decimal string with the requested fractional digits.
 */
export function formatAtomic(atomic: bigint, decimals = 6): string {
  const scale = 10n ** BigInt(decimals);
  const whole = atomic / scale;
  const fraction = (atomic % scale).toString().padStart(decimals, "0");
  return `${whole}.${fraction}`;
}

/**
 * Formats an atomic amount using the decimals of a stress token.
 *
 * @param token - Stress token key.
 * @param atomic - Atomic amount.
 * @returns Decimal string.
 */
export function formatTokenAtomic(token: TokenKey, atomic: bigint): string {
  return formatAtomic(atomic, TOKEN_DECIMALS[token]);
}

/**
 * Divides an atomic BigInt by a duration in seconds without precision loss.
 *
 * @param atomic - Total atomic amount.
 * @param seconds - Duration in seconds.
 * @returns Atomic units per second rounded to the nearest integer.
 */
function atomicPerSecond(atomic: bigint, seconds: number): bigint {
  const millis = BigInt(Math.max(1, Math.round(seconds * 1000)));
  return (atomic * 1000n + millis / 2n) / millis;
}

/**
 * Collects request outcomes, rates, latencies and saturation metrics across phases.
 */
export class StressStats {
  private current: PhaseName;
  private readonly phases = new Map<PhaseName, PhaseStats>();
  private readonly errorsByToken: Record<TokenKey, number> = { usdc: 0, cbbtc: 0 };
  private readonly errorsByKind: Record<FailureKind, number> = {
    deposit: 0,
    topup: 0,
    voucher: 0,
    refund: 0,
  };
  private readonly errorsByChannel = new Map<number, ChannelFailureSummary>();
  private readonly errorTimeline = new Map<
    number,
    { errors: number; byToken: Record<TokenKey, number>; byKind: Record<FailureKind, number> }
  >();
  private inflight = 0;
  private lastProgress: ProgressSnapshot = {
    offered: 0,
    ok: 0,
    deposits: 0,
    topups: 0,
    vouchers: 0,
    refunds: 0,
    refundFailures: 0,
    failed: 0,
  };
  private lastProgressAt = Date.now();

  /**
   * Initializes stats with an initial phase name.
   *
   * @param initialPhase - First phase name (defaults to `steady`).
   */
  constructor(initialPhase: PhaseName = "steady") {
    this.current = initialPhase;
    this.phases.set(initialPhase, emptyPhase(Date.now()));
  }

  /**
   * Returns the number of requests currently in flight.
   *
   * @returns In-flight count.
   */
  get inflightCount(): number {
    return this.inflight;
  }

  /**
   * Returns the total atomic amounts charged across all phases.
   *
   * @returns Total charged atomic amounts by token.
   */
  get totalChargedAtomic(): Record<TokenKey, bigint> {
    const totals: Record<TokenKey, bigint> = { usdc: 0n, cbbtc: 0n };
    for (const phase of this.phases.values()) {
      totals.usdc += phase.charged.usdc;
      totals.cbbtc += phase.charged.cbbtc;
    }
    return totals;
  }

  /**
   * Switches to a new active phase, stamping the end of the previous one.
   *
   * @param phase - Phase name that begins now.
   */
  startPhase(phase: PhaseName): void {
    this.endPhase();
    this.current = phase;
    this.phases.set(phase, emptyPhase(Date.now()));
    this.lastProgress = this.totals();
    this.lastProgressAt = Date.now();
  }

  /**
   * Stamps the end time and CPU usage of the active phase.
   */
  endPhase(): void {
    const active = this.activePhase();
    if (active.endedAt === undefined) {
      active.endedAt = Date.now();
    }
    if (active.cpuMicros === undefined) {
      const delta = process.cpuUsage(active.startCpu);
      active.cpuMicros = delta.user + delta.system;
    }
  }

  /**
   * Tracks the number of requests currently in flight.
   *
   * @param delta - +1 when a request starts, -1 when it ends.
   */
  adjustInflight(delta: number): void {
    this.inflight += delta;
  }

  /**
   * Records an arrival the load generator tried to send.
   */
  recordOffered(): void {
    this.activePhase().offered += 1;
  }

  /**
   * Records whether the scheduler was at the in-flight ceiling on an arrival tick.
   *
   * @param saturated - True when `inflight >= maxInflight`.
   */
  recordTick(saturated: boolean): void {
    const phase = this.activePhase();
    phase.ticksTotal += 1;
    if (saturated) {
      phase.ticksSaturated += 1;
    }
  }

  /**
   * Records how long a channel was occupied by one dispatched request (including any refund).
   *
   * @param ms - Elapsed milliseconds from dispatch until the channel became free.
   */
  recordOccupancy(ms: number): void {
    const phase = this.activePhase();
    phase.occupancyMsSum += ms;
    phase.released += 1;
  }

  /**
   * Records requests still in flight when the drain grace period expired.
   *
   * @param count - Number of aborted requests.
   */
  recordAborted(count: number): void {
    this.activePhase().aborted += count;
  }

  /**
   * Records an arrival dropped because its channel was busy.
   */
  recordSkippedBusy(): void {
    this.activePhase().skippedBusy += 1;
  }

  /**
   * Records an arrival dropped because the in-flight cap was reached.
   */
  recordSkippedInflight(): void {
    this.activePhase().skippedInflight += 1;
  }

  /**
   * Records an arrival skipped because its token budget was exhausted.
   */
  recordSkippedBudget(): void {
    this.activePhase().skippedBudget += 1;
  }

  /**
   * Records a corrective 402, where the server answered a paid request with fresh channel state.
   */
  recordCorrective402(): void {
    this.activePhase().corrective402 += 1;
  }

  /**
   * Records a paid request that completed successfully.
   *
   * @param kind - Deposit, top-up or voucher.
   * @param latencyMs - Latency of the paid HTTP leg (server verify + settle).
   * @param token - Token charged.
   * @param charged - Amount charged by the server for this request.
   */
  recordSuccess(kind: RequestKind, latencyMs: number, token: TokenKey, charged: bigint): void {
    const phase = this.activePhase();
    phase.ok[kind] += 1;
    phase.latency[kind].recordMs(latencyMs);
    phase.charged[token] += charged;
  }

  /**
   * Records a failed paid request.
   *
   * @param event - Failure details, including token, kind and channel.
   */
  recordFailure(event: FailureEvent): void {
    const phase = this.activePhase();
    if (event.kind === "refund") {
      phase.refundFailures += 1;
      phase.refundErrors.set(event.reason, (phase.refundErrors.get(event.reason) ?? 0) + 1);
    } else {
      phase.failed += 1;
      phase.errors.set(event.reason, (phase.errors.get(event.reason) ?? 0) + 1);
    }
    this.errorsByToken[event.token] += 1;
    this.errorsByKind[event.kind] += 1;
    const channel = this.errorsByChannel.get(event.channelIndex) ?? {
      channelIndex: event.channelIndex,
      token: event.token,
      count: 0,
      reasons: {},
    };
    channel.count += 1;
    channel.reasons[event.reason] = (channel.reasons[event.reason] ?? 0) + 1;
    this.errorsByChannel.set(event.channelIndex, channel);

    const minute = Math.floor(event.ts / 60_000) * 60_000;
    const timeline = this.errorTimeline.get(minute) ?? {
      errors: 0,
      byToken: { usdc: 0, cbbtc: 0 },
      byKind: { deposit: 0, topup: 0, voucher: 0, refund: 0 },
    };
    timeline.errors += 1;
    timeline.byToken[event.token] += 1;
    timeline.byKind[event.kind] += 1;
    this.errorTimeline.set(minute, timeline);
  }

  /**
   * Records a successful cooperative refund.
   *
   * @param latencyMs - Paid refund HTTP-leg latency.
   */
  recordRefundSuccess(latencyMs: number): void {
    const phase = this.activePhase();
    phase.refunds += 1;
    phase.refundLatency.recordMs(latencyMs);
  }

  /**
   * Records a failed cooperative refund.
   *
   * @param reason - Normalized, bounded failure reason.
   */
  recordRefundFailure(reason: string): void {
    const phase = this.activePhase();
    phase.refundFailures += 1;
    phase.refundErrors.set(reason, (phase.refundErrors.get(reason) ?? 0) + 1);
  }

  /**
   * Records a refund skipped because the channel had no usable refundable balance.
   */
  recordRefundSkipped(): void {
    this.activePhase().refundSkipped += 1;
  }

  /**
   * Builds the periodic progress line with rolling rates since the previous line.
   *
   * @returns A one-line progress summary.
   */
  progressLine(): string {
    const now = Date.now();
    const seconds = Math.max((now - this.lastProgressAt) / 1000, 0.001);
    const totals = this.totals();
    const last = this.lastProgress;
    const rate = (current: number, previous: number): string =>
      ((current - previous) / seconds).toFixed(2);
    this.lastProgress = totals;
    this.lastProgressAt = now;
    const phase = this.activePhase();
    const satPct =
      phase.ticksTotal > 0 ? ((phase.ticksSaturated / phase.ticksTotal) * 100).toFixed(1) : "0.0";
    return (
      `[${this.current}] offered=${rate(totals.offered, last.offered)}/s ` +
      `achieved=${rate(totals.ok, last.ok)}/s deposits=${rate(totals.deposits, last.deposits)}/s ` +
      `topups=${rate(totals.topups, last.topups)}/s vouchers=${rate(totals.vouchers, last.vouchers)}/s ` +
      `refunds=${rate(totals.refunds, last.refunds)}/s ` +
      `refundFailures=${rate(totals.refundFailures, last.refundFailures)}/s ` +
      `failures=${rate(totals.failed, last.failed)}/s inflight=${this.inflight} sat=${satPct}% ` +
      `(total ok=${totals.ok} failed=${totals.failed} skippedBusy=${phase.skippedBusy} ` +
      `skippedInflight=${phase.skippedInflight} skippedBudget=${phase.skippedBudget})`
    );
  }

  /**
   * Builds the summary for a single named phase.
   *
   * @param name - Phase name.
   * @returns Phase report summary.
   */
  phaseReportFor(name: PhaseName): PhaseReportSummary {
    const phase = this.phases.get(name);
    if (!phase) {
      throw new Error(`unknown stress phase: ${name}`);
    }
    return this.phaseReport(phase);
  }

  /**
   * Builds the per-phase report with rates, latencies and errors.
   *
   * @returns A JSON-serializable phase report keyed by phase name.
   */
  phaseReports(): Record<PhaseName, PhaseReportSummary> {
    const report: Record<PhaseName, PhaseReportSummary> = {};
    for (const [name, phase] of this.phases) {
      report[name] = this.phaseReport(phase);
    }
    return report;
  }

  /**
   * Returns the ordered phase names recorded so far.
   *
   * @returns Phase names in execution order.
   */
  phaseNames(): PhaseName[] {
    return [...this.phases.keys()];
  }

  /**
   * Builds a report that merges all recorded phases.
   *
   * @returns A JSON-serializable overall report.
   */
  overallReport(): PhaseReportSummary {
    const all = [...this.phases.values()];
    const merged = emptyPhase(Math.min(...all.map(p => p.startedAt)));
    merged.endedAt = Math.max(...all.map(p => p.endedAt ?? Date.now()));
    let cpuMicros = 0;
    for (const phase of all) {
      merged.offered += phase.offered;
      merged.aborted += phase.aborted;
      merged.skippedBusy += phase.skippedBusy;
      merged.skippedInflight += phase.skippedInflight;
      merged.skippedBudget += phase.skippedBudget;
      merged.ticksTotal += phase.ticksTotal;
      merged.ticksSaturated += phase.ticksSaturated;
      merged.occupancyMsSum += phase.occupancyMsSum;
      merged.released += phase.released;
      merged.failed += phase.failed;
      merged.corrective402 += phase.corrective402;
      merged.refunds += phase.refunds;
      merged.refundFailures += phase.refundFailures;
      merged.refundSkipped += phase.refundSkipped;
      cpuMicros += phase.cpuMicros ?? 0;
      for (const kind of KINDS) {
        merged.ok[kind] += phase.ok[kind];
        merged.latency[kind].merge(phase.latency[kind]);
      }
      for (const token of TOKENS) {
        merged.charged[token] += phase.charged[token];
      }
      for (const [reason, count] of phase.errors) {
        merged.errors.set(reason, (merged.errors.get(reason) ?? 0) + count);
      }
      merged.refundLatency.merge(phase.refundLatency);
      for (const [reason, count] of phase.refundErrors) {
        merged.refundErrors.set(reason, (merged.refundErrors.get(reason) ?? 0) + count);
      }
    }
    merged.cpuMicros = cpuMicros;
    return this.phaseReport(merged);
  }

  /**
   * Returns bounded failure aggregates suitable for the JSON report.
   *
   * @returns Failure totals grouped by token, kind, channel and minute.
   */
  failureReport(): Record<string, unknown> {
    const topChannels = [...this.errorsByChannel.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);
    const timeline = [...this.errorTimeline.entries()]
      .sort(([a], [b]) => a - b)
      .map(([minute, value]) => ({
        minute: new Date(minute).toISOString(),
        ...value,
      }));
    return {
      byToken: { ...this.errorsByToken },
      byKind: { ...this.errorsByKind },
      topChannels,
      timeline,
    };
  }

  /**
   * Returns the active phase stats record.
   *
   * @returns Active phase stats.
   */
  private activePhase(): PhaseStats {
    return this.phases.get(this.current)!;
  }

  /**
   * Returns the cumulative counters for the active phase.
   *
   * @returns Current totals.
   */
  private totals(): ProgressSnapshot {
    const phase = this.activePhase();
    return {
      offered: phase.offered,
      ok: phase.ok.deposit + phase.ok.topup + phase.ok.voucher,
      deposits: phase.ok.deposit,
      topups: phase.ok.topup,
      vouchers: phase.ok.voucher,
      refunds: phase.refunds,
      refundFailures: phase.refundFailures,
      failed: phase.failed,
    };
  }

  /**
   * Builds the report for one phase.
   *
   * @param phase - Phase stats.
   * @returns A JSON-serializable report.
   */
  private phaseReport(phase: PhaseStats): PhaseReportSummary {
    const seconds = Math.max(((phase.endedAt ?? Date.now()) - phase.startedAt) / 1000, 0.001);
    const okTotal = phase.ok.deposit + phase.ok.topup + phase.ok.voucher;
    const latency = {
      deposit: phase.latency.deposit.toSummary(),
      topup: phase.latency.topup.toSummary(),
      voucher: phase.latency.voucher.toSummary(),
    };
    const refundLatency = phase.refundLatency.toSummary();
    const chargedPerSecond: Record<TokenKey, string> = { usdc: "0", cbbtc: "0" };
    const charged: Record<TokenKey, string> = { usdc: "0", cbbtc: "0" };
    const chargedAtomic: Record<TokenKey, string> = { usdc: "0", cbbtc: "0" };
    for (const token of TOKENS) {
      charged[token] = formatTokenAtomic(token, phase.charged[token]);
      chargedAtomic[token] = phase.charged[token].toString();
      chargedPerSecond[token] = formatTokenAtomic(
        token,
        atomicPerSecond(phase.charged[token], seconds),
      );
    }
    const cpuMicros =
      phase.cpuMicros ??
      (() => {
        const delta = process.cpuUsage(phase.startCpu);
        return delta.user + delta.system;
      })();
    return {
      durationSecs: Number(seconds.toFixed(1)),
      offered: phase.offered,
      offeredPerSec: Number((phase.offered / seconds).toFixed(3)),
      achieved: okTotal,
      achievedPerSec: Number((okTotal / seconds).toFixed(3)),
      achievedFraction: phase.offered === 0 ? 1 : Number((okTotal / phase.offered).toFixed(4)),
      depositsPerSec: Number((phase.ok.deposit / seconds).toFixed(3)),
      topupsPerSec: Number((phase.ok.topup / seconds).toFixed(3)),
      vouchersPerSec: Number((phase.ok.voucher / seconds).toFixed(3)),
      failuresPerSec: Number((phase.failed / seconds).toFixed(3)),
      refundsPerSec: Number((phase.refunds / seconds).toFixed(3)),
      refundFailuresPerSec: Number((phase.refundFailures / seconds).toFixed(3)),
      requests: { ...phase.ok },
      failed: phase.failed,
      aborted: phase.aborted,
      skippedBusy: phase.skippedBusy,
      skippedInflight: phase.skippedInflight,
      skippedBudget: phase.skippedBudget,
      saturatedPct:
        phase.ticksTotal === 0
          ? 0
          : Number(((phase.ticksSaturated / phase.ticksTotal) * 100).toFixed(2)),
      meanOccupancyMs: phase.released === 0 ? 0 : Math.round(phase.occupancyMsSum / phase.released),
      cpuSecs: Number((cpuMicros / 1_000_000).toFixed(3)),
      corrective402: phase.corrective402,
      refunds: phase.refunds,
      refundFailures: phase.refundFailures,
      refundSkipped: phase.refundSkipped,
      latency,
      refundLatency,
      charged,
      chargedAtomic,
      chargedPerSec: chargedPerSecond,
      errors: Object.fromEntries([...phase.errors.entries()].sort((a, b) => b[1] - a[1])) as Record<
        string,
        number
      >,
      refundErrors: Object.fromEntries(
        [...phase.refundErrors.entries()].sort((a, b) => b[1] - a[1]),
      ) as Record<string, number>,
    };
  }
}

/**
 * Summarizes how requests spread across channels.
 *
 * @param counts - Successful request count per channel.
 * @returns Distribution statistics.
 */
export function distributionReport(counts: number[]): Record<string, unknown> {
  const sorted = [...counts].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  const topShare = (fraction: number): number => {
    const take = Math.max(1, Math.ceil(sorted.length * fraction));
    const top = sorted.slice(sorted.length - take).reduce((sum, value) => sum + value, 0);
    return total === 0 ? 0 : Number((top / total).toFixed(3));
  };
  return {
    channels: sorted.length,
    totalRequests: total,
    averagePaymentsPerChannel: sorted.length === 0 ? 0 : Number((total / sorted.length).toFixed(3)),
    min: sorted[0] ?? 0,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    max: sorted[sorted.length - 1] ?? 0,
    zeroRequestChannels: sorted.filter(value => value === 0).length,
    top1PercentShare: topShare(0.01),
    top10PercentShare: topShare(0.1),
  };
}
