'use strict';

const FIELDS=['pts','reb','ast','fg3m'];

function numeric(value){
  if(value===null||value===undefined||value==='')return null;
  const match=String(value).match(/^-?\\d+(?:\\.\\d+)?/);
  return match?Number(match[0]):null;
}

function parseEspnBacktestRows(payload){
  const categories=[
    ...(Array.isArray(payload?.categories)?payload.categories:[]),
    ...(Array.isArray(payload?.seasonTypes)?payload.seasonTypes.flatMap(type=>type?.categories||[]):[])
  ];
  const events=payload?.events&&typeof payload.events==='object'?payload.events:{};
  const rowsById=new Map();
  for(const category of categories){
    const labels=(category?.labels||payload?.labels||[]).map(label=>String(label).toUpperCase());
    for(const item of (category?.events||[])){
      const eventId=String(item?.eventId||item?.id||'');
      const stats=Array.isArray(item?.stats)?item.stats:[];
      const values={};
      labels.forEach((label,index)=>{values[label]=stats[index]??null;});
      const field=(...keys)=>{
        for(const key of keys){
          if(values[key]!==undefined)return numeric(values[key]);
        }
        return null;
      };
      const threePointText=values['3PT'];
      const threePointMatch=threePointText===null||threePointText===undefined?null:String(threePointText).match(/^(\\d+)\\s*[-/]/);
      const fg3m=field('3PM','FG3M')??(threePointMatch?Number(threePointMatch[1]):null);
      const meta=events[eventId]||Object.values(events).find(event=>event&&String(event.id||event.eventId||event.uid||'').split('/').pop()===eventId)||item.event||{};
      const date=meta.gameDate||meta.date||meta.eventDate||meta.startDate||meta.startTime||meta.competitions?.[0]?.date||item.gameDate||item.date||item.eventDate||item.startDate||null;
      const row={date,pts:field('PTS','POINTS'),reb:field('REB','REBOUNDS'),ast:field('AST','ASSISTS'),fg3m};
      if(!FIELDS.some(key=>typeof row[key]==='number'&&Number.isFinite(row[key])))continue;
      const fallbackKey=JSON.stringify([date,row.pts,row.reb,row.ast,row.fg3m]);
      const key=eventId||fallbackKey;
      if(!rowsById.has(key))rowsById.set(key,row);
    }
  }
  const ordered=[...rowsById.values()];
  const allDated=ordered.length>0&&ordered.every(row=>row.date&&Number.isFinite(Date.parse(row.date)));
  if(allDated)ordered.sort((a,b)=>Date.parse(a.date)-Date.parse(b.date));
  else ordered.reverse(); // ESPN normally returns newest first; retain undated rows rather than silently dropping them.
  return ordered;
}

function calculateWalkForwardMetrics(ordered){
  const metrics={};
  for(const field of FIELDS){
    const samples=[];
    for(let index=5;index<ordered.length;index++){
      const prior=ordered.slice(index-5,index).map(row=>row[field]).filter(value=>typeof value==='number'&&Number.isFinite(value));
      const actual=ordered[index][field];
      if(prior.length<4||typeof actual!=='number'||!Number.isFinite(actual))continue;
      samples.push({predicted:prior.reduce((sum,value)=>sum+value,0)/prior.length,actual});
    }
    const errors=samples.map(item=>item.predicted-item.actual),count=samples.length;
    metrics[field]=count?{
      games:count,
      meanForecast:Number((samples.reduce((sum,item)=>sum+item.predicted,0)/count).toFixed(2)),
      meanActual:Number((samples.reduce((sum,item)=>sum+item.actual,0)/count).toFixed(2)),
      mae:Number((errors.reduce((sum,value)=>sum+Math.abs(value),0)/count).toFixed(2)),
      rmse:Number(Math.sqrt(errors.reduce((sum,value)=>sum+value*value,0)/count).toFixed(2)),
      bias:Number((errors.reduce((sum,value)=>sum+value,0)/count).toFixed(2))
    }:{games:0,meanForecast:null,meanActual:null,mae:null,rmse:null,bias:null};
  }
  return metrics;
}

module.exports={parseEspnBacktestRows,calculateWalkForwardMetrics};
