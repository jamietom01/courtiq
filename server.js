const http=require('http');
const fs=require('fs');
const path=require('path');
const PORT=process.env.PORT||3000;
const API='https://api.balldontlie.io/v1';
const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
async function bdl(url){
  const key=process.env.BALLDONTLIE_API_KEY;
  if(!key) return {error:'provider_not_configured'};
  const response=await fetch(API+url,{headers:{Authorization:key},signal:AbortSignal.timeout(10000)});
  if(!response.ok) return {error:response.status===401?'provider_auth_failed':response.status===403?'plan_access_required':response.status===429?'rate_limited':'provider_error',status:response.status};
  return await response.json();
}
http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/health') return send(res,200,{ok:true,service:'COURTIQ',timestamp:new Date().toISOString()});
  if(url.pathname==='/api/status') return send(res,200,{provider:'BALLDONTLIE',configured:Boolean(process.env.BALLDONTLIE_API_KEY),availableFeatures:['players','teams','games'],restrictedFeatures:['player_game_stats','injuries','season_averages','player_props'],message:process.env.BALLDONTLIE_API_KEY?'API key configured; live requests are enabled.':'Add BALLDONTLIE_API_KEY in Railway Variables to enable live player and game lookup.'});
  if(url.pathname==='/api/players'){
    if(!process.env.BALLDONTLIE_API_KEY) return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const search=(url.searchParams.get('search')||'').trim().slice(0,80);
    if(search.length<2) return send(res,400,{error:'search_too_short',message:'Enter at least two characters.'});
    const result=await bdl('/players?search='+encodeURIComponent(search)+'&per_page=10');
    if(result.error) return send(res,result.status||502,result);
    return send(res,200,{data:(result.data||[]).map(p=>({id:p.id,first_name:p.first_name,last_name:p.last_name,position:p.position,team:p.team?{abbreviation:p.team.abbreviation,full_name:p.team.full_name}:null})),meta:result.meta||{}});
  }
  if(url.pathname==='/api/games'){
    if(!process.env.BALLDONTLIE_API_KEY) return send(res,503,{error:'provider_not_configured',message:'Live data provider key is not configured.'});
    const date=url.searchParams.get('date')||new Date().toISOString().slice(0,10);
    if(!/^\\d{4}-\\d{2}-\\d{2}$/.test(date)) return send(res,400,{error:'invalid_date'});
    const result=await bdl('/games?dates[]='+encodeURIComponent(date)+'&per_page=100');
    if(result.error) return send(res,result.status||502,result);
    return send(res,200,{data:(result.data||[]).map(g=>({id:g.id,date:g.date,status:g.status,home_team:g.home_team?.full_name,visitor_team:g.visitor_team?.full_name,home_score:g.home_team_score,visitor_score:g.visitor_team_score})),meta:result.meta||{}});
  }
  if(url.pathname.startsWith('/api/')) return send(res,404,{error:'not_found'});
  const file=path.join(__dirname,'index.html');
  fs.readFile(file,(err,data)=>{if(err){res.writeHead(500);return res.end('COURTIQ failed to load');}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(data);});
}).listen(PORT,'0.0.0.0',()=>console.log('COURTIQ listening on '+PORT));