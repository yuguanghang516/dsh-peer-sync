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
import {lanIP} from './discovery.js'
import {isIPv4} from 'node:net'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {readFileSync} from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {localWorkspacePath,pairingWorkspace,workspaceDirectory} from './workspace.js'

export const inject = ['workspaceRegistry', 'sessionPersistence']
export {pairingWorkspace}
const validId = /^session-[a-z0-9-]{1,100}$/i
// Older DSH Go engines can retain this UI preference without interpreting it.
const portableEvent=event=>event?.type==='team/mode'&&event.ignorable!==true?{...event,ignorable:true}:event
const snapshotDigest=(cut,events)=>createHash('sha256').update(JSON.stringify([cut,events.map(portableEvent)])).digest('hex')
const branchId=identity=>{
 const hex=createHash('sha256').update(JSON.stringify(identity)).digest('hex')
 return 'session-'+[hex.slice(0,8),hex.slice(8,12),'4'+hex.slice(13,16),'8'+hex.slice(17,20),hex.slice(20,32)].join('-')
}
function unreadableSession(error){
 return /corrupt Zstandard session log|contains event type "team\/mode" \(seq \d+\) unknown to this harness/i.test(error.message)
}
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
    if (!isDeepStrictEqual(portableEvent(local[i]),portableEvent(incoming[i]))) return 'conflict'
  }
  return local.length < incoming.length ? 'append' : 'current'
}

export function outboundSnapshot(header,cut,events){
 const {cwd:_localDirectory,...portableHeader}=header
 return {version:1,header:portableHeader,cut,events:events.map(portableEvent)}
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
  const {header,events,cut}=snapshot||{}
  if(snapshot?.version!==1||typeof header?.id!=='string'||!validId.test(header.id)||!Array.isArray(events)||
      !Number.isSafeInteger(cut) || cut<0 || cut>events.length) throw Error('Invalid session snapshot')
  const target=localWorkspacePath(cwd)
  if(!target)throw Error('接收工作区必须是本机绝对路径 / Receiving workspace must be a local absolute path')
  const store=ctx.sessionPersistence
  let existing,state,reader
  try{
    existing=await store.stat(header.id)
    if(existing){
      if(localWorkspacePath(existing.header.cwd)!==target&&await workspaceDirectory(existing.header.cwd)!==target)throw Error('同 ID 的聊天已属于另一个本机工作区 / Same ID belongs to another local workspace')
      reader=await store.open(header.id,'read')
      state=compare((await reader.read()).events,events)
    }
  }catch(error){
    if(!unreadableSession(error))throw error
    throw Object.assign(new Error('Local session log is corrupt',{cause:error}),{code:'PEER_LOCAL_LOG_CORRUPT'})
  }finally{await reader?.close()}
  if(existing){
    if(state==='conflict') throw Error('Offline edits diverged; both versions retained')
    if(state==='current'){await refreshList(ctx,store,header.id);await workspace.attachSession(header.id);return false}
  }
  const h=existing ? await store.open(header.id,'write') :
    await store.create({...header,cwd:target},{inheritedEventCount:cut})
  try {
    const local=(await h.read()).events
    const state=compare(local,events)
    if(state==='conflict') throw Error('Offline edits diverged; both versions retained')
    if(state==='append') await h.append(events.slice(local.length).map(portableEvent))
    await h.flush()
  } finally {await h.close()}
  await refreshList(ctx,store,header.id)
  await workspace.attachSession(header.id)
  return true
}

export function apply(ctx,cfg={}) {
 const home=process.env.DSH_HOME||path.join(os.homedir(),'.dsh')
 if(cfg.device)return startLink(ctx,cfg)
 let initial
 try{initial=JSON.parse(readFileSync(path.join(home,'peer-sync-settings.json'),'utf8'))}catch(e){if(e.code!=='ENOENT')ctx.logger.warn(e.message)}
 const defaults=async chosen=>{
  const workspace=await pairingWorkspace(ctx.workspaceRegistry,chosen)
  return {workspace,profileDirectory:initial?.profileDirectory||path.join(home,'profiles',process.platform==='win32'?'desktop':'web'),sharedDirectory:path.join(workspace,'DSH-Shared'),syncAllPlugins:false,portablePlugins:[],autoInstallPlugins:[]}
 }
 const center=setupCenter(ctx,home,defaults,c=>{if(!links.has(linkKey(c)))startLink(ctx,c)})
 if(process.platform==='win32')startDesktopPanel(ctx,center)

  ctx.inject?.(['dshGo'],(c)=>{
    c.dshGo?.strip?.('peer-sync-status',(scope,emit,caps)=>{
      const en=String(caps?.locale||'').startsWith('en')
      const paint=()=>{
        if(!status.paired)return emit({text:en?'Not paired yet':'未配对，先配对',tone:'warn'})
        const incoming=center.notices().incoming[0]
        if(incoming)return emit({text:en?'Sync request · '+incoming.name:'待接受同步 · '+incoming.name,tone:'warn'})
        const received=center.notices().received[0]
        if(received)return emit({text:en?'Received chats · '+received.name:'已收到聊天 · '+received.name,tone:'good'})
        const online=[...links.values()].some(l=>Date.now()-l.contact<90000)
        emit({text:online?(en?'Manual sync · Online':'手动同步 · 设备在线'):(en?'Manual sync · Open center':'手动同步 · 打开中心'),tone:online?'good':'muted'})
      }
      paint()
      const timer=setInterval(paint,6000)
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
  policy.published=new Set()
  policy.publishedFiles=new Set()
  const link={cfg,policy,other:peers.get(side),contact:0,error:null}
  const importLog=path.join(directory,'failed-imports.json')
  const failuresReady=fs.readFile(importLog,'utf8').then(JSON.parse).then(rows=>{
    link.failedImports=Array.isArray(rows)?rows.filter(row=>validId.test(row?.id||'')):[]
  }).catch(error=>{
    if(error.code!=='ENOENT')ctx.logger.warn('Peer sync: failed import history could not be loaded: '+error.message)
    link.failedImports=[]
  })
  const initialHost=cfg.lan.host
  const trash=trashFor(process.env.DSH_HOME||path.join(os.homedir(),'.dsh'))
  policy.trash=trash
  link.describe=id=>trash.describe(ctx,cfg,id)
  link.erase=job=>trash.erase(ctx,cfg,job,links)
  const manual=new ManualSession(link,{confirm:true,prepare:()=>schedule('export'),apply:(names,options)=>schedule('import',new Set(names),options),erase:link.erase})
  link.incoming=()=>{
    manual.expire()
    return manual.incoming?.decision==='waiting'?manual.incoming.job:null
  }
  link.respond=(id,allow,plugins)=>{manual.respond(id,allow,plugins);void pulse()}
  link.syncBusy=()=>{manual.expire();return !!(manual.active||manual.pending)}
  link.request=(kind,args)=>{
    const plan=pluginPolicy(policy.value,cfg)
    const preview={chats:[...policy.catalog.keys()].filter(id=>policy.selected(id)).length,
      files:Boolean(cfg.sharedDirectory),plugins:plan.mode==='all'?'all':plan.mode==='selected'?plan.allow.length:0}
    manual.request(kind,kind==='delete'?args:{preview});void pulse()
  }
  link.retry=async id=>{
    await failuresReady
    if(link.syncBusy())throw Error('请等本次同步结束 / Sync in progress')
    const ids=(link.failedImports||[]).filter(item=>!id||item.id===id).map(item=>item.id+'.json')
    if(!ids.length)throw Error('没有可重试的失败记录 / No failed imports to retry')
    await schedule('retry',new Set(ids))
    link.error=null;link.note='失败项重试完成 / Retry completed'
  }
  link.tick=()=>schedule('catalog').catch(e=>{link.error=e.message})
  cfg.lan={...cfg.lan,policy,manual,onContact:address=>{link.contact=Date.now();link.lastAddress=address}}
  const loadAddress=ready.then(()=>{if(initialHost&&policy.value.peerAddress)cfg.lan.host=policy.value.peerAddress})
  link.reconnect=async address=>{
    if(!initialHost)throw Error('请在主动连接的设备上更新地址 / Change the address on the connecting device')
    if(!isIPv4(address)||!lanIP(address)||address.startsWith('127.'))throw Error('请输入手机的局域网 IPv4 地址 / Enter the phone’s local IPv4 address')
    if(link.syncBusy())throw Error('请等本次同步结束 / Sync in progress')
    await loadAddress
    await manualRPC({...cfg.lan,host:address,onContact:undefined},{op:'poll',master:policy.value.master},{rediscover:false})
    await policy.change(v=>{v.peerAddress=address})
    cfg.lan.host=address
    cfg.lan.onContact(address)
    link.error=null
    link.note='已重连，可以同步 / Reconnected'
  }
  links.set(linkKey(cfg),link)
  const organizer=organizerFor(process.env.DSH_HOME||path.join(os.homedir(),'.dsh'))
  ctx.effect(()=>organizer.register(link))
  const seen=new Map()
  const sessionRefs=new Map()
  const fileMessages={}
  const attachmentRoot=path.join(cfg.profileDirectory ? path.dirname(path.dirname(cfg.profileDirectory)) : (process.env.DSH_HOME||path.join(os.homedir(),'.dsh')),'attachments','v1')
  let stopped=false,server,chain=Promise.resolve(),heartbeat=false,lastCatalog=0
  function schedule(stage,offered,importOptions){
    const next=chain.then(()=>tick(stage,offered,importOptions))
    chain=next.catch(()=>{});return next
  }
  async function stageFiles(stage,offered){
    try{
      const result=await syncFiles(cfg,mine,peer,stage,offered)
      if(stage==='export')policy.publishedFiles=result.published
      fileMessages[stage]=[
        result.failed&&'共享文件失败 '+result.failed+' 个 / Shared files failed: '+result.failed,
        result.conflicts&&'本机文件已保留，另存 '+result.conflicts+' 个冲突副本 / Shared file conflicts saved: '+result.conflicts,
      ].filter(Boolean).join(' · ')
    }catch(error){
      fileMessages[stage]='共享文件暂不可同步 / Shared file sync unavailable'
      ctx.logger.warn('Shared file sync: '+error.message)
    }
    link.fileMessage=[...new Set(Object.values(fileMessages).filter(Boolean))].join(' · ')
  }
  async function tick(stage,offered,importOptions){
    if(stopped)throw Error('Plugin stopped')
    try {
      await Promise.all([ready,trash.ready,failuresReady])
      const cwd=await workspaceDirectory(root)
      if(!cwd)throw Error('配对指定的本机工作区无法访问 / The paired local workspace is unavailable')
      if(stage==='export'){policy.published.clear();policy.publishedFiles.clear();link.exportMessage=''}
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
      if(stage==='catalog'||stage==='export'){
      const rows=await ctx.sessionPersistence.list();await atomic(path.join(directory,'source-status.json'),{paths:[...new Set(rows.map(r=>r.header?.cwd??r.cwd??null))],count:rows.length});
      await organizer.ready
      await organizer.run(ctx,cwd,rows)?.catch(e=>ctx.logger.warn('Chat organizer: '+e.message))
      const present=new Set()
      const workspaceCache=new Map()
      let unreadable=0
      for(const row of rows){
        if(stopped)return
        const {id}=row.header
        const local=localWorkspacePath(row.header.cwd)
        if(trash.entries.has(id)||!validId.test(id)||!local)continue
        if(!workspaceCache.has(local))workspaceCache.set(local,local===cwd?cwd:await workspaceDirectory(local))
        const resolved=workspaceCache.get(local)
        if(resolved!==cwd&&(resolved||!(cfg.previousWorkspacePaths||[]).includes(row.header.cwd)))continue
        present.add(id)
        try{
          const file=path.join(mine,id+'.json'), revision=JSON.stringify(row.revision)
          const selected=stage==='export'&&policy.selected(id)
          const baseline=policy.value.foreignCopies[id]
          const cacheKey=(selected?'export:':'catalog:')+revision+(baseline||'')
          if(revision!=null&&!selected&&policy.catalog.has(id)&&seen.get(id)==='export:'+revision)continue
          if(revision!=null&&seen.get(id)===cacheKey&&(!selected||await fs.stat(file).catch(()=>null))){
            if(selected)policy.published.add(id)
            continue
          }
          const h=await ctx.sessionPersistence.open(id,'read')
          let publish=false
          try {
            const {events}=await h.read()
            const title=events.findLast(e=>e.type==='session/title')?.data?.title
            const ownRefs=new Map()
            if(selected&&(!baseline||snapshotDigest(h.inheritedEventCount,events)!==baseline)){
              collectAttachments(events,ownRefs)
              await atomic(file,outboundSnapshot(h.header,h.inheritedEventCount,events))
              publish=true
            }
            policy.record(id,title,ownRefs)
            sessionRefs.set(id,ownRefs)
          }finally{await h.close()}
          if(publish)policy.published.add(id)
          seen.set(id,selected&&!publish?'catalog:'+revision:cacheKey)
        }catch(e){
          if(stage==='export'&&policy.selected(id))unreadable++
          policy.published.delete(id);seen.delete(id);sessionRefs.delete(id);policy.hashes.delete(id)
          await atomic(path.join(directory,'export-error.json'),{id,message:e.message})
          ctx.logger.warn(id+': '+e.message)
        }
      }
      for(const id of policy.catalog.keys())if(!present.has(id)){policy.catalog.delete(id);policy.hashes.delete(id);seen.delete(id);sessionRefs.delete(id)}
      if(stage==='catalog')return
      if(stage==='export'){
        if(unreadable)link.exportMessage='本机有 '+unreadable+' 段聊天无法读取，本次未发送 / Unreadable local chats skipped: '+unreadable
        const refs=new Map()
        for(const [id,entries] of sessionRefs)if(policy.published.has(id))for(const [key,hash] of entries)refs.set(key,hash)
        const missing=await syncAttachments(attachmentRoot,mine,peer,refs)
        await atomic(path.join(directory,'attachment-status.json'),{missing})
        await stageFiles('export')
        const failed=await packAddons(cfg,mine,pluginPolicy(policy.value,cfg))
        link.pluginMessage=failed.length?'未能打包 / Could not pack: '+failed.join(', '):''
        return
      }
      }
      if(stage==='import'){
        await stageFiles('import',offered)
        if(importOptions?.plugins!==false){
          const failedPlugins=await receiveAddons(cfg,peer,offered,pluginPolicy(policy.value,cfg))
          if(failedPlugins.length)link.pluginMessage='插件安装失败 / Could not install: '+failedPlugins.join(', ')
        }
      }
      const failures=[]
      const delivered=[]
      let recovered=0
      const pendingFailures=new Map(link.failedImports.map(item=>[item.id,item]))
      for(const name of offered){
        if(stopped)return
        const id=name.slice(0,-5)
        if(!name.endsWith('.json')||!validId.test(id))continue
        if(stage==='retry'?trash.entries.has(id):!policy.allowed(name,'receive'))continue
        let title=pendingFailures.get(id)?.title||id,localId=id
        try{
          const snap=JSON.parse(await fs.readFile(path.join(peer,name),'utf8'))
          if(name!==snap.header.id+'.json')throw Error('Session ID mismatch')
          const receivedTitle=snap.events.findLast(event=>event.type==='session/title')?.data?.title
          if(typeof receivedTitle==='string'&&receivedTitle)title=receivedTitle.slice(0,120)
          const incomingRefs=new Map()
          collectAttachments(snap.events,incomingRefs)
          if(!policy.hashes.has(snap.header.id))policy.hashes.set(snap.header.id,new Set(incomingRefs.values()))
          for(const hash of incomingRefs.values())policy.hashes.get(snap.header.id).add(hash)
          await syncAttachments(attachmentRoot,mine,peer,incomingRefs)
          let changed
          try{changed=await transfer(ctx,ws,cwd,snap)}
          catch(e){
            let identity
            let repairing=e.code==='PEER_LOCAL_LOG_CORRUPT'||(unreadableSession(e)&&e.message.includes(snap.header.id))
            if(repairing){
              identity=[snap.header.id,'local-log-recovery']
            }else{
              if(!e.message.startsWith('Offline edits diverged'))throw e
              let handle
              try{
                handle=await ctx.sessionPersistence.open(snap.header.id,'read')
                const local=(await handle.read()).events
                const idx=local.findIndex((ev,i)=>i<snap.events.length&&!isDeepStrictEqual(portableEvent(ev),portableEvent(snap.events[i])))
                if(idx<0)throw e
                identity=[snap.header.id,idx,snap.events[idx]]
              }catch(error){
                if(!unreadableSession(error)||!error.message.includes(snap.header.id))throw error
                repairing=true
                identity=[snap.header.id,'local-log-recovery']
              }finally{await handle?.close()}
            }
            let branch=branchId(identity)
            if(trash.entries.has(branch))continue
            const restore=()=>transfer(ctx,ws,cwd,{...snap,header:{...snap.header,id:branch}})
            try{changed=await restore()}
            catch(error){
              if(!repairing&&(error.code==='PEER_LOCAL_LOG_CORRUPT'||unreadableSession(error)))throw error
              if(error.code!=='PEER_LOCAL_LOG_CORRUPT'&&!unreadableSession(error))throw error
              branch=branchId([...identity,'compatible-recovery-v1'])
              if(trash.entries.has(branch))continue
              changed=await restore()
            }
            localId=branch
            await policy.conflict(snap.header.id,branch,snapshotDigest(snap.cut,snap.events))
            if(repairing&&changed)recovered++
          }
          if(changed)delivered.push({title,id:localId})
          await fs.mkdir(path.join(directory,'receipts'),{recursive:true});await atomic(path.join(directory,'receipts',name),{id:localId,events:snap.events.length})
          if(localId!==id)await atomic(path.join(directory,'receipts',localId+'.json'),{id:localId,events:snap.events.length})
          pendingFailures.delete(id)
        }catch(e){
          const reason=e.code==='ENOENT'?'缓存缺失，请从发送端重新发这段聊天 / Cached snapshot missing; send the chat again':e.message
          const item={id,title,message:reason,at:Date.now()}
          failures.push(item);pendingFailures.set(id,item)
          ctx.logger.warn(name+': '+e.message)
        }
      }
      link.chatMessage=recovered?'已从对端恢复 '+recovered+' 段聊天的副本 / Chat recovery copies: '+recovered:''
      if(delivered.length)link.delivery={id:randomUUID(),at:Date.now(),count:delivered.length,chats:delivered.slice(0,3),titles:delivered.slice(0,3).map(item=>item.title),workspace:cwd}
      if(failures.length||pendingFailures.size!==link.failedImports.length){
        link.failedImports=[...pendingFailures.values()].sort((a,b)=>b.at-a.at).slice(0,100)
        await atomic(importLog,link.failedImports)
      }
      if(failures.length){
        await atomic(path.join(directory,'import-error.json'),{...failures.at(-1),failures})
        throw Error('有 '+failures.length+' 段聊天导入失败 / '+failures.length+' chats could not be imported')
      }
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
      await loadAddress
      if(cfg.lan.host){
        await manual.poll(msg=>manualRPC(cfg.lan,msg),(token,send,receive)=>exchange({...cfg.lan,token,send,receive},mine,peer))
        if(cfg.lan.host!==(policy.value.peerAddress||initialHost))await policy.change(v=>{v.peerAddress=cfg.lan.host})
      }
      link.error=null
    }catch(e){link.error=e.message}finally{heartbeat=false}
  }
  ctx.effect(()=>{const timer=setInterval(pulse,8000);void pulse();return ()=>{stopped=true;if(links.get(linkKey(cfg))===link)links.delete(linkKey(cfg));clearInterval(timer);server?.close()}})
}
