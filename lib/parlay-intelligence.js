'use strict';

function buildHistoricalLeg(candidate, analysis) {
  const direction = candidate.direction === 'under' ? 'under' : candidate.direction === 'over' ? 'over' : null;
  const windowName = ['last5', 'last10', 'last20', 'season'].includes(candidate.window) ? candidate.window : 'last10';
  if (!direction) throw new TypeError('Each candidate direction must be over or under.');
  const stats = analysis && analysis.windows && analysis.windows[windowName];
  if (!stats || !Number.isInteger(stats.games) || stats.games < 1) throw new TypeError('Not enough game-log data for ' + (candidate.label || 'a candidate') + '.');
  const rate = direction === 'over' ? stats.overRate : stats.underRate;
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new TypeError('Historical hit rate is unavailable for ' + (candidate.label || 'a candidate') + '.');
  if (!Number.isFinite(Number(candidate.line)) || Number(candidate.line) < 0) throw new TypeError('A valid non-negative prop line is required.');
  return { label: String(candidate.label || 'Player prop').slice(0,120), direction, window: windowName, line: Number(candidate.line), hitRate: rate, sample: stats.games, average: stats.average, pushes: Number.isInteger(stats.push) ? stats.push : 0, historicalHitRatePct: rate };
}

function wilsonInterval(hitRatePct, sample, z = 1.96) {
  const n = Number(sample), p = Number(hitRatePct) / 100;
  if (!Number.isFinite(p) || p < 0 || p > 1 || !Number.isInteger(n) || n < 1) return null;
  const z2 = z * z, denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const margin = z * Math.sqrt((p * (1 - p) / n) + (z2 / (4 * n * n))) / denominator;
  return { lowerPct: Number((Math.max(0, center - margin) * 100).toFixed(2)), upperPct: Number((Math.min(1, center + margin) * 100).toFixed(2)) };
}

function evaluateParlayLegs(legs) {
  if (!Array.isArray(legs) || legs.length < 2 || legs.length > 20) {
    throw new TypeError('Provide between 2 and 20 parlay legs.');
  }
  const normalized = legs.map((leg, index) => {
    if (!leg || typeof leg !== 'object') throw new TypeError('Each leg must be an object.');
    const label = String(leg.label || '').trim().slice(0, 120);
    const hitRate = Number(leg.hitRate);
    const sample = Number(leg.sample);
    if (!label) throw new TypeError('Each leg needs a label.');
    if (!Number.isFinite(hitRate) || hitRate < 0 || hitRate > 100) throw new TypeError('Each leg hitRate must be between 0 and 100.');
    if (!Number.isInteger(sample) || sample < 1) throw new TypeError('Each leg sample must be a positive integer.');
    const interval = wilsonInterval(hitRate, sample);
    return { index: index + 1, label, observedHitRate: hitRate, confidenceInterval95: interval, sample, playerId: leg.playerId == null ? null : String(leg.playerId), stat: leg.stat == null ? null : String(leg.stat), season: Number.isInteger(leg.season) ? leg.season : null, direction: leg.direction || null, window: leg.window || null, line: Number.isFinite(leg.line) ? leg.line : null, average: Number.isFinite(leg.average) ? leg.average : null, pushes: Number.isInteger(leg.pushes) ? leg.pushes : 0 };
  });
  const independenceEstimate = normalized.reduce((probability, leg) => probability * leg.observedHitRate / 100, 1) * 100;
  const independentLower = normalized.reduce((probability, leg) => probability * leg.confidenceInterval95.lowerPct / 100, 1) * 100;
  const independentUpper = normalized.reduce((probability, leg) => probability * leg.confidenceInterval95.upperPct / 100, 1) * 100;
  const smallestSample = Math.min(...normalized.map(leg => leg.sample));
  const playerCounts = new Map();
  for (const leg of normalized) if (leg.playerId) playerCounts.set(leg.playerId, (playerCounts.get(leg.playerId) || 0) + 1);
  const repeatedPlayerLegs = [...playerCounts.entries()].filter(([, count]) => count > 1).map(([playerId, count]) => ({ playerId, count }));
  return {
    legs: normalized,
    legCount: normalized.length,
    independenceOnlyEstimatePct: Number(independenceEstimate.toFixed(4)),
    independenceOnlyWilsonRange95Pct: { lower: Number(independentLower.toFixed(4)), upper: Number(independentUpper.toFixed(4)) },
    missEstimatePct: Number((100 - independenceEstimate).toFixed(4)),
    smallestLegSample: smallestSample,
    evidence: smallestSample < 5 ? 'very_thin' : smallestSample < 10 ? 'limited' : 'historical_frequency_only',
    repeatedPlayerLegs,
    warnings: [
      'This is a mathematical illustration using historical hit rates, not a calibrated forecast.',
      'The multiplication assumes independent legs. Same-game and player outcomes are often correlated, so the actual joint probability can differ materially.',
      ...(repeatedPlayerLegs.length ? ['Multiple legs use the same player. Their outcomes may be especially dependent; the independence-only combined estimate should not be treated as a reliable joint probability.'] : []),
      'A 100% historical hit rate is not certainty. Small samples, injuries, minutes, role changes and future variance can cause a leg to lose.',
      'No parlay can be guaranteed to hit or guarantee profit. Do not increase stake size to chase losses.'
    ]
  };
}

module.exports = { evaluateParlayLegs, buildHistoricalLeg, wilsonInterval };
