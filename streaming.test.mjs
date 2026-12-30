import assert from 'node:assert/strict'
import {createReadStream,readFileSync} from 'node:fs'
import fs from 'node:fs/promises'
import https from 'node:https'
import path from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {pipeline} from 'node:stream/promises'
import os from 'node:os'
import {Pairing} from './pairing.js'

const here=path.dirname(fileURLToPath(import.meta.url))
const packageDir=here
const {serve,exchange}=await import(pathToFileURL(path.join(packageDir,'lan.js')).href)
let key,certFile,privateKeyFile,work
let nextPort=47501
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))

// Use the real pairing flow once to generate a throwaway loopback TLS identity.
const pairRoot=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-peer-streaming-pair-'))
{
  let hostCfg
  const host=new Pairing(path.join(pairRoot,'host'),async()=>({}),cfg=>{hostCfg=cfg})
  const client=new Pairing(path.join(pairRoot,'client'),async()=>({}),()=>{})
  try{
    await host.init();await client.init()
    const invite=await host.invite()
    await client.join('127.0.0.1:'+invite.port,invite.code)
  }finally{host.close();client.close()}
  key=hostCfg.lan.key
  certFile=hostCfg.lan.certFile
  privateKeyFile=hostCfg.lan.privateKeyFile
}
work=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-peer-streaming-'))

function cfg(port=nextPort++){
  return {key,bind:'127.0.0.1',host:'127.0.0.1',port,certFile,privateKeyFile}
}

async function dirs(name){
  const base=path.join(work,name)
  const d={base,aout:path.join(base,'aout'),ain:path.join(base,'ain'),bout:path.join(base,'bout'),bin:path.join(base,'bin')}
  await fs.mkdir(d.aout,{recursive:true});await fs.mkdir(d.ain,{recursive:true})
  await fs.mkdir(d.bout,{recursive:true});await fs.mkdir(d.bin,{recursive:true})
  return d
}

async function startServer(c,d){
  return serve(c,d.aout,d.ain)
}

async function stopServer(server){
  if(!server.listening)return
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
  await sleep(50)
}

async function hash(file){
  const h=createHash('sha256')
  for await(const chunk of createReadStream(file))h.update(chunk)
  return h.digest('hex')
}

async function writeBlob(dir,size,fill=0x61){
  const tmp=path.join(dir,'payload.tmp')
  const h=createHash('sha256')
  const buf=Buffer.alloc(64*1024,fill)
  const fh=await fs.open(tmp,'w')
  try{
    let left=size
    while(left>0){
      const n=Math.min(left,buf.length)
      await fh.write(buf,0,n)
      h.update(buf.subarray(0,n))
      left-=n
    }
  }finally{await fh.close()}
  const digest=h.digest('hex'),name=`attachment-${digest}.bin`
  await fs.rename(tmp,path.join(dir,name))
  return {name,digest}
}

async function writeSnapshot(file,id,size){
  const prefix=JSON.stringify({version:1,header:{id},cut:0,events:[],padding:''})
  const start=prefix.lastIndexOf('}')
  const head=prefix.slice(0,start)+',"pad":"'
  const tail='"}'
  const needed=size-Buffer.byteLength(head)-Buffer.byteLength(tail)
  assert.ok(needed>=0,'size enough for snapshot headers')
  const fh=await fs.open(file,'w')
  try{
    await fh.write(head)
    const buf=Buffer.alloc(64*1024,0x61)
    let left=needed
    while(left>0){const n=Math.min(left,buf.length);await fh.write(buf,0,n);left-=n}
    await fh.write(tail)
  }finally{await fh.close()}
}

function rawRequest(c,method,uri,body,{headers={}}={}){
  return new Promise((resolve,reject)=>{
    const req=https.request({hostname:c.host,port:c.port,method,path:uri,agent:false,
      ca:readFileSync(c.certFile),servername:'dsh-peer.local',
      headers:{authorization:'Bearer '+c.key,'x-peer-attachments':'1',...headers}},res=>{
      const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString()}))
    })
    req.on('error',reject)
    if(body===undefined)req.end()
    else if(typeof body==='string'||Buffer.isBuffer(body))req.end(body)
    else pipeline(body,req).catch(reject)
  })
}

async function waitFor(predicate,message,timeout=5000){
  const until=Date.now()+timeout
  while(Date.now()<until){if(await predicate())return;await sleep(40)}
  throw Error('timeout waiting for '+message)
}

async function noTemps(dir){
  return (await fs.readdir(dir)).every(name=>!name.endsWith('.tmp'))
}

async function check(name,fn){
  const start=Date.now()
  try{await fn();console.log('PASS '+name+' ('+(Date.now()-start)+'ms)')}
  catch(error){console.error('FAIL '+name);throw error}
}

function getOutcome(c,uri){
  return new Promise(resolve=>{
    const state={status:null,bytes:0,complete:null,aborted:false,ended:false,error:null,requestError:null}
    let settled=false,timer
    const finish=extra=>{if(settled)return;settled=true;clearTimeout(timer);resolve({...state,...extra})}
    timer=setTimeout(()=>finish({timeout:true}),8000)
    const req=https.get({hostname:c.host,port:c.port,path:uri,agent:false,ca:readFileSync(c.certFile),servername:'dsh-peer.local',
      headers:{authorization:'Bearer '+c.key}},res=>{
      state.status=res.statusCode
      res.on('data',chunk=>{state.bytes+=chunk.length})
      res.on('aborted',()=>{state.aborted=true})
      res.on('error',error=>{state.error=error.message})
      res.on('end',()=>{state.ended=true})
      res.on('close',()=>finish({complete:res.complete}))
    })
    req.on('error',error=>finish({requestError:error.message,requestCode:error.code}))
  })
}

await fs.rm(work,{recursive:true,force:true});await fs.mkdir(work,{recursive:true})
for(const name of await fs.readdir(packageDir)){
  if(/^(?:lan-fault-|_fault-fs-).*\.mjs$/.test(name))await fs.rm(path.join(packageDir,name),{force:true})
}

await check('32 MiB snapshot + 32 MiB attachment round trip',async()=>{
  const d=await dirs('roundtrip')
  const a=await writeBlob(d.aout,32*1024*1024,0x61)
  const b=await writeBlob(d.bout,32*1024*1024,0x62)
  const session='session-00000000-0000-4000-8000-000000000065.json',id=session.slice(0,-5)
  await writeSnapshot(path.join(d.aout,session),id,32*1024*1024)
  await fs.copyFile(path.join(d.aout,session),path.join(d.bout,session))
  const sessionHash=await hash(path.join(d.aout,session))
  const c=cfg(),server=await startServer(c,d)
  try{
    await exchange(c,d.bout,d.bin)
    assert.equal(await hash(path.join(d.ain,b.name)),b.digest,'server received reversed attachment')
    assert.equal(await hash(path.join(d.ain,session)),sessionHash,'server received session snapshot')
    assert.equal(await hash(path.join(d.bin,a.name)),a.digest,'client received attachment')
    assert.equal(await hash(path.join(d.bin,session)),sessionHash,'client received session snapshot')
    const manifest=JSON.parse((await rawRequest(c,'GET','/manifest')).body)
    assert.equal(manifest.local[a.name],a.digest,'manifest local hash is streamed SHA-256')
    assert.equal(manifest.local[session],sessionHash,'manifest local snapshot hash')
    assert.equal(manifest.received[b.name],b.digest,'manifest received hash')
    assert.ok(await noTemps(d.ain)&&await noTemps(d.bin),'no temp files after success')
  }finally{await stopServer(server)}
  await fs.rm(d.base,{recursive:true,force:true})
})

await check('64 MiB attachment accepted at the limit',async()=>{
  const d=await dirs('limit64')
  const file=await writeBlob(d.bout,64*1024*1024,0x62)
  const c=cfg(),server=await startServer(c,d)
  try{
    await exchange(c,d.bout,d.bin)
    assert.equal(await hash(path.join(d.ain,file.name)),file.digest,'exactly 64 MiB accepted')
    assert.equal((await fs.stat(path.join(d.ain,file.name))).size,64*1024*1024)
  }finally{await stopServer(server)}
  await fs.rm(d.base,{recursive:true,force:true})
})

await check('successful download atomically replaces an existing file',async()=>{
  const d=await dirs('replaceok')
  const name='session-00000000-0000-4000-8000-000000000066.json',id=name.slice(0,-5)
  const newer=Buffer.from(JSON.stringify({version:1,header:{id},cut:0,events:[],new:true}))
  const older=Buffer.from(JSON.stringify({version:1,header:{id},cut:0,events:[],old:true}))
  await fs.writeFile(path.join(d.aout,name),newer)
  await fs.writeFile(path.join(d.bin,name),older)
  const c=cfg(),server=await startServer(c,d)
  try{
    await exchange(c,d.bout,d.bin)
    assert.deepEqual(await fs.readFile(path.join(d.bin,name)),newer,'existing target replaced by rename')
    assert.ok(await noTemps(d.bin),'no temp after replacing target')
  }finally{await stopServer(server)}
  await fs.rm(d.base,{recursive:true,force:true})
})

await check('64 MiB + 1 byte rejected by PUT and manifest',async()=>{
  const d=await dirs('limit-over')
  const c=cfg(),server=await startServer(c,d)
  try{
    const fixtureDir=path.join(work,'fixtures-over')
    await fs.mkdir(fixtureDir,{recursive:true})
    const bigBlob=await writeBlob(fixtureDir,64*1024*1024+1,0x63)
    const bigFile=path.join(fixtureDir,bigBlob.name)
    const name='session-over.json'
    let outcome
    await new Promise(resolve=>{
      const req=https.request({hostname:c.host,port:c.port,method:'PUT',path:'/'+name,agent:false,
        ca:readFileSync(c.certFile),servername:'dsh-peer.local',
        headers:{authorization:'Bearer '+c.key,'x-peer-attachments':'1'}},res=>{
        res.resume();res.on('end',()=>{outcome={status:res.statusCode};resolve()})
      })
      req.on('error',error=>{outcome={error:error.message};resolve()})
      pipeline(createReadStream(bigFile),req).catch(error=>{outcome??={error:error.message};resolve()})
    })
    assert.ok(outcome.error||outcome.status>=400,'server rejects oversized PUT')
    assert.equal(await fs.stat(path.join(d.ain,name)).catch(()=>null),null,'no committed oversize file')
    assert.ok(await noTemps(d.ain),'no temp after oversize abort')
    assert.equal((await rawRequest(c,'GET','/manifest')).status,200,'server alive after abort')
    // File manifests also refuse oversized files before transfer.
    await fs.rename(bigFile,path.join(d.bout,name))
    await assert.rejects(()=>exchange(c,d.bout,d.bin),/Snapshot exceeds 64 MiB/)
    assert.ok(await noTemps(d.ain)&&await noTemps(d.bin),'no temp after manifest rejection')
  }finally{await stopServer(server)}
  await fs.rm(d.base,{recursive:true,force:true});await fs.rm(path.join(work,'fixtures-over'),{recursive:true,force:true})
})

await check('GET hash mismatch keeps old target and removes temp',async()=>{
  const d=await dirs('hashmismatch')
  const name='session-00000000-0000-4000-8000-000000000077.json'
  const id=name.slice(0,-5)
  const old=Buffer.from(JSON.stringify({version:1,header:{id},cut:0,events:[],old:true}))
  await fs.writeFile(path.join(d.bin,name),old)
  const actual=Buffer.from(JSON.stringify({version:1,header:{id},cut:0,events:[],new:true}))
  const fake='f'.repeat(64),c=cfg()
  const server=https.createServer({cert:readFileSync(c.certFile),key:readFileSync(c.privateKeyFile)},(req,res)=>{
    if(req.url==='/manifest'){res.setHeader('content-type','application/json');res.end(JSON.stringify({attachments:true,local:{[name]:fake},received:{}}))}
    else if(req.url==='/'+name)res.end(actual)
    else{res.writeHead(404);res.end()}
  })
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(c.port,c.host,resolve)})
  try{
    await assert.rejects(()=>exchange(c,d.bout,d.bin),/File changed during transfer; retry/)
    assert.deepEqual(await fs.readFile(path.join(d.bin,name)),old,'old target untouched')
    assert.ok(await noTemps(d.bin),'temp removed after digest mismatch')
  }finally{await stopServer(server)}
  await fs.rm(d.base,{recursive:true,force:true})
})

await check('PUT bad attachment checksum keeps old target and removes temp',async()=>{
  const d=await dirs('putchecksum')
  const c=cfg(),server=await startServer(c,d)
  try{
    const name='attachment-'+'0'.repeat(64)+'.bin',old=Buffer.from('old')
    await fs.writeFile(path.join(d.ain,name),old)
    const {status}=await rawRequest(c,'PUT','/'+name,Buffer.from('new content'))
    assert.equal(status,400,'bad checksum rejected')
    assert.deepEqual(await fs.readFile(path.join(d.ain,name)),old,'old target untouched')
    assert.ok(await noTemps(d.ain),'temp removed after checksum mismatch')
  }finally{await stopServer(server)}
  await fs.rm(d.base,{recursive:true,force:true})
})

await check('interrupted PUT keeps old target and removes temp',async()=>{
  const d=await dirs('interruptedput')
  const c=cfg(),server=await startServer(c,d)
  try{
    const name='session-00000000-0000-4000-8000-000000000088.json',old=Buffer.from('{"old":true}')
    await fs.writeFile(path.join(d.ain,name),old)
    let closed=false
    const req=https.request({hostname:c.host,port:c.port,method:'PUT',path:'/'+name,agent:false,
      ca:readFileSync(c.certFile),servername:'dsh-peer.local',
      headers:{authorization:'Bearer '+c.key,'x-peer-attachments':'1','content-type':'application/octet-stream'}},res=>{res.resume()})
    req.on('error',()=>{closed=true});req.on('close',()=>{closed=true})
    req.write(Buffer.alloc(1024*1024,0x64))
    await waitFor(async()=>(await fs.readdir(d.ain)).some(x=>x.endsWith('.tmp')),'temp upload file')
    req.destroy()
    await waitFor(()=>closed,'client close')
    await waitFor(()=>noTemps(d.ain),'temp cleanup after interrupted upload',8000)
    assert.deepEqual(await fs.readFile(path.join(d.ain,name)),old,'old target untouched')
    assert.equal((await rawRequest(c,'GET','/manifest')).status,200,'server alive after interrupted upload')
    const id=name.slice(0,-5)
    const replacement=JSON.stringify({version:1,header:{id},cut:0,events:[],recovered:true})
    await fs.writeFile(path.join(d.bout,name),replacement)
    await exchange(c,d.bout,d.bin)
    assert.equal(await fs.readFile(path.join(d.ain,name),'utf8'),replacement,'next successful upload replaces after interruption')
    assert.ok(await noTemps(d.ain),'no temp after recovery upload')
  }finally{await stopServer(server)}
  await fs.rm(d.base,{recursive:true,force:true})
})

await check('interrupted GET removes partial temp and keeps old target',async()=>{
  const d=await dirs('interruptedget')
  const dir=await dirs('interruptedget-source')
  const {name,digest}=await writeBlob(dir.aout,8*1024*1024,0x65)
  const c=cfg(),actual=path.join(dir.aout,name)
  const old=Buffer.from('old snapshot')
  await fs.writeFile(path.join(d.bin,name),old)
  const server=https.createServer({cert:readFileSync(c.certFile),key:readFileSync(c.privateKeyFile)},(req,res)=>{
    if(req.url==='/manifest'){res.setHeader('content-type','application/json');res.end(JSON.stringify({attachments:true,local:{[name]:digest},received:{}}))}
    else if(req.url==='/'+name){
      const rs=createReadStream(actual,{start:0,end:1024*1024-1})
      rs.on('error',()=>res.destroy());rs.pipe(res)
      rs.on('end',()=>setTimeout(()=>res.destroy(),30))
    }else{res.writeHead(404);res.end()}
  })
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(c.port,c.host,resolve)})
  let c2
  try{
    await assert.rejects(()=>exchange(c,d.bout,d.bin))
    assert.deepEqual(await fs.readFile(path.join(d.bin,name)),old,'old target untouched')
    await waitFor(()=>noTemps(d.bin),'temp cleanup after interrupted download',8000)
  }finally{await stopServer(server)}
  c2=cfg()
  const good=await serve(c2,dir.aout,d.ain)
  try{
    await exchange(c2,d.bout,d.bin)
    assert.equal(await hash(path.join(d.bin,name)),digest,'next successful download replaces after interruption')
    assert.equal((await fs.stat(path.join(d.bin,name))).size,8*1024*1024)
    assert.ok(await noTemps(d.bin),'no temp after recovery download')
  }finally{await stopServer(good)}
  await fs.rm(d.base,{recursive:true,force:true});await fs.rm(dir.base,{recursive:true,force:true})
})

await check('aborted GET leaves server responsive',async()=>{
  const d=await dirs('abortedserverget')
  const {name}=await writeBlob(d.aout,16*1024*1024,0x66)
  const c=cfg(),server=await startServer(c,d)
  try{
    await new Promise((resolve,reject)=>{
      const req=https.get({hostname:c.host,port:c.port,path:'/'+name,agent:false,ca:readFileSync(c.certFile),servername:'dsh-peer.local',headers:{authorization:'Bearer '+c.key}},res=>{
        res.once('data',()=>{res.destroy();resolve()});res.on('error',()=>resolve())
      })
      req.on('error',e=>{if(e.code==='ECONNRESET'||e.message.includes('aborted'))resolve();else reject(e)})
    })
    await sleep(250)
    assert.equal((await rawRequest(c,'GET','/manifest')).status,200,'server still answers manifest')
    const again=rawRequest(c,'GET','/'+name)
    assert.equal((await again).status,200,'server can serve file again')
  }finally{await stopServer(server)}
  await fs.rm(d.base,{recursive:true,force:true})
})

await check('server GET read error cuts the response and the client sees it',async()=>{
  const d=await dirs('servergetfault')
  const {name}=await writeBlob(d.aout,8*1024*1024,0x69)
  const suffix=process.pid+'-'+Date.now()
  const faultFsName='_fault-fs-'+suffix+'.mjs',faultLanName='lan-fault-'+suffix+'.mjs'
  const faultFs=path.join(packageDir,faultFsName),faultLan=path.join(packageDir,faultLanName)
  const faultSource=[
    "import {createReadStream as real,createWriteStream,readFileSync} from 'node:fs'",
    "import {Transform} from 'node:stream'",
    "export {createWriteStream,readFileSync}",
    "let target='',after=0,seen=0",
    "export function arm(path,bytes){target=path;after=bytes;seen=0}",
    "export function createReadStream(path,...args){",
    " if(path!==target)return real(path,...args)",
    " seen++",
    " const src=real(path,...args)",
    " if(seen!==2)return src",
    " let sent=0",
    " const out=new Transform({transform(chunk,_encoding,done){",
    "  if(sent>=after){src.destroy();done(Error('Injected read failure'));return}",
    "  sent+=chunk.length;done(null,chunk)",
    " }})",
    " src.on('error',error=>out.destroy(error))",
    " out.on('error',()=>src.destroy())",
    " src.pipe(out)",
    " return out",
    "}"
  ].join('\n')
  await fs.writeFile(faultFs,faultSource)
  const original=await fs.readFile(path.join(packageDir,'lan.js'),'utf8')
  const importLine="import {createReadStream,createWriteStream,readFileSync} from 'node:fs'"
  assert.ok(original.includes(importLine),'lan.js import marker found')
  const variant=original.replace(importLine,
    "import {createWriteStream,readFileSync} from 'node:fs'\nimport {createReadStream} from './"+faultFsName+"'")
  await fs.writeFile(faultLan,variant)
  const faultFsModule=await import(pathToFileURL(faultFs).href)
  faultFsModule.arm(path.join(d.aout,name),2*1024*1024)
  const faulty=await import(pathToFileURL(faultLan).href)
  const c=cfg(),server=await faulty.serve(c,d.aout,d.ain)
  try{
    assert.equal((await rawRequest(c,'GET','/manifest')).status,200,'first manifest hashes file')
    const outcome=await getOutcome(c,'/'+name)
    console.log('  injected server GET read failure observed: '+JSON.stringify(outcome))
    assert.notEqual(outcome.ended,true,'client did not get a normal completed response')
    assert.equal(outcome.complete,false,'client response is incomplete')
    assert.ok(outcome.error||outcome.aborted||outcome.requestError,'client saw an explicit error or abort')
    assert.ok(outcome.bytes<8*1024*1024,'client did not receive all bytes')
    await sleep(100)
    assert.equal((await rawRequest(c,'GET','/manifest')).status,200,'server still responsive after read fault')
  }finally{
    await stopServer(server)
    await fs.rm(faultLan,{force:true});await fs.rm(faultFs,{force:true})
    await fs.rm(d.base,{recursive:true,force:true})
  }
})

await fs.rm(work,{recursive:true,force:true})
await fs.rm(pairRoot,{recursive:true,force:true})
console.log('all streaming tests passed')
