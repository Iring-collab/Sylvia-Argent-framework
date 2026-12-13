import test from 'node:test'
import assert from 'node:assert/strict'
import {resolveModelProfile} from '../core/dynamic/model-profile.mjs'
import {compilePacket} from '../core/dynamic/packet.mjs'
const profiles=[{id:'fixture',modelIds:['fixture-model'],nudgesBySignal:{work:[['A03','坚持与兑现',2]]},cues:{task:'示例：直接提供可核验结果。'}}]
test('只有可信宿主核实的模型路由才选择本地策略',()=>{
  assert.equal(resolveModelProfile('fixture-model',{profiles}),null)
  assert.equal(resolveModelProfile('unknown',{verified:true,profiles}),null)
  assert.equal(resolveModelProfile('fixture-model',{verified:true,profiles}).id,'fixture')
  const result=compilePacket({message:'请核对代码',modelKey:'fixture-model',modelVerified:true,modelProfiles:profiles})
  assert.equal(result.ok,true)
  assert.equal(result.profileId,'fixture')
  assert.ok(result.text.length<=400)
})
