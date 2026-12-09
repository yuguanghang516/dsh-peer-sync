import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {apply} from './index.js'
import {links,linkKey} from './center.js'
import {Pairing} from './pairing.js'
import {LinkPolicy} from './policy.js'
import {ManualSession} from './manual.js'
import {exchange,manualRPC} from './lan.js'

test('failed import retries only its cached chat without replaying successful chats',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'peer-retry-'))
 const priorHome=process.env.DSH_HOME
 process.env.DSH_HOME=root
 const workspace=await fs.realpath(await fs.mkdtemp(path.join(root,'workspace-')))
 let A,B
 const a=new Pairing(path.join(root,'a'),()=>({workspace}),cfg=>{A=cfg})
 const b=new Pairing(path.join(root,'b'),()=>({}),cfg=>{B=cfg})
 const cleanups=[]
 t.after(async()=>{
  for(const cleanup of cleanups.reverse())cleanup?.()
  a.close();b.close()
  if(priorHome===undefined)delete process.env.DSH_HOME
  else process.env.DSH_HOME=priorHome
  await fs.rm(root,{recursive:true,force:true})
 })
 await a.init();await b.init()
 const offer=await a.invite()
 await b.join('127.0.0.1:'+offer.port,offer.code)
 const attempts=[],stored=new Map()
 let broken=true
 const handle=entry=>({header:entry.header,inheritedEventCount:0,read:async()=>({events:entry.events}),
  append:async events=>entry.events.push(...events),flush:async()=>{},close:async()=>{}})
 const receiver={
  workspaceRegistry:{resolveByPath:async()=>({attachSession:async()=>{}})},
  sessionPersistence:{
   list:async()=>[...stored.values()],
   stat:async id=>stored.get(id),
   open:async id=>handle(stored.get(id)),
   async create(header){
    attempts.push(header.id)
    if(broken&&header.id==='session-fault')throw Error('Fixture import failure')
    const entry={header,events:[]};stored.set(header.id,entry);return handle(entry)
   },
  },
  effect(fn){cleanups.push(fn())},
  logger:{warn(){}},
 }
 apply(receiver,A)
 const link=links.get(linkKey(A))
 const out=path.join(root,'out'),into=path.join(root,'into')
 await fs.mkdir(out)
 await fs.mkdir(into)
 const policy=new LinkPolicy(B,A.device)
 await policy.select(value=>{value.mode='all'})
 for(const id of ['session-ok','session-fault']){
  policy.record(id,id,new Map())
  await fs.writeFile(path.join(out,id+'.json'),JSON.stringify({version:1,header:{id},cut:0,
   events:[{type:'session/title',data:{title:id}}]}))
 }
 const sender=new ManualSession({cfg:B,policy,other:A.device},{confirm:true,prepare:async()=>{},apply:async()=>{}})
 const cfg={...B.lan,policy}
 const rpc=message=>manualRPC(cfg,message,{rediscover:false})
 for(let tries=0;;tries++){
  try{await rpc({op:'poll'});break}
  catch(e){if(tries>=30)throw e;await delay(25)}
 }
 await link.policy.select(value=>{value.mode='all'})
 const poll=()=>sender.poll(rpc,(token,send,receive)=>exchange({...cfg,token,send,receive},out,into))
 const job=sender.request('both')
 await poll()
 assert.equal(link.incoming().id,job.id)
 link.respond(job.id,true,false)
 await assert.rejects(poll(),/对端.*1/)
 assert.deepEqual([...stored.keys()],['session-ok'])
 assert.deepEqual(link.failedImports.map(item=>item.id),['session-fault'])
 broken=false
 await link.retry()
 assert.deepEqual(attempts,['session-fault','session-ok','session-fault'])
 assert.deepEqual(link.failedImports,[])
})
