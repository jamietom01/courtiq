const { evaluateParlayLegs, buildHistoricalLeg } = require('./lib/parlay-intelligence');
const { predictionStore } = require('./lib/prediction-store');
const http=require('http');
const fs=require('fs');
const path=require('path');
const PORT=process.env.PORT||3000;
const API='https://api.balldontlie.io/nba/v1';
const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
if(predictionStore.configured){predictionStore.initialize().then(()=>console.log('[COURTIQ] PostgreSQL prediction history ready')).catch(error=>console.error('[COURTIQ] PostgreSQL initialization failed',error.message));}
// Short server-side caching and in-flight request sharing reduce duplicate provider calls.
const providerCache=new Map();
const providerDeniedCache=new Map();
const providerPending=new Map();
let providerCooldownUntil=0;
function providerCacheTtl(url){
  if(url.includes('/backtest')||(url.includes('/players/')&&(url.includes('/games')||url.includes('/stats'))))return 300000;
  if(url.includes('/injuries'))return 120000;
  if(url.includes('/games'))return 20000;
  if(url.includes('/players?'))return 180000;
  if(url.includes('/teams'))return 300000;
  return 60000;
}
async function bdl(url){
  const key=process.env.BALLDONTLIE_API_KEY;
  if(!key) return {error:'provider_not_configured'};
  const now=Date.now(),cached=providerCache.get(url),denied=providerDeniedCache.get(url);
  if(cached&&cached.expiresAt>now)return cached.payload;
  if(cached)providerCache.delete(url);
  if(denied&&denied.expiresAt>now)return denied.payload;
  if(denied)providerDeniedCache.delete(url);
  if(providerCooldownUntil>now)return {error:'rate_limited',message:'The sports data provider is cooling down after a rate limit. Please wait before refreshing.',status:429,retryAfter:String(Math.ceil((providerCooldownUntil-now)/1000))};
  if(providerPending.has(url))return providerPending.get(url);
  const task=(async()=>{
    try {
      const isMultiSport=['/nfl/','/mlb/','/nhl/','/epl/'].some(prefix=>url.startsWith(prefix));
      const providerUrl=(isMultiSport||url.startsWith('/nba/v1/')||url.startsWith('/v1/'))?'https://api.balldontlie.io'+url:API+url;
      const response=await fetch(providerUrl,{headers:{Authorization:key},signal:AbortSignal.timeout(15000)});
      if(!response.ok){
        const retryAfter=response.headers.get('retry-after')||null;
        if(response.status===429){const seconds=Number(retryAfter);providerCooldownUntil=Date.now()+(Number.isFinite(seconds)&&seconds>0?seconds:30)*1000;}
        const failure={error:response.status===401?'provider_auth_failed':response.status===403?'plan_access_required':response.status===429?'rate_limited':response.status>=500?'provider_unavailable':'provider_error',message:response.status===401?'BALLDONTLIE returned HTTP 401 for this endpoint. Player search works, so the API key is valid; the connected NBA plan likely does not include Game Player Stats. BALLDONTLIE requires an NBA ALL-STAR or GOAT subscription for game player stats, and GOAT for season averages.':response.status===403?'The provider denied access to this endpoint (HTTP 403). This may require a higher league or feature subscription.':response.status===429?'The sports data provider rate limit was reached. Please wait before refreshing.':response.status>=500?'The sports data provider is temporarily unavailable.':'The sports data provider rejected this request.',status:response.status,retryAfter};
        if(response.status===401||response.status===403){providerDeniedCache.set(url,{payload:failure,expiresAt:Date.now()+60000});if(providerDeniedCache.size>500)providerDeniedCache.delete(providerDeniedCache.keys().next().value);}
        return failure;
      }
      const payload=await response.json();
      if(!payload||typeof payload!=='object'||!Array.isArray(payload.data)&&!payload.data)return {error:'invalid_provider_response',status:502};
      const ttl=providerCacheTtl(url);
      providerCache.set(url,{payload,expiresAt:Date.now()+ttl});
      if(providerCache.size>500)providerCache.delete(providerCache.keys().next().value);
      return payload;
    } catch(error) {
      return {error:error.name==='TimeoutError'?'provider_timeout':'provider_network_error',status:504};
    }
  })();
  providerPending.set(url,task);
  try{return await task;}finally{providerPending.delete(url);}
}
// ESPN public-data adapter. Kept separate from BALLDONTLIE until live validation is complete.
const nbaStatsCache=new Map();
async function nbaStatsGet(path){
 const key='https://stats.nba.com/stats/'+path,now=Date.now(),hit=nbaStatsCache.get(key);
 if(hit&&hit.expires>now)return hit.data;
 const response=await fetch(key,{headers:{Accept:'application/json, text/plain, */*','Accept-Language':'en-US,en;q=0.9','User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36','Origin':'https://www.nba.com','Referer':'https://www.nba.com/','x-nba-stats-origin':'stats','x-nba-stats-token':'true'},signal:AbortSignal.timeout(15000)});
 if(!response.ok)throw Object.assign(new Error('NBA Stats returned HTTP '+response.status),{status:response.status});
 const data=await response.json();
 if(!data||typeof data!=='object')throw Object.assign(new Error('NBA Stats returned an invalid response'),{status:502});
 nbaStatsCache.set(key,{data,expires:now+120000,fetchedAt:new Date().toISOString()});if(nbaStatsCache.size>300)nbaStatsCache.delete(nbaStatsCache.keys().next().value);return data;
}
function nbaResultSet(payload){
 const sets=payload.resultSets||payload.resultSet||[];
 return Array.isArray(sets)?sets[0]||null:sets;
}
const espnCache=new Map();
async function espnGet(path){
 const key='https://site.web.api.espn.com'+path,now=Date.now(),hit=espnCache.get(key);
 if(hit&&hit.expires>now)return hit.data;
 const response=await fetch(key,{headers:{Accept:'application/json','User-Agent':'COURTIQ/1.0'},signal:AbortSignal.timeout(12000)});
 if(!response.ok)throw Object.assign(new Error('ESPN returned HTTP '+response.status),{status:response.status});
 const data=await response.json();
 if(!data||typeof data!=='object')throw Object.assign(new Error('ESPN returned an invalid response'),{status:502});
 espnCache.set(key,{data,expires:now+120000});if(espnCache.size>300)espnCache.delete(espnCache.keys().next().value);return data;
}
async function espnFreshSiteGet(path,ttl=15000){
 const key='https://site.web.api.espn.com'+path,now=Date.now(),hit=espnCache.get(key);
 if(hit&&hit.expires>now)return hit.data;
 const response=await fetch(key,{headers:{Accept:'application/json','User-Agent':'Mozilla/5.0 COURTIQ/1.0','Referer':'https://www.espn.com/','Origin':'https://www.espn.com'},signal:AbortSignal.timeout(12000)});
 if(!response.ok)throw Object.assign(new Error('ESPN live feed returned HTTP '+response.status),{status:response.status});
 const data=await response.json();
 if(!data||typeof data!=='object')throw Object.assign(new Error('ESPN live feed returned an invalid response'),{status:502});
 espnCache.set(key,{data,expires:now+ttl,fetchedAt:new Date().toISOString()});if(espnCache.size>300)espnCache.delete(espnCache.keys().next().value);return data;
}
async function espnSiteGet(path){
 const key='https://site.web.api.espn.com'+path,now=Date.now(),hit=espnCache.get(key);
 if(hit&&hit.expires>now)return hit.data;
 const response=await fetch(key,{headers:{Accept:'application/json','User-Agent':'Mozilla/5.0 COURTIQ/1.0','Referer':'https://www.espn.com/','Origin':'https://www.espn.com'},signal:AbortSignal.timeout(12000)});
 if(!response.ok)throw Object.assign(new Error('ESPN scoreboard returned HTTP '+response.status),{status:response.status});
 const data=await response.json();
 if(!data||typeof data!=='object')throw Object.assign(new Error('ESPN scoreboard returned an invalid response'),{status:502});
 espnCache.set(key,{data,expires:now+30000,fetchedAt:new Date().toISOString()});if(espnCache.size>300)espnCache.delete(espnCache.keys().next().value);return data;
}
const oddsProviderCache=new Map();
let oddsQuotaBlockedUntil=0;
let oddsQuotaBlockPayload=null;
async function propLineApiGet(path,params){
  const apiKey=process.env.PROPLINE_API_KEY;
  if(!apiKey)return {error:'odds_provider_not_configured',status:503,message:'Add PROPLINE_API_KEY to Railway Variables to enable the free backup NBA player-prop feed.'};
  const query=new URLSearchParams(params||{});query.set('apiKey',apiKey);
  const cacheKey='propline:'+path+'?'+new URLSearchParams(params||{}).toString(),now=Date.now(),cached=oddsProviderCache.get(cacheKey);
  if(cached&&cached.expiresAt>now)return cached.payload;
  try{
    const response=await fetch('https://api.prop-line.com/v1'+path+'?'+query.toString(),{headers:{Accept:'application/json'},signal:AbortSignal.timeout(12000)});
    const body=await response.json().catch(()=>null);
    if(!response.ok){
      const quota=response.status===429||response.status===403;
      return {error:quota?'odds_quota_exhausted':response.status===401?'odds_provider_auth_failed':'odds_provider_error',status:response.status,message:quota?'The backup NBA odds provider rejected the request because of a usage or access limit.':response.status===401?'The backup NBA odds provider rejected its API key.':'The backup NBA odds provider request failed.'};
    }
    if(!body||typeof body!=='object')return {error:'invalid_provider_response',status:502,message:'The backup NBA odds provider returned an invalid response.'};
    const payload={data:body,meta:{provider:'PropLine',fetched_at:new Date().toISOString()}};
    oddsProviderCache.set(cacheKey,{payload,expiresAt:now+20000});
    if(oddsProviderCache.size>100)oddsProviderCache.delete(oddsProviderCache.keys().next().value);
    return payload;
  }catch(error){return {error:'odds_provider_unavailable',status:504,message:error.name==='TimeoutError'?'The backup odds provider timed out.':'Could not reach the backup odds provider.'};}
}
async function oddsApiGet(path,params){
  const apiKey=process.env.THE_ODDS_API_KEY,backupKey=process.env.PROPLINE_API_KEY;
  if(!apiKey)return backupKey?propLineApiGet(path,params):{error:'odds_provider_not_configured',status:503,message:'Configure PROPLINE_API_KEY (free backup) or THE_ODDS_API_KEY to enable live NBA player props.'};
  const query=new URLSearchParams(params||{});
  const cacheKey='theodds:'+path+'?'+query.toString(),now=Date.now(),cached=oddsProviderCache.get(cacheKey);
  if(cached&&cached.expiresAt>now)return cached.payload;
  if(oddsQuotaBlockedUntil>now&&oddsQuotaBlockPayload)return backupKey?propLineApiGet(path,params):oddsQuotaBlockPayload;
  try{
    const response=await fetch('https://api.the-odds-api.com/v4'+path+'?'+query.toString(),{headers:{'x-api-key':apiKey,Accept:'application/json'},signal:AbortSignal.timeout(12000)});
    const body=await response.json().catch(()=>null);
    if(!response.ok){
      const providerMessage=body&&body.message?String(body.message).slice(0,300):null;
      const quotaReached=response.status===429||/quota (has been )?reached|usage quota|requests? remaining/i.test(providerMessage||'');
      const failure={error:quotaReached?'odds_quota_exhausted':response.status===401?'odds_provider_auth_failed':'odds_provider_error',status:quotaReached?429:response.status,message:quotaReached?'The primary live-odds provider has exhausted its usage quota. Trying the configured backup provider.':response.status===401?'The primary odds provider rejected its configured key.':'The primary odds provider request failed.',provider_message:providerMessage};
      if(quotaReached){oddsQuotaBlockPayload=failure;oddsQuotaBlockedUntil=Date.now()+10*60*1000;}
      if(backupKey)return propLineApiGet(path,params);
      return failure;
    }
    const payload={data:body,meta:{provider:'The Odds API',requests_remaining:response.headers.get('x-requests-remaining'),requests_used:response.headers.get('x-requests-used'),requests_last:response.headers.get('x-requests-last'),fetched_at:new Date().toISOString()}};
    oddsProviderCache.set(cacheKey,{payload,expiresAt:now+20000});
    if(oddsProviderCache.size>100)oddsProviderCache.delete(oddsProviderCache.keys().next().value);
    return payload;
  }catch(error){
    if(backupKey)return propLineApiGet(path,params);
    return {error:'odds_provider_unavailable',status:504,message:error.name==='TimeoutError'?'The primary odds provider timed out.':'Could not reach the primary odds provider.'};
  }
}
async function espnCoreGet(path){
 const key=path.startsWith('https://')?path:'https://sports.core.api.espn.com'+path,now=Date.now(),hit=espnCache.get(key);
 if(hit&&hit.expires>now)return hit.data;
 const response=await fetch(key,{headers:{Accept:'application/json','User-Agent':'Mozilla/5.0 COURTIQ/1.0','Referer':'https://www.espn.com/'},signal:AbortSignal.timeout(12000)});
 if(!response.ok)throw Object.assign(new Error('ESPN athlete directory returned HTTP '+response.status),{status:response.status});
 const data=await response.json();
 if(!data||typeof data!=='object')throw Object.assign(new Error('ESPN athlete directory returned an invalid response'),{status:502});
 espnCache.set(key,{data,expires:now+120000});if(espnCache.size>300)espnCache.delete(espnCache.keys().next().value);return data;
}
function espnAthleteItems(node,out=[]){
 if(!node||typeof node!=='object')return out;
 if((node.type==='athlete'||node.type==='player'||(node.$ref&&/athletes\//.test(node.$ref)))&&(node.id||node.uid||node.$ref)){out.push(node);return out;}
 if(Array.isArray(node)){for(const item of node)espnAthleteItems(item,out);}
 else{for(const value of Object.values(node)){if(value&&typeof value==='object')espnAthleteItems(value,out);}}
 return out;
}
function parseEspnBacktestRows(payload){
  const events=payload&&payload.events&&typeof payload.events==='object'?payload.events:{};
  const categories=[...(Array.isArray(payload&&payload.categories)?payload.categories:[]),...(Array.isArray(payload&&payload.seasonTypes)?payload.seasonTypes.flatMap(type=>type.categories||[]):[])];
  const rowsById=new Map();
  const numeric=value=>{
    if(value===null||value===undefined||value==='')return null;
    const match=String(value).match(/^-?\d+(?:\.\d+)?/);
    return match?Number(match[0]):null;
  };
  for(const category of categories){
    const labels=(category.labels||payload.labels||[]).map(label=>String(label).toUpperCase());
    for(const item of category.events||[]){
      const eventId=String(item.eventId||item.id||'');
      const meta=events[eventId]||Object.values(events).find(event=>event&&String(event.id||event.eventId||event.uid||'').split('/').pop()===eventId)||item.event||{};
      const values={};(Array.isArray(item.stats)?item.stats:[]).forEach((value,index)=>values[labels[index]]=value);
      const field=(...keys)=>{for(const key of keys){if(values[key]!==undefined)return numeric(values[key]);}return null;};
      const threeText=String(values['3PT']||'');
      const threeMatch=threeText.match(/^(\d+)/);
      const opponent=meta.opponent&&typeof meta.opponent==='object'?meta.opponent:{};
      const date=meta.gameDate||meta.date||meta.eventDate||meta.startDate||meta.startTime||meta.competitions?.[0]?.date||item.gameDate||item.date||item.eventDate||item.startDate||null;
      const row={id:eventId||String(meta.id||''),min:field('MIN','MINUTES'),pts:field('PTS','POINTS'),reb:field('REB','REBOUNDS'),ast:field('AST','ASSISTS'),fg3m:threeMatch?Number(threeMatch[1]):field('3PM','FG3M'),turnover:field('TO','TOV','TURNOVERS'),game:{date,opponent_abbreviation:opponent.abbreviation||meta.opponentAbbreviation||null,opponent:{abbreviation:opponent.abbreviation||null},result:meta.gameResult||meta.result||null}};
      if(['pts','reb','ast'].every(key=>Number.isFinite(row[key])))rowsById.set(row.id||date+'|'+row.pts+'|'+row.reb+'|'+row.ast,row);
    }
  }
  return [...rowsById.values()].sort((a,b)=>{
    const at=Date.parse(a.game.date||''),bt=Date.parse(b.game.date||'');
    return Number.isFinite(bt)&&Number.isFinite(at)?at-bt:0;
  });
}
function analyzePropRows(rows,{stat,line}){
  const supported=['pts','reb','ast','fg3m','pra'];
  if(!supported.includes(stat))throw new TypeError('Unsupported player prop statistic.');
  const values=(Array.isArray(rows)?rows:[]).map(row=>{
    if(stat==='pra')return Number(row.pts)+Number(row.reb)+Number(row.ast);
    const value=Number(row[stat]);return Number.isFinite(value)?value:null;
  }).filter(value=>Number.isFinite(value));
  const makeWindow=items=>{
    const n=items.length;if(!n)return {games:0,average:null,overRate:null,underRate:null,push:0,over:0,under:0};
    const over=items.filter(value=>value>line).length,under=items.filter(value=>value<line).length,push=n-over-under;
    return {games:n,average:Number((items.reduce((sum,value)=>sum+value,0)/n).toFixed(2)),overRate:Number(((over+push*0.5)/n*100).toFixed(2)),underRate:Number(((under+push*0.5)/n*100).toFixed(2)),push,over,under};
  };
  return {sample:values.length,windows:{last5:makeWindow(values.slice(0,5)),last10:makeWindow(values.slice(0,10)),last20:makeWindow(values.slice(0,20)),season:makeWindow(values)}};
}
// Keep the public live scoreboards warm server-side, even when no browser is open.
const sportsFeedWarmer={enabled:true,lastRunAt:null,lastSuccessAt:null,lastError:null,nbaGames:0,nflGames:0,liveSummaries:0};
async function warmSportsFeeds(){
  if(sportsFeedWarmer.running)return;
  sportsFeedWarmer.running=true;sportsFeedWarmer.lastRunAt=new Date().toISOString();
  try{
    const date=new Date().toISOString().slice(0,10),compact=date.replace(/-/g,'');
    const paths=['/apis/site/v2/sports/basketball/nba/scoreboard?dates='+compact,'/apis/site/v2/sports/football/nfl/scoreboard?dates='+compact];
    const results=await Promise.allSettled(paths.map(path=>espnSiteGet(path)));
    const active=[];
    for(let i=0;i<results.length;i++){
      const result=results[i];if(result.status!=='fulfilled')continue;
      const events=result.value.events||[];
      if(i===0)sportsFeedWarmer.nbaGames=events.length;else sportsFeedWarmer.nflGames=events.length;
      for(const event of events){
        const state=event.status?.type?.state;
        if(state==='in')active.push({league:i===0?'basketball/nba':'football/nfl',id:event.id});
      }
    }
    const summaries=await Promise.allSettled(active.slice(0,12).map(item=>espnSiteGet('/apis/site/v2/sports/'+item.league+'/summary?event='+encodeURIComponent(item.id))));
    sportsFeedWarmer.liveSummaries=summaries.filter(x=>x.status==='fulfilled').length;
    const failures=results.filter(x=>x.status==='rejected');
    sportsFeedWarmer.lastError=failures.length?failures.map(x=>x.reason?.message||'scoreboard failed').join('; '):null;
    if(!failures.length)sportsFeedWarmer.lastSuccessAt=new Date().toISOString();
  }catch(error){sportsFeedWarmer.lastError=error.message||'feed warm failed';}
  finally{sportsFeedWarmer.running=false;}
}
warmSportsFeeds().catch(()=>{});
const sportsFeedWarmTimer=setInterval(()=>warmSportsFeeds().catch(()=>{}),30000);
if(typeof sportsFeedWarmTimer.unref==='function')sportsFeedWarmTimer.unref();
http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  // Operational endpoints expose process health separately from third-party feed health.
  if(url.pathname==='/api/health'){
    return send(res,200,{status:'ok',service:'COURTIQ',version:'2.1.0',timestamp:new Date().toISOString(),uptimeSeconds:Math.floor(process.uptime()),checks:{http:true,databaseConfigured:predictionStore.configured},providers:{espn:{configured:true,type:'public_unofficial_feed'},balldontlie:{configured:Boolean(process.env.BALLDONTLIE_API_KEY),type:'api_key_provider'},predictionDatabase:{configured:predictionStore.configured,type:'postgresql'}},liveFeedWarmer:{...sportsFeedWarmer},cache:{espnEntries:espnCache.size,ballDontLieEntries:providerCache.size,ballDontLieDeniedEntries:providerDeniedCache.size,ballDontLieInFlight:providerPending.size}});
  }
  if(url.pathname==='/api/status'){
    const now=Date.now();
    return send(res,200,{service:'COURTIQ',version:'2.1.0',timestamp:new Date(now).toISOString(),uptimeSeconds:Math.floor(process.uptime()),dataSources:[{name:'ESPN',status:'configured',reliability:'unofficial public feed',cacheEntries:espnCache.size,backgroundRefresh:sportsFeedWarmer},{name:'BALLDONTLIE',status:process.env.BALLDONTLIE_API_KEY?'configured':'not_configured',reliability:'subscription and endpoint access vary',cacheEntries:providerCache.size},{name:'The Odds API',status:process.env.THE_ODDS_API_KEY?'configured':'not_configured',reliability:'third-party bookmaker odds; coverage varies',cacheEntries:oddsProviderCache.size},{name:'PropLine backup',status:process.env.PROPLINE_API_KEY?'configured':'not_configured',reliability:'free-tier player props; verify feed coverage and freshness',cacheEntries:oddsProviderCache.size}],capabilities:{scoreboard:true,playerSearch:true,playerGameLogs:true,propHistoricalSplits:true,injuryFeed:true,nflInjuryFeed:true,liveSportsbookOdds:Boolean(process.env.THE_ODDS_API_KEY||process.env.PROPLINE_API_KEY),livePlayerPropMarkets:Boolean(process.env.THE_ODDS_API_KEY||process.env.PROPLINE_API_KEY),calibratedPropProbabilities:false,parlayRiskCalculator:true,historicalPlayerLogParlays:true,persistentPredictionDatabase:predictionStore.configured}});
  }
  if(url.pathname==='/api/espn/nfl/players'){
    const query=(url.searchParams.get('search')||'').trim().slice(0,80);
    if(query.length<2)return send(res,400,{error:'search_too_short',message:'Enter at least two characters.'});
    try{
      let items=[],upstreamFailures=0;
      try{
        const searchData=await espnGet('/apis/search/v2?query='+encodeURIComponent(query)+'&sport=football&limit=20');
        items=espnAthleteItems(searchData);
      }catch(_){upstreamFailures++;}
      if(!items.some(item=>{const name=String(item.displayName||item.fullName||item.name||item.description||[item.firstName,item.lastName].filter(Boolean).join(' ')).toLowerCase();return query.toLowerCase().split(/\s+/).filter(Boolean).every(token=>name.includes(token));})){
        try{
          const directory=await espnSiteGet('/apis/site/v2/sports/football/nfl/players?limit=1000');
          const pools=[directory.athletes,directory.players,directory.items,directory.results].filter(Array.isArray);
          items=pools.flat().filter(item=>item&&typeof item==='object'&&(item.id||item.uid)&&(item.displayName||item.fullName||item.name||item.firstName));
          if(!items.some(item=>{const name=String(item.displayName||item.fullName||item.name||item.description||[item.firstName,item.lastName].filter(Boolean).join(' ')).toLowerCase();return query.toLowerCase().split(/\s+/).filter(Boolean).every(token=>name.includes(token));}))items=espnAthleteItems(directory);
        }catch(_){upstreamFailures++;}
      }
      if(!items.some(item=>{const name=String(item.displayName||item.fullName||item.name||item.description||[item.firstName,item.lastName].filter(Boolean).join(' ')).toLowerCase();return query.toLowerCase().split(/\s+/).filter(Boolean).every(token=>name.includes(token));})){
        const lastName=query.split(/\s+/).slice(-1)[0];
        // Search active athletes first, then include inactive/historical athletes if needed.
        for(const activeFilter of ['&active=true','']){
          try{
            const directory=await espnCoreGet('/v2/sports/football/leagues/nfl/athletes?limit=100&lastName='+encodeURIComponent(lastName)+activeFilter);
            const refs=Array.isArray(directory.items)?directory.items:Array.isArray(directory.athletes)?directory.athletes:[];
            const resolved=(await Promise.all(refs.slice(0,60).map(async item=>{
              if(!item||!item.$ref)return item;
              try{const ref=new URL(item.$ref);if(ref.hostname!=='sports.core.api.espn.com')return null;return await espnCoreGet(ref.pathname+ref.search);}catch(_){return null;}
            }))).filter(Boolean);
            items.push(...resolved);
            if(items.some(item=>{const name=String(item.displayName||item.fullName||item.name||'').toLowerCase();return query.toLowerCase().split(/\s+/).filter(Boolean).every(token=>name.includes(token));}))break;
          }catch(_){upstreamFailures++;}
        }
      }
      const seen=new Set();
      const players=items.map(item=>{
        const refMatch=item.$ref&&item.$ref.match(/athletes\/(\d+)/);
        const numericId=String(item.id||'').match(/^\d+$/)||String(item.uid||'').match(/(?:^|~)a:(\d+)/)||refMatch||String(item.uid||'').match(/(\d+)$/);
        const id=String(numericId?(numericId[1]||numericId[0]):'');
        const name=item.displayName||item.fullName||item.name||item.description||[item.firstName,item.lastName].filter(Boolean).join(' ');
        const position=item.position&&typeof item.position==='object'?(item.position.abbreviation||item.position.name):item.position||null;
        const team=item.team||item.teamName||null;
        return {id,first_name:item.firstName||name.split(' ').slice(0,-1).join(' '),last_name:item.lastName||name.split(' ').slice(-1)[0]||'',display_name:name,position,team:team&&typeof team==='object'?{abbreviation:team.abbreviation||team.shortDisplayName||null,full_name:team.displayName||team.name||null}:team?{abbreviation:String(team),full_name:String(team)}:null};
      }).filter(p=>p.id&&p.display_name&&query.toLowerCase().split(/\s+/).filter(Boolean).every(token=>p.display_name.toLowerCase().includes(token))).filter(p=>{if(seen.has(p.id))return false;seen.add(p.id);return true;}).slice(0,15);
      if(!players.length)return send(res,upstreamFailures>=3?503:404,{error:upstreamFailures>=3?'espn_search_unavailable':'player_not_found',message:upstreamFailures>=3?'ESPN player search is temporarily unavailable. Please try again shortly.':'No matching NFL player was found. Check the spelling or try the player’s full name.'});
      return send(res,200,{data:players,meta:{provider:'ESPN',source:'ESPN public NFL athlete search',count:players.length,unofficial:true}});
    }catch(error){console.error('[COURTIQ] ESPN NFL player search failed',{query,status:error.status||null,message:error.message||'unknown'});return send(res,error.status||502,{error:'espn_nfl_search_unavailable',message:error.message||'ESPN NFL player search is temporarily unavailable.'});}
  }
  if(url.pathname.startsWith('/api/espn/nfl/players/')&&url.pathname.endsWith('/games')){
    const id=url.pathname.split('/')[5];
    const now=new Date(),defaultSeason=now.getUTCMonth()>=8?now.getUTCFullYear():now.getUTCFullYear()-1;
    const season=Number(url.searchParams.get('season')||defaultSeason);
    if(!/^\d+$/.test(id||''))return send(res,400,{error:'invalid_player_id'});
    if(!Number.isInteger(season)||season<1946||season>new Date().getUTCFullYear()+1)return send(res,400,{error:'invalid_season'});
    try{
      // ESPN's NFL athlete game-log endpoint can vary by athlete and season.
      // Try the common API with explicit region/season type, then the site API,
      // before treating a missing game log as an unavailable player history.
      const candidates=[
        '/apis/common/v3/sports/football/nfl/athletes/'+encodeURIComponent(id)+'/gamelog?region=us&lang=en&contentorigin=espn&season='+season+'&seasontype=2',
        '/apis/site/v2/sports/football/nfl/athletes/'+encodeURIComponent(id)+'/gamelog?region=us&lang=en&contentorigin=espn&season='+season,
        '/apis/common/v3/sports/football/nfl/athletes/'+encodeURIComponent(id)+'/gamelog?season='+season
      ];
      let payload=null,lastError=null,usedEndpoint=null;
      for(const endpoint of candidates){
        try{payload=await espnGet(endpoint);usedEndpoint=endpoint;break;}
        catch(error){lastError=error;}
      }
      if(!payload){
        if(lastError&&lastError.status===404){
          return send(res,200,{data:[],meta:{provider:'ESPN',source:'ESPN public NFL athlete game log',player_id:id,season,count:0,unofficial:true,cache_ttl_seconds:120,history_available:false,message:'ESPN has no game-log records available for this player and season. The player search succeeded, but historical stats were not published by this feed.'}});
        }
        throw lastError||new Error('ESPN NFL game log is unavailable.');
      }
      const events=payload.events&&typeof payload.events==='object'?payload.events:{};
      const categories=[...(Array.isArray(payload.categories)?payload.categories:[]),...(Array.isArray(payload.seasonTypes)?payload.seasonTypes.flatMap(type=>type.categories||[]):[])];
      const byGame=new Map();
      const number=value=>{if(value===null||value===undefined||value==='')return null;const m=String(value).match(/^-?\d+(?:\.\d+)?/);return m?Number(m[0]):null;};
      for(const category of categories){
        const kind=String(category.name||category.displayName||'').toLowerCase();
        const labels=(category.labels||payload.labels||[]).map(x=>String(x).toUpperCase());
        for(const item of category.events||[]){
          const eventId=String(item.eventId||item.id||'');
          const meta=events[eventId]||Object.values(events).find(e=>e&&String(e.id||e.eventId||e.uid||'').split('/').pop()===eventId)||item.event||{};
          const values={};(Array.isArray(item.stats)?item.stats:[]).forEach((v,i)=>values[labels[i]]=v);
          const row=byGame.get(eventId)||{id:eventId,date:meta.gameDate||meta.date||meta.eventDate||meta.startDate||meta.startTime||item.date||item.eventDate||null,opponent:meta.opponent?.abbreviation||meta.opponentAbbreviation||meta.opponentDisplayName||null};
          const field=(...names)=>{for(const name of names)if(values[name]!==undefined)return number(values[name]);return null;};
          if(kind.includes('pass')){row.passing_yards=field('YDS','PASS YDS');row.passing_tds=field('TD','PASS TD');row.interceptions=field('INT');}
          else if(kind.includes('rush')){row.rushing_yards=field('YDS','RUSH YDS');row.rushing_tds=field('TD','RUSH TD');}
          else if(kind.includes('receiv')){row.receiving_yards=field('YDS','REC YDS');row.receiving_tds=field('TD','REC TD');row.receptions=field('REC','RECEPTIONS');}
          else if(kind.includes('defens')){row.tackles=field('TOT','TACKLES','SOLO');row.sacks=field('SACK');row.def_interceptions=field('INT');}
          byGame.set(eventId||String(row.date)+'|'+byGame.size,row);
        }
      }
      const rows=[...byGame.values()].filter(row=>['passing_yards','passing_tds','rushing_yards','rushing_tds','receiving_yards','receptions','tackles'].some(key=>Number.isFinite(row[key]))).sort((a,b)=>Date.parse(b.date||0)-Date.parse(a.date||0));
      return send(res,200,{data:rows,meta:{provider:'ESPN',source:'ESPN public NFL athlete game log',player_id:id,season,count:rows.length,unofficial:true,fetched_at:new Date().toISOString(),cache_ttl_seconds:120,endpoint:usedEndpoint}});
    }catch(error){console.error('[COURTIQ] ESPN NFL player game log failed',{id,season,status:error.status||null,message:error.message||'unknown'});return send(res,error.status||502,{error:'espn_nfl_gamelog_unavailable',message:error.message||'ESPN NFL player game log is temporarily unavailable.'});}
  }
  if(url.pathname==='/api/espn/players'){
    const query=(url.searchParams.get('search')||'').trim().slice(0,80);
    if(query.length<2)return send(res,400,{error:'search_too_short',message:'Enter at least two characters.'});
    try{
      let source='ESPN public search',items=[],upstreamFailures=0;
      try{
        const searchData=await espnGet('/apis/search/v2?query='+encodeURIComponent(query)+'&sport=basketball&limit=20');
        items=espnAthleteItems(searchData);
      }catch(_){upstreamFailures++;}
      if(!items.some(item=>{const name=String(item.displayName||item.fullName||item.name||item.description||[item.firstName,item.lastName].filter(Boolean).join(' ')).toLowerCase();return query.toLowerCase().split(/\s+/).filter(Boolean).every(token=>name.includes(token));})){
        source='ESPN public NBA player directory';
        try{
          const playerDirectory=await espnSiteGet('/apis/site/v2/sports/basketball/nba/players?limit=1000');
          const pools=[playerDirectory.athletes,playerDirectory.players,playerDirectory.items,playerDirectory.results].filter(Array.isArray);
          items=pools.flat().filter(item=>item&&typeof item==='object'&&(item.id||item.uid)&&(item.displayName||item.fullName||item.name||item.firstName));
          if(!items.some(item=>{const name=String(item.displayName||item.fullName||item.name||item.description||[item.firstName,item.lastName].filter(Boolean).join(' ')).toLowerCase();return query.toLowerCase().split(/\s+/).filter(Boolean).every(token=>name.includes(token));}))items=espnAthleteItems(playerDirectory);
        }catch(_){upstreamFailures++;}
      }
      if(!items.some(item=>{const name=String(item.displayName||item.fullName||item.name||item.description||[item.firstName,item.lastName].filter(Boolean).join(' ')).toLowerCase();return query.toLowerCase().split(/\s+/).filter(Boolean).every(token=>name.includes(token));})){
        source='ESPN public athlete directory';
        const lastName=query.split(/\s+/).slice(-1)[0];
        // Search active athletes first, then include inactive/historical athletes if needed.
        for(const activeFilter of ['&active=true','']){
          try{
            const directory=await espnCoreGet('/v2/sports/basketball/leagues/nba/athletes?limit=100&lastName='+encodeURIComponent(lastName)+activeFilter);
            const refs=Array.isArray(directory.items)?directory.items:Array.isArray(directory.athletes)?directory.athletes:[];
            const resolved=(await Promise.all(refs.slice(0,60).map(async item=>{
              if(!item||!item.$ref)return item;
              try{const ref=new URL(item.$ref);if(ref.hostname!=='sports.core.api.espn.com')return null;return await espnCoreGet(ref.pathname+ref.search);}catch(_){return null;}
            }))).filter(Boolean);
            items.push(...resolved);
            if(items.some(item=>{const name=String(item.displayName||item.fullName||item.name||'').toLowerCase();return query.toLowerCase().split(/\s+/).filter(Boolean).every(token=>name.includes(token));}))break;
          }catch(_){upstreamFailures++;}
        }
      }
      const seen=new Set();
      const players=items.map(item=>{
        const refMatch=item.$ref&&item.$ref.match(/athletes\/(\d+)/);
        const numericId=String(item.id||'').match(/^\d+$/)||String(item.uid||'').match(/(?:^|~)a:(\d+)/)||refMatch||String(item.uid||'').match(/(\d+)$/);
        const id=String(numericId?(numericId[1]||numericId[0]):'');
        const name=item.displayName||item.fullName||item.name||item.description||[item.firstName,item.lastName].filter(Boolean).join(' ');
        const position=item.position&&typeof item.position==='object'?(item.position.abbreviation||item.position.name):item.position||null;
        const team=item.team||item.teamName||null;
        return {id,first_name:item.firstName||name.split(' ').slice(0,-1).join(' '),last_name:item.lastName||name.split(' ').slice(-1)[0]||'',display_name:name,position,team:team&&typeof team==='object'?{abbreviation:team.abbreviation||team.shortDisplayName||null,full_name:team.displayName||team.name||null}:team?{abbreviation:String(team),full_name:String(team)}:null};
      }).filter(p=>p.id&&p.display_name&&query.toLowerCase().split(/\s+/).filter(Boolean).every(token=>p.display_name.toLowerCase().includes(token))).filter(p=>{if(seen.has(p.id))return false;seen.add(p.id);return true;}).slice(0,15);
      if(!players.length)return send(res,upstreamFailures>=3?503:404,{error:upstreamFailures>=3?'espn_search_unavailable':'player_not_found',message:upstreamFailures>=3?'ESPN player search is temporarily unavailable. Please try again shortly.':'No matching NBA player was found. Check the spelling or try the player’s full name.'});
      return send(res,200,{data:players,meta:{source,count:players.length,provider:'ESPN',unofficial:true}});
    }catch(error){console.error('[COURTIQ] ESPN player search failed',{query,status:error.status||null,message:error.message||'unknown'});return send(res,error.status||502,{error:'espn_unavailable',message:error.message||'ESPN player search is temporarily unavailable.'});}
  }
  if(url.pathname.startsWith('/api/espn/players/')){
    const parts=url.pathname.split('/'),id=parts[4],kind=parts[5]||'profile';
    if(!/^\d+$/.test(id||''))return send(res,400,{error:'invalid_player_id'});
    const now=new Date();const defaultSeason=now.getUTCMonth()>=9?now.getUTCFullYear():now.getUTCFullYear()-1;const season=Number(url.searchParams.get('season')||defaultSeason);
    if(!Number.isInteger(season)||season<1946||season>new Date().getUTCFullYear()+1)return send(res,400,{error:'invalid_season'});
    try{
      if(kind==='stats'||kind==='games'){
        const suffix=kind==='stats'?'stats':'gamelog';
        const data=await espnGet('/apis/common/v3/sports/basketball/nba/athletes/'+id+'/'+suffix+'?season='+season+(kind==='stats'?'&seasontype=2':''));
        let normalized=[];
        if(kind==='stats'){
          const categories=Array.isArray(data.categories)?data.categories:[];
          const category=categories.find(item=>String(item.name||'').toLowerCase()==='general')||categories[0]||{};
          const labels=(category.labels||[]).map(label=>String(label).toUpperCase());
          const totals=category.totals||[];
          const values={};labels.forEach((label,index)=>values[label]=totals[index]??null);
          const numberFrom=value=>{if(value===null||value===undefined||value==='')return null;const n=Number(value);return Number.isFinite(n)?n:null;};
          normalized=[{
            season,
            games_played:numberFrom(values.GP),games_started:numberFrom(values.GS),min:numberFrom(values.MIN),
            pts:numberFrom(values.PTS),reb:numberFrom(values.REB),ast:numberFrom(values.AST),
            stl:numberFrom(values.STL),blk:numberFrom(values.BLK),turnover:numberFrom(values.TO),
            fg_pct:numberFrom(values['FG%']),fg3_pct:numberFrom(values['3P%']),ft_pct:numberFrom(values['FT%'])
          }].filter(row=>row.games_played!==null&&row.games_played>=1&&row.games_played<=100);
          if(!normalized.length){
            const logData=await espnGet('/apis/common/v3/sports/basketball/nba/athletes/'+id+'/gamelog?season='+season);
            const logCategories=[...(Array.isArray(logData.categories)?logData.categories:[]),...(Array.isArray(logData.seasonTypes)?logData.seasonTypes.flatMap(type=>type.categories||[]):[])];
            const rowsById=new Map();
            for(const logCategory of logCategories){
              const logLabels=(logCategory.labels||logData.labels||[]).map(label=>String(label).toUpperCase());
              for(const item of (logCategory.events||[])){
                const raw=Array.isArray(item.stats)?item.stats:[];
                const statValues={};logLabels.forEach((label,index)=>statValues[label]=raw[index]??null);
                const numberFromLog=value=>{if(value===null||value===undefined||value==='')return null;const match=String(value).match(/^-?\d+(?:\.\d+)?/);return match?Number(match[0]):null;};
                const field=(...keys)=>{for(const key of keys){if(statValues[key]!==undefined)return numberFromLog(statValues[key]);}return null;};
                const row={pts:field('PTS','POINTS'),reb:field('REB','REBOUNDS'),ast:field('AST','ASSISTS'),stl:field('STL','STEALS'),blk:field('BLK','BLOCKS'),turnover:field('TO','TOV','TURNOVERS'),min:field('MIN','MINUTES')};
                const key=String(item.eventId||JSON.stringify(row));
                if(!rowsById.has(key)&&typeof row.pts==='number'&&typeof row.reb==='number'&&typeof row.ast==='number')rowsById.set(key,row);
              }
            }
            const gameRows=[...rowsById.values()];
            if(gameRows.length){
              const average=key=>{const values=gameRows.map(row=>row[key]).filter(value=>typeof value==='number'&&Number.isFinite(value));return values.length?values.reduce((sum,value)=>sum+value,0)/values.length:null;};
              normalized=[{season,games_played:gameRows.length,games_started:null,min:average('min'),pts:average('pts'),reb:average('reb'),ast:average('ast'),stl:average('stl'),blk:average('blk'),turnover:average('turnover'),fg_pct:null,fg3_pct:null,ft_pct:null}];
            }
          }
        }else{
          const events=data.events&&typeof data.events==='object'?data.events:{};
          const seasonTypes=Array.isArray(data.seasonTypes)?data.seasonTypes:[];
          const logCategories=[...(Array.isArray(data.categories)?data.categories:[]),...seasonTypes.flatMap(type=>type.categories||[])];
          const numberFrom=value=>{if(value===null||value===undefined||value==='')return null;const match=String(value).match(/^-?\d+(?:\.\d+)?/);return match?Number(match[0]):null;};
          const rowsById=new Map();
          for(const category of logCategories){
            const labels=(category.labels||data.labels||[]).map(label=>String(label).toUpperCase());
            for(const item of (category.events||[])){
              const eventId=String(item.eventId||item.id||'');
              const meta=events[eventId]||Object.values(events).find(event=>event&&String(event.id||event.eventId||event.uid||'').split('/').pop()===eventId)||item.event||{};
              const raw=Array.isArray(item.stats)?item.stats:[];
              const values={};labels.forEach((label,index)=>values[label]=raw[index]??null);
              const three=String(values['3PT']||'').match(/^(\d+)/);
              const field=(...keys)=>{for(const key of keys){if(values[key]!==undefined)return numberFrom(values[key]);}return null;};
              const opponent=meta.opponent&&typeof meta.opponent==='object'?meta.opponent:{};
              const date=meta.gameDate||meta.date||meta.eventDate||meta.startDate||meta.startTime||meta.competitions?.[0]?.date||meta.event?.date||meta.competitions?.[0]?.competitors?.[0]?.date||item.gameDate||item.date||item.eventDate||item.startDate||item.event?.date||null;
              const row={
                id:String(item.eventId||meta.id||''),
                min:field('MIN','MINUTES'),pts:field('PTS','POINTS'),reb:field('REB','REBOUNDS'),
                ast:field('AST','ASSISTS'),stl:field('STL','STEALS'),blk:field('BLK','BLOCKS'),
                fg3m:three?Number(three[1]):field('3PM','FG3M'),
                turnover:field('TO','TOV','TURNOVERS'),
                game:{date,opponent_abbreviation:opponent.abbreviation||meta.opponentAbbreviation||meta.opponentDisplayName||null,
                  opponent:{id:opponent.id||null,abbreviation:opponent.abbreviation||null},
                  gameResult:meta.gameResult||meta.result||null,homeAway:String(meta.homeAway||meta.home_away||'').toLowerCase()}
              };
              const key=row.id||String(date||'')+'|'+String(row.pts)+'|'+String(row.reb)+'|'+String(row.ast);
              if(!rowsById.has(key))rowsById.set(key,row);
            }
          }
          const rows=[...rowsById.values()];
          const validRows=rows.filter(row=>['pts','reb','ast','stl','blk','fg3m','turnover'].some(key=>typeof row[key]==='number'));
          const allDated=validRows.length>0&&validRows.every(row=>row.game.date&&Number.isFinite(new Date(row.game.date).getTime()));
          normalized=validRows.map((row,index)=>({...row,_providerOrder:index})).sort((x,y)=>{
            if(allDated)return new Date(y.game.date)-new Date(x.game.date);
            return y._providerOrder-x._providerOrder;
          }).map(({_providerOrder,...row})=>row);
        }
        return send(res,200,{data:normalized,meta:{provider:'ESPN',source:'ESPN public athlete '+suffix,player_id:id,season,unofficial:true,count:normalized.length}});
      }
      if(kind!=='profile')return send(res,404,{error:'unknown_player_resource',allowed:['profile','stats','games']});
      const data=await espnGet('/apis/common/v3/sports/basketball/nba/athletes/'+id+'/overview');
      const snapshot=data.statistics?{labels:data.statistics.labels||[],names:data.statistics.names||[],values:data.statistics.values||[],displayValues:data.statistics.displayValues||[]}:null;
      return send(res,200,{data,summary:snapshot,meta:{provider:'ESPN',source:'ESPN public athlete overview',player_id:id,unofficial:true}});
    }catch(error){console.error('[COURTIQ] ESPN player data failed',{kind,id,season,status:error.status||null,message:error.message||'unknown'});return send(res,error.status||502,{error:'espn_unavailable',message:error.message||'ESPN player data is temporarily unavailable.'});}
  }
  if(url.pathname==='/api/nba/players'){
    const query=(url.searchParams.get('search')||'').trim().slice(0,80);
    if(query.length<2)return send(res,400,{error:'search_too_short',message:'Enter at least two characters.'});
    const year=new Date().getUTCMonth()>=9?new Date().getUTCFullYear():new Date().getUTCFullYear()-1;
    const season=year+'-'+String(year+1).slice(-2);
    try{
      const payload=await nbaStatsGet('commonallplayers?LeagueID=00&Season='+encodeURIComponent(season)+'&IsOnlyCurrentSeason=1&Counter=0');
      const set=nbaResultSet(payload),headers=set?.headers||[],rows=set?.rowSet||[];
      const players=rows.map(row=>Object.fromEntries(headers.map((key,index)=>[key,row[index]]))).filter(row=>String(row.DISPLAY_FIRST_LAST||'').toLowerCase().includes(query.toLowerCase()));
      return send(res,200,{data:players.map(row=>({id:String(row.PERSON_ID),first_name:row.DISPLAY_FIRST_LAST.split(' ').slice(0,-1).join(' '),last_name:row.DISPLAY_FIRST_LAST.split(' ').slice(-1)[0]||'',display_name:row.DISPLAY_FIRST_LAST,position:row.POSITION||null,team:row.TEAM_ABBREVIATION?{abbreviation:row.TEAM_ABBREVIATION,full_name:row.TEAM_NAME||null}:null,provider:'NBA_STATS'})),meta:{provider:'NBA Stats',source:'NBA.com commonallplayers',season,count:players.length,fetched_at:nbaStatsCache.get('https://stats.nba.com/stats/commonallplayers?LeagueID=00&Season='+encodeURIComponent(season)+'&IsOnlyCurrentSeason=1&Counter=0')?.fetchedAt||null,cache_ttl_seconds:120}});
    }catch(error){return send(res,error.status||502,{error:'nba_stats_unavailable',message:error.message||'NBA player directory is temporarily unavailable.'});}
  }
  if(url.pathname.startsWith('/api/nba/players/')&&url.pathname.endsWith('/games')){
    const id=url.pathname.split('/')[4],season=url.searchParams.get('season')||((new Date().getUTCMonth()>=9?new Date().getUTCFullYear():new Date().getUTCFullYear()-1)+'-'+String((new Date().getUTCMonth()>=9?new Date().getUTCFullYear():new Date().getUTCFullYear()-1)+1).slice(-2));
    if(!/^\d+$/.test(id||''))return send(res,400,{error:'invalid_player_id'});
    if(!/^\d{4}-\d{2}$/.test(season))return send(res,400,{error:'invalid_season'});
    try{
      const payload=await nbaStatsGet('playergamelog?PlayerID='+encodeURIComponent(id)+'&Season='+encodeURIComponent(season)+'&SeasonType=Regular%20Season');
      const set=nbaResultSet(payload),headers=set?.headers||[],rows=set?.rowSet||[];
      const data=rows.map(row=>Object.fromEntries(headers.map((key,index)=>[key,row[index]]) )).map(row=>{
        const matchup=String(row.MATCHUP||''),opponent=(matchup.match(/(?:vs\.|@)\s*([A-Z]{2,3})$/)||[])[1]||null;
        const numeric=(key)=>row[key]===null||row[key]===undefined||row[key]===''?null:Number.isFinite(Number(row[key]))?Number(row[key]):null;
        return {id:String(row.Game_ID||''),min:row.MIN??null,pts:numeric('PTS'),reb:numeric('REB'),ast:numeric('AST'),stl:numeric('STL'),blk:numeric('BLK'),fg3m:numeric('FG3M'),fg_pct:numeric('FG_PCT'),fg3_pct:numeric('FG3_PCT'),turnover:numeric('TOV'),fgm:numeric('FGM'),fga:numeric('FGA'),ftm:numeric('FTM'),fta:numeric('FTA'),plus_minus:numeric('PLUS_MINUS'),game:{date:row.GAME_DATE||null,opponent_abbreviation:opponent,opponent:{abbreviation:opponent},homeAway:matchup.includes('vs.')?'home':'away',result:row.WL||null}};
      }).filter(row=>row.game.date);
      return send(res,200,{data,meta:{provider:'NBA Stats',source:'NBA.com playergamelog',player_id:id,season,count:data.length,unofficial:true,fetched_at:nbaStatsCache.get('https://stats.nba.com/stats/playergamelog?PlayerID='+encodeURIComponent(id)+'&Season='+encodeURIComponent(season)+'&SeasonType=Regular%20Season')?.fetchedAt||null,cache_ttl_seconds:120}});
    }catch(error){return send(res,error.status||502,{error:'nba_stats_unavailable',message:error.message||'NBA player game log is temporarily unavailable.'});}
  }
  if(url.pathname.startsWith('/api/nba/players/')&&url.pathname.endsWith('/props')){
    const id=url.pathname.split('/')[4];
    const season=url.searchParams.get('season')||((new Date().getUTCMonth()>=9?new Date().getUTCFullYear():new Date().getUTCFullYear()-1)+'-'+String((new Date().getUTCMonth()>=9?new Date().getUTCFullYear():new Date().getUTCFullYear()-1)+1).slice(-2));
    const stat=(url.searchParams.get('stat')||'pts').trim().toLowerCase();
    const lineText=url.searchParams.get('line')||'',line=Number(lineText);
    if(!/^\d+$/.test(id||''))return send(res,400,{error:'invalid_player_id'});
    if(!/^\d{4}-\d{2}$/.test(season))return send(res,400,{error:'invalid_season'});
    if(!['pts','reb','ast','fg3m','pra'].includes(stat))return send(res,400,{error:'invalid_stat',allowed:['pts','reb','ast','fg3m','pra']});
    if(lineText.trim()===''||!Number.isFinite(line)||line<0)return send(res,400,{error:'invalid_line',message:'Provide a non-negative numeric prop line.'});
    try{
      const payload=await nbaStatsGet('playergamelog?PlayerID='+encodeURIComponent(id)+'&Season='+encodeURIComponent(season)+'&SeasonType=Regular%20Season');
      const set=nbaResultSet(payload),headers=set?.headers||[],rows=set?.rowSet||[];
      const data=rows.map(row=>Object.fromEntries(headers.map((key,index)=>[key,row[index]]))).map(row=>{
        const numeric=key=>row[key]===null||row[key]===undefined||row[key]===''?null:Number.isFinite(Number(row[key]))?Number(row[key]):null;
        return {pts:numeric('PTS'),reb:numeric('REB'),ast:numeric('AST'),fg3m:numeric('FG3M'),game:{date:row.GAME_DATE||null}};
      }).filter(row=>row.game.date);
      const analysis=analyzePropRows(data,{stat,line});
      return send(res,200,{data:analysis,meta:{provider:'NBA Stats',source:'NBA.com playergamelog',player_id:id,season,stat,line,count:data.length,unofficial:true,fetched_at:nbaStatsCache.get('https://stats.nba.com/stats/playergamelog?PlayerID='+encodeURIComponent(id)+'&Season='+encodeURIComponent(season)+'&SeasonType=Regular%20Season')?.fetchedAt||null,cache_ttl_seconds:120}});
    }catch(error){return send(res,error.status||502,{error:'nba_stats_unavailable',message:error.message||'NBA player prop history is temporarily unavailable.'});}
  }
  if(url.pathname==='/api/espn/nfl/games'){
    const startDate=url.searchParams.get('start_date')||new Date().toISOString().slice(0,10);
    const endDate=url.searchParams.get('end_date')||startDate;
    const validDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(value))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
    if(!validDate(startDate)||!validDate(endDate)||endDate<startDate)return send(res,400,{error:'invalid_date_range'});
    const span=(Date.parse(endDate+'T00:00:00Z')-Date.parse(startDate+'T00:00:00Z'))/86400000;
    if(span>6)return send(res,400,{error:'date_range_too_large'});
    try{
      const events=[];
      for(let day=0;day<=span;day++){
        const date=new Date(Date.parse(startDate+'T00:00:00Z')+day*86400000).toISOString().slice(0,10);
        const compact=date.replace(/-/g,'');
        const payload=await espnSiteGet('/apis/site/v2/sports/football/nfl/scoreboard?dates='+compact);
        for(const event of (payload.events||[])){
          const competition=event.competitions?.[0]||{},competitors=competition.competitors||[];
          const home=competitors.find(x=>x.homeAway==='home')||{},away=competitors.find(x=>x.homeAway==='away')||{};
          const teamName=x=>x.team?.displayName||x.team?.shortDisplayName||x.team?.name||null;
          const score=x=>x.score===undefined||x.score===null?null:Number.isFinite(Number(x.score))?Number(x.score):x.score;
          const status=event.status||{},type=status.type||{};
          events.push({id:String(event.id),date:event.date||date,datetime:event.date||null,home_team:teamName(home),visitor_team:teamName(away),home_score:score(home),visitor_score:score(away),home_team_id:home.team?.id||null,visitor_team_id:away.team?.id||null,status:type.shortDetail||type.description||'Scheduled',status_state:type.state||null,state:type.state||null,period:status.period||null,time:status.displayClock||null,venue:competition.venue?.fullName||null,postponed:String(type.name||'').toLowerCase().includes('postponed'),league:'NFL',sport:'football',provider:'ESPN'});
        }
      }
      const scoreCache=espnCache.get('https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates='+startDate.replace(/-/g,''));
      return send(res,200,{data:events,meta:{provider:'ESPN',source:'ESPN public NFL scoreboard',fetched_at:scoreCache?.fetchedAt||null,cache_ttl_seconds:30,start_date:startDate,end_date:endDate,totalReturned:events.length,unofficial:true}});
    }catch(error){return send(res,error.status||502,{error:'nfl_scoreboard_unavailable',message:error.message||'ESPN NFL scoreboard unavailable.'});}
  }
  if(url.pathname.startsWith('/api/espn/')&&url.pathname.endsWith('/summary')){
    const parts=url.pathname.split('/');
    const league=parts[3],eventId=parts[5];
    const sportPath=league==='nba'?'basketball/nba':league==='nfl'?'football/nfl':null;
    if(!sportPath)return send(res,404,{error:'unsupported_league'});
    if(!/^\d+$/.test(eventId||''))return send(res,400,{error:'invalid_event_id'});
    try{
      const payload=await espnSiteGet('/apis/site/v2/sports/'+sportPath+'/summary?event='+encodeURIComponent(eventId));
      const competition=payload.header?.competitions?.[0]||payload.boxscore?.teams||{};
      const players=[];
      for(const teamGroup of (payload.boxscore?.players||[])){
        const team=teamGroup.team||{};
        for(const category of (teamGroup.statistics||[])){
          const labels=category.labels||[];
          for(const athlete of (category.athletes||[])){
            const stats=athlete.stats||[];
            const values=Object.fromEntries(labels.map((label,index)=>[String(label).toLowerCase().replace(/[^a-z0-9]+/g,'_'),stats[index]??null]));
            players.push({player:{id:athlete.athlete?.id||null,name:athlete.athlete?.displayName||athlete.athlete?.fullName||null,position:athlete.athlete?.position?.abbreviation||null},team:{id:team.id||null,name:team.displayName||team.name||null,abbreviation:team.abbreviation||null},category:category.name||category.displayName||null,...values});
          }
        }
      }
      const header=payload.header||{},comp=header.competitions?.[0]||{};
      return send(res,200,{data:players,game:{id:eventId,status:comp.status?.type?.shortDetail||comp.status?.type?.description||null,period:comp.status?.period||null,clock:comp.status?.displayClock||null,competitors:(comp.competitors||[]).map(x=>({team:x.team?.displayName||null,score:x.score??null,homeAway:x.homeAway||null}))},meta:{provider:'ESPN',source:'ESPN event summary box score',fetched_at:new Date().toISOString(),count:players.length,unofficial:true,note:players.length?'Provider returned box-score player rows.':'No player box-score rows returned; game may not have started or provider has not published stats.'}});
    }catch(error){return send(res,error.status||502,{error:'live_boxscore_unavailable',message:error.message||'Live box score unavailable.'});}
  }
  if(url.pathname==='/api/espn/games'||url.pathname==='/api/espn/nba/games'){
    const startDate=url.searchParams.get('start_date')||new Date().toISOString().slice(0,10);
    const endDate=url.searchParams.get('end_date')||startDate;
    const validDate=value=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;const d=new Date(value+'T00:00:00Z');return !Number.isNaN(d.getTime())&&d.toISOString().slice(0,10)===value;};
    if(!validDate(startDate)||!validDate(endDate)||endDate<startDate)return send(res,400,{error:'invalid_date_range',message:'Use valid YYYY-MM-DD dates with end_date on or after start_date.'});
    const span=(Date.parse(endDate+'T00:00:00Z')-Date.parse(startDate+'T00:00:00Z'))/86400000;
    if(span>6)return send(res,400,{error:'date_range_too_large',message:'Request up to 7 days at a time.'});
    try{
      const events=[];
      for(let day=0;day<=span;day++){
        const date=new Date(Date.parse(startDate+'T00:00:00Z')+day*86400000).toISOString().slice(0,10);
        const compact=date.replace(/-/g,'');
        const payload=await espnSiteGet('/apis/site/v2/sports/basketball/nba/scoreboard?dates='+compact);
        for(const event of (payload.events||[])){
          const competition=event.competitions?.[0]||{},competitors=competition.competitors||[];
          const home=competitors.find(x=>x.homeAway==='home')||{},away=competitors.find(x=>x.homeAway==='away')||{};
          const teamName=x=>x.team?.displayName||x.team?.shortDisplayName||x.team?.name||null;
          const score=x=>x.score===undefined||x.score===null?null:Number.isFinite(Number(x.score))?Number(x.score):x.score;
          const status=event.status||{},type=status.type||{};
          events.push({id:String(event.id),date:event.date||date,datetime:event.date||null,
            home_team:teamName(home),visitor_team:teamName(away),home_score:score(home),visitor_score:score(away),
            home_team_id:home.team?.id||null,visitor_team_id:away.team?.id||null,
            home_quarters:(home.linescores||[]).map(x=>x.displayValue??x.value??null),
            visitor_quarters:(away.linescores||[]).map(x=>x.displayValue??x.value??null),
            status:type.shortDetail||type.description||status.displayClock||'Scheduled',
            status_state:type.state||null,state:type.state||null,period:status.period||null,time:status.displayClock||null,
            venue:competition.venue?.fullName||competition.venue?.address?.city||null,
            postponed:String(type.name||'').toLowerCase().includes('postponed'),
            league:'NBA',sport:'basketball',provider:'ESPN'});
        }
      }
      events.sort((a,b)=>String(a.datetime||a.date).localeCompare(String(b.datetime||b.date)));
      const scoreCache=espnCache.get('https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates='+startDate.replace(/-/g,''));
      return send(res,200,{data:events,meta:{provider:'ESPN',source:'ESPN public NBA scoreboard',fetched_at:scoreCache?.fetchedAt||new Date().toISOString(),cache_ttl_seconds:30,start_date:startDate,end_date:endDate,totalReturned:events.length,complete:true,unofficial:true,integrity_note:'Schedule times are provider-supplied UTC timestamps rendered in the viewer’s local timezone. A successful refresh confirms feed delivery, not that every game status is instantaneous.'}});
    }catch(error){
      // ESPN's public scoreboard can intermittently deny requests from cloud hosts.
      // Fall back to the already-configured BALLDONTLIE schedule feed rather than
      // returning a broken scoreboard to the app.
      const params=new URLSearchParams({start_date:startDate,end_date:endDate,per_page:'100'});
      const fallback=await bdl('/games?'+params.toString());
      if(fallback.error){
        return send(res,error.status||502,{
          error:'scoreboard_providers_unavailable',
          message:'ESPN denied the scoreboard request and the BALLDONTLIE fallback was unavailable.',
          providers:{espn:{status:error.status||502,message:error.message||'ESPN unavailable'},balldontlie:fallback.error},
          fallback_status:fallback.status||null
        });
      }
      const fallbackEvents=(Array.isArray(fallback.data)?fallback.data:[]).map(game=>{
        const home=game.home_team||{},away=game.visitor_team||{};
        return {
          id:String(game.id),date:game.date||null,datetime:game.datetime||game.date||null,
          home_team:home.full_name||home.name||'TBD',
          visitor_team:away.full_name||away.name||'TBD',
          home_score:game.home_team_score??null,visitor_score:game.visitor_team_score??null,
          home_team_id:home.id??null,visitor_team_id:away.id??null,
          home_quarters:['home_q1','home_q2','home_q3','home_q4','home_ot1','home_ot2','home_ot3'].map(key=>game[key]??null).filter(value=>value!==null),
          visitor_quarters:['visitor_q1','visitor_q2','visitor_q3','visitor_q4','visitor_ot1','visitor_ot2','visitor_ot3'].map(key=>game[key]??null).filter(value=>value!==null),
          status:game.status||'Scheduled',status_state:game.status_state||null,
          state:game.status_state||null,period:game.period??null,time:game.time||null,
          venue:game.venue?.name||game.venue_name||game.venue||null,
          postponed:Boolean(game.postponed),league:'NBA',sport:'basketball',provider:'BALLDONTLIE'
        };
      }).sort((a,b)=>String(a.datetime||a.date).localeCompare(String(b.datetime||b.date)));
      return send(res,200,{data:fallbackEvents,meta:{
        provider:'BALLDONTLIE',source:'BALLDONTLIE NBA scoreboard fallback',
        start_date:startDate,end_date:endDate,totalReturned:fallbackEvents.length,
        fetched_at:new Date().toISOString(),cache_ttl_seconds:20,complete:true,unofficial:false,fallback:true,primary_provider_error:error.status||502,integrity_note:'Backup schedule feed. Times are provider-supplied UTC timestamps rendered in the viewer local timezone; zero placeholder scores are not displayed as live scores.'
      }});
    }
  }
  if(url.pathname==='/api/espn/summary'){
    const event=(url.searchParams.get('event')||'').trim();
    if(!/^\\d{5,15}$/.test(event))return send(res,400,{error:'invalid_event_id',message:'Provide a valid ESPN NBA event ID.'});
    try{
      const fetchedAt=new Date().toISOString();
      const data=await espnFreshSiteGet('/apis/site/v2/sports/basketball/nba/summary?event='+encodeURIComponent(event),12000);
      return send(res,200,{data,meta:{provider:'ESPN',source:'ESPN public NBA game summary/boxscore',event_id:event,fetched_at:fetchedAt,cache_ttl_seconds:12,unofficial:true}});
    }catch(error){console.error('[COURTIQ] ESPN game summary failed',{event,status:error.status||null,message:error.message||'unknown'});return send(res,error.status||502,{error:'espn_summary_unavailable',message:error.message||'ESPN game summary is temporarily unavailable.'});}
  }
  if(url.pathname==='/api/espn/injuries'){
    try{
      const data=await espnFreshSiteGet('/apis/site/v2/sports/basketball/nba/injuries',60000);
      const teams=Array.isArray(data.items)?data.items:Array.isArray(data.teams)?data.teams:[];
      const cache=espnCache.get('https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba/injuries');
      return send(res,200,{data,meta:{provider:'ESPN',source:'ESPN public NBA league injury feed',fetched_at:cache?.fetchedAt||null,cache_ttl_seconds:60,team_records_returned:teams.length,official_nba_report:false,unofficial:true,integrity_note:'A missing team/player entry is unknown, not confirmation that the player is healthy. Verify game-day availability against the NBA official injury report.'}});
    }catch(error){console.error('[COURTIQ] ESPN injury feed failed',{status:error.status||null,message:error.message||'unknown'});return send(res,error.status||502,{error:'espn_injuries_unavailable',message:error.message||'ESPN injury data is temporarily unavailable.'});}
  }
  if(url.pathname==='/api/espn/nfl/injuries'){
    try{
      const data=await espnFreshSiteGet('/apis/site/v2/sports/football/nfl/injuries',60000);
      const teams=Array.isArray(data.items)?data.items:Array.isArray(data.teams)?data.teams:[];
      const cache=espnCache.get('https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/injuries');
      return send(res,200,{data,meta:{provider:'ESPN',source:'ESPN public NFL league injury feed',fetched_at:cache?.fetchedAt||new Date().toISOString(),cache_ttl_seconds:60,team_records_returned:teams.length,official_nfl_report:false,unofficial:true,integrity_note:'This public feed is not the official NFL game-status report. Missing players are unknown, not confirmation that they are healthy. Verify final availability before kickoff.'}});
    }catch(error){console.error('[COURTIQ] ESPN NFL injury feed failed',{status:error.status||null,message:error.message||'unknown'});return send(res,error.status||502,{error:'espn_nfl_injuries_unavailable',message:error.message||'ESPN NFL injury data is temporarily unavailable.'});}
  }
  if(url.pathname.startsWith('/api/intelligence/props/')){
    const id=url.pathname.split('/')[4];
    const stat=(url.searchParams.get('stat')||'pts').trim().toLowerCase();
    const lineText=url.searchParams.get('line')||'';
    const line=Number(lineText);
    const season=Number(url.searchParams.get('season')||((new Date().getUTCMonth()>=9?new Date().getUTCFullYear():new Date().getUTCFullYear()-1)));
    if(!/^\d+$/.test(id||''))return send(res,400,{error:'invalid_player_id'});
    if(!['pts','reb','ast','fg3m','pra'].includes(stat))return send(res,400,{error:'invalid_stat',allowed:['pts','reb','ast','fg3m','pra']});
    if(lineText.trim()===''||!Number.isFinite(line)||line<0)return send(res,400,{error:'invalid_line',message:'Provide a non-negative numeric prop line.'});
    if(!Number.isInteger(season)||season<1946||season>new Date().getUTCFullYear()+1)return send(res,400,{error:'invalid_season'});
    try{
      const payload=await espnGet('/apis/common/v3/sports/basketball/nba/athletes/'+encodeURIComponent(id)+'/gamelog?season='+season);
      const rows=parseEspnBacktestRows(payload).reverse();
      const data=analyzePropRows(rows,{stat,line});
      return send(res,200,{data,meta:{provider:'ESPN',source:'ESPN public athlete game log',player_id:id,season,unofficial:true,fetched_at:new Date().toISOString()}});
    }catch(error){
      console.error('[COURTIQ] prop intelligence failed',{id,stat,season,message:error.message||'unknown'});
      return send(res,error.status||502,{error:'prop_analysis_unavailable',message:error.message||'Player prop analysis is temporarily unavailable.'});
    }
  }
  if(url.pathname==='/api/intelligence/build'&&req.method==='POST'){
    let body='';
    req.on('data',chunk=>{body+=chunk;if(body.length>4000)req.destroy();});
    req.on('end',async()=>{
      try{
        const request=JSON.parse(body||'{}');
        const clientId=String(request.clientId||'');
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientId))return send(res,400,{error:'history_session_required',message:'Refresh the page and try again.'});
        const mode=['safe','value'].includes(request.mode)?request.mode:'safe';
        const targetLegs=mode==='safe'?Math.max(2,Math.min(4,Math.floor(Number(request.legs)||3))):Math.max(1,Math.min(5,Math.floor(Number(request.legs)||2)));
        const eventResult=await oddsApiGet('/sports/basketball_nba/events',{});
        if(eventResult.error)return send(res,eventResult.status||503,{error:eventResult.error,message:eventResult.message||'Live NBA events are unavailable.'});
        const events=Array.isArray(eventResult.data)?eventResult.data:[];
        const seasonDefault=new Date().getUTCMonth()>=9?new Date().getUTCFullYear():new Date().getUTCFullYear()-1;
        const marketMap={player_points:'pts',player_rebounds:'reb',player_assists:'ast',player_threes:'fg3m',player_points_rebounds_assists:'pra'};
        const markets=Object.keys(marketMap).join(',');
        if(!events.length)return send(res,404,{error:'no_upcoming_events',message:'The live-odds provider returned no upcoming NBA events.'});
        const propProviderErrors=[];
        const providersUsed=new Set();
        if(eventResult.meta&&eventResult.meta.provider)providersUsed.add(eventResult.meta.provider);
        const checkedEvents=events.slice(0,6);
        const propResults=[];
        let eventsAttempted=0;
        for(const event of checkedEvents){
          eventsAttempted++;
          const odds=await oddsApiGet('/sports/basketball_nba/events/'+encodeURIComponent(event.id)+'/odds',{regions:'us',markets,oddsFormat:'american',dateFormat:'iso'});
          if(odds.error||!odds.data||typeof odds.data!=='object'){
            if(odds.error)propProviderErrors.push({eventId:String(event.id),error:odds.error,status:odds.status||null,message:odds.message||null});
            if(['odds_quota_exhausted','odds_provider_auth_failed','odds_provider_not_configured'].includes(odds.error))break;
            continue;
          }
          if(odds.meta&&odds.meta.provider)providersUsed.add(odds.meta.provider);
          const found=[];
          const oddsEvent=Array.isArray(odds.data)?odds.data[0]:odds.data;
          for(const book of (oddsEvent&&Array.isArray(oddsEvent.bookmakers)?oddsEvent.bookmakers:[])){
            for(const market of book.markets||[]){
              const stat=marketMap[market.key];if(!stat)continue;
              for(const outcome of market.outcomes||[]){
                if(!['over','under'].includes(String(outcome.name||'').toLowerCase())||!String(outcome.description||'').trim()||outcome.point===null||outcome.point===undefined||outcome.point===''||outcome.price===null||outcome.price===undefined||outcome.price===''||!Number.isFinite(Number(outcome.point))||!Number.isFinite(Number(outcome.price))||Number(outcome.price)===0)continue;
                found.push({player:String(outcome.description).trim(),stat,line:Number(outcome.point),direction:String(outcome.name).toLowerCase(),price:Number(outcome.price),book:book.title||book.key,eventId:event.id,matchup:(event.away_team||'')+' @ '+(event.home_team||'')});
              }
            }
          }
          propResults.push(found);
        }
        const unique=new Map();
        for(const item of propResults.flat()){
          const key=[item.player.toLowerCase(),item.stat,item.line,item.direction].join('|');
          const old=unique.get(key);
          if(!old||item.price>old.price)unique.set(key,item);
        }
        const raw=[...unique.values()].slice(0,90);
        if(!raw.length){
          const quotaError=propProviderErrors.find(item=>item.error==='odds_quota_exhausted');
          if(quotaError)return send(res,429,{error:'odds_quota_exhausted',message:'The live-odds provider quota was exhausted while checking NBA player props. No pick was generated.',meta:{eventsChecked:eventsAttempted,providerErrors:propProviderErrors.length}});
          const authError=propProviderErrors.find(item=>item.error==='odds_provider_auth_failed');
          if(authError)return send(res,401,{error:'odds_provider_auth_failed',message:'The live-odds provider rejected its configured API key. No pick was generated.',meta:{eventsChecked:checkedEvents.length,providerErrors:propProviderErrors.length}});
          if(propProviderErrors.length===checkedEvents.length&&propProviderErrors.length){
            const first=propProviderErrors[0];
            return send(res,first.status||502,{error:first.error||'odds_provider_error',message:first.message||'The live-odds provider could not return event player props.',meta:{eventsChecked:checkedEvents.length,providerErrors:propProviderErrors.length}});
          }
          return send(res,404,{error:'no_live_player_props',message:'No supported NBA player props were returned for upcoming events.',meta:{eventsChecked:eventsAttempted,providerErrors:propProviderErrors.length,providerErrorsByType:propProviderErrors.reduce((counts,item)=>{counts[item.error]=(counts[item.error]||0)+1;return counts;},{})}});
        }
        const scored=await Promise.all(raw.map(async item=>{
          try{
            const search=await espnGet('/apis/search/v2?query='+encodeURIComponent(item.player)+'&sport=basketball&limit=10');
            const athlete=espnAthleteItems(search).find(x=>{
              const name=String(x.displayName||x.fullName||x.name||'').trim().toLowerCase();
              return name===item.player.toLowerCase();
            })||espnAthleteItems(search)[0];
            if(!athlete)return null;
            const nbaLink=String(athlete.link&&athlete.link.web||'').match(/\/nba\/player\/_\/id\/(\d+)/i);
            const uidMatch=String(athlete.uid||'').match(/~a:(\d+)/i);
            const refMatch=String(athlete.$ref||'').match(/athletes\/(\d+)/);
            const id=(nbaLink&&nbaLink[1])||(uidMatch&&uidMatch[1])||(refMatch&&refMatch[1])||(/^\d+$/.test(String(athlete.id||''))?String(athlete.id):'');
            if(!id)return null;
            const logs=await espnGet('/apis/common/v3/sports/basketball/nba/athletes/'+id+'/gamelog?season='+seasonDefault);
            const rows=parseEspnBacktestRows(logs).reverse();
            const analysis=analyzePropRows(rows,{stat:item.stat,line:item.line});
            const recent=analysis.windows&&analysis.windows.last10;
            const season=analysis.windows&&analysis.windows.season;
            const sample=season&&season.games>=20?season:null;
            if(!sample)return null;
            const hitRate=item.direction==='over'?sample.overRate:sample.underRate;
            if(!Number.isFinite(hitRate))return null;
            const implied=item.price>0?100/(1+item.price/100):100/(1+100/Math.abs(item.price));
            const edge=hitRate-implied;
            const recentDirectionRate=item.direction==='over'?recent?.overRate:recent?.underRate;
            return {...item,playerId:id,hitRate:Number(hitRate.toFixed(2)),sample:sample.games,average:Number(sample.average.toFixed(2)),last5Games:analysis.windows?.last5?.games||0,last5HitRate:Number.isFinite(item.direction==='over'?analysis.windows?.last5?.overRate:analysis.windows?.last5?.underRate)?Number((item.direction==='over'?analysis.windows.last5.overRate:analysis.windows.last5.underRate).toFixed(2)):null,last10Games:recent?.games||0,last10HitRate:Number.isFinite(recentDirectionRate)?Number(recentDirectionRate.toFixed(2)):null,impliedPct:Number(implied.toFixed(2)),edgePct:Number(edge.toFixed(2)),window:sample===recent?'last10':'season'};
          }catch(_){return null;}
        }));
        const valid=scored.filter(Boolean);
        if(!valid.length)return send(res,502,{error:'player_history_unavailable',message:'Live props were found, but matching ESPN player histories could not be verified. No picks were invented.'});
        valid.sort((a,b)=>mode==='value'?(b.edgePct-a.edgePct||b.sample-a.sample):(b.hitRate-a.hitRate||b.sample-a.sample));
        const chosen=[],seenPlayers=new Set(),seenSafeMatchups=new Set();
        for(const pick of valid){
          if(chosen.length>=targetLegs)break;
          if(seenPlayers.has(pick.playerId))continue;
          const matchupKey=String(pick.matchup||pick.eventId||'').trim().toLowerCase();
          if(mode==='safe'&&matchupKey&&seenSafeMatchups.has(matchupKey))continue;
          if(mode==='safe'&&(pick.sample<20||pick.hitRate<80||pick.edgePct<5||pick.price<-180||pick.price>-110||pick.last5Games<5||pick.last5HitRate<80||!Number.isFinite(pick.last5HitRate)||pick.last10Games<8||!Number.isFinite(pick.last10HitRate)||pick.last10HitRate<70))continue;
          if(mode==='value'&&(pick.sample<10||pick.edgePct<3))continue;
          seenPlayers.add(pick.playerId);
          if(mode==='safe'&&matchupKey)seenSafeMatchups.add(matchupKey);
          chosen.push(pick);
        }
        const screenDiagnostics=mode==='safe'?{
          candidates:valid.length,
          uniquePlayers:new Set(valid.map(p=>p.playerId)).size,
          seasonSample20:valid.filter(p=>p.sample>=20).length,
          seasonHitRate80:valid.filter(p=>p.hitRate>=80).length,
          last5HitRate80:valid.filter(p=>p.last5Games>=5&&Number.isFinite(p.last5HitRate)&&p.last5HitRate>=80).length,
          last10HitRate70:valid.filter(p=>p.last10Games>=8&&Number.isFinite(p.last10HitRate)&&p.last10HitRate>=70).length,
          priceRange:valid.filter(p=>p.price>=-180&&p.price<=-110).length,
          edge5:valid.filter(p=>p.edgePct>=5).length,
          allSingleLegRules:valid.filter(p=>p.sample>=20&&p.hitRate>=80&&p.edgePct>=5&&p.price>=-180&&p.price<=-110&&p.last5Games>=5&&Number.isFinite(p.last5HitRate)&&p.last5HitRate>=80&&p.last10Games>=8&&Number.isFinite(p.last10HitRate)&&p.last10HitRate>=70).length
        }:null;
        if(chosen.length<targetLegs){
          const nearMissCandidates=[];
          if(mode==='safe'){
            const ranked=valid.map(p=>{
              const matchupKey=String(p.matchup||p.eventId||'').trim().toLowerCase();
              const matchupAvailable=!matchupKey||!seenSafeMatchups.has(matchupKey);
              const checks=[
                {key:'season_sample',label:'20+ season games',pass:p.sample>=20},
                {key:'season_rate',label:'80% season hit rate',pass:p.hitRate>=80},
                {key:'last5_rate',label:'80% last-5 hit rate',pass:p.last5Games>=5&&Number.isFinite(p.last5HitRate)&&p.last5HitRate>=80},
                {key:'last10_rate',label:'70% last-10 hit rate',pass:p.last10Games>=8&&Number.isFinite(p.last10HitRate)&&p.last10HitRate>=70},
                {key:'price_range',label:'Odds between -180 and -110',pass:p.price>=-180&&p.price<=-110},
                {key:'edge',label:'5%+ historical edge',pass:p.edgePct>=5},
                {key:'one_per_matchup',label:'Only one pick per matchup',pass:matchupAvailable}
              ];
              return {pick:p,checks,score:checks.filter(check=>check.pass).length};
            }).sort((a,b)=>b.score-a.score||b.pick.edgePct-a.pick.edgePct||b.pick.hitRate-a.pick.hitRate||b.pick.sample-a.pick.sample);
            const seenNearPlayers=new Set();
            for(const item of ranked){
              const p=item.pick;
              if(seenNearPlayers.has(p.playerId))continue;
              seenNearPlayers.add(p.playerId);
              nearMissCandidates.push({player:p.player,playerId:p.playerId,stat:p.stat,direction:p.direction,line:p.line,price:p.price,book:p.book,matchup:p.matchup,sample:p.sample,hitRate:p.hitRate,last5Games:p.last5Games,last5HitRate:p.last5HitRate,last10Games:p.last10Games,last10HitRate:p.last10HitRate,edgePct:p.edgePct,checksPassed:item.score,checksTotal:item.checks.length,failedRules:item.checks.filter(check=>!check.pass).map(check=>check.label)});
              if(nearMissCandidates.length>=targetLegs)break;
            }
          }
          return send(res,422,{error:'insufficient_evidence',message:mode==='safe'?'No selection currently meets the strict safety screen. Review the near-miss candidates, but do not treat them as approved picks.':'Not enough props meet the requested evidence screen. Reduce the number of picks or try again later.',meta:{propsEvaluated:valid.length,qualifiedPicks:chosen.length,requestedPicks:targetLegs,eventsAvailable:events.length,eventsChecked:eventsAttempted,uniqueProps:unique.size,marketsChecked:Object.keys(marketMap).length,screenDiagnostics,nearMissCandidates,mode}});
        }
        const legs=chosen.map((p,index)=>({index:index+1,label:p.player+' '+p.stat.toUpperCase(),playerId:p.playerId,stat:p.stat,direction:p.direction,line:p.line,observedHitRate:p.hitRate,sample:p.sample,average:p.average,confidenceInterval95:null,price:p.price,book:p.book,matchup:p.matchup,impliedPct:p.impliedPct,edgePct:p.edgePct,window:p.window,last5HitRate:p.last5HitRate,last5Games:p.last5Games}));
        const data={mode,legs,legCount:legs.length,propsEvaluated:valid.length,source:[...providersUsed,'ESPN public game logs'].join(' + '),combinedHistoricalFrequencyOnlyPct:Number((legs.reduce((v,p)=>v*p.observedHitRate/100,1)*100).toFixed(3)),selectionPolicy:mode==='safe'?'Strict 2–4 leg screen; at least 20 season games; at least 80% season hit rate; at least 70% last-10 and 80% last-5 hit rate; at least 5 percentage points over market-implied probability; American price -180 to -110; no repeated player. If fewer than requested qualify, return NO BET rather than weakening the screen.':'Value screen; not a safety rating.',warnings:['Historical hit rates are descriptive, not calibrated future probabilities.','Safe mode requests 2–4 legs with at most one leg per matchup and no repeated player; it also requires at least 20 season games, 80% season hit rate, 80% last-5 hit rate, 70% last-10 hit rate, 5 percentage points over market-implied probability, and American odds between -180 and -110. If fewer than requested qualify, return NO BET rather than weakening the screen.','Different matchups reduce one source of shared game-script risk but do not make legs statistically independent. Combined historical frequencies are not calibrated parlay probabilities.','Player availability, starting status, minutes and sportsbook prices can change; independently verify before wagering.','No bet is preferred to a weak selection. No wager or parlay is guaranteed to win.']};
        const meta={provider:[...providersUsed,'ESPN'].join(' + '),fetchedAt:new Date().toISOString(),forecast:false,guarantee:false,mode,bookmakerPricesAreLive:true};
        const persistence=await predictionStore.save({data,meta},'ai_live_parlay_builder',clientId);
        return send(res,200,{data,meta,persistence});
      }catch(error){
        console.error('[COURTIQ] AI parlay builder failed',error.message||'unknown');
        return send(res,502,{error:'parlay_builder_failed',message:error.message||'The parlay builder could not complete.'});
      }
    });
    return;
  }
  if(url.pathname==='/api/intelligence/history'&&req.method==='GET'){
    const ownerToken=url.searchParams.get('client_id')||'';
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ownerToken))return send(res,401,{error:'history_session_required',message:'A valid browser history session is required.'});
    const result=await predictionStore.list(ownerToken,url.searchParams.get('limit'));
    if(!result.available)return send(res,503,{error:'prediction_history_unavailable',reason:result.reason,message:'Persistent prediction history is not available right now.'});
    return send(res,200,{data:result.rows,meta:{count:result.rows.length,limit:Math.max(1,Math.min(100,Math.floor(Number(url.searchParams.get('limit')))||30)),source:'COURTIQ PostgreSQL prediction history',sessionScoped:true}});
  }
  if(url.pathname==='/api/intelligence/parlay'&&req.method==='POST'){
    let body='';
    req.on('data',chunk=>{body+=chunk;if(body.length>20000)req.destroy();});
    req.on('end',async()=>{
      try{
        const payload=JSON.parse(body||'{}');
        const clientId=String(payload.clientId||'');
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientId))throw new TypeError('Browser history session is missing. Refresh the page and try again.');
        if(Array.isArray(payload.candidates)){
          const candidates=payload.candidates;
          if(candidates.length<2||candidates.length>8)return send(res,400,{error:'invalid_candidate_count',message:'Provide 2 to 8 player-prop candidates.'});
          const seasonDefault=new Date().getUTCMonth()>=9?new Date().getUTCFullYear():new Date().getUTCFullYear()-1;
          const built=await Promise.all(candidates.map(async(candidate,index)=>{
            if(!candidate||!/^\d+$/.test(String(candidate.playerId||'')))throw new TypeError('Candidate '+(index+1)+' needs a valid ESPN playerId.');
            const stat=String(candidate.stat||'pts').toLowerCase();
            if(!['pts','reb','ast','fg3m','pra'].includes(stat))throw new TypeError('Candidate '+(index+1)+' has an unsupported statistic.');
            const line=Number(candidate.line);
            if(!Number.isFinite(line)||line<0)throw new TypeError('Candidate '+(index+1)+' needs a valid non-negative line.');
            const season=Number(candidate.season||seasonDefault);
            if(!Number.isInteger(season)||season<1946||season>new Date().getUTCFullYear()+1)throw new TypeError('Candidate '+(index+1)+' has an invalid season.');
            const url='/apis/common/v3/sports/basketball/nba/athletes/'+encodeURIComponent(candidate.playerId)+'/gamelog?season='+season;
            const payload=await espnGet(url);
            const rows=parseEspnBacktestRows(payload).reverse();
            const analysis=analyzePropRows(rows,{stat,line});
            const leg=buildHistoricalLeg(candidate,analysis);
            return {...leg,playerId:String(candidate.playerId),stat,season,availableGames:analysis.sample};
          }));
          const evaluated=evaluateParlayLegs(built);
          const data={...evaluated,legs:evaluated.legs.map((leg,index)=>({...leg,playerId:built[index].playerId,stat:built[index].stat,season:built[index].season,availableGames:built[index].availableGames}))};
          const meta={source:'ESPN public player game logs',historicalOnly:true,calibratedProbability:false,guarantee:false,correlationAdjusted:false,fetched_at:new Date().toISOString()};
          const persistence=await predictionStore.save({data,meta},'historical_player_game_log_parlay',clientId);
          return send(res,200,{data,meta,persistence});
        }
        const data=evaluateParlayLegs(payload.legs);
        const meta={source:'user-supplied historical hit rates',forecast:false,guarantee:false};
        const persistence=await predictionStore.save({data,meta},'user_supplied_historical_parlay',clientId);
        return send(res,200,{data,meta,persistence});
      }catch(error){
        return send(res,400,{error:'invalid_parlay_request',message:error.message||'Provide valid parlay candidates.'});
      }
    });
    return;
  }
  if(url.pathname==='/api/odds/nba'){
    // The dashboard currently displays moneyline prices only. Requesting every
    // market and forwarding every bookmaker quote created a very large response
    // without adding visible information. Keep the live feed, but return only
    // the best US-region moneyline quote for each side plus the source count.
    const result=await oddsApiGet('/sports/basketball_nba/odds',{regions:'us',markets:'h2h',oddsFormat:'american',dateFormat:'iso'});
    if(result.error)return send(res,result.status||502,{error:result.error,message:result.message,provider_message:result.provider_message||null});
    const data=(Array.isArray(result.data)?result.data:[]).map(event=>{
      const best=new Map(),books=Array.isArray(event.bookmakers)?event.bookmakers:[];
      let latestUpdate=event.last_update||null;
      for(const book of books){
        for(const market of book.markets||[]){
          if(market.key!=='h2h')continue;
          for(const outcome of market.outcomes||[]){
            const name=String(outcome.name||'').trim(),price=Number(outcome.price);
            if(!name||!Number.isFinite(price))continue;
            const key=name.toLowerCase();
            const homeName=String(event.home_team||'').trim().toLowerCase(),awayName=String(event.away_team||'').trim().toLowerCase();
            if(key!==homeName&&key!==awayName)continue;
            const updated=market.last_update||book.last_update||null,prior=best.get(key);
            if(!prior||price>prior.price)best.set(key,{name,price,book:book.title||book.key||'Sportsbook',updated});
            if(updated&&(!latestUpdate||String(updated)>String(latestUpdate)))latestUpdate=updated;
          }
        }
      }
      const compactBooks=[...best.values()].map(item=>({title:item.book,last_update:item.updated,markets:[{key:'h2h',last_update:item.updated,outcomes:[{name:item.name,price:item.price}]}]}));
      return {id:event.id,sport_key:event.sport_key,commence_time:event.commence_time,home_team:event.home_team,away_team:event.away_team,last_update:latestUpdate,bookmakers_count:books.length,bookmakers:compactBooks};
    });
    return send(res,200,{...result,data,meta:{...result.meta,markets:['h2h'],regions:['us'],refresh_seconds:30,compact:true}});
  }
  if(url.pathname.startsWith('/api/odds/nba/events/')&&url.pathname.endsWith('/props')){
    const eventId=url.pathname.split('/')[5];
    if(!/^[a-zA-Z0-9_-]{1,80}$/.test(eventId||''))return send(res,400,{error:'invalid_event_id'});
    const allowed=new Set(['player_points','player_rebounds','player_assists','player_threes','player_points_rebounds_assists','player_points_rebounds','player_points_assists','player_rebounds_assists','player_points_alternate','player_rebounds_alternate','player_assists_alternate','player_threes_alternate','player_points_rebounds_assists_alternate']);
    const requested=(url.searchParams.get('markets')||'player_points,player_rebounds,player_assists,player_threes,player_points_rebounds_assists').split(',').map(x=>x.trim()).filter(Boolean);
    if(!requested.length||requested.length>8||requested.some(x=>!allowed.has(x)))return send(res,400,{error:'invalid_markets',allowed:[...allowed]});
    const result=await oddsApiGet('/sports/basketball_nba/events/'+encodeURIComponent(eventId)+'/odds',{regions:'us',markets:requested.join(','),oddsFormat:'american',dateFormat:'iso'});
    if(result.error)return send(res,result.status||502,{error:result.error,message:result.message,provider_message:result.provider_message||null});
    return send(res,200,{...result,meta:{...result.meta,markets:requested,regions:['us'],refresh_seconds:20}});
  }
  if(url.pathname==='/api/health') return send(res,200,{ok:true,service:'COURTIQ',timestamp:new Date().toISOString()});
  if(url.pathname==='/api/status') return send(res,200,{provider:'ESPN + BALLDONTLIE + The Odds API + PropLine',configured:Boolean(process.env.BALLDONTLIE_API_KEY),oddsConfigured:Boolean(process.env.THE_ODDS_API_KEY||process.env.PROPLINE_API_KEY),availableFeatures:['espn_player_search','espn_player_game_logs','espn_season_stats','espn_scoreboard','espn_injuries','player_directory','team_directory'],planDependentFeatures:['the_odds_api_live_nba_odds','the_odds_api_player_props','propline_live_nba_odds','propline_player_props','balldontlie_games','balldontlie_standings','balldontlie_season_averages','balldontlie_player_game_stats','balldontlie_injuries','balldontlie_player_props'],message:'ESPN public endpoints provide unofficial NBA player search, game logs, season stats, scoreboard, and injury data. Live NBA odds and player props use The Odds API with PropLine as a configured backup.'});
  if(url.pathname==='/api/test-provider'){
    if(!process.env.BALLDONTLIE_API_KEY) return send(res,503,{ok:false,error:'provider_not_configured',message:'Add BALLDONTLIE_API_KEY in Railway Variables.'});
    try {
      const result=await bdl('/teams?per_page=1');
      if(result.error) return send(res,result.status||502,{ok:false,...result,message:result.error==='provider_auth_failed'?'The provider rejected this key. Replace it in Railway Variables.':result.error==='plan_access_required'?'The provider account does not have access to this endpoint.':result.error==='rate_limited'?'Provider rate limit reached. Try again shortly.':result.error==='provider_timeout'?'The provider timed out. Try again shortly.':result.error==='provider_network_error'?'COURTIQ could not reach the provider. Try again shortly.':'The provider could not complete the test.'});
      return send(res,200,{ok:true,provider:'BALLDONTLIE',message:'Connection verified. NBA team-directory access is available; game feeds and advanced statistics are checked separately and may require a league subscription.',sampleTeams:(result.data||[]).length});
    } catch(error) {
      return send(res,504,{ok:false,error:'provider_timeout',message:'The provider did not respond in time. Try again.'});
    }
  }
  if(url.pathname==='/api/players'){
    if(!process.env.BALLDONTLIE_API_KEY) return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const search=(url.searchParams.get('search')||'').trim().slice(0,80);
    if(search.length<2) return send(res,400,{error:'search_too_short',message:'Enter at least two characters.'});
    const terms=search.split(/\s+/).filter(Boolean);
    const primary=await bdl('/players?search='+encodeURIComponent(search)+'&per_page=10');
    if(primary.error) return send(res,primary.status||502,primary);
    let players=Array.isArray(primary.data)?primary.data:[];
    // Some provider search versions treat a full name as one literal phrase.
    // Retry individual name parts only when the exact phrase returns no players.
    if(!players.length&&terms.length>1){
      const fallbacks=await Promise.all(terms.map(term=>bdl('/players?search='+encodeURIComponent(term)+'&per_page=25')));
      const failed=fallbacks.find(result=>result.error);
      if(failed&&!fallbacks.some(result=>Array.isArray(result.data)&&result.data.length))return send(res,failed.status||502,failed);
      const unique=new Map();
      for(const result of fallbacks)for(const player of (Array.isArray(result.data)?result.data:[]))unique.set(String(player.id),player);
      players=[...unique.values()].filter(player=>{
        const full=[player.first_name,player.last_name].filter(Boolean).join(' ').toLowerCase();
        return terms.every(term=>full.includes(term.toLowerCase()));
      }).slice(0,10);
    }
    return send(res,200,{data:players.map(p=>({id:p.id,first_name:p.first_name,last_name:p.last_name,position:p.position,team:p.team?{id:p.team.id,abbreviation:p.team.abbreviation,full_name:p.team.full_name}:null})),meta:{...(primary.meta||{}),fallback_used:!((primary.data||[]).length)&&terms.length>1}});
  }
  if(url.pathname==='/api/teams'){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const search=(url.searchParams.get('search')||'').trim();
    const params=new URLSearchParams({per_page:'100'});
    if(search)params.set('search',search);
    const result=await bdl('/teams?'+params.toString());
    if(result.error)return send(res,result.status||502,result);
    const rows=Array.isArray(result.data)?result.data:[];
    return send(res,200,{data:rows.map(t=>({id:t.id,abbreviation:t.abbreviation,full_name:t.full_name,city:t.city,name:t.name,conference:t.conference,division:t.division})),meta:{count:rows.length,source:'BALLDONTLIE teams'}});
  }
  if(url.pathname.startsWith('/api/teams/')&&url.pathname.endsWith('/players')){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const id=url.pathname.split('/')[3];
    if(!/^\d+$/.test(id))return send(res,400,{error:'invalid_team_id'});
    const params=new URLSearchParams({per_page:'100'});
    params.append('team_ids[]',id);
    const result=await bdl('/players?'+params.toString());
    if(result.error)return send(res,result.status||502,result);
    const rows=Array.isArray(result.data)?result.data:[];
    return send(res,200,{data:rows.map(p=>({id:p.id,first_name:p.first_name,last_name:p.last_name,position:p.position,jersey_number:p.jersey_number,team_id:p.team_id})),meta:{count:rows.length,source:'BALLDONTLIE players'}});
  }
  if(url.pathname.startsWith('/api/teams/')&&url.pathname.endsWith('/injuries')){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const id=url.pathname.split('/')[3];
    if(!/^\d+$/.test(id))return send(res,400,{error:'invalid_team_id'});
    const params=new URLSearchParams({per_page:'100'});
    const cursor=url.searchParams.get('cursor');
    if(cursor)params.set('cursor',cursor.slice(0,500));
    const result=await bdl('/nba/v1/player_injuries?'+params.toString());
    if(result.error)return send(res,result.status||502,result);
    const rows=Array.isArray(result.data)?result.data:[];
    const data=rows.filter(row=>String(row.player?.team?.id??row.team?.id??'')===id).map(row=>({player:row.player?{id:row.player.id,first_name:row.player.first_name,last_name:row.player.last_name}:null,status:row.status||null,description:row.description||null,return_date:row.return_date||null}));
    return send(res,200,{data,meta:{count:data.length,team_id:Number(id),next_cursor:result.meta?.next_cursor??null,has_more:result.meta?.next_cursor!==undefined&&result.meta?.next_cursor!==null,source:'BALLDONTLIE player injuries',scope:'one provider page; continue with next_cursor'}});
  }
  if(url.pathname.startsWith('/api/teams/')){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const id=url.pathname.split('/')[3];
    if(!/^\d+$/.test(id))return send(res,400,{error:'invalid_team_id'});
    const result=await bdl('/teams/'+id);
    if(result.error)return send(res,result.status||502,result);
    const t=result.data||result;
    if(!t||!t.id)return send(res,404,{error:'team_not_found'});
    return send(res,200,{data:{id:t.id,abbreviation:t.abbreviation,full_name:t.full_name,city:t.city,name:t.name,conference:t.conference,division:t.division}});
  }
  if(url.pathname.startsWith('/api/players/')&&url.pathname.endsWith('/injuries')){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const id=url.pathname.split('/')[3];
    if(!/^\d+$/.test(id))return send(res,400,{error:'invalid_player_id'});
    const params=new URLSearchParams({per_page:'100'});params.append('player_ids[]',id);
    const result=await bdl('/nba/v1/player_injuries?'+params.toString());
    if(result.error)return send(res,result.status||502,result);
    const rows=Array.isArray(result.data)?result.data:[];
    return send(res,200,{data:rows.map(row=>({player:row.player?{id:row.player.id,first_name:row.player.first_name,last_name:row.player.last_name}:null,status:row.status||null,description:row.description||null,return_date:row.return_date||null})),meta:{count:rows.length,player_id:Number(id),source:'BALLDONTLIE player injuries'}});
  }
  if(url.pathname.startsWith('/api/espn/players/')&&url.pathname.endsWith('/backtest')){
    const parts=url.pathname.split('/'),id=parts[4];
    const season=Number(url.searchParams.get('season')||((new Date().getUTCMonth()>=9?new Date().getUTCFullYear():new Date().getUTCFullYear()-1)));
    if(!/^\d+$/.test(id||''))return send(res,400,{error:'invalid_player_id'});
    if(!Number.isInteger(season)||season<1946||season>new Date().getUTCFullYear()+1)return send(res,400,{error:'invalid_season'});
    try{
      const payload=await espnGet('/apis/common/v3/sports/basketball/nba/athletes/'+id+'/gamelog?season='+season);
      const {parseEspnBacktestRows,calculateWalkForwardMetrics}=require('./lib/espn-backtest');
      const ordered=parseEspnBacktestRows(payload);
      const metrics=calculateWalkForwardMetrics(ordered);
      return send(res,200,{data:metrics,meta:{season,player_id:Number(id),records:ordered.length,pagesFetched:1,backtestGames:Math.max(0,...Object.values(metrics).map(metric=>metric.games)),provider:'ESPN',unofficial:true,method:'Walk-forward baseline: average of the previous five completed ESPN game records; each forecast uses only earlier games.',limitations:'Historical one-step baseline test, not a live prediction or betting probability. ESPN public data coverage, minutes, role and opponent context are not modeled.'}});
    }catch(error){return send(res,error.status||502,{error:'espn_backtest_unavailable',message:error.message||'ESPN game-log backtest is temporarily unavailable.'});}
  }
  if(url.pathname.startsWith('/api/players/')&&url.pathname.endsWith('/backtest')){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const parts=url.pathname.split('/'),id=parts[3],season=Number(url.searchParams.get('season')||new Date().getUTCFullYear());
    if(!/^[0-9]+$/.test(id))return send(res,400,{error:'invalid_player_id'});
    if(!Number.isInteger(season)||season<1946||season>new Date().getUTCFullYear())return send(res,400,{error:'invalid_season'});
    const fields=['pts','reb','ast','fg3m'];let cursor=null,rows=[],pages=0;
    do{
      const params=new URLSearchParams({per_page:'100'});params.append('player_ids[]',id);params.append('seasons[]',String(season));
      if(cursor!==null)params.set('cursor',String(cursor));
      const result=await bdl('/v1/stats?'+params.toString());if(result.error)return send(res,result.status||502,result);
      rows=rows.concat(Array.isArray(result.data)?result.data:[]);cursor=result.meta?.next_cursor??null;pages++;
    }while(cursor!==null&&pages<3);
    const ordered=rows.filter(row=>row.game?.date).sort((a,b)=>new Date(a.game.date)-new Date(b.game.date)),metrics={};
    for(const field of fields){
      const samples=[];
      for(let i=5;i<ordered.length;i++){
        const prior=ordered.slice(i-5,i).map(row=>row[field]).filter(value=>value!==null&&value!==undefined&&Number.isFinite(Number(value))).map(Number),actual=ordered[i][field];
        if(prior.length<4||actual===null||actual===undefined||!Number.isFinite(Number(actual)))continue;
        samples.push({predicted:prior.reduce((sum,value)=>sum+value,0)/prior.length,actual:Number(actual)});
      }
      const errors=samples.map(item=>item.predicted-item.actual),n=samples.length;
      metrics[field]=n?{games:n,meanForecast:Number((samples.reduce((sum,item)=>sum+item.predicted,0)/n).toFixed(2)),meanActual:Number((samples.reduce((sum,item)=>sum+item.actual,0)/n).toFixed(2)),mae:Number((errors.reduce((sum,value)=>sum+Math.abs(value),0)/n).toFixed(2)),rmse:Number(Math.sqrt(errors.reduce((sum,value)=>sum+value*value,0)/n).toFixed(2)),bias:Number((errors.reduce((sum,value)=>sum+value,0)/n).toFixed(2))}:{games:0,meanForecast:null,meanActual:null,mae:null,rmse:null,bias:null};
    }
    return send(res,200,{data:metrics,meta:{season,player_id:Number(id),records:ordered.length,pagesFetched:pages,backtestGames:Math.max(0,...fields.map(field=>metrics[field].games)),method:'Walk-forward baseline: average of the previous five completed provider game records; each forecast uses only earlier games.',limitations:'Historical one-step baseline test, not a live prediction or betting probability. Provider coverage, minutes, role and opponent context are not modeled.'}});
  }
  if(url.pathname.startsWith('/api/players/')&&url.pathname.endsWith('/games')){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const parts=url.pathname.split('/');
    const id=parts[3],season=Number(url.searchParams.get('season')||new Date().getUTCFullYear());
    if(!/^\d+$/.test(id))return send(res,400,{error:'invalid_player_id'});
    if(!Number.isInteger(season)||season<1946||season>new Date().getUTCFullYear())return send(res,400,{error:'invalid_season'});
    const fields=['id','game','player','team','min','pts','reb','oreb','dreb','ast','stl','blk','turnover','pf','fgm','fga','fg_pct','fg3m','fg3a','fg3_pct','ftm','fta','ft_pct'];
    let cursor=url.searchParams.get('cursor')||null,rows=[],pages=0,nextCursor=null;
    while(pages<3){
      const params=new URLSearchParams({per_page:'100'});
      params.append('player_ids[]',id);params.append('seasons[]',String(season));
      if(cursor)params.set('cursor',cursor.slice(0,200));
      const result=await bdl('/v1/stats?'+params.toString());
      if(result.error)return send(res,result.status||502,result);
      const pageRows=Array.isArray(result.data)?result.data:[];
      rows=rows.concat(pageRows);pages++;
      nextCursor=result.meta?.next_cursor??null;
      if(nextCursor===null||pageRows.length===0)break;
      cursor=String(nextCursor);
    }
    return send(res,200,{data:rows.map(row=>Object.fromEntries(fields.filter(key=>row[key]!==undefined&&row[key]!==null).map(key=>[key,row[key]]))),meta:{season,player_id:Number(id),count:rows.length,pages,next_cursor:nextCursor,has_more:nextCursor!==null,source:'BALLDONTLIE game stats'}});
  }
  if(url.pathname.startsWith('/api/players/')&&url.pathname.endsWith('/stats')){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const parts=url.pathname.split('/');
    const id=parts[3],season=Number(url.searchParams.get('season')||new Date().getUTCFullYear());
    if(!/^\d+$/.test(id))return send(res,400,{error:'invalid_player_id'});
    if(!Number.isInteger(season)||season<1946||season>new Date().getUTCFullYear())return send(res,400,{error:'invalid_season'});
    const params=new URLSearchParams({season:String(season),season_type:'regular',type:'base',per_page:'100'});params.append('player_ids[]',id);
    const result=await bdl('/nba/v1/season_averages/general?'+params.toString());
    if(result.error)return send(res,result.status||502,result);
    const rows=Array.isArray(result.data)?result.data:[];
    const data=rows.map(row=>{const stats=row.stats||{};return {season:row.season??season,player_id:row.player?.id??Number(id),games_played:stats.gp??stats.games_played??null,games_started:stats.gs??stats.games_started??null,min:stats.min??null,pts:stats.pts??null,reb:stats.reb??null,oreb:stats.oreb??null,dreb:stats.dreb??null,ast:stats.ast??null,stl:stats.stl??null,blk:stats.blk??null,turnover:stats.turnover??stats.tov??null,pf:stats.pf??null,fgm:stats.fgm??null,fga:stats.fga??null,fg_pct:stats.fg_pct??null,fg3m:stats.fg3m??null,fg3a:stats.fg3a??null,fg3_pct:stats.fg3_pct??null,ftm:stats.ftm??null,fta:stats.fta??null,ft_pct:stats.ft_pct??null};});
    return send(res,200,{data,meta:{season,player_id:Number(id),source:'BALLDONTLIE season averages',season_type:'regular',count:data.length}});
  }
  if(url.pathname.startsWith('/api/players/')){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const id=url.pathname.split('/')[3];
    if(!/^\d+$/.test(id))return send(res,400,{error:'invalid_player_id'});
    const result=await bdl('/players/'+id);
    if(result.error)return send(res,result.status||502,result);
    const p=result.data||result;
    if(!p||!p.id)return send(res,404,{error:'player_not_found'});
    return send(res,200,{data:{id:p.id,first_name:p.first_name,last_name:p.last_name,position:p.position,height:p.height,weight:p.weight,jersey_number:p.jersey_number,college:p.college,country:p.country,draft_year:p.draft_year,draft_round:p.draft_round,draft_number:p.draft_number,team:p.team?{id:p.team.id,abbreviation:p.team.abbreviation,full_name:p.team.full_name,city:p.team.city,conference:p.team.conference,division:p.team.division}:null}});
  }
  if(url.pathname==='/api/nfl/players'){
    const query=(url.searchParams.get('search')||'').trim().slice(0,80);
    if(query.length<2)return send(res,400,{error:'search_too_short',message:'Enter at least two characters.'});
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'NFL player search requires BALLDONTLIE_API_KEY in the server environment.'});
    const result=await bdl('/nfl/v1/players?search='+encodeURIComponent(query)+'&per_page=25');
    if(result.error)return send(res,result.status||502,result);
    const data=(result.data||[]).map(p=>({id:p.id,first_name:p.first_name||'',last_name:p.last_name||'',display_name:p.full_name||[p.first_name,p.last_name].filter(Boolean).join(' '),position:p.position||p.position_abbreviation||null,team:p.team?{abbreviation:p.team.abbreviation||null,name:p.team.full_name||p.team.name||null}:null}));
    return send(res,200,{data,meta:{provider:'BALLDONTLIE NFL',count:data.length,cache_ttl_seconds:180}});
  }
  if(url.pathname.startsWith('/api/nfl/players/')&&url.pathname.endsWith('/profile')){
    const id=url.pathname.split('/')[4];
    if(!/^\d+$/.test(id||''))return send(res,400,{error:'invalid_player_id'});
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'NFL player statistics require BALLDONTLIE_API_KEY in the server environment.'});
    const year=Number(url.searchParams.get('season')||((new Date().getUTCMonth()>=8)?new Date().getUTCFullYear():new Date().getUTCFullYear()-1));
    if(!Number.isInteger(year)||year<2000||year>new Date().getUTCFullYear())return send(res,400,{error:'invalid_season'});
    const [playerResult,statsResult]=await Promise.all([
      bdl('/nfl/v1/players/'+encodeURIComponent(id)),
      bdl('/nfl/v1/stats?player_ids[]='+encodeURIComponent(id)+'&seasons[]='+encodeURIComponent(year)+'&per_page=100')
    ]);
    if(playerResult.error)return send(res,playerResult.status||502,playerResult);
    if(statsResult.error)return send(res,statsResult.status||502,statsResult);
    const p=playerResult.data||playerResult;
    const games=(statsResult.data||[]).map(row=>{
      const out={week:row.week??row.game?.week??null,opponent:row.opponent?.abbreviation||row.team?.abbreviation||null};
      const fields=['passing_yards','passing_tds','passing_interceptions','interceptions','rushing_yards','rushing_tds','rushing_attempts','receptions','receiving_yards','receiving_tds','targets','tackles','solo_tackles','sacks','forced_fumbles','fumbles_lost'];
      for(const key of fields)if(row[key]!==undefined&&row[key]!==null)out[key]=row[key];
      if(row.game?.date)out.date=row.game.date;
      return out;
    });
    const keys=['passing_yards','passing_tds','passing_interceptions','rushing_yards','rushing_tds','rushing_attempts','receptions','receiving_yards','receiving_tds','targets','tackles','solo_tackles','sacks','forced_fumbles'];
    const averages={};
    for(const key of keys){const values=games.map(g=>Number(g[key])).filter(Number.isFinite);if(values.length)averages[key]=Number((values.reduce((a,b)=>a+b,0)/values.length).toFixed(2));}
    return send(res,200,{player:{id:p.id,name:p.full_name||[p.first_name,p.last_name].filter(Boolean).join(' '),position:p.position||p.position_abbreviation||null,team:p.team?.abbreviation||p.team?.full_name||null},season:year,games,averages,source:'BALLDONTLIE NFL player stats',cache_ttl_seconds:300,meta:{games_returned:games.length}});
  }
  if(url.pathname.startsWith('/api/nba/players/')&&url.pathname.endsWith('/profile')){
    const id=url.pathname.split('/')[4];
    if(!/^\d+$/.test(id||''))return send(res,400,{error:'invalid_player_id'});
    const year=new Date().getUTCMonth()>=9?new Date().getUTCFullYear():new Date().getUTCFullYear()-1;
    const season=url.searchParams.get('season')||year+'-'+String(year+1).slice(-2);
    if(!/^\d{4}-\d{2}$/.test(season))return send(res,400,{error:'invalid_season'});
    try{
      const payload=await nbaStatsGet('playergamelog?PlayerID='+encodeURIComponent(id)+'&Season='+encodeURIComponent(season)+'&SeasonType=Regular%20Season');
      const set=nbaResultSet(payload),headers=set?.headers||[],raw=set?.rowSet||[];
      const games=raw.map(row=>Object.fromEntries(headers.map((key,index)=>[key,row[index]]))).map(row=>({date:row.GAME_DATE||null,opponent:String(row.MATCHUP||''),pts:Number(row.PTS)||0,reb:Number(row.REB)||0,ast:Number(row.AST)||0,stl:Number(row.STL)||0,blk:Number(row.BLK)||0,fg3m:Number(row.FG3M)||0,min:row.MIN??null})).filter(row=>row.date);
      const fields=['pts','reb','ast','stl','blk','fg3m'];
      const averages={};for(const key of fields){averages[key]=games.length?Number((games.reduce((sum,g)=>sum+g[key],0)/games.length).toFixed(2)):null;}
      return send(res,200,{player:{id,name:'NBA player '+id,position:null,team:null},season,games,averages,source:'NBA Stats public game log',cache_ttl_seconds:120,meta:{games_returned:games.length,unofficial:true}});
    }catch(error){return send(res,error.status||502,{error:'nba_stats_unavailable',message:error.message||'NBA player statistics unavailable.'});}
  }
  if(url.pathname.startsWith('/api/sports/')){
    const sport=url.pathname.split('/')[3];
    const configs={
      nfl:{path:'/nfl/v1/games',dateKey:'dates[]',kind:'football'},
      mlb:{path:'/mlb/v1/games',dateKey:'dates[]',kind:'baseball'},
      nhl:{path:'/nhl/v1/games',dateKey:'dates[]',kind:'hockey'},
      epl:{path:'/epl/v2/matches',dateKey:'dates[]',kind:'soccer'}
    };
    const config=configs[sport];
    if(!config)return send(res,404,{error:'unsupported_sport',supported:Object.keys(configs)});
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured'});
    const date=url.searchParams.get('date')||new Date().toISOString().slice(0,10);
    const validDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(value))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
    if(!validDate(date))return send(res,400,{error:'invalid_date',message:'Use YYYY-MM-DD.'});
    const endDate=url.searchParams.get('end_date')||date;
    if(!validDate(endDate)||endDate<date)return send(res,400,{error:'invalid_date_range',message:'Use valid YYYY-MM-DD dates with end_date on or after date.'});
    const span=(Date.parse(endDate+'T00:00:00Z')-Date.parse(date+'T00:00:00Z'))/86400000;
    if(span>6)return send(res,400,{error:'date_range_too_large',message:'Request up to 7 days at a time.'});
    const params=new URLSearchParams({per_page:'100'});
    for(let day=0;day<=span;day++){const d=new Date(Date.parse(date+'T00:00:00Z')+day*86400000).toISOString().slice(0,10);params.append(config.dateKey,d);}
    const result=await bdl(config.path+'?'+params.toString());
    if(result.error)return send(res,result.status||502,result);
    const games=(result.data||[]).map(g=>{
      const home=g.home_team||{},away=g.visitor_team||g.away_team||{};
      const soccer=sport==='epl';
      const fixture=String(g.name||g.short_name||'');
      const parts=fixture.split(/\s+at\s+|\s+@\s+/i);
      const homeName=home.full_name||home.display_name||g.home_team_name||(soccer?parts[1]:null)||home.name||'TBD';
      const awayName=away.full_name||away.display_name||g.away_team_name||(soccer?parts[0]:null)||away.name||'TBD';
      return {
        id:g.id,date:g.date||g.game_date||null,datetime:g.datetime||g.start_time_utc||g.date||null,
        status:g.status||g.game_state||g.status_detail||'Scheduled',
        status_state:g.status_state||null,period:g.period??null,time:g.time_remaining||g.display_clock||null,
        postponed:['postponed','canceled','cancelled'].includes(g.status_state),
        home_team:homeName,visitor_team:awayName,
        home_score:g.home_team_score??g.home_score??g.home_team_data?.runs??null,
        visitor_score:g.visitor_team_score??g.away_score??g.away_team_score??g.away_team_data?.runs??null,
        venue:g.venue||g.venue_name||null,
        league:sport.toUpperCase(),sport:config.kind
      };
    }).sort((a,b)=>String(a.datetime||a.date).localeCompare(String(b.datetime||b.date)));
    return send(res,200,{data:games,meta:{...(result.meta||{}),totalReturned:games.length,date,end_date:endDate,sport}});
  }
  if(url.pathname.startsWith('/api/games/')&&url.pathname.endsWith('/box-score')){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const id=url.pathname.split('/')[3];
    if(!/^\d+$/.test(id))return send(res,400,{error:'invalid_game_id'});
    const params=new URLSearchParams({per_page:'100'});params.append('game_ids[]',id);
    const result=await bdl('/v1/stats?'+params.toString());
    if(result.error)return send(res,result.status||502,result);
    const fields=['id','min','pts','reb','oreb','dreb','ast','stl','blk','turnover','pf','fgm','fga','fg_pct','fg3m','fg3a','fg3_pct','ftm','fta','ft_pct'];
    const rows=(Array.isArray(result.data)?result.data:[]).map(row=>({
      player:row.player?{id:row.player.id,first_name:row.player.first_name,last_name:row.player.last_name,position:row.player.position}:null,
      team:row.team?{id:row.team.id,abbreviation:row.team.abbreviation,full_name:row.team.full_name}:null,
      ...Object.fromEntries(fields.filter(key=>row[key]!==undefined&&row[key]!==null).map(key=>[key,row[key]]))
    }));
    return send(res,200,{data:rows,meta:{game_id:Number(id),count:rows.length,source:'BALLDONTLIE player game stats',note:rows.length?'Provider returned player game statistics.':'No player box-score rows were returned for this game.'}});
  }
  if(url.pathname.startsWith('/api/games/')&&url.pathname.endsWith('/projected-lineups')){
    if(!process.env.BALLDONTLIE_API_KEY)return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const id=url.pathname.split('/')[3];
    if(!/^\d+$/.test(id))return send(res,400,{error:'invalid_game_id'});
    const params=new URLSearchParams({per_page:'100'});params.append('game_ids[]',id);
    const result=await bdl('/nba/v1/projected_lineups?'+params.toString());
    if(result.error)return send(res,result.status||502,result);
    const rows=Array.isArray(result.data)?result.data:[];
    const data=rows.map(row=>({id:row.id,game_id:row.game_id,status:row.status||'expected',updated_at:row.updated_at||null,team:row.team?{id:row.team.id,abbreviation:row.team.abbreviation,full_name:row.team.full_name}:null,players:Array.isArray(row.players)?row.players.map(p=>({id:p.id,first_name:p.first_name,last_name:p.last_name})):[]}));
    return send(res,200,{data,meta:{game_id:Number(id),count:data.length,source:'BALLDONTLIE projected lineups',subscription:'GOAT tier required'}});
  }
  if(url.pathname==='/api/games'){
    if(!process.env.BALLDONTLIE_API_KEY) return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const date=url.searchParams.get('date');
    const startDate=url.searchParams.get('start_date')||date||new Date().toISOString().slice(0,10);
    const endDate=url.searchParams.get('end_date')||date||startDate;
    const validDate=value=>{
      if(!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const d=new Date(value+'T00:00:00Z');
      return !Number.isNaN(d.getTime())&&d.toISOString().slice(0,10)===value;
    };
    if(!validDate(startDate)||!validDate(endDate)||endDate<startDate) return send(res,400,{error:'invalid_date_range',message:'Use valid YYYY-MM-DD dates with end_date on or after start_date.'});
    const span=(Date.parse(endDate+'T00:00:00Z')-Date.parse(startDate+'T00:00:00Z'))/86400000;
    if(span>6) return send(res,400,{error:'date_range_too_large',message:'Request up to 7 days at a time.'});
    const allGames=[];
    let cursor=null,meta={},pages=0;
    const seenCursors=new Set();
    do {
      const params=new URLSearchParams({start_date:startDate,end_date:endDate,per_page:'100'});
      if(cursor!==null) params.set('cursor',String(cursor));
      const result=await bdl('/games?'+params.toString());
      if(result.error) return send(res,result.status||502,{...result,partialResults:allGames.length,retryAfter:result.retryAfter||null});
      allGames.push(...(result.data||[]));
      meta=result.meta||{};
      const next=meta.next_cursor;
      cursor=(next===undefined||next===null)?null:next;
      pages++;
      if(cursor!==null){
        const key=String(cursor);
        if(seenCursors.has(key)) return send(res,502,{error:'pagination_loop',message:'The provider returned a repeated page cursor.',partialResults:allGames.length});
        seenCursors.add(key);
      }
    } while(cursor!==null&&pages<25);
    allGames.sort((a,b)=>String(a.datetime||a.date).localeCompare(String(b.datetime||b.date)));
    return send(res,200,{
      data:allGames.map(g=>({
        id:g.id,date:g.date,datetime:g.datetime||null,status:g.status,status_state:g.status_state||null,
        period:g.period??null,time:g.time??null,postponed:Boolean(g.postponed),
        home_team:g.home_team?.full_name||'TBD',visitor_team:g.visitor_team?.full_name||'TBD',
        home_score:g.home_team_score??null,visitor_score:g.visitor_team_score??null,
        venue:g.venue?.name||g.venue_name||g.venue||null,
        home_quarters:[g.home_q1,g.home_q2,g.home_q3,g.home_q4,g.home_ot1,g.home_ot2,g.home_ot3].filter(v=>v!==undefined&&v!==null),
        visitor_quarters:[g.visitor_q1,g.visitor_q2,g.visitor_q3,g.visitor_q4,g.visitor_ot1,g.visitor_ot2,g.visitor_ot3].filter(v=>v!==undefined&&v!==null)
      })),
      meta:{...meta,pagesFetched:pages,complete:cursor===null,totalReturned:allGames.length,start_date:startDate,end_date:endDate,hasMore:cursor!==null}
    });
  }
  if(url.pathname.startsWith('/api/')) return send(res,404,{error:'not_found'});
  const file=path.join(__dirname,url.pathname==='/player-lab'?'player-lab.html':'index.html');
  fs.readFile(file,(err,data)=>{if(err){res.writeHead(500);return res.end('COURTIQ failed to load');}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(data);});
}).listen(PORT,'0.0.0.0',()=>console.log('COURTIQ listening on '+PORT));