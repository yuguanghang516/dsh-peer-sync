import fs from 'node:fs/promises'
import path from 'node:path'

export function localWorkspacePath(value,platformPath=path){
 if(typeof value!=='string'||value.includes('\0')||!platformPath.isAbsolute(value))return null
 if(platformPath.sep==='\\'&&!/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value))return null
 const normalized=platformPath.normalize(value)
 const root=platformPath.parse(normalized).root
 return normalized===root?root:normalized.replace(platformPath.sep==='\\'?/[\\/]+$/:/\/+$/,'')
}

export async function workspaceDirectory(value){
 const local=localWorkspacePath(value)
 if(!local)return null
 try{
  const canonical=await fs.realpath(local)
  return (await fs.stat(canonical)).isDirectory()?localWorkspacePath(canonical):null
 }catch(error){
  if(!['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code))throw error
  return null
 }
}

export async function pairingWorkspace(registry,preferred){
 if(preferred!==undefined&&preferred!==null){
  const chosen=await workspaceDirectory(preferred)
  if(chosen)return chosen
  throw Error('选定的本机工作区无法访问，请重新选择 / The selected local workspace is unavailable')
 }
 const candidates=new Set()
 for(const workspace of registry.list?.()||[]){
  const canonical=await workspaceDirectory(workspace.path)
  if(canonical)candidates.add(canonical)
 }
 if(candidates.size===1)return candidates.values().next().value
 if(candidates.size>1)throw Error('请先选本机要同步的工作区 / Choose a local workspace first')
 throw Error('请先在 DSH 打开或创建一个工作区，再回来配对 / Open or create a DSH workspace and try again')
}
