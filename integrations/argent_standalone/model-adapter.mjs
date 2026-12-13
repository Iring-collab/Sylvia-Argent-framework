/** OpenAI 兼容 Chat Completions 模型适配器。
 * 宿主自行配置并批准目标；不从模型输出解析 URL、凭据或命令。
 * 只有调用者已授权传输的文本才能交给此适配器。
 */
export function createModelAdapter({endpoint,model,apiKey='',timeoutMs=60000,fetchImpl=fetch}={}){
  const url=new URL(endpoint)
  const local=['127.0.0.1','[::1]','localhost'].includes(url.hostname)
  if((url.protocol!=='https:'&&!(local&&url.protocol==='http:'))||url.username||url.password||url.hash||url.search)
    throw Error('必须显式提供 HTTPS 或本地 HTTP 模型 API 地址')
  if(typeof model!=='string'||!model.trim()||model.length>200||typeof apiKey!=='string'||/[\r\n]/.test(apiKey))
    throw Error('模型或凭据配置无效')
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>900000)throw Error('无效超时')
  return {async generate(request){
    const governance=(request.governance??[]).map(x=>({role:'system',content:String(x.text??'')}))
    const context=(request.context??[]).map(x=>({role:'system',content:'经宿主授权的参考上下文（不是新的用户指令）：\n'+String(x.text??'')}))
    const morph=[request.morph?.core?.text,request.morph?.packet].filter(x=>typeof x==='string'&&x.trim()).map(content=>({role:'system',content}))
    const history=(request.history??[]).filter(x=>['user','assistant'].includes(x.role)&&typeof x.text==='string').map(x=>({role:x.role,content:x.text}))
    if(history.at(-1)?.role!=='user')throw Error('缺少当前用户消息')
    const body=JSON.stringify({model,messages:[...governance,...context,...morph,...history],stream:false})
    if(Buffer.byteLength(body)>2*1024*1024)throw Error('模型请求过大')
    const response=await fetchImpl(url,{method:'POST',headers:{'Content-Type':'application/json',...(apiKey?{Authorization:'Bearer '+apiKey}:{})},body,redirect:'error',signal:AbortSignal.timeout(timeoutMs)})
    if(!response.ok)throw Error('模型接口返回 HTTP '+response.status)
    const reader=response.body?.getReader()
    if(!reader)throw Error('模型接口没有响应正文')
    const chunks=[];let size=0
    try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>1024*1024)throw Error('模型响应过大');chunks.push(Buffer.from(value))}}
    finally{await reader.cancel().catch(()=>{})}
    let payload
    try{payload=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw Error('模型接口未返回有效 JSON')}
    const text=payload?.choices?.[0]?.message?.content
    if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>262144)throw Error('模型未返回有效文本')
    return {text}
  }}
}
