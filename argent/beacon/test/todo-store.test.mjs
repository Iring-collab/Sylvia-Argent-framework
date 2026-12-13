import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {ensureSchema,createTodo,updateTodo,getTodoDetail} from '../adapters/node-host/relay-todo.mjs'
test('synthetic local task, dedupe and version guard',()=>{
  const db=new DatabaseSync(':memory:')
  try{
    ensureSchema(db)
    const first=createTodo(db,{title:'Synthetic task',owner:'gpt',priority:'P2',dedupe_key:'fixture-one'},'gpt-work')
    assert.equal(first.code,201)
    assert.equal(createTodo(db,{title:'Synthetic task',dedupe_key:'fixture-one'},'gpt-work').id,first.id)
    const changed=updateTodo(db,{id:first.id,version:first.version,status:'in_progress'},'gpt-work')
    assert.equal(changed.ok,true)
    assert.equal(getTodoDetail(db,first.id).todo.status,'in_progress')
    assert.equal(updateTodo(db,{id:first.id,version:first.version,title:'Stale update'},'gpt-work').code,409)
  }finally{db.close()}
})
