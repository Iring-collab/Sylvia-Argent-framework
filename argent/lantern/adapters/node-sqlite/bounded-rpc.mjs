import {Worker} from 'node:worker_threads'
// One in-flight operation per worker. Queue deadlines never kill another request.
export class BoundedRPC{
 constructor(url,workerOptions,{maxQueued=6}={}){this.url=url;this.options=workerOptions;this.maxQueued=maxQueued;this.queue=[];this.active=null;this.w=null;this.seq=0;this.closed=false}
 start(){if(this.w)return this.w;const w=new Worker(this.url,this.options);this.w=w;w.on('message',m=>{if(this.w!==w||m.id!==this.active?.id)return;this.finish(m.error?Error(m.error):null,m.result)});const dead=()=>{if(this.w!==w)return;this.w=null;if(this.active)this.finish(Error('worker_stopped'));else this.pump()};w.on('error',dead);w.on('exit',dead);w.unref();return w}
 call(op,args=[],timeout=3000){if(this.closed||this.queue.length>=this.maxQueued)return Promise.reject(Error('worker_busy'));return new Promise((resolve,reject)=>{const task={id:++this.seq,op,args,resolve,reject,deadline:Date.now()+timeout};task.timer=setTimeout(()=>{const i=this.queue.indexOf(task);if(i>=0){this.queue.splice(i,1);reject(Error('queue_timeout'))}else if(this.active===task){const w=this.w;this.w=null;void w?.terminate();this.finish(Error('worker_timeout'))}},timeout);this.queue.push(task);this.pump()})}
 pump(){if(this.closed||this.active||!this.queue.length)return;const t=this.queue.shift();if(t.deadline<=Date.now()){clearTimeout(t.timer);t.reject(Error('queue_timeout'));return this.pump()}this.active=t;try{const w=this.start();w.ref();w.postMessage({id:t.id,op:t.op,args:t.args})}catch(e){this.finish(e)}}
 finish(error,result){const t=this.active;if(!t)return;this.active=null;clearTimeout(t.timer);this.w?.unref();if(error)t.reject(error);else t.resolve(result);this.pump()}
 close(){this.closed=true;const w=this.w;this.w=null;void w?.terminate();if(this.active)this.finish(Error('worker_closed'));for(const t of this.queue){clearTimeout(t.timer);t.reject(Error('worker_closed'))}this.queue=[]}
}
