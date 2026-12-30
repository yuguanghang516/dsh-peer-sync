import {collectAttachments} from './attachments.js'
import {advertise,discover,lanIP} from './discovery.js'
import https from 'node:https'
import {createReadStream,createWriteStream,readFileSync} from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {Transform} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {createHash,randomUUID} from 'node:crypto'

const blob = /^attachment-([a-f0-9]{64})\.bin$/
const jsonName = /^(plugins|(?:data|addon)-[a-f0-9]{64}|session-[a-z0-9-]{1,100})\.json$/i
const allowed={test:name=>jsonName.test(name)||blob.test(name)}
const limit = 64 * 1024 * 1024
async function body(stream,max=limit) {
  const decoder=new TextDecoder(); let size=0,text=''
  for await(const chunk of stream){
    size+=chunk.length
    if(size>max) throw Error('Snapshot exceeds 64 MiB')
    text+=decoder.decode(chunk,{stream:true})
  }
  return text+decoder.decode()
}
function meter(hash,max=limit) {
  let size=0
  return new Transform({
    transform(chunk,_encoding,done){
      size+=chunk.length
      if(size>max){done(Error('Snapshot exceeds 64 MiB'));return}
      hash.update(chunk);done(null,chunk)
    }
  })
}
async function hashFile(file){
  const hash=createHash('sha256')
  for await(const chunk of createReadStream(file))hash.update(chunk)
  return hash.digest('hex')
}
const digestCache=new Map()
async function manifest(dir, blobs=true, filter=()=>true){
  const result={}
  for(const name of await fs.readdir(dir)){
    if(filter(name) && allowed.test(name) && (blobs||!blob.test(name))){
      const file=path.join(dir,name)
      const st=await fs.stat(file,{bigint:true});if(st.size>limit)throw Error('Snapshot exceeds 64 MiB: '+name)
      const rev=[st.ino,st.size,st.ctimeNs,st.mtimeNs].join(':');let entry=digestCache.get(file)
      if(entry?.rev!==rev){entry={rev,hash:await hashFile(file)};if(digestCache.size>8192)digestCache.clear();digestCache.set(file,entry)}
      result[name]=entry.hash
    }
  }
  return result
}
async function receive(stream,dir,name){
  if(!allowed.test(name))throw Error('Unexpected filename')
  const match=blob.exec(name)
  const hash=createHash('sha256')
  const tmp=path.join(dir,randomUUID()+'.tmp')
  let complete=false
  try{
    await pipeline(stream,meter(hash),createWriteStream(tmp,{flags:'wx',mode:0o600}))
    if(match&&hash.digest('hex')!==match[1])throw Error('Bad attachment checksum')
    const snapshot=match?null:JSON.parse(await fs.readFile(tmp,'utf8'))
    await fs.rename(tmp,path.join(dir,name))
    complete=true
    return snapshot
  }finally{if(!complete)await fs.rm(tmp,{force:true})}
}
function rememberAttachments(cfg,name,snap){
 if(!cfg.policy||!name.startsWith('session-')||!name.endsWith('.json')||!snap)return
 if(snap.header?.id!==name.slice(0,-5)||!Array.isArray(snap.events))return
 const refs=new Map();collectAttachments(snap.events,refs)
 const hashes=cfg.policy.hashes.get(snap.header.id)||new Set()
 for(const h of refs.values())hashes.add(h)
 cfg.policy.hashes.set(snap.header.id,hashes)
}
function transferOrder(map){
 return Object.entries(map).sort(([a],[b])=>Number(blob.test(a))-Number(blob.test(b)))
}
function options(hex){
  if(!/^[0-9a-f]{64}$/i.test(hex||''))throw Error('Provide a 32-byte hex pairing key')
  return {minVersion:'TLSv1.2'}
}
export async function serve(cfg,mine,peer){
  const tls=options(cfg.key)
  if(!cfg.bind)throw Error('Set the Windows LAN address in bind')
  await Promise.all([mine,peer].map(d=>fs.mkdir(d,{recursive:true})))
  const server=https.createServer({...tls,cert:readFileSync(cfg.certFile),key:readFileSync(cfg.privateKeyFile)},async(req,res)=>{
    try{
      if(!lanIP(req.socket.remoteAddress||'')){res.writeHead(403).end();return}
      if(req.headers.authorization!=='Bearer '+cfg.key){res.writeHead(403).end();return}
      cfg.onContact?.(req.socket.remoteAddress)
      const token=req.headers['x-peer-manual']
      if(cfg.manual){
        if(req.method==='POST'&&req.url==='/manual'){
          try{const reply=await cfg.manual.control(JSON.parse(await body(req,1024*1024)));res.end(JSON.stringify(reply))}
          catch(e){res.writeHead(409).end(JSON.stringify({error:e.message}))}
          return
        }
        const mode=['/manifest','/preferences','/offered'].includes(req.url)?undefined:req.method==='PUT'?'receive':'send'
        if(!cfg.manual.permits(token,mode)){res.writeHead(403).end();return}
      }
      if(req.url==='/offered'&&req.method==='POST'&&cfg.manual?.permits(token,'receive')){
        const names=JSON.parse(await body(req,1024*1024))
        if(!Array.isArray(names)||!names.every(n=>typeof n==='string'&&allowed.test(n)))throw Error('Invalid inventory')
        cfg.manual.active.offered=names
        if(cfg.policy?.value.mode==='some')for(const n of names){
          if(n.startsWith('session-')&&cfg.policy.allowed(n,'receive')){
            const raw=await fs.readFile(path.join(peer,n)).catch(e=>{if(e.code!=='ENOENT')throw e})
            if(raw)rememberAttachments(cfg,n,JSON.parse(raw))
          }
        }
        res.writeHead(204).end();return
      }
      if(req.url==='/preferences'&&req.method==='POST'&&cfg.policy){
        const raw=await body(req,1024*1024);await cfg.policy.mergeSelection(JSON.parse(raw));res.end(JSON.stringify(cfg.policy.preferences()));return
      }
      if(req.url==='/manifest'&&req.method==='GET'){
        if(!cfg.manual&&req.headers['x-peer-primary'])await cfg.policy?.merge(JSON.parse(req.headers['x-peer-primary']))
        res.end(JSON.stringify({attachments:true,selection:!!cfg.policy,selectionStamp:cfg.policy?.value.selection,master:cfg.policy?.value.master,local:cfg.manual&&!cfg.manual.permits(token,'send')?{}:await manifest(mine,req.headers['x-peer-attachments']==='1',n=>cfg.policy?.allowed(n,'send')!==false),received:await manifest(peer)}));return
      }
      const name=req.url.slice(1)
      if(!allowed.test(name)){res.writeHead(404).end();return}
      if(cfg.policy?.allowed(name,req.method==='GET'?'send':'receive')===false){res.writeHead(req.method==='PUT'?204:404).end();return}
      if(req.method==='GET'){
        const file=path.join(mine,name),st=await fs.stat(file)
        if(st.size>limit)throw Error()
        res.writeHead(200,{'Content-Length':String(st.size)})
        await pipeline(createReadStream(file),res);return
      }
      if(req.method==='PUT'){const snap=await receive(req,peer,name);rememberAttachments(cfg,name,snap);res.writeHead(204).end();return}
      res.writeHead(405).end()
    }catch{
      if(!res.headersSent)res.writeHead(400).end()
      else if(!res.destroyed)res.destroy()
    }
  })
  server.requestTimeout=60000
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(cfg.port||39463,cfg.bind,ok)})
  advertise(server,cfg);return server
}
  function request(cfg,method,uri,data,timeout=30000,sink){
    return new Promise((ok,fail)=>{
      const req=https.request({...options(cfg.key),hostname:cfg.host,port:cfg.port||39463,method,path:uri,agent:false,
        // Pin the paired device certificate and require the matching DNS identity.
        servername:'dsh-peer.local',ca:readFileSync(cfg.certFile),headers:{...(cfg.token?{'x-peer-manual':cfg.token}:{}),...(cfg.policy?{'x-peer-primary':JSON.stringify(cfg.policy.value.master)}:{}),'x-peer-attachments':'1',authorization:'Bearer '+cfg.key}},async res=>{
          try{
            if(res.statusCode>=300){
              const text=await body(res);let msg
              try{msg=JSON.parse(text).error}catch{}
              throw Error(msg||'Sync HTTP '+res.statusCode)
            }
            ok(sink?await sink(res):await body(res))
          }catch(e){fail(e)}
        })
      const deadline=setTimeout(()=>req.destroy(Error('Peer timeout')),timeout)
      req.once('close',()=>clearTimeout(deadline))
      req.on('error',fail)
      if(data&&typeof data==='object'&&!Buffer.isBuffer(data)&&typeof data.path==='string')pipeline(createReadStream(data.path),req).catch(fail)
      else req.end(data)
    })
  }
  async function download(cfg,name,dir,expected){
    const match=blob.test(name),tmp=path.join(dir,randomUUID()+'.tmp')
    let complete=false
    try{
      return await request(cfg,'GET','/'+name,undefined,30000,async res=>{
        const hash=createHash('sha256')
        await pipeline(res,meter(hash),createWriteStream(tmp,{flags:'wx',mode:0o600}))
        if(hash.digest('hex')!==expected)throw Error('File changed during transfer; retry')
        const snap=match?null:JSON.parse(await fs.readFile(tmp,'utf8'))
        await fs.rename(tmp,path.join(dir,name));complete=true
        return snap
      })
    }finally{if(!complete)await fs.rm(tmp,{force:true})}
  }

export async function manualRPC(cfg,msg,{rediscover=true}={}){
 const timeout=msg.op==='poll'?4500:120000
 const call=async()=>JSON.parse(await request(cfg,'POST','/manual',Buffer.from(JSON.stringify(msg)),timeout))
 try{const value=await call();cfg.onContact?.(cfg.host);return value}catch(e){
   if(!rediscover)throw e
   if(!['EHOSTUNREACH','ENETUNREACH','ECONNREFUSED','ETIMEDOUT','ECONNRESET'].includes(e.code)&&e.message!=='Peer timeout')throw e
   cfg.host=await discover(cfg);const value=await call();cfg.onContact?.(cfg.host);return value
 }
}
async function direct(cfg,mine,peer){
  await fs.mkdir(peer,{recursive:true})
  let remote=JSON.parse((await request(cfg,'GET','/manifest')).toString())
  if(remote.selection&&cfg.policy){
    const before=JSON.stringify(cfg.policy.value.selection)
    const reply=await request(cfg,'POST','/preferences',Buffer.from(JSON.stringify(cfg.policy.preferences())))
    await cfg.policy.mergeSelection(JSON.parse(reply))
    if(before!==JSON.stringify(cfg.policy.value.selection)||JSON.stringify(remote.selectionStamp)!==JSON.stringify(cfg.policy.value.selection))remote=JSON.parse(await request(cfg,'GET','/manifest'))
  }
  await cfg.policy?.merge(remote.master);cfg.onContact?.(cfg.host)
  const local=cfg.send===false?{}:await manifest(mine,true,n=>cfg.policy?.allowed(n,'send')!==false),received=await manifest(peer)
  if(cfg.token&&cfg.send)await request(cfg,'POST','/offered',Buffer.from(JSON.stringify(Object.keys(local))))
  for(const [name,hash] of transferOrder(local)){
    if((remote.attachments||!blob.test(name)) && hash!==remote.received[name]){
      const file=path.join(mine,name),st=await fs.stat(file)
      if(st.size>limit)throw Error('Snapshot exceeds 64 MiB')
      await request(cfg,'PUT','/'+name,{path:file})
    }
  }
  for(const [name,hash] of transferOrder(cfg.receive===false?{}:remote.local)){
    if(!allowed.test(name))throw Error('Unexpected manifest entry')
    if(cfg.policy?.allowed(name,'receive')===false)continue
    if(hash===received[name]){
      if(name.startsWith('session-')&&cfg.policy?.value.mode==='some')rememberAttachments(cfg,name,JSON.parse(await fs.readFile(path.join(peer,name),'utf8')))
      continue
    }
    rememberAttachments(cfg,name,await download(cfg,name,peer,hash))
  }
  return Object.keys(remote.local)
}

export async function exchange(cfg,mine,peer){
  try{return await direct(cfg,mine,peer)}catch(e){
    if(!['EHOSTUNREACH','ENETUNREACH','ECONNREFUSED','ETIMEDOUT','ECONNRESET'].includes(e.code)&&e.message!=='Peer timeout')throw e
    const host=await discover(cfg);cfg.host=host
    return direct(cfg,mine,peer)
  }
}
