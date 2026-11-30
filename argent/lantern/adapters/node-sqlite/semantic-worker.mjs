import {parentPort,workerData} from 'node:worker_threads'
import {SemanticClient} from './semantic-worker-core.mjs'
const client=new SemanticClient(workerData);let docs=[],rev=null
parentPort.on('message',async m=>{try{
if(m.op==='load'){client._load();parentPort.postMessage({id:m.id,status:client.status()});return}
if(m.op!=='search')throw Error('unknown operation')
if(m.docs){docs=m.docs;rev=m.rev}
if(rev!==m.rev)throw Error('snapshot mismatch')
const hits=await client.candidates(m.query,docs,m.options)
parentPort.postMessage({id:m.id,hits,status:client.status()})
}catch(e){parentPort.postMessage({id:m.id,error:String(e.message??e)})}})
