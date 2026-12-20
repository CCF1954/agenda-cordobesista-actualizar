import { DurableObject } from 'cloudflare:workers';

const api='https://api.github.com/repos/CCF1954/-agenda-cordobesista/actions/workflows/actualizar-agenda.yml';
const DAY=86400000, COOL=900000, MAX=32;
const json=(value,status=200,extra={})=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...extra}});
const seconds=ms=>Math.max(1,Math.ceil(ms/1000));

function wait(status,ms){
 return json({status,retryAfter:seconds(ms)},429,{'Retry-After':String(seconds(ms))})
}

function allowed(origin,env){
 return !!origin&&String(env.ALLOWED_ORIGINS||'').split(',').map(s=>s.trim()).includes(origin)
}

function cors(response,origin){
 const headers=new Headers(response.headers);
 headers.set('Access-Control-Allow-Origin',origin);
 headers.set('Vary','Origin');
 headers.set('Access-Control-Allow-Methods','POST, OPTIONS');
 headers.set('Access-Control-Allow-Headers','Content-Type');
 headers.set('Access-Control-Max-Age','600');
 return new Response(response.body,{status:response.status,headers})
}

export default {
 async fetch(request,env){
  const u=new URL(request.url),origin=request.headers.get('Origin');
  if(u.pathname==='/salud'&&request.method==='GET')return json({status:'ok',configured:!!env.GITHUB_TOKEN});
  if(u.pathname!=='/actualizar')return json({status:'not_found'},404);
  if(!allowed(origin,env))return json({status:'forbidden'},403);
  if(request.method==='OPTIONS')return cors(new Response(null,{status:204}),origin);
  if(request.method!=='POST')return cors(json({status:'method_not_allowed'},405),origin);
  if(!(request.headers.get('Content-Type')||'').toLowerCase().startsWith('application/json'))return cors(json({status:'bad_request'},400),origin);
  if(!env.GITHUB_TOKEN)return cors(json({status:'not_configured'},503),origin);
  try{
   const stub=env.AGENDA_GATE.get(env.AGENDA_GATE.idFromName('agenda-global-v1'));
   return cors(await stub.fetch(new Request('https://internal/dispatch',{method:'POST'})),origin);
  }catch{return cors(json({status:'unavailable'},503),origin)}
 }
};

export class AgendaGate extends DurableObject {
 async fetch(request){
  if(request.method!=='POST'||!this.env.GITHUB_TOKEN)return json({status:'not_configured'},503);
  const now=Date.now(),owner=crypto.randomUUID();

  const gate=await this.ctx.storage.transaction(async txn=>{
   const state=await txn.get('gate')||{until:0,attempts:[]};
   const attempts=state.attempts.filter(t=>now-t<DAY);
   if(attempts.length>=MAX)return {status:'daily_limit',until:attempts[0]+DAY};
   if(state.until>now)return {status:'cooldown',until:state.until};
   await txn.put('gate',{until:now+COOL,attempts,owner});
   return {status:'reserved'};
  });

  if(gate.status!=='reserved')return wait(gate.status,gate.until-now);

  const headers={
   'Accept':'application/vnd.github+json',
   'Authorization':'Bearer '+this.env.GITHUB_TOKEN,
   'X-GitHub-Api-Version':'2026-03-10',
   'User-Agent':'Agenda-Cordobesista-Cloudflare'
  };

  const shorten=async ms=>this.ctx.storage.transaction(async txn=>{
   const s=await txn.get('gate');
   if(s?.owner===owner)await txn.put('gate',{...s,until:Date.now()+ms})
  });

  try{
   const res=await fetch(api+'/runs?branch=main&per_page=10',{headers,signal:AbortSignal.timeout(8000)});
   if(!res.ok){
    await shorten(120000);
    return json({status:'upstream_unavailable'},503)
   }

   const data=await res.json();
   if(!Array.isArray(data.workflow_runs)){
    await shorten(120000);
    return json({status:'upstream_unavailable'},503)
   }

   if(data.workflow_runs.some(r=>r.status!=='completed')){
    await shorten(180000);
    return wait('running',180000)
   }

   const latest=Math.max(0,...data.workflow_runs.map(r=>Date.parse(r.created_at)).filter(Number.isFinite));

   if(now-latest<COOL){
    const ms=COOL-(now-latest);
    await shorten(ms);
    return wait('recent_run',ms)
   }

   await this.ctx.storage.transaction(async txn=>{
    const s=await txn.get('gate');
    if(s?.owner!==owner)throw Error('reservation');
    await txn.put('gate',{...s,attempts:[...s.attempts,Date.now()]})
   });

   const dispatch=await fetch(api+'/dispatches',{
    method:'POST',
    headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({
     ref:'main',
     inputs:{publicar:'true',contrastar:'false'}
    }),
    signal:AbortSignal.timeout(8000)
   });

   if(!dispatch.ok)return json({status:'upstream_unavailable'},503);

   return json({status:'accepted',retryAfter:900},202,{'Retry-After':'900'});

  }catch{
   return json({status:'upstream_unavailable'},503)
  }
 }
}
