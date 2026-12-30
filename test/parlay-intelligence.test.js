'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateParlayLegs, buildHistoricalLeg, wilsonInterval } = require('../lib/parlay-intelligence');

test('calculates an independence-only combined historical frequency', () => {
  const result = evaluateParlayLegs([
    { label: 'A over', hitRate: 80, sample: 20 },
    { label: 'B under', hitRate: 75, sample: 12 }
  ]);
  assert.equal(result.independenceOnlyEstimatePct, 60);
  assert.equal(result.legCount, 2);
  assert.equal(result.evidence, 'historical_frequency_only');
});

test('flags thin samples and never calls a 100% sample guaranteed', () => {
  const result = evaluateParlayLegs([
    { label: 'A', hitRate: 100, sample: 3 },
    { label: 'B', hitRate: 90, sample: 4 }
  ]);
  assert.equal(result.independenceOnlyEstimatePct, 90);
  assert.equal(result.evidence, 'very_thin');
  assert.ok(result.warnings.some(warning => warning.includes('not certainty')));
});

test('rejects too few legs and invalid hit rates', () => {
  assert.throws(() => evaluateParlayLegs([{ label: 'A', hitRate: 80, sample: 10 }]), /between 2 and 20/);
  assert.throws(() => evaluateParlayLegs([{ label: 'A', hitRate: 80, sample: 10 }, { label: 'B', hitRate: 101, sample: 10 }]), /between 0 and 100/);
});

test('builds a parlay leg from a real historical prop analysis window', () => {
  const leg = buildHistoricalLeg(
    { label: 'Player points over', direction: 'over', window: 'last10', line: 19.5 },
    { windows: { last10: { games: 10, overRate: 70, underRate: 30, average: 22.4, push: 0 } } }
  );
  assert.equal(leg.hitRate, 70);
  assert.equal(leg.sample, 10);
  assert.equal(leg.window, 'last10');
  assert.equal(leg.direction, 'over');
});

test('rejects a candidate with no historical game-log sample', () => {
  assert.throws(() => buildHistoricalLeg(
    { direction: 'under', window: 'last5' },
    { windows: { last5: { games: 0, underRate: null } } }
  ), /Not enough game-log data/);
});

test('provides a Wilson uncertainty interval that widens with small samples', () => {
  const small = wilsonInterval(80, 5);
  const large = wilsonInterval(80, 100);
  assert.ok(small.lowerPct < 80 && small.upperPct > 80);
  assert.ok(large.lowerPct > small.lowerPct);
  assert.ok(large.upperPct < small.upperPct);
});

test('flags multiple legs built from the same player as correlated', () => {
  const result = evaluateParlayLegs([
    { label: 'Player points over', hitRate: 70, sample: 20, playerId: '123', stat: 'pts' },
    { label: 'Player assists over', hitRate: 65, sample: 20, playerId: '123', stat: 'ast' },
    { label: 'Other player rebounds', hitRate: 60, sample: 20, playerId: '456', stat: 'reb' }
  ]);
  assert.deepEqual(result.repeatedPlayerLegs, [{ playerId: '123', count: 2 }]);
  assert.ok(result.warnings.some(warning => warning.includes('same player')));
});

test('rejects missing historical hit rates rather than converting null to zero', () => {
  assert.throws(() => buildHistoricalLeg(
    { label: 'Unavailable over', direction: 'over', window: 'last5', line: 10.5 },
    { windows: { last5: { games: 5, overRate: null, underRate: 100, average: 9, push: 0 } } }
  ), /hit rate is unavailable/);
});

test('rejects invalid candidate lines before building historical legs', () => {
  assert.throws(() => buildHistoricalLeg(
    { label: 'Invalid line', direction: 'over', window: 'last5', line: -1 },
    { windows: { last5: { games: 5, overRate: 80, underRate: 20, average: 12, push: 0 } } }
  ), /non-negative prop line/);
});
