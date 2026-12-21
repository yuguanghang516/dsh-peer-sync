import http from 'node:http'
import fs from 'node:fs/promises'
import {randomBytes} from 'node:crypto'

const port=39580,host='127.0.0.1:'+port
const prefix='/dsh-peer-sync'
const panelFile=new URL('./panel.html',import.meta.url)

function isLoopbackAddr(addr){
 return addr==='::1'||/^127\./.test(addr||'')||/^::ffff:127\./i.test(addr||'')
}

function isLoopbackHost(name){
 return name==='localhost'||name==='[::1]'||name==='127.0.0.1'
}

function acceptedHost(req,base){
 if(!isLoopbackAddr(req.socket?.remoteAddress)||req.headers['sec-fetch-site']==='cross-site')return null
 const rawHost=req.headers.host
 if(typeof rawHost!=='string'||!rawHost)return null
 let reqUrl
 try{reqUrl=new URL(base.protocol+'//'+rawHost)}catch{return null}
 if(reqUrl.username||reqUrl.password||/[\\/?#@]/.test(rawHost))return null
 if(reqUrl.host===base.host)return reqUrl
 const reqPort=reqUrl.port||(base.protocol==='https:'?'443':'80')
 const basePort=base.port||(base.protocol==='https:'?'443':'80')
 if(reqPort===basePort&&isLoopbackHost(base.hostname)&&isLoopbackHost(reqUrl.hostname))return reqUrl
 return null
}

function isSameOrigin(originHeader,base,reqHost){
 if(typeof originHeader!=='string')return false
 return originHeader===base.protocol+'//'+reqHost.host
}

function isJsonContentType(req){
 return String(req.headers['content-type']).split(';',1)[0].trim().toLowerCase()==='application/json'
}

function isOwner(peer){
 return peer===undefined||peer.principal?.kind==='owner'
}

function handlers(center,origin,embedded){
 const panelToken=embedded?randomBytes(32).toString('hex'):''
 const resolve=(req)=>{const base=new URL(origin());const reqHost=acceptedHost(req,base);return reqHost?{base,reqHost}:null}
 return {
  async page(req,res,peer){
   if(!isOwner(peer)||!resolve(req)||req.method!=='GET'){res.writeHead(403).end();return}
   res.setHeader('Cache-Control','no-store')
   res.setHeader('X-Content-Type-Options','nosniff')
   const ancestors=embedded?"'self'":"'none'"
   res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors "+ancestors)
   res.setHeader('Content-Type','text/html; charset=utf-8')
   const html=await fs.readFile(panelFile,'utf8')
   res.end(html.replace('name="peer-panel-token" content=""','name="peer-panel-token" content="'+panelToken+'"'))
  },
  async api(req,res,peer){
   try{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Type','application/json; charset=utf-8')
    const matched=isOwner(peer)?resolve(req):null
    if(!matched){res.writeHead(403).end(JSON.stringify({error:'仅允许从本机访问 / Local access only'}));return}
    if(req.method==='POST'){
     // The desktop app validates its custom origin, then strips Origin when forwarding.
     const sameOrigin=isSameOrigin(req.headers.origin,matched.base,matched.reqHost)
     const fromDesktop=embedded&&req.headers.origin===undefined&&req.headers['x-dsh-peer-panel']===panelToken
     if((!sameOrigin&&!fromDesktop)||!isJsonContentType(req)){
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
  notice(req,res,peer){
   if(!isOwner(peer)||!resolve(req)||req.method!=='GET'){res.writeHead(403).end();return}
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
   const removePage=server.register({kind:'exact',auth:'required',path:prefix+'/center',handler:routes.page})
   const removeApi=server.register({kind:'exact',auth:'required',path:prefix+'/panel',handler:routes.api})
   const removeNotices=server.register({kind:'exact',auth:'required',path:prefix+'/notices',handler:routes.notice})
   return ()=>{removeNotices();removeApi();removePage()}
  })
 })
}
