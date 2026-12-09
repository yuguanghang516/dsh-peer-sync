import assert from 'node:assert/strict'
import http from 'node:http'
import {once} from 'node:events'
import {test} from 'node:test'
import {startDesktopPanel} from './desktop-panel.js'

test('Desktop requests can change pages when Electron strips Origin',async t=>{
 const routes=new Map()
 let page=1
 const server=http.createServer((req,res)=>{
  const route=routes.get(req.url)
  if(route)return route.handler(req,res)
  res.writeHead(404).end()
 })
 server.listen(0,'127.0.0.1')
 await once(server,'listening')
 t.after(()=>server.close())
 const origin='http://127.0.0.1:'+server.address().port
 const webServer={
  getOrigin:()=>origin,
  register(route){routes.set(route.path,route);return ()=>routes.delete(route.path)}
 }
 const ctx={effect(){},inject(_services,install){install({webServer,effect:register=>register()})}}
 startDesktopPanel(ctx,{state:()=>({page}),action(action){if(action==='next')page++}})
 const response=await fetch(origin+'/dsh-peer-sync/center')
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
 const valid=await post({'X-DSH-Peer-Panel':token})
 assert.equal(valid.status,200)
 assert.deepEqual(await valid.json(),{page:2})
})
