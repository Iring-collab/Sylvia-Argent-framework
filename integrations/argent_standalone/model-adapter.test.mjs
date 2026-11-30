import test from 'node:test'
import assert from 'node:assert/strict'
import {createModelAdapter} from './model-adapter.mjs'
test('显式目标、授权上下文与响应解析（模拟 HTTP）',async()=>{
  let body
  const adapter=createModelAdapter({endpoint:'http://127.0.0.1:9999/v1/chat/completions',model:'fixture-model',apiKey:'fixture-key',fetchImpl:async(url,opts)=>{
    assert.equal(url.hostname,'127.0.0.1')
    assert.equal(opts.redirect,'error')
    assert.equal(opts.headers.Authorization,'Bearer fixture-key')
    body=JSON.parse(opts.body)
    return new Response(JSON.stringify({choices:[{message:{content:'虚构回答'}}]}))
  }})
  const r=await adapter.generate({governance:[{text:'虚构规则'}],context:[{text:'虚构记忆'}],history:[{role:'user',text:'问题'}]})
  assert.equal(r.text,'虚构回答')
  assert.equal(body.messages.at(-1).role,'user')
  assert.ok(body.messages.some(m=>m.content.includes('虚构记忆')))
  assert.throws(()=>createModelAdapter({endpoint:'http://example.com/api',model:'fixture'}))
})
test('HTTP 错误不回显响应正文',async()=>{
  const adapter=createModelAdapter({endpoint:'https://example.invalid/api',model:'fixture',fetchImpl:async()=>new Response('sensitive-response',{status:403})})
  await assert.rejects(adapter.generate({history:[{role:'user',text:'问题'}]}),/^Error: 模型接口返回 HTTP 403$/)
})
