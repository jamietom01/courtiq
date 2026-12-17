'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {parseEspnBacktestRows,calculateWalkForwardMetrics}=require('../lib/espn-backtest');

test('retains valid game rows when some dates are missing',()=>{
  const payload={labels:['PTS','REB','AST','3PT'],categories:[{events:[
    {eventId:'g1',date:'2026-10-20',stats:['10','4','3','2-5']},
    {eventId:'g2',stats:['12','5','4','1-3']},
    {eventId:'g3',date:'2026-10-24',stats:['14','6','5','3-7']}
  ]}]};
  const rows=parseEspnBacktestRows(payload);
  assert.equal(rows.length,3);
  assert.deepEqual(rows.map(row=>row.pts),[14,12,10]);
});

test('reads makes from ESPN 3PT made-attempt strings',()=>{
  const rows=parseEspnBacktestRows({labels:['PTS','REB','AST','3PT'],categories:[{events:[
    {eventId:'g1',stats:['8','2','1','4-9']}
  ]}]});
  assert.equal(rows[0].fg3m,4);
});

test('deduplicates events repeated across categories',()=>{
  const event={eventId:'same',stats:['9','3','2','1-4']};
  const rows=parseEspnBacktestRows({labels:['PTS','REB','AST','3PT'],categories:[{events:[event]}],seasonTypes:[{categories:[{events:[event]}]}]});
  assert.equal(rows.length,1);
});

test('walk-forward metrics use only prior games and return honest empty metrics',()=>{
  const rows=Array.from({length:7},(_,index)=>({pts:index+1,reb:2,ast:1,fg3m:0}));
  const metrics=calculateWalkForwardMetrics(rows);
  assert.equal(metrics.pts.games,2);
  assert.equal(metrics.pts.meanForecast,4.5);
  assert.equal(metrics.pts.meanActual,6.5);
  assert.equal(metrics.reb.games,2);
  assert.equal(metrics.fg3m.mae,0);
  assert.deepEqual(calculateWalkForwardMetrics([]).pts,{games:0,meanForecast:null,meanActual:null,mae:null,rmse:null,bias:null});
});
