'use strict';

function buildHistoricalLeg(candidate, analysis) {
  const direction = candidate.direction === 'under' ? 'under' : candidate.direction === 'over' ? 'over' : null;
  const windowName = ['last5', 'last10', 'last20', 'season'].includes(candidate.window) ? candidate.window : 'last10';
  if (!direction) throw new TypeError('Each candidate direction must be over or under.');
  const stats = analysis && analysis.windows && analysis.windows[windowName];
  if (!stats || !Number.isInteger(stats.games) || stats.games < 1) throw new TypeError('Not enough game-log data for ' + (candidate.label || 'a candidate') + '.');
  const rate = direction === 'over' ? stats.overRate : stats.underRate;
  return { label: String(candidate.label || 'Player prop').slice(0,120), direction, window: windowName, line: Number(candidate.line), hitRate: rate, sample: stats.games, average: stats.average, pushes: stats.push, historicalHitRatePct: rate };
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
    return { index: index + 1, label, observedHitRate: hitRate, sample, direction: leg.direction || null, window: leg.window || null, line: Number.isFinite(leg.line) ? leg.line : null, average: Number.isFinite(leg.average) ? leg.average : null, pushes: Number.isInteger(leg.pushes) ? leg.pushes : 0 };
  });
  const independenceEstimate = normalized.reduce((probability, leg) => probability * leg.observedHitRate / 100, 1) * 100;
  const smallestSample = Math.min(...normalized.map(leg => leg.sample));
  return {
    legs: normalized,
    legCount: normalized.length,
    independenceOnlyEstimatePct: Number(independenceEstimate.toFixed(4)),
    missEstimatePct: Number((100 - independenceEstimate).toFixed(4)),
    smallestLegSample: smallestSample,
    evidence: smallestSample < 5 ? 'very_thin' : smallestSample < 10 ? 'limited' : 'historical_frequency_only',
    warnings: [
      'This is a mathematical illustration using user-supplied historical hit rates, not a calibrated forecast.',
      'The multiplication assumes independent legs. Same-game and player outcomes are often correlated, so the actual joint probability can differ materially.',
      'A 100% historical hit rate is not certainty. Small samples, injuries, minutes, role changes and future variance can cause a leg to lose.',
      'No parlay can be guaranteed to hit or guarantee profit. Do not increase stake size to chase losses.'
    ]
  };
}

module.exports = { evaluateParlayLegs, buildHistoricalLeg };
