'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzePropRows, summarize } = require('../lib/prop-intelligence');

test('calculates over, under and push counts without treating pushes as wins', () => {
  const result = summarize([10, 12, 15, 15], 12);
  assert.equal(result.over, 2);
  assert.equal(result.under, 1);
  assert.equal(result.push, 1);
  assert.equal(result.overRate, 50);
});

test('calculates PRA only when all three component stats exist', () => {
  const rows = [{ pts: 20, reb: 5, ast: 4 }, { pts: 12, reb: null, ast: 6 }];
  const result = analyzePropRows(rows, { stat: 'pra', line: 25.5 });
  assert.equal(result.sample, 1);
  assert.equal(result.windows.season.average, 29);
});

test('uses available sample windows and returns a descriptive projection', () => {
  const rows = Array.from({ length: 10 }, (_, index) => ({ pts: 10 + index }));
  const result = analyzePropRows(rows, { stat: 'pts', line: 15.5 });
  assert.equal(result.windows.last5.games, 5);
  assert.equal(result.windows.last10.games, 10);
  assert.equal(result.windows.last20.games, 10);
  assert.equal(result.projection, 13.25);
  assert.equal(result.trend, -5);
});

test('rejects unsupported markets and invalid lines', () => {
  assert.throws(() => analyzePropRows([], { stat: 'moneyline', line: 1 }), /Unsupported/);
  assert.throws(() => analyzePropRows([], { stat: 'pts', line: -1 }), /non-negative/);
});

test('adds opponent and home-away splits with small-sample warnings', () => {
  const rows = [
    { pts: 24, game: { homeAway: 'home', opponent_abbreviation: 'BOS' } },
    { pts: 18, game: { homeAway: 'away', opponent_abbreviation: 'BOS' } },
    { pts: 21, game: { homeAway: 'home', opponent_abbreviation: 'NYK' } },
    { pts: 11, game: { homeAway: 'away', opponent_abbreviation: 'MIA' } }
  ];
  const result = analyzePropRows(rows, { stat: 'pts', line: 20 });
  const home = result.splits.find(split => split.type === 'venue' && split.label === 'home');
  const bos = result.splits.find(split => split.type === 'opponent' && split.label === 'BOS');
  assert.equal(home.games, 2);
  assert.equal(home.average, 22.5);
  assert.equal(bos.games, 2);
  assert.equal(bos.over, 1);
  assert.equal(bos.reliability, 'very_small_sample');
});

test('calculates contextual PRA splits from all three component stats', () => {
  const rows = [
    { pts: 20, reb: 5, ast: 4, game: { homeAway: 'home', opponent_abbreviation: 'BOS' } },
    { pts: 10, reb: 6, ast: 3, game: { homeAway: 'away', opponent_abbreviation: 'BOS' } }
  ];
  const result = analyzePropRows(rows, { stat: 'pra', line: 25 });
  const bos = result.splits.find(split => split.type === 'opponent' && split.label === 'BOS');
  assert.equal(bos.games, 2);
  assert.equal(bos.average, 24);
  assert.equal(bos.over, 1);
});
