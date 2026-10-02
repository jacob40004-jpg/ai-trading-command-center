import { tradeMetrics } from "./trade-metrics.js";
import { isoMs, round } from "./util.js";

export function walkForwardWindows(records, {
  trainSize = 60,
  testSize = 20,
  gapSize = 1,
  timestampKey = "closed_at"
} = {}) {
  if (!Array.isArray(records)) throw new TypeError("records must be an array");
  for (const [name, value] of Object.entries({ trainSize, testSize, gapSize })) {
    if (!Number.isInteger(value) || value < (name === "gapSize" ? 0 : 1)) throw new RangeError(`${name} must be a valid integer`);
  }
  const ordered = records.map((r, i) => ({ r, i, t: isoMs(r[timestampKey], timestampKey) }))
    .sort((a, b) => a.t - b.t || a.i - b.i);
  const windows = [];
  for (let trainStart = 0; ; trainStart += testSize) {
    const trainEnd = trainStart + trainSize;
    const testStart = trainEnd + gapSize;
    const testEnd = testStart + testSize;
    if (testEnd > ordered.length) break;
    const train = ordered.slice(trainStart, trainEnd).map((x) => x.r);
    const test = ordered.slice(testStart, testEnd).map((x) => x.r);
    windows.push({
      train_start: new Date(ordered[trainStart].t).toISOString(),
      train_end: new Date(ordered[trainEnd - 1].t).toISOString(),
      test_start: new Date(ordered[testStart].t).toISOString(),
      test_end: new Date(ordered[testEnd - 1].t).toISOString(),
      train,
      test
    });
  }
  return windows;
}

export function outOfSampleTradeReport(trades, opts = {}) {
  const windows = walkForwardWindows(trades, opts);
  const windowReports = windows.map((w, index) => ({
    index,
    train_start: w.train_start,
    train_end: w.train_end,
    test_start: w.test_start,
    test_end: w.test_end,
    test_metrics: tradeMetrics(w.test)
  }));
  const allTestTrades = windows.flatMap((w) => w.test);
  const aggregate = tradeMetrics(allTestTrades);
  const positiveWindows = windowReports.filter((w) => (w.test_metrics.expectancy ?? -Infinity) > 0).length;
  return {
    methodology: "purged_walk_forward",
    windows: windowReports,
    aggregate_test_metrics: aggregate,
    positive_window_fraction: windows.length ? round(positiveWindows / windows.length, 6) : null,
    leakage_guard: {
      chronological_only: true,
      gap_size: opts.gapSize ?? 1,
      test_data_used_for_training: false
    },
    live_execution_authorized: false
  };
}

export function researchPromotionReport(oosReport, {
  minWindows = 3,
  minPositiveWindowFraction = 0.67,
  minProfitFactor = 1.1,
  requirePositiveExpectancy = true
} = {}) {
  const checks = {
    enough_windows: (oosReport?.windows?.length ?? 0) >= minWindows,
    stable_across_windows: (oosReport?.positive_window_fraction ?? -Infinity) >= minPositiveWindowFraction,
    positive_expectancy: !requirePositiveExpectancy || (oosReport?.aggregate_test_metrics?.expectancy ?? -Infinity) > 0,
    profit_factor: (oosReport?.aggregate_test_metrics?.profit_factor ?? -Infinity) >= minProfitFactor
  };
  return {
    ready_for_shadow_promotion_review: Object.values(checks).every(Boolean),
    checks,
    live_execution_authorized: false,
    note: "Passing means eligible for human review of the next research stage, not evidence of future profitability."
  };
}
