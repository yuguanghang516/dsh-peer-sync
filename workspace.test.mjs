import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {compare,outboundSnapshot,transfer} from './index.js'
import {localWorkspacePath,workspaceDirectory,pairingWorkspace} from './workspace.js'
import {LinkPolicy} from './policy.js'
import {syncFiles} from './extras.js'

test('workspace paths must belong to the local operating system',()=>{
 assert.equal(localWorkspacePath('/root/workspace',path.win32),null)
 assert.equal(localWorkspacePath('D:\\dsh\\workspace',path.posix),null)
 assert.equal(localWorkspacePath('D:\\dsh\\workspace\\',path.win32),'D:\\dsh\\workspace')
 assert.equal(localWorkspacePath('/root/workspace/',path.posix),'/root/workspace')
 assert.equal(localWorkspacePath('D:workspace',path.win32),null)
 assert.equal(localWorkspacePath('../workspace',path.posix),null)
})

test('optional team metadata is portable without changing history or ignoring unknown critical events',()=>{
 const optional={seq:1,type:'team/mode',data:{enabled:true}}
 const required={seq:2,type:'future/required',data:{}}
 const wire=outboundSnapshot({id:'session-test'},0,[optional,required])
 assert.equal(wire.events[0].ignorable,true)
 assert.equal(optional.ignorable,undefined)
 assert.equal(wire.events[1].ignorable,undefined)
 assert.equal(compare([optional,required],wire.events),'current')
})

test('a peer imports into the chosen workspace, preserving history and rejecting an ID in another workspace',async t=>{
 const base=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-workspace-'))
 t.after(()=>fs.rm(base,{recursive:true,force:true}))
 const a=await workspaceDirectory(await fs.mkdtemp(path.join(base,'project-')))
 const b=await workspaceDirectory(await fs.mkdtemp(path.join(base,'private-')))
 const registry={list:()=>[{path:a},{path:b}]}
 await assert.rejects(pairingWorkspace(registry),/Choose a local workspace/)
 await assert.rejects(pairingWorkspace(registry,path.join(base,'missing')),/selected local workspace is unavailable/)
 assert.equal(await pairingWorkspace(registry,b),b)
 const alias=path.join(base,'alias')
 await fs.symlink(a,alias,process.platform==='win32'?'junction':'dir')
 assert.equal(await workspaceDirectory(alias),a)
 const attached=[]
 let record
 const handle=()=>({read:async()=>({events:record.events}),append:async events=>record.events.push(...events),flush:async()=>{},close:async()=>{}})
 const store={
  stat:async()=>record,
  open:async()=>handle(),
  async create(header,options){record={header,options,events:[]};return handle()}
 }
 const ctx={sessionPersistence:store}
 const workspace={attachSession:async id=>attached.push(id)}
 const header={id:'session-path-fixture',cwd:'/root/workspace',version:4,isSeeded:true,parentSession:'session-parent'}
 const history=[{type:'session/title',data:{title:'Original title'}},{type:'tool/result',meta:{cwd:'/root/workspace',path:'/root/workspace/example.txt'}}]
 const snapshot=outboundSnapshot(header,1,history)
 assert.equal(snapshot.header.cwd,undefined)
 assert.equal(header.cwd,'/root/workspace')
 assert.equal(await transfer(ctx,workspace,a,{...snapshot,header}),true)
 assert.equal(record.header.cwd,a)
 assert.equal(record.header.parentSession,'session-parent')
 assert.equal(record.options.inheritedEventCount,1)
 assert.deepEqual(record.events,history)
 record.header.cwd=alias
 assert.equal(await transfer(ctx,workspace,a,snapshot),false)
 await assert.rejects(transfer(ctx,workspace,b,snapshot),/another local workspace/)
 assert.deepEqual(attached,[header.id,header.id])
 const next={type:'user/message',data:{text:'Continue on this device'}}
 assert.equal(await transfer(ctx,workspace,a,{...snapshot,events:[...history,next]}),true)
 assert.deepEqual(record.events,[...history,next])
})

test('an unreadable or deselected snapshot cannot leak from an older outbound cache',()=>{
 const policy=new LinkPolicy({exchange:'.',device:'windows'},'android')
 const id='session-expired',hash='a'.repeat(64)
 policy.record(id,'Cached chat',new Map([['objects/aa/'+hash,hash]]))
 policy.published=new Set()
 assert.equal(policy.allowed(id+'.json','send'),false)
 assert.equal(policy.allowed('attachment-'+hash+'.bin','send'),false)
 policy.published.add(id)
 assert.equal(policy.allowed(id+'.json','send'),true)
 assert.equal(policy.allowed('attachment-'+hash+'.bin','send'),true)
 policy.value.mode='some'
 assert.equal(policy.allowed(id+'.json','send'),false)
})

test('shared files stay in their paired directories and invalid or stale files do not block valid ones',async t=>{
 const base=await fs.mkdtemp(path.join(os.tmpdir(),'peer-shared-paths-'))
 t.after(()=>fs.rm(base,{recursive:true,force:true}))
 const [outgoing,incoming,source,replacement,dest,exchange]=await Promise.all(['out-','in-','src-','other-','dest-','state-'].map(prefix=>fs.mkdtemp(path.join(base,prefix))))
 const cfg={sharedDirectory:source,exchange,device:'windows'}
 await fs.writeFile(path.join(source,'stale.txt'),'old workspace')
 const first=await syncFiles(cfg,outgoing,incoming,'export')
 const stale=[...first.published][0]
 cfg.sharedDirectory=replacement
 await fs.writeFile(path.join(replacement,'current.txt'),'correct workspace')
 const second=await syncFiles(cfg,outgoing,incoming,'export')
 const current=[...second.published][0]
 assert.notEqual(current,stale)
 const policy=new LinkPolicy(cfg,'android')
 policy.publishedFiles=second.published
 assert.equal(policy.allowed(stale,'send'),false)
 assert.equal(policy.allowed(current,'send'),true)
 await fs.writeFile(path.join(outgoing,'data-'+'0'.repeat(64)+'.json'),'{invalid json')
 const result=await syncFiles({sharedDirectory:dest,exchange},incoming,outgoing,'import',new Set([current,'data-'+'0'.repeat(64)+'.json']))
 assert.equal(result.failed,1)
 assert.equal(await fs.readFile(path.join(dest,'current.txt'),'utf8'),'correct workspace')
 await assert.rejects(fs.access(path.join(dest,'stale.txt')))
})
