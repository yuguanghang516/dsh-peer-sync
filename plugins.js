import * as fs from 'node:fs/promises'
import path from 'node:path'
import {randomUUID} from 'node:crypto'

// 插件清单与启用：同步中心据此列出本机插件，收到新插件后把它写进 profile 的 bundles。
const pluginName=/^(@[a-z0-9-]+\/)?[a-z0-9-]+$/i

async function readJSON(file){
  try{return JSON.parse(await fs.readFile(file,'utf8'))}catch(e){if(e.code==='ENOENT')return null;return null}
}
async function writeJSON(file,value){
  await fs.mkdir(path.dirname(file),{recursive:true})
  const tmp=file+'.'+randomUUID()+'.tmp'
  try{await fs.writeFile(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600});await fs.rename(tmp,file)}
  finally{await fs.rm(tmp,{force:true})}
}

export function pluginKey(name){return name}

export async function localPlugins(cfg){
  const profile=cfg.profileDirectory
  const out=new Map()
  const manifest=await readJSON(path.join(profile,'package.json'))
  const bundles=Array.isArray(manifest?.dsh?.profile?.bundles)?manifest.dsh.profile.bundles:[]
  const root=path.join(profile,'node_modules')
  let entries=[]
  try{entries=await fs.readdir(root,{withFileTypes:true})}catch(e){if(e.code!=='ENOENT')throw e}
  // dsh plugin add <目录> 装出来的是符号链接，必须跟进去，否则原生插件全都看不到。
  const isDir=async p=>{try{return (await fs.stat(p)).isDirectory()}catch{return false}}
  const candidates=[]
  for(const ent of entries){
    if(ent.name.startsWith('.'))continue
    const full=path.join(root,ent.name)
    if(!await isDir(full))continue
    if(ent.name.startsWith('@')){
      let sub=[]
      try{sub=await fs.readdir(full,{withFileTypes:true})}catch{continue}
      for(const s of sub)if(await isDir(path.join(full,s.name)))candidates.push(ent.name+'/'+s.name)
    }else candidates.push(ent.name)
  }
  for(const name of candidates){
    if(!pluginName.test(name))continue
    const info=await readJSON(path.join(root,name,'package.json'))
    if(!info||info.name!==name)continue
    out.set(name,{name,version:typeof info.version==='string'?info.version:null,
      enabled:bundles.includes(name),native:!!info.dshGo,bundled:name.startsWith('@deepseek-ai/')})
  }
  return [...out.values()].sort((a,b)=>a.name.localeCompare(b.name))
}

// 把插件写进 profile 的 bundles，引擎重启后加载。只做加法，不动其它条目。
export async function enablePlugin(cfg,name){
  if(!pluginName.test(name))throw Error('Invalid plugin name')
  const file=path.join(cfg.profileDirectory,'package.json')
  const manifest=await readJSON(file)
  if(!manifest)return false
  const bundles=manifest.dsh?.profile?.bundles
  if(!Array.isArray(bundles)||bundles.includes(name))return false
  bundles.push(name)
  await writeJSON(file,manifest)
  return true
}

// 与对端清单比对，给同步中心展示：本机有没有、版本差多少。
export function compareInventories(local,remote){
  const byName=new Map(local.map(p=>[p.name,p]))
  const rows=[]
  for(const p of remote){
    if(!p||typeof p.name!=='string'||!pluginName.test(p.name)||p.name==='dsh-peer-sync')continue
    const mine=byName.get(p.name)
    rows.push({name:p.name,remote:p.version,mine:mine?.version??null,
      state:!mine?'missing':mine.version===p.version?'same':'differs'})
  }
  return rows
}
