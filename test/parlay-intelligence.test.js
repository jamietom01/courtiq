'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateParlayLegs } = require('../lib/parlay-intelligence');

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
