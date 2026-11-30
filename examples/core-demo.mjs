import {classifyLedgerReplay} from '../argent/beacon/core/ledger-replay.mjs'
import {decideContextAdmission} from '../argent/silverline/core/context-admission.mjs'
import {composeContextV163} from '../argent/silverline/core/context-v163.mjs'
const admission=decideContextAdmission({kind:'recall',scope:'shared_memory',authorized:true,matched:true})
const context=composeContextV163({recall:admission.allow?{authorized:true,text:'Synthetic orchid observation.',sourceRefs:['fixture:orchid']}:null})
console.log(JSON.stringify({admission,context,delivery:classifyLedgerReplay({state:'handled'})},null,2))
