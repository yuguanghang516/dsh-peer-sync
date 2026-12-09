import {ManualSession} from './manual.js'
import {trashFor} from './trash.js'
import {organizerFor} from './organizer.js'
import {LinkPolicy} from './policy.js'
import {links,linkKey,setupCenter} from './center.js'
import {startDesktopPanel} from './desktop-panel.js'
import {collectAttachments,syncAttachments} from './attachments.js'
import {scheduleUpdates} from './update.js'
import {syncFiles,packAddons,receiveAddons} from './extras.js'
import {pluginPolicy} from './policy.js'
import {localPlugins} from './plugins.js'
import {serve,exchange,manualRPC} from './lan.js'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {readFileSync} from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export const inject = ['workspaceRegistry', 'sessionPersistence']
const validId = /^session-[a-z0-9-]{1,100}$/i
const peers = new Map([['windows','android'],['android','windows'],['phone-a','phone-b'],['phone-b','phone-a']])
// dsh-go 状态条用的运行状态：配对、最近一次成功同步、最近一次错误
const status = {paired:false,side:null,peer:null,lastOkAt:0,lastError:null}
async function atomic(file, value) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    await fs.writeFile(tmp, JSON.stringify(value), {mode:0o600})
    await fs.rename(tmp,file)
  } finally { await fs.rm(tmp,{force:true}) }
}

export function compare(local, incoming) {
  for (let i=0;i<Math.min(local.length,incoming.length);i++) {
    if (!isDeepStrictEqual(local[i],incoming[i])) return 'conflict'
  }
  return local.length < incoming.length ? 'append' : 'current'
}

const refreshed = new WeakMap()
async function refreshList(ctx,store,id){
  const cache=ctx.get?.('sessionProjectionCache')
  if(!cache?.coldSnapshot)return
  let revisions=refreshed.get(cache)
  if(!revisions){revisions=new Map();refreshed.set(cache,revisions)}
  const row=await store.stat(id)
  if(!row || (row.revision && revisions.get(id)===row.revision))return
  const h=await store.open(id,'read')
  try{cache.coldSnapshot(h.header,h.inheritedEventCount,(await h.read()).events);revisions.set(id,row.revision)}
  finally{await h.close()}
}
export async function transfer(ctx,workspace,cwd,snapshot) {
  const {header,events,cut}=snapshot
  if (snapshot.version!==1 || !validId.test(header.id) || !Array.isArray(events) ||
      !Number.isSafeInteger(cut) || cut<0 || cut>events.length) throw Error('Invalid session snapshot')
  const store=ctx.sessionPersistence
  const existing=await store.stat(header.id)
  if(existing && path.resolve(existing.header.cwd || '.')!==cwd) throw Error('Same ID belongs to another workspace')
  if(existing){
    const reader=await store.open(header.id,'read')
    let state
    try {state=compare((await reader.read()).events,events)} finally {await reader.close()}
    if(state==='conflict') throw Error('Offline edits diverged; both versions retained')
    if(state==='current'){await refreshList(ctx,store,header.id);await workspace.attachSession(header.id);return}
  }
  const h=existing ? await store.open(header.id,'write') :
    await store.create({...header,cwd},{inheritedEventCount:cut})
  try {
    const local=(await h.read()).events
    const state=compare(local,events)
    if(state==='conflict') throw Error('Offline edits diverged; both versions retained')
    if(state==='append') await h.append(events.slice(local.length))
    await h.flush()
  } finally {await h.close()}
  await refreshList(ctx,store,header.id)
  await workspace.attachSession(header.id)
}

export async function pairingWorkspace(registry, preferred) {
 const choices=[preferred,...(registry.list?.()||[]).map(workspace=>workspace.path)]
 for(const candidate of choices){
  if(!candidate||!path.isAbsolute(candidate))continue
  try{
   const canonical=await fs.realpath(candidate)
   if((await fs.stat(canonical)).isDirectory())return canonical
  }catch(e){if(!['ENOENT','ENOTDIR','EACCES','EPERM'].includes(e.code))throw e}
 }
 throw Error('请先在 DSH 打开或创建一个工作区，再回来配对 / Open or create a DSH workspace and try again')
}

export function apply(ctx,cfg={}) {
 const home=process.env.DSH_HOME||path.join(os.homedir(),'.dsh')
 if(cfg.device)return startLink(ctx,cfg)
 let initial
 try{initial=JSON.parse(readFileSync(path.join(home,'peer-sync-settings.json'),'utf8'))}catch(e){if(e.code!=='ENOENT')ctx.logger.warn(e.message)}
 const defaults=async()=>{const c=initial||[...links.values()][0]?.cfg||{};const workspace=await pairingWorkspace(ctx.workspaceRegistry,c.workspace)
 return {workspace,profileDirectory:c.profileDirectory||path.join(home,'profiles',process.platform==='win32'?'desktop':'web'),sharedDirectory:(c.workspace===workspace&&c.sharedDirectory)||path.join(workspace,'DSH-Shared'),syncAllPlugins:c.syncAllPlugins??false,portablePlugins:c.portablePlugins||[],autoInstallPlugins:c.autoInstallPlugins||[]}}
 const center=setupCenter(ctx,home,defaults,c=>{if(!links.has(linkKey(c)))startLink(ctx,c)})
 if(process.platform==='win32')startDesktopPanel(ctx,center)

  ctx.inject?.(['dshGo'],(c)=>{
    c.dshGo?.strip?.('peer-sync-status',(scope,emit,caps)=>{
      const en=String(caps?.locale||'').startsWith('en')
      const paint=()=>{
        if(!status.paired)return emit({text:en?'Not paired yet':'未配对，先配对',tone:'warn'})
        const online=[...links.values()].some(l=>Date.now()-l.contact<90000)
        emit({text:online?(en?'Manual sync · Online':'手动同步 · 设备在线'):(en?'Manual sync · Open center':'手动同步 · 打开中心'),tone:online?'good':'muted'})
      }
      paint()
      const timer=setInterval(paint,30000)
      return ()=>clearInterval(timer)
    })
  })
  if(initial)startLink(ctx,initial)
}
function startLink(ctx,cfg){
  scheduleUpdates(ctx,cfg)
  const side=cfg.device, directory=cfg.exchange, root=cfg.workspace
  if(peers.has(side)&&path.isAbsolute(directory||'')&&path.isAbsolute(root||'')){status.paired=true;status.side=side;status.peer=peers.get(side)}
  if(!peers.has(side)||!path.isAbsolute(directory||'')||!path.isAbsolute(root||'')){
    ctx.logger.warn('Configure device, exchange and workspace before starting sync')
    return
  }
  const mine=path.join(directory,side),peer=path.join(directory,peers.get(side))
  // A paired device can use a different login method for the same DeepSeek model.
  // Select through the live agent so the historical request headers stay intact.
  ctx.on?.('agent/created', async ({agent})=>{
    if(!validId.test(agent.id) || !agent.model?.current)return
    const route=agent.model.current()
    const defaults=ctx.get?.('agentDefaultModel')?.currentSelection()
    const authRoutes=['deepseek-official','deepseek-account']
    if(!authRoutes.includes(route?.provider) || !authRoutes.includes(defaults?.provider) ||
        route.provider===defaults.provider || route.model!==defaults.model)return
    const receipt=await fs.stat(path.join(directory,'receipts',agent.id+'.json')).catch(()=>null)
    if(receipt)agent.model.select({...route,provider:defaults.provider})
  })
  const policy=new LinkPolicy(cfg,peers.get(side)),ready=policy.load()
  const link={cfg,policy,other:peers.get(side),contact:0,error:null}
  const trash=trashFor(process.env.DSH_HOME||path.join(os.homedir(),'.dsh'))
  policy.trash=trash
  link.describe=id=>trash.describe(ctx,cfg,id)
  link.erase=job=>trash.erase(ctx,cfg,job,links)
  const manual=new ManualSession(link,{prepare:()=>schedule('export'),apply:names=>schedule('import',new Set(names)),erase:link.erase})
  link.syncBusy=()=>{manual.expire();return !!(manual.active||manual.pending)}
  link.request=(kind,args)=>{manual.request(kind,args);void pulse()}
  link.tick=()=>schedule('catalog').catch(e=>{link.error=e.message})
  cfg.lan={...cfg.lan,policy,manual,onContact:address=>{link.contact=Date.now();link.lastAddress=address}}
  links.set(linkKey(cfg),link)
  const organizer=organizerFor(process.env.DSH_HOME||path.join(os.homedir(),'.dsh'))
  ctx.effect(()=>organizer.register(link))
  const seen=new Map()
  const sessionRefs=new Map()
  const attachmentRoot=path.join(cfg.profileDirectory ? path.dirname(path.dirname(cfg.profileDirectory)) : (process.env.DSH_HOME||path.join(os.homedir(),'.dsh')),'attachments','v1')
  let stopped=false,server,chain=Promise.resolve(),heartbeat=false,lastCatalog=0
  function schedule(stage,offered){
    const next=chain.then(()=>tick(stage,offered))
    chain=next.catch(()=>{});return next
  }
  async function tick(stage,offered){
    if(stopped)throw Error('Plugin stopped')
    try {
      await Promise.all([ready,trash.ready])
      const cwd=await fs.realpath(root)
      await fs.mkdir(mine,{recursive:true})
      if(stage==='export'&&cfg.profileDirectory){
        const manifest=JSON.parse(await fs.readFile(path.join(cfg.profileDirectory,'package.json'),'utf8'))
        link.localPlugins=await localPlugins(cfg)
        const bundles=[...new Set([...(manifest.dsh?.profile?.bundles||[]),...link.localPlugins.filter(p=>p.native).map(p=>p.name)])]
        const plugins=[]
        for(const name of bundles){
          if(typeof name!=='string'||!/^(@[a-z0-9-]+\/)?[a-z0-9-]+$/.test(name))continue
          const info=await fs.readFile(path.join(cfg.profileDirectory,'node_modules',name,'package.json'),'utf8').then(JSON.parse).catch(()=>null)
          plugins.push({name,version:info?.version??null})
        }
        const inventory=JSON.stringify(plugins)
        if(seen.get('plugins')!==inventory){await atomic(path.join(mine,'plugins.json'),plugins);seen.set('plugins',inventory)}
      }
      const ws=await ctx.workspaceRegistry.resolveByPath(cwd) ?? await ctx.workspaceRegistry.create(cwd)
      const rows=await ctx.sessionPersistence.list();await atomic(path.join(directory,'source-status.json'),{paths:[...new Set(rows.map(r=>r.header?.cwd??r.cwd??null))],count:rows.length});
      await organizer.ready
      await organizer.run(ctx,cwd,rows)?.catch(e=>ctx.logger.warn('Chat organizer: '+e.message))
      const present=new Set()
      for(const row of rows){
        if(stopped)return
        const {id}=row.header
        if(trash.entries.has(id)||!validId.test(id)||!row.header.cwd||!([root,...(cfg.previousWorkspacePaths||[])].includes(row.header.cwd)||path.resolve(row.header.cwd)===cwd))continue
        present.add(id)
        try{
          const file=path.join(mine,id+'.json'), revision=JSON.stringify(row.revision)
          const selected=stage==='export'&&policy.selected(id)
          const cacheKey=(selected?'export:':'catalog:')+revision
          if(!selected&&policy.catalog.has(id)&&seen.get(id)==='export:'+revision)continue
          if(seen.get(id)===cacheKey && (!selected || await fs.stat(file).catch(()=>null)))continue
          const h=await ctx.sessionPersistence.open(id,'read')
          try {
            const {events}=await h.read()
            const title=events.findLast(e=>e.type==='session/title')?.data?.title
            const ownRefs=new Map()
            if(selected){
              collectAttachments(events,ownRefs)
              await atomic(file,{version:1,header:h.header,cut:h.inheritedEventCount,events})
            }
            policy.record(id,title,ownRefs)
            sessionRefs.set(id,ownRefs)
          }finally{await h.close()}
          seen.set(id,cacheKey)
        }catch(e){await atomic(path.join(directory,'export-error.json'),{id,message:e.message});ctx.logger.warn(id+': '+e.message)}
      }
      for(const id of policy.catalog.keys())if(!present.has(id)){policy.catalog.delete(id);policy.hashes.delete(id);seen.delete(id);sessionRefs.delete(id)}
      if(stage==='catalog')return
      if(stage==='export'){
        const refs=new Map()
        for(const [id,entries] of sessionRefs)if(policy.selected(id))for(const [key,hash] of entries)refs.set(key,hash)
        const missing=await syncAttachments(attachmentRoot,mine,peer,refs)
        await atomic(path.join(directory,'attachment-status.json'),{missing})
        await syncFiles(cfg,mine,peer,'export')
        const failed=await packAddons(cfg,mine,pluginPolicy(policy.value,cfg))
        link.pluginMessage=failed.length?'未能打包 / Could not pack: '+failed.join(', '):''
        return
      }
      await syncFiles(cfg,mine,peer,'import',offered)
      const failedPlugins=await receiveAddons(cfg,peer,offered,pluginPolicy(policy.value,cfg))
      if(failedPlugins.length)link.pluginMessage='插件安装失败 / Could not install: '+failedPlugins.join(', ')
      const failures=[]
      const files=await fs.readdir(peer).catch(e=>{if(e.code==='ENOENT')return [];throw e})
      for(const name of files){
        if(stopped)return
        if(!offered.has(name)||!policy.allowed(name,'receive')||!name.endsWith('.json')||!validId.test(name.slice(0,-5)))continue
        try{
          const snap=JSON.parse(await fs.readFile(path.join(peer,name),'utf8'))
          if(name!==snap.header.id+'.json')throw Error('Session ID mismatch')
          const incomingRefs=new Map()
          collectAttachments(snap.events,incomingRefs)
          if(!policy.hashes.has(snap.header.id))policy.hashes.set(snap.header.id,new Set(incomingRefs.values()))
          for(const hash of incomingRefs.values())policy.hashes.get(snap.header.id).add(hash)
          await syncAttachments(attachmentRoot,mine,peer,incomingRefs)
          try{await transfer(ctx,ws,cwd,snap)}
          catch(e){
            if(!e.message.startsWith('Offline edits diverged'))throw e
            const h=await ctx.sessionPersistence.open(snap.header.id,'read')
            let local;try{local=(await h.read()).events}finally{await h.close()}
            const idx=local.findIndex((ev,i)=>i<snap.events.length&&!isDeepStrictEqual(ev,snap.events[i]))
            if(idx<0)throw e
            const hex=createHash('sha256').update(JSON.stringify([snap.header.id,idx,snap.events[idx]])).digest('hex')
            const branch='session-'+[hex.slice(0,8),hex.slice(8,12),'4'+hex.slice(13,16),'8'+hex.slice(17,20),hex.slice(20,32)].join('-')
            if(trash.entries.has(branch))continue
            await transfer(ctx,ws,cwd,{...snap,header:{...snap.header,id:branch}})
            await policy.conflict(snap.header.id,branch)
          }
          await fs.mkdir(path.join(directory,'receipts'),{recursive:true});await atomic(path.join(directory,'receipts',name),{id:snap.header.id,events:snap.events.length})
        }catch(e){failures.push(name);await atomic(path.join(directory,'import-error.json'),{name,message:e.message});ctx.logger.warn(name+': '+e.message)}
      }
      if(failures.length)throw Error('有 '+failures.length+' 段聊天导入失败 / Some chats could not be imported')
    }catch(e){link.error=e.message;throw e}
  }
  async function pulse(){
    if(heartbeat||stopped)return
    heartbeat=true
    try{
      await Promise.all([ready,trash.ready])
      await fs.mkdir(mine,{recursive:true});await fs.mkdir(peer,{recursive:true})
      if(cfg.lan.bind&&!server)server=await serve(cfg.lan,mine,peer)
      if(Date.now()-lastCatalog>60000){lastCatalog=Date.now();await schedule('catalog');await trash.sweep()}
      if(cfg.lan.host)await manual.poll(msg=>manualRPC(cfg.lan,msg),(token,send,receive)=>exchange({...cfg.lan,token,send,receive},mine,peer))
      link.error=null
    }catch(e){link.error=e.message}finally{heartbeat=false}
  }
  ctx.effect(()=>{const timer=setInterval(pulse,8000);void pulse();return ()=>{stopped=true;if(links.get(linkKey(cfg))===link)links.delete(linkKey(cfg));clearInterval(timer);server?.close()}})
}
