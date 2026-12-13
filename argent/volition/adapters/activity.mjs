// Thin, host-neutral adapter. Existing host owns scheduling, model/tools, cost,
// authorization, idempotent delivery and evidence. No execution loop here.
import { admitOpportunity, linkNative, mayBegin, recordFeedback, applyIntention,
  proposeMethod, resolveMethod, setPaused, compactArchived } from '../core/state.mjs';
import { composeActivityContext, projectState } from '../core/context.mjs';

function need(ok, code) { if (!ok) throw new Error(code); }
const str = x => typeof x === 'string' && x.length > 0;

export function activityBridge({store, verify, project, clock=Date.now}) {
  for (const f of [verify,project,clock]) need(typeof f==='function','missing-host-port');
  // verify is an existing trusted host boundary, NOT an exposed model tool.
  // The returned normalized value is what is committed, never caller claims.
  async function verified(kind, input) {
    const v=await verify(kind,input);
    need(v?.allowed===true && v.value && typeof v.value==='object','host-evidence-required:'+kind);
    return v.value;
  }
  function commit(fn) {
    const s=store.read();
    return store.transact(s.revision,x=>fn(x,s.revision));
  }
  async function prepare(signal) {
    const o=await verified('opportunity',signal);
    const before=store.read(), now=clock();
    // Duplicate delivery/archived-source lookup belongs to host. Never launch
    // from a duplicate admission, even if the earlier native result is unknown.
    const first=admitOpportunity(before,o,before.revision,now);
    if(first.result.duplicate)return {status:'duplicate',nativeRef:first.result.nativeRef};
    const p=await project('activity',{opportunity:o,state:first.state});
    need(p && typeof p.canRead==='function','missing-authorized-projection');
    const context=composeActivityContext(first.state,{...p.input,opportunityId:o.id,now:clock()},p.canRead);
    store.transact(before.revision,s=>admitOpportunity(s,o,s.revision,now));
    return {status:'prepared',opportunityId:o.id,pauseEpoch:first.state.pauseEpoch,context};
  }
  // Call at native admission, before dispatch. A durable reservation is not
  // authorization: the host checks both mayStart and its own current grant.
  function mayStart(id) { const s=store.read(); return mayBegin(s,id,clock()); }
  async function bind(receipt) {
    const r=await verified('native-admission',receipt);
    need(str(r.opportunityId)&&str(r.nativeRef),'bad-native-admission');
    return commit((s,rev)=>linkNative(s,r.opportunityId,r.nativeRef,rev));
  }
  async function feedback(receipt) {
    const f=await verified('native-feedback',receipt);
    return commit((s,rev)=>recordFeedback(s,f,rev,clock()));
  }
  async function intention(proposal) {
    const v=await verified('intention',proposal);
    // Host verifier must bind proposals to live authorized activity or
    // authenticated cross-end commands and supply verified source catalogue.
    return commit((s)=>applyIntention(s,v.command,v.catalog,clock()));
  }
  async function method(proposal) {
    const v=await verified('method',proposal);
    return commit((s,rev)=>{
      need(v.expectedRevision===rev,'revision-conflict');
      if(v.kind==='propose')return proposeMethod(s,v.proposal,rev);
      if(v.kind==='resolve')return resolveMethod(s,v.proposal,rev);
      throw new Error('unknown-method-command');
    });
  }
  async function control(command) {
    const v=await verified('control',command);
    return commit((s,rev)=>{
      need(v.expectedRevision===rev,'revision-conflict');
      return setPaused(s,rev,v.paused);
    });
  }
  async function archive(receipt) {
    const v=await verified('archive',receipt);
    return commit((s,rev)=>{
      need(v.expectedRevision===rev,'revision-conflict');
      return compactArchived(s,v.archive,rev,clock());
    });
  }
  async function view(audience) {
    const s=store.read(),p=await project('view',{audience,state:s});
    need(p && typeof p.canRead==='function','missing-authorized-projection');
    return projectState(s,{asOf:clock(),canRead:p.canRead});
  }
  return {prepare,mayStart,bind,feedback,intention,method,control,archive,view};
}
