'use strict';

const FIELDS = new Set(['pts', 'reb', 'ast', 'fg3m', 'pra']);

function valueFor(row, stat) {
  if (stat === 'pra') {
    const values = [row.pts, row.reb, row.ast];
    return values.every(value => typeof value === 'number' && Number.isFinite(value))
      ? values.reduce((sum, value) => sum + value, 0)
      : null;
  }
  const value = row[stat];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function summarize(values, line) {
  if (!values.length) return { games: 0, average: null, median: null, standardDeviation: null, over: 0, under: 0, push: 0, overRate: null, underRate: null };
  const sorted = [...values].sort((a, b) => a - b);
  const average = values.reduce((sum, value) => sum + value, 0) / values.length;
  const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const variance = values.reduce((sum, value) => sum + Math.pow(value - average, 2), 0) / values.length;
  const over = values.filter(value => value > line).length;
  const under = values.filter(value => value < line).length;
  const push = values.length - over - under;
  return {
    games: values.length,
    average: Number(average.toFixed(2)),
    median: Number(median.toFixed(2)),
    standardDeviation: Number(Math.sqrt(variance).toFixed(2)),
    over, under, push,
    overRate: Number((over / values.length * 100).toFixed(1)),
    underRate: Number((under / values.length * 100).toFixed(1))
  };
}

function contextualSplits(rows, stat, line) {
  const valid = rows.map(row => ({ row, value: valueFor(row, stat) })).filter(item => item.value !== null);
  const groups = new Map();
  const add = (type, label, value) => {
    if (!label) return;
    const key = type + ':' + label;
    if (!groups.has(key)) groups.set(key, { type, label, values: [] });
    groups.get(key).values.push(value);
  };
  for (const item of valid) {
    const game = item.row.game || {};
    const homeAway = String(game.homeAway || game.home_away || '').toLowerCase();
    if (homeAway === 'home' || homeAway === 'away') add('venue', homeAway, item.value);
    const opponent = game.opponent_abbreviation || game.opponent?.abbreviation;
    if (opponent) add('opponent', String(opponent).toUpperCase(), item.value);
  }
  return [...groups.values()].map(group => ({
    type: group.type,
    label: group.label,
    ...summarize(group.values, line),
    reliability: group.values.length < 3 ? 'very_small_sample' : group.values.length < 5 ? 'limited_sample' : 'descriptive_sample'
  })).sort((a, b) => a.type.localeCompare(b.type) || b.games - a.games || a.label.localeCompare(b.label));
}

function analyzePropRows(rows, { stat, line }) {
  if (!FIELDS.has(stat)) throw new TypeError('Unsupported prop statistic.');
  if (!Number.isFinite(line) || line < 0) throw new TypeError('A non-negative numeric line is required.');
  const valid = (Array.isArray(rows) ? rows : []).map(row => ({
    date: row.game?.date || row.date || null,
    game: row.game || {},
    value: valueFor(row, stat)
  })).filter(row => row.value !== null);
  const windows = {};
  for (const [label, count] of [['last5', 5], ['last10', 10], ['last20', 20], ['season', valid.length]]) {
    windows[label] = summarize(valid.slice(0, count).map(row => row.value), line);
  }
  const l5 = windows.last5.average, l10 = windows.last10.average, season = windows.season.average;
  const components = [[l5, 0.5], [l10, 0.3], [season, 0.2]].filter(([value]) => value !== null);
  const weight = components.reduce((sum, [, factor]) => sum + factor, 0);
  const projection = components.length
    ? Number((components.reduce((sum, [value, factor]) => sum + value * factor, 0) / weight).toFixed(2))
    : null;
  const recent = valid.slice(0, 5).map(row => row.value);
  const prior = valid.slice(5, 10).map(row => row.value);
  const priorAverage = prior.length ? prior.reduce((sum, value) => sum + value, 0) / prior.length : null;
  const trend = recent.length && priorAverage !== null
    ? Number((recent.reduce((sum, value) => sum + value, 0) / recent.length - priorAverage).toFixed(2))
    : null;
  return {
    stat, line, projection, windows, trend,
    sample: valid.length,
    splits: contextualSplits(valid.map(item => ({ ...item.game, game: item.game, [stat]: item.value })), stat, line),
    recentGames: valid.slice(0, 20).map(row => ({ date: row.date, value: row.value, opponent: row.game.opponent_abbreviation || row.game.opponent?.abbreviation || null, homeAway: row.game.homeAway || row.game.home_away || null })),
    methodology: 'Descriptive weighted baseline: 50% last-five average, 30% last-ten average, 20% available-season average. Context splits are descriptive only; small samples are flagged. Missing values are excluded. This is not a calibrated probability or guarantee.'
  };
}

module.exports = { analyzePropRows, summarize, contextualSplits };
