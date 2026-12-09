import http from 'node:http'
import fs from 'node:fs/promises'
import {randomBytes} from 'node:crypto'

const port=39580,host='127.0.0.1:'+port
const prefix='/dsh-peer-sync'
const loopback=new Set(['127.0.0.1','::1','::ffff:127.0.0.1'])
const panelFile=new URL('./panel.html',import.meta.url)

function handlers(center,origin,embedded){
 const panelToken=embedded?randomBytes(32).toString('hex'):''
 const local=(req)=>loopback.has(req.socket.remoteAddress)&&req.headers.host===new URL(origin()).host
 return {
  async page(req,res){
   if(!local(req)||req.method!=='GET'){res.writeHead(403).end();return}
   res.setHeader('Cache-Control','no-store')
   res.setHeader('X-Content-Type-Options','nosniff')
   const ancestors=embedded?"'self'":"'none'"
   res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors "+ancestors)
   res.setHeader('Content-Type','text/html; charset=utf-8')
   const html=await fs.readFile(panelFile,'utf8')
   res.end(html.replace('name="peer-panel-token" content=""','name="peer-panel-token" content="'+panelToken+'"'))
  },
  async api(req,res){
   try{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Type','application/json; charset=utf-8')
    if(!local(req)){res.writeHead(403).end(JSON.stringify({error:'仅允许从本机访问 / Local access only'}));return}
    if(req.method==='POST'){
     // The desktop app validates its custom origin, then strips Origin when forwarding.
     const sameOrigin=req.headers.origin===origin()
     const fromDesktop=embedded&&req.headers.origin===undefined&&req.headers['x-dsh-peer-panel']===panelToken
     if((!sameOrigin&&!fromDesktop)||req.headers['content-type']!=='application/json'){
      res.writeHead(403).end(JSON.stringify({error:'面板请求已失效，请重新打开局域同步 / Reopen the sync panel'}));return
     }
     let raw=''
     for await(const chunk of req){raw+=chunk;if(raw.length>4096)throw Error('Request too large')}
     const {action,args}=JSON.parse(raw)
     await center.action(action,args||{})
    }else if(req.method!=='GET'){res.writeHead(405).end();return}
    res.end(JSON.stringify(center.state()))
   }catch(e){res.writeHead(400).end(JSON.stringify({error:e.message}))}
  },
  notice(req,res){
   if(!local(req)||req.method!=='GET'){res.writeHead(403).end();return}
   res.writeHead(200,{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Type':'application/json; charset=utf-8'})
   res.end(JSON.stringify({...center.notices(),token:panelToken}))
  },
 }
}

export function startDesktopPanel(ctx,center){
 const external=handlers(center,()=> 'http://'+host,false)
 ctx.effect(()=>{
  const server=http.createServer((req,res)=>{
   if(req.url==='/')return external.page(req,res).catch(()=>res.writeHead(500).end())
   if(req.url==='/panel')return external.api(req,res)
   res.writeHead(404).end()
  })
  server.on('error',e=>ctx.logger.warn('Sync center: '+e.message))
  server.listen(port,'127.0.0.1')
  return ()=>server.close()
 })
 ctx.inject?.(['webServer'],hostCtx=>{
  hostCtx.effect(()=>{
   const server=hostCtx.webServer, routes=handlers(center,()=>server.getOrigin(),true)
   const removePage=server.register({kind:'exact',path:prefix+'/center',handler:routes.page})
   const removeApi=server.register({kind:'exact',path:prefix+'/panel',handler:routes.api})
   const removeNotices=server.register({kind:'exact',path:prefix+'/notices',handler:routes.notice})
   return ()=>{removeNotices();removeApi();removePage()}
  })
 })
}
