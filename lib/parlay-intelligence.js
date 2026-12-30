'use strict';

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
    return { index: index + 1, label, observedHitRate: hitRate, sample };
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

module.exports = { evaluateParlayLegs };
