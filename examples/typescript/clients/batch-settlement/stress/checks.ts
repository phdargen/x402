import { isBacklogDrained, type BacklogSnapshot, type BacklogTimelineEntry } from "./chain";
import type { PhaseReportSummary } from "./stats";

export type CheckState = "ok" | "fail" | "not_checked";

export type CheckResult = {
  name: string;
  state: CheckState;
  detail: string;
};

export type StopRuleLimits = {
  maxErrorRate: number;
  minAchievedFraction: number;
  maxP99Ms: number | undefined;
};

export type StopRuleTrip = {
  rule: string;
  phase: string;
  detail: string;
};

export type ServerChargeDelta = {
  usdc: bigint;
  cbbtc: bigint;
};

const MIN_RESPONSES_FOR_ERROR_RATE = 10;

/**
 * Evaluates stop rules against one completed phase or ladder step.
 *
 * @param phaseName - Name of the completed phase or step.
 * @param summary - Phase summary metrics.
 * @param limits - Configured stop-rule thresholds.
 * @returns The first tripped rule, or undefined if all rules held.
 */
export function evaluateStopRules(
  phaseName: string,
  summary: PhaseReportSummary,
  limits: StopRuleLimits,
): StopRuleTrip | undefined {
  const responses = summary.achieved + summary.failed;
  if (responses >= MIN_RESPONSES_FOR_ERROR_RATE) {
    const errorRate = summary.failed / responses;
    if (errorRate > limits.maxErrorRate) {
      return {
        rule: `error_rate_above(${limits.maxErrorRate})`,
        phase: phaseName,
        detail: `${(errorRate * 100).toFixed(2)}% failed (${summary.failed}/${responses})`,
      };
    }
  }
  if (summary.offered > 0 && summary.achievedFraction < limits.minAchievedFraction) {
    return {
      rule: `achieved_below_offered(${limits.minAchievedFraction})`,
      phase: phaseName,
      detail: `achieved ${(summary.achievedFraction * 100).toFixed(1)}% (${summary.achieved}/${summary.offered})`,
    };
  }
  if (
    limits.maxP99Ms !== undefined &&
    summary.latency.voucher.count > 0 &&
    summary.latency.voucher.p99Ms > limits.maxP99Ms
  ) {
    return {
      rule: `p99_above(${limits.maxP99Ms}ms)`,
      phase: phaseName,
      detail: `voucher p99 ${summary.latency.voucher.p99Ms}ms > ${limits.maxP99Ms}ms`,
    };
  }
  return undefined;
}

/**
 * Evaluates end-of-run pass/fail checks.
 *
 * @param options - Run summaries, limits, backlog, and server charge delta.
 * @param options.overall - Overall merged report summary.
 * @param options.scoredPhases - Steady or ladder step summaries to score for achieved fraction.
 * @param options.limits - Configured thresholds.
 * @param options.backlogWaitMs - Configured post-run backlog wait duration.
 * @param options.endBacklog - End-of-run backlog snapshot or error.
 * @param options.backlogTimeline - Post-run backlog polling timeline.
 * @param options.clientChargedAtomic - Client-recorded charged atomic totals.
 * @param options.serverChargeDelta - Server-recorded charged atomic delta during this run.
 * @returns List of check results and overall passed boolean.
 */
export function evaluateRunChecks(options: {
  overall: PhaseReportSummary;
  scoredPhases: Array<{ name: string; summary: PhaseReportSummary }>;
  limits: StopRuleLimits;
  backlogWaitMs: number;
  endBacklog: BacklogSnapshot | { error: string };
  backlogTimeline: BacklogTimelineEntry[];
  clientChargedAtomic: ServerChargeDelta;
  serverChargeDelta: ServerChargeDelta | undefined;
}): { passed: boolean; checks: CheckResult[] } {
  const checks: CheckResult[] = [];
  const { overall, scoredPhases, limits } = options;

  const responses = overall.achieved + overall.failed;
  const errorRate = responses > 0 ? overall.failed / responses : 0;
  checks.push({
    name: "error_rate",
    state: responses === 0 ? "fail" : errorRate <= limits.maxErrorRate ? "ok" : "fail",
    detail:
      responses === 0
        ? "no completed responses"
        : `${(errorRate * 100).toFixed(2)}% failed (${overall.failed}/${responses}, limit ${(limits.maxErrorRate * 100).toFixed(1)}%)`,
  });

  if (scoredPhases.length === 0) {
    checks.push({
      name: "achieved_fraction",
      state: "not_checked",
      detail: "no steady or ladder phases ran",
    });
  } else {
    const worst = scoredPhases.reduce((min, cur) =>
      cur.summary.achievedFraction < min.summary.achievedFraction ? cur : min,
    );
    const ok =
      worst.summary.offered > 0 && worst.summary.achievedFraction >= limits.minAchievedFraction;
    checks.push({
      name: "achieved_fraction",
      state: ok ? "ok" : "fail",
      detail: `min ${(worst.summary.achievedFraction * 100).toFixed(1)}% in ${worst.name} (limit ${(limits.minAchievedFraction * 100).toFixed(1)}%)`,
    });
  }

  checks.push({
    name: "no_aborted",
    state: overall.aborted === 0 ? "ok" : "fail",
    detail: `${overall.aborted} aborted requests`,
  });

  if (limits.maxP99Ms !== undefined) {
    const voucher = overall.latency.voucher;
    checks.push({
      name: "p99_latency",
      state: voucher.count === 0 ? "not_checked" : voucher.p99Ms <= limits.maxP99Ms ? "ok" : "fail",
      detail:
        voucher.count === 0
          ? "no voucher samples"
          : `voucher p99 ${voucher.p99Ms}ms (limit ${limits.maxP99Ms}ms)`,
    });
  } else {
    checks.push({
      name: "p99_latency",
      state: "not_checked",
      detail: "STRESS_MAX_P99_MS not set",
    });
  }

  if (options.serverChargeDelta) {
    const usdcMatch = options.clientChargedAtomic.usdc === options.serverChargeDelta.usdc;
    const cbbtcMatch = options.clientChargedAtomic.cbbtc === options.serverChargeDelta.cbbtc;
    checks.push({
      name: "server_charge_match",
      state: usdcMatch && cbbtcMatch ? "ok" : "fail",
      detail:
        `client usdc=${options.clientChargedAtomic.usdc} cbbtc=${options.clientChargedAtomic.cbbtc}, ` +
        `server delta usdc=${options.serverChargeDelta.usdc} cbbtc=${options.serverChargeDelta.cbbtc}`,
    });
  } else {
    checks.push({
      name: "server_charge_match",
      state: "not_checked",
      detail: "server /stress/stats unavailable",
    });
  }

  if (options.backlogWaitMs > 0) {
    const lastEntry = options.backlogTimeline[options.backlogTimeline.length - 1]?.snapshot;
    const latest = lastEntry ?? options.endBacklog;
    if ("error" in latest) {
      checks.push({
        name: "backlog_drained",
        state: "fail",
        detail: `backlog read failed: ${latest.error}`,
      });
    } else {
      const drained = isBacklogDrained(latest);
      checks.push({
        name: "backlog_drained",
        state: drained ? "ok" : "fail",
        detail: `unclaimedChannels=${latest.unclaimedChannels}, unsettledPairs=${latest.unsettledPairs}`,
      });
    }
  } else {
    checks.push({
      name: "backlog_drained",
      state: "not_checked",
      detail: "STRESS_BACKLOG_WAIT=0",
    });
  }

  const passed = checks.every(check => check.state !== "fail");
  return { passed, checks };
}

/**
 * Formats a compact Markdown comparison table across phases or ladder steps.
 *
 * @param phases - Ordered list of named phase summaries.
 * @returns Markdown table string.
 */
export function formatStageTable(
  phases: Array<{ name: string; summary: PhaseReportSummary }>,
): string {
  const header = [
    "| Phase | Dur | Offered | Achieved (rate) | Ratio | Failed | Aborted | Sat % | Voucher p50/p99/max | Deposit p50/p99 | CPU s |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  const rows = phases.map(({ name, summary }) => {
    const v = summary.latency.voucher;
    const d = summary.latency.deposit;
    const vLat = v.count > 0 ? `${v.p50Ms}/${v.p99Ms}/${v.maxMs}ms` : "-";
    const dLat = d.count > 0 ? `${d.p50Ms}/${d.p99Ms}ms` : "-";
    return (
      `| \`${name}\` | ${summary.durationSecs}s | ${summary.offered} (${summary.offeredPerSec}/s) | ` +
      `${summary.achieved} (${summary.achievedPerSec}/s) | ${(summary.achievedFraction * 100).toFixed(1)}% | ` +
      `${summary.failed} | ${summary.aborted} | ${summary.saturatedPct.toFixed(1)}% | ` +
      `${vLat} | ${dLat} | ${summary.cpuSecs.toFixed(2)} |`
    );
  });
  return [...header, ...rows].join("\n");
}
