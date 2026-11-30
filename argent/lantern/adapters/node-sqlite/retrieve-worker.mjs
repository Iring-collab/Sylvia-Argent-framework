import {parentPort,workerData} from 'node:worker_threads'
import {Writer,Reader} from './retrieve-sqlite-core.mjs'
let instance
const writer=workerData.writer
function get(){return instance??=(writer?new Writer(workerData.cfg):new Reader(workerData.cfg))}
parentPort.on('message',({id,op,args})=>{try{const x=get();const allowed=writer?['refresh']:['state','snapshot','search','hydrate','shortTerm','messageCoverage'];if(!allowed.includes(op))throw Error('unsupported op');parentPort.postMessage({id,result:x[op](...args)})}catch(e){parentPort.postMessage({id,error:String(e.message??e)})}})