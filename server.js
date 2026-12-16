const http=require('http');
const fs=require('fs');
const path=require('path');
const PORT=process.env.PORT||3000;
const API='https://api.balldontlie.io/v1';
const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
async function bdl(url){
  const key=process.env.BALLDONTLIE_API_KEY;
  if(!key) return {error:'provider_not_configured'};
  try {
    const response=await fetch(API+url,{headers:{Authorization:key},signal:AbortSignal.timeout(10000)});
    if(!response.ok) return {error:response.status===401?'provider_auth_failed':response.status===403?'plan_access_required':response.status===429?'rate_limited':'provider_error',status:response.status};
    return await response.json();
  } catch(error) {
    return {error:error.name==='TimeoutError'?'provider_timeout':'provider_network_error',status:504};
  }
}
http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/health') return send(res,200,{ok:true,service:'COURTIQ',timestamp:new Date().toISOString()});
  if(url.pathname==='/api/status') return send(res,200,{provider:'BALLDONTLIE',configured:Boolean(process.env.BALLDONTLIE_API_KEY),availableFeatures:['players','teams','games'],restrictedFeatures:['player_game_stats','injuries','season_averages','player_props'],message:process.env.BALLDONTLIE_API_KEY?'API key is present. Run Test live connection to verify authentication and plan access.':'Add BALLDONTLIE_API_KEY in Railway Variables to enable live player and game lookup.'});
  if(url.pathname==='/api/test-provider'){
    if(!process.env.BALLDONTLIE_API_KEY) return send(res,503,{ok:false,error:'provider_not_configured',message:'Add BALLDONTLIE_API_KEY in Railway Variables.'});
    try {
      const result=await bdl('/teams?per_page=1');
      if(result.error) return send(res,result.status||502,{ok:false,...result,message:result.error==='provider_auth_failed'?'The provider rejected this key. Replace it in Railway Variables.':result.error==='plan_access_required'?'The provider account does not have access to this endpoint.':result.error==='rate_limited'?'Provider rate limit reached. Try again shortly.':result.error==='provider_timeout'?'The provider timed out. Try again shortly.':result.error==='provider_network_error'?'COURTIQ could not reach the provider. Try again shortly.':'The provider could not complete the test.'});
      return send(res,200,{ok:true,provider:'BALLDONTLIE',message:'Connection verified. Live NBA player and game lookup is available.',sampleTeams:(result.data||[]).length});
    } catch(error) {
      return send(res,504,{ok:false,error:'provider_timeout',message:'The provider did not respond in time. Try again.'});
    }
  }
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
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(res,400,{error:'invalid_date'});
    const result=await bdl('/games?dates[]='+encodeURIComponent(date)+'&per_page=100');
    if(result.error) return send(res,result.status||502,result);
    return send(res,200,{data:(result.data||[]).map(g=>({id:g.id,date:g.date,status:g.status,home_team:g.home_team?.full_name,visitor_team:g.visitor_team?.full_name,home_score:g.home_team_score,visitor_score:g.visitor_team_score})),meta:result.meta||{}});
  }
  if(url.pathname.startsWith('/api/')) return send(res,404,{error:'not_found'});
  const file=path.join(__dirname,'index.html');
  fs.readFile(file,(err,data)=>{if(err){res.writeHead(500);return res.end('COURTIQ failed to load');}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(data);});
}).listen(PORT,'0.0.0.0',()=>console.log('COURTIQ listening on '+PORT));