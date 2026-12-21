window.__ModuleLoader__.load({
 id:'dsh-peer-sync',
 factory(require){
  const {createElement:h,useEffect,useState}=require('react')
  const id='dsh-peer-sync-center'
  const label=document.documentElement.lang?.startsWith('en')?'LAN Sync':'局域同步'
  function SyncNotices({openSession}){
   const [notices,setNotices]=useState(null)
   const [dismissed,setDismissed]=useState(()=>new Set())
   const [busy,setBusy]=useState(false)
   const [error,setError]=useState('')
   async function refresh(){
    const response=await fetch('/dsh-peer-sync/notices')
    if(response.ok)setNotices(await response.json())
   }
   useEffect(()=>{
    let alive=true
    const check=()=>void fetch('/dsh-peer-sync/notices').then(r=>r.ok?r.json():null).then(data=>{if(alive&&data)setNotices(data)}).catch(()=>{})
    check()
    const timer=setInterval(check,3500)
    return ()=>{alive=false;clearInterval(timer)}
   },[])
   const request=notices?.incoming?.[0]
   const received=(notices?.received||[]).filter(item=>!dismissed.has(item.id)).sort((a,b)=>b.at-a.at)[0]
   if(!request&&!received)return null
   async function respond(action){
    setBusy(true);setError('')
    try{
     const response=await fetch('/dsh-peer-sync/panel',{method:'POST',
      headers:{'Content-Type':'application/json','X-DSH-Peer-Panel':notices.token},
      body:JSON.stringify({action,args:{id:request.id,key:request.key}})})
     if(!response.ok){
      const payload=await response.json().catch(()=>null)
      throw Error(payload?.error||('HTTP '+response.status))
     }
     await refresh()
    }catch(e){setError(e.message)}
    finally{setBusy(false)}
   }
   const box={position:'fixed',right:24,bottom:24,zIndex:2000,width:'min(340px, calc(100vw - 48px))',
    padding:16,border:'1px solid #73847b',borderRadius:12,background:'Canvas',color:'CanvasText',
    boxShadow:'0 4px 20px #0004',overflowWrap:'anywhere'}
   return h('section',{role:'status','data-window-drag-exclude':'',style:box},
    h('strong',null,request?request.name+' 请求'+(request.kind==='both'?'双向同步':'发送同步内容'):'已收到 '+received.name+' 的 '+received.count+' 段聊天'),
    request?h('p',null,'本机接收工作区：'+request.workspace):h('p',null,'本机工作区：'+received.workspace),
    request?.preview?h('p',null,'发送端选中 '+request.preview.chats+' 段聊天'+(request.preview.files?' · 含共享文件选项':'')+
     ' · 插件范围：'+(request.preview.plugins==='all'?'全部':request.preview.plugins)):null,
    received&&!request?h('ul',null,received.chats.map(chat=>h('li',{key:chat.id},
     openSession?h('button',{onClick:()=>{openSession(chat.id);setDismissed(previous=>new Set([...previous,received.id]))}},chat.title):chat.title))):null,
    h('div',{style:{display:'flex',gap:8,marginTop:12}},
     request?h('button',{disabled:busy,onClick:()=>respond('acceptSync')},'接受，跳过安装插件'):null,
     request?h('button',{disabled:busy,onClick:()=>respond('acceptWithPlugins')},'接受并按设置安装'):null,
     request?h('button',{disabled:busy,onClick:()=>respond('declineSync')},'拒绝'):h('button',{onClick:()=>setDismissed(previous=>new Set([...previous,received.id]))},'知道了')),
    error?h('small',null,error):null)
  }
  return {
   name:'dsh-peer-sync',
   inject:['slots'],
   apply(ctx){
    ctx.slots.inject('shell.overlay',()=>ctx.slots.register({name:'shell.overlay',id:id+'-notices',order:60},
     ()=>{const workspace=ctx.get?.('uiWorkspace');return h(SyncNotices,{openSession:workspace?.openSession?.bind(workspace)})}))
    ctx.slots.inject('sidebar.panellist',()=>ctx.slots.register({
     name:'sidebar.panellist',id,order:31,label
    },({size=18}={})=>h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.7,'aria-hidden':true},
     h('path',{d:'M4 8h15m-4-4 4 4-4 4M20 16H5m4-4-4 4 4 4',strokeLinecap:'round',strokeLinejoin:'round'}))))
    ctx.slots.inject('main',()=>ctx.slots.register({name:'main',key:id},
     ()=>h('iframe',{src:'/dsh-peer-sync/center',title:label,style:{display:'block',width:'100%',height:'100%',minHeight:0,border:0,boxSizing:'border-box',paddingTop:'var(--dsh-frame-top-clearance, 0px)',colorScheme:'light dark'}})))
   },
  }
 },
})
