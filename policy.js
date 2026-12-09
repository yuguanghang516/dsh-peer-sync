import fs from 'node:fs/promises'
import path from 'node:path'
import {randomUUID} from 'node:crypto'

export async function writeJSON(file,value){
  await fs.mkdir(path.dirname(file),{recursive:true})
  const tmp=file+'.'+randomUUID()+'.tmp'
  try{await fs.writeFile(tmp,JSON.stringify(value),{mode:0o600});await fs.rename(tmp,file)}
  finally{await fs.rm(tmp,{force:true})}
}
const session=/^session-[a-z0-9-]{1,100}$/i
export class LinkPolicy {
  constructor(cfg,other){
    this.cfg=cfg;this.other=other;this.file=path.join(cfg.exchange,'panel-settings.json')
    this.value={mode:cfg.visualPair?'some':'all',ids:[],pushEnabled:false,allowDelete:false,selection:{v:0,by:''},conflicts:{},foreignCopies:{},master:{role:'both',v:0,by:''},pluginSync:cfg.syncAllPlugins?'all':(cfg.portablePlugins||[]).length?'selected':'off',pluginAllow:cfg.portablePlugins||[],pluginAutoInstall:cfg.autoInstallPlugins||[]}
    this.catalog=new Map();this.hashes=new Map();this.queue=Promise.resolve()
  }
  async load(){try{this.value={...this.value,...JSON.parse(await fs.readFile(this.file,'utf8'))}}catch(e){if(e.code!=='ENOENT')throw e}}
  change(fn){
    const run=this.queue.then(async()=>{const v=structuredClone(this.value);if(fn(v)===false)return;await writeJSON(this.file,v);this.value=v})
    this.queue=run.catch(()=>{});return run
  }
  master(role){
    if(!['both',this.cfg.device,this.other].includes(role))throw Error('Invalid primary')
    return this.change(v=>{if(role!==v.master.role){v.allowDelete=false;v.pushEnabled=false}v.master={role,v:v.master.v+1,by:this.cfg.device}})
  }
  merge(m){
    if(!m||!['both',this.other,this.cfg.device].includes(m.role)||![this.other,this.cfg.device].includes(m.by)||!Number.isSafeInteger(m.v)||m.v<1||m.v>=Number.MAX_SAFE_INTEGER)return
    return this.change(v=>{if(m.v<v.master.v || (m.v===v.master.v&&m.by<=v.master.by))return false;if(m.role!==v.master.role){v.allowDelete=false;v.pushEnabled=false}v.master=m})
  }
  select(fn){return this.change(v=>{fn(v);v.selection={v:v.selection.v+1,by:this.cfg.device}})}
  preferences(){const {selection,ids,mode}=this.value;return {selection,ids,mode}}
  mergeSelection(x){
    const mark=x?.selection
    if(!mark||!Number.isSafeInteger(mark.v)||mark.v<=0||mark.v>=Number.MAX_SAFE_INTEGER||
       ![this.cfg.device,this.other].includes(mark.by)||!['all','some'].includes(x.mode)||
       !Array.isArray(x.ids)||x.ids.length>12000||!x.ids.every(id=>typeof id==='string'&&session.test(id)))return
    return this.change(v=>{const old=v.selection;if(mark.v<old.v||(mark.v===old.v&&mark.by<=old.by))return false
      v.mode=x.mode;v.ids=[...new Set(x.ids)];v.selection={v:mark.v,by:mark.by}})
  }
  conflict(original,branch,baseline){
    if(this.value.conflicts[branch]===original&&(!baseline||this.value.foreignCopies[branch]===baseline))return
    return this.change(v=>{v.conflicts[branch]=original;if(baseline)v.foreignCopies[branch]=baseline})
  }
  selected(id){return this.value.mode==='all'||this.value.ids.includes(id)||this.value.ids.includes(this.value.conflicts[id])}
  allowed(name,direction){
    const id=name.replace(/\.json$/,''),attachment=/^attachment-([0-9a-f]{64})\.bin$/.exec(name)
    if(direction==='send'&&/^data-[0-9a-f]{64}\.json$/.test(name))return this.publishedFiles?.has(name)!==false
    if(session.test(id))return !this.trash?.entries.has(id)&&(direction==='receive'||(this.catalog.has(id)&&this.published?.has(id)!==false))&&this.selected(id)
    if(!attachment)return true
    if(direction==='receive'&&this.value.mode==='all')return true
    return [...this.hashes].some(([sid,hashes])=>this.selected(sid)&&(direction!=='send'||this.published?.has(sid)!==false)&&hashes.has(attachment[1]))
  }
  record(id,title,refs){this.catalog.set(id,title||id);this.hashes.set(id,new Set(refs.values()))}
}

// 插件同步策略：off（不同步）/ selected（只同步名单）/ all（全量合并）
export function pluginPolicy(value,cfg){
  const v=value||{}
  const mode=['all','selected','off'].includes(v.pluginSync)?v.pluginSync:(cfg.syncAllPlugins?'all':(cfg.portablePlugins||[]).length?'selected':'off')
  const allow=Array.isArray(v.pluginAllow)?v.pluginAllow:(cfg.portablePlugins||[])
  const auto=Array.isArray(v.pluginAutoInstall)?v.pluginAutoInstall:(cfg.autoInstallPlugins||[])
  return {mode,allow,auto,receiveOffered:v.receiveOffered}
}
