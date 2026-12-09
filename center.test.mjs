import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {packAddons,receiveAddons} from './extras.js'
import assert from 'node:assert/strict'
import {pairingWorkspace,transfer} from './index.js'
import {Pairing} from './pairing.js'
import {LinkPolicy} from './policy.js'
import {serve,exchange} from './lan.js'
const root=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-peer-visual-'))
const hosts=[],clients=[]
const hostWorkspace=await fs.mkdtemp(path.join(root,'host-custom-'))
const clientWorkspace=await fs.mkdtemp(path.join(root,'client-custom-'))
const configure=w=>async()=>({workspace:await pairingWorkspace({list:()=>[{path:path.join(root,'missing')},{path:w}]})})
const a=new Pairing(path.join(root,'a'),configure(hostWorkspace),c=>hosts.push(c))
const b=new Pairing(path.join(root,'b'),configure(clientWorkspace),c=>clients.push(c))
let srv
try{
 await assert.rejects(transfer({sessionPersistence:{stat:async()=>{throw Error('corrupt Zstandard session log')}}},null,hostWorkspace,
  {version:1,header:{id:'session-corrupt'},events:[],cut:0}),{code:'PEER_LOCAL_LOG_CORRUPT'})
 await assert.rejects(pairingWorkspace({list:()=>[]}),/Open or create a DSH workspace/)
 await a.init();await b.init();const invite=await a.invite(),address='127.0.0.1:'+invite.port
 await assert.rejects(b.join(address,'00000000000000000000'))
 await b.join(address,invite.code)
 assert.equal(hosts.length,1);assert.equal(clients.length,1);assert.equal(hosts[0].lan.key,clients[0].lan.key)
 assert.equal(hosts[0].workspace,await fs.realpath(hostWorkspace))
 assert.equal(clients[0].workspace,await fs.realpath(clientWorkspace))
 const pa=new LinkPolicy(hosts[0],'phone-b'),pb=new LinkPolicy(clients[0],'phone-a')
 const dirs=['ao','ai','bo','bi'].map(n=>path.join(root,n))
 for(const d of dirs)await fs.mkdir(d)
 const [ao,ai,bo,bi]=dirs,h='a'.repeat(64)
 for(const id of ['session-one','session-two']){pa.record(id,id,new Map());pb.record(id,id,new Map());await fs.writeFile(path.join(ao,id+'.json'),'{}');await fs.writeFile(path.join(bo,id+'.json'),'{}')}
 pa.hashes.set('session-two',new Set([h]));await fs.writeFile(path.join(ao,'attachment-'+h+'.bin'),'excluded')
 srv=await serve({...hosts[0].lan,bind:'127.0.0.1',policy:pa},ao,ai)
 const cfg={...clients[0].lan,policy:pb}
 await pb.select(v=>{v.mode='some';v.ids=['session-one']})
 await pb.master('phone-b');await exchange(cfg,bo,bi)
 assert.deepEqual(await fs.readdir(ai),['session-one.json']);assert.deepEqual(await fs.readdir(bi),['session-one.json']);assert.equal(pa.value.master.role,'phone-b')
 await pa.conflict('session-one','session-branch');assert(pa.selected('session-branch'))
 const restored=new LinkPolicy(hosts[0],'phone-b');await restored.load();assert.deepEqual(restored.value,pa.value)
 await pb.select(v=>{v.ids=[]});await fs.writeFile(path.join(bo,'session-one.json'),'{"new":true}');await exchange(cfg,bo,bi)
 assert.equal(await fs.readFile(path.join(ai,'session-one.json'),'utf8'),'{}')
 const profile=path.join(root,'profile')
 const first='fixture-selected',second='fixture-skipped'
 const addon=name=>'addon-'+createHash('sha256').update(name).digest('hex')+'.json'
 for(const name of [first,second]){
   const dir=path.join(profile,'node_modules',name)
   await fs.mkdir(dir,{recursive:true})
   await fs.writeFile(path.join(dir,'package.json'),JSON.stringify({name,version:'1.0.0'}))
 }
 const addonConfig={...hosts[0],profileDirectory:profile,syncAllPlugins:true}
 await fs.writeFile(path.join(ao,'plugins.json'),JSON.stringify([first,second].map(name=>({name,version:'1.0.0'}))))
 assert.deepEqual(await packAddons(addonConfig,ao,{mode:'all'}),[])
 assert.deepEqual(await packAddons(addonConfig,ao,{mode:'selected',allow:[first]}),[])
 await exchange(cfg,bo,bi)
 assert((await fs.readdir(bi)).includes(addon(first)))
 assert(!(await fs.readdir(bi)).includes(addon(second)))
 await receiveAddons({...clients[0],profileDirectory:profile},bi,new Set(['plugins.json',addon(first)]),{mode:'off',receiveOffered:true})
 assert.equal((await fs.readdir(path.join(clients[0].exchange,'received-plugins')))[0],first+'-1.0.0.tgz')
 await packAddons(addonConfig,ao,{mode:'off'})
 await fs.rm(path.join(bi,addon(first)))
 await exchange(cfg,bo,bi)
 assert(!(await fs.readdir(bi)).includes(addon(first)))
 assert.deepEqual(pa.preferences().pluginIds,undefined)
 console.log('PASS selected plugin offer, stale cache exclusion, receive, and clearing selection')
 console.log('PASS invite, incorrect code rejection, mutual TLS peer transfer, primary agreement, selection in both directions, excluded attachment, deselection, persisted preferences')
}finally{srv?.close();a.close();b.close();await fs.rm(root,{recursive:true,force:true})}
