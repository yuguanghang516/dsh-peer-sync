import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import {once} from 'node:events'
import {test} from 'node:test'
import vm from 'node:vm'
import {startDesktopPanel} from './desktop-panel.js'

async function mountPanel(t,{peer}={}){
 const routes=new Map()
 let page=1
 const server=http.createServer((req,res)=>{
  const route=routes.get(req.url)
  if(route)return route.handler(req,res,peer)
  res.writeHead(404).end()
 })
 server.listen(0,'127.0.0.1')
 await once(server,'listening')
 t.after(()=>server.close())
 const port=server.address().port
 const origin='http://127.0.0.1:'+port
 const webServer={
  getOrigin:()=>origin,
  register(route){routes.set(route.path,route);return ()=>routes.delete(route.path)}
 }
 const ctx={effect(){},inject(_services,install){install({webServer,effect:register=>register()})}}
 startDesktopPanel(ctx,{
  state:()=>({page}),
  notices:()=>({incoming:[],received:[]}),
  action(action){if(action==='next')page++}
 })
 return {origin,port,routes}
}

test('Desktop requests can change pages when Electron strips Origin',async t=>{
 const {origin,routes}=await mountPanel(t,{peer:{principal:{kind:'owner'}}})
 for(const path of ['/dsh-peer-sync/center','/dsh-peer-sync/panel','/dsh-peer-sync/notices']){
  assert.equal(routes.get(path)?.auth,'required')
 }
 const response=await fetch(origin+'/dsh-peer-sync/center')
 assert.equal(response.status,200)
 const html=await response.text()
 const token=html.match(/name="peer-panel-token" content="([a-f0-9]{64})"/)?.[1]
 assert.ok(token)
 const post=headers=>fetch(origin+'/dsh-peer-sync/panel',{
  method:'POST',headers:{'Content-Type':'application/json',...headers},body:'{"action":"next"}'
 })
 const missing=await post({})
 assert.equal(missing.status,403)
 assert.match((await missing.json()).error,/重新打开/)
 const foreign=await post({Origin:'https://example.com','X-DSH-Peer-Panel':token})
 assert.equal(foreign.status,403)
 await foreign.json()
 const crossSite=await post({'Sec-Fetch-Site':'cross-site','X-DSH-Peer-Panel':token})
 assert.equal(crossSite.status,403)
 await crossSite.json()
 const valid=await post({'X-DSH-Peer-Panel':token})
 assert.equal(valid.status,200)
 assert.deepEqual(await valid.json(),{page:2})
 const withCharset=await post({'Content-Type':'application/json; charset=utf-8','X-DSH-Peer-Panel':token})
 assert.equal(withCharset.status,200)
 assert.deepEqual(await withCharset.json(),{page:3})
})

test('DSH 0.3 routes enforce owner peer and accept localhost loopback authority',async t=>{
 const guest=await mountPanel(t,{peer:{principal:{kind:'guest'}}})
 for(const path of ['/dsh-peer-sync/center','/dsh-peer-sync/panel','/dsh-peer-sync/notices']){
  const res=await fetch(guest.origin+path)
  assert.equal(res.status,403)
 }
 const owner=await mountPanel(t,{peer:{principal:{kind:'owner'}}})
 const pageRes=await fetch('http://localhost:'+owner.port+'/dsh-peer-sync/center')
 assert.equal(pageRes.status,200)
 const postRes=await fetch('http://localhost:'+owner.port+'/dsh-peer-sync/panel',{
  method:'POST',
  headers:{'Content-Type':'application/json; charset=utf-8',Origin:'http://localhost:'+owner.port},
  body:'{"action":"next"}'
 })
 assert.equal(postRes.status,200)
 assert.deepEqual(await postRes.json(),{page:2})
})

test('Desktop client module registers DSH 0.3 slots, icon size, overlay exclusion, and top clearance',async ()=>{
 const source=await fs.readFile(new URL('./desktop-client.js',import.meta.url),'utf8')
 let loaded=null
 const sandbox={
  window:{__ModuleLoader__:{load(entry){loaded=entry}}},
  document:{documentElement:{lang:'zh-CN'}},
  fetch:async()=>({ok:false,status:403,json:async()=>{throw Error('not json')}}),
  setInterval,clearInterval
 }
 vm.runInNewContext(source,sandbox)
 assert.equal(loaded?.id,'dsh-peer-sync')
 const react={createElement:(type,props,...children)=>({type,props,children}),useEffect:()=>{},useState:init=>[typeof init==='function'?init():init,()=>{}]}
 const plugin=loaded.factory(spec=>{assert.equal(spec,'react');return react})
 assert.deepEqual([...plugin.inject],['slots'])
 const registered=new Map()
 const ctx={
  get:name=>name==='uiWorkspace'?{openSession(){}}:undefined,
  slots:{
   inject(_name,fn){fn()},
   register(options,component){registered.set(options.name,{options,component});return ()=>{}}
  }
 }
 plugin.apply(ctx)
 assert.deepEqual([...registered.keys()].sort(),['main','shell.overlay','sidebar.panellist'])
 const iconEl=registered.get('sidebar.panellist').component({size:16,active:true})
 assert.equal(iconEl.props.width,16)
 assert.equal(iconEl.props.height,16)
 const mainEl=registered.get('main').component()
 assert.equal(mainEl.props.src,'/dsh-peer-sync/center')
 assert.equal(mainEl.props.style.paddingTop,'var(--dsh-frame-top-clearance, 0px)')
 const overlayEl=registered.get('shell.overlay').component()
 const renderedEmpty=overlayEl.type({openSession:()=>{}})
 assert.equal(renderedEmpty,null)
 let stateCall=0
 const reqNotice={token:'t',incoming:[{id:'r1',key:'k1',name:'Phone',kind:'both',workspace:'W'}],received:[]}
 const reactWithNotice={createElement:(type,props,...children)=>({type,props,children}),useEffect:()=>{},useState:init=>{stateCall++;return [stateCall===1?reqNotice:(typeof init==='function'?init():init),()=>{}]}}
 const pluginWithNotice=loaded.factory(()=>reactWithNotice)
 const reg2=new Map()
 pluginWithNotice.apply({get:()=>undefined,slots:{inject(_n,fn){fn()},register(o,c){reg2.set(o.name,c);return ()=>{}}}})
 const overlayWithNotice=reg2.get('shell.overlay')()
 const noticeSection=overlayWithNotice.type({openSession:undefined})
 assert.equal(noticeSection.type,'section')
 assert.equal(noticeSection.props['data-window-drag-exclude'],'')
})
