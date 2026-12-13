/**
 * P1-86 Phase 3: semantic artifact binary load / legacy JSON fallback.
 * Synthetic vectors only; no runtime memory or embedding socket is touched.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {test} from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {SemanticClient} from '../adapters/node-sqlite/semantic-worker-core.mjs'

const DIMS = 3

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-artifact-'))
  return path.join(dir, 'semantic_recall.json')
}

function writeLegacy(file, records) {
  fs.mkdirSync(path.dirname(file), {recursive: true})
  fs.writeFileSync(file, JSON.stringify({
    schema_version: 1,
    model_fingerprint: 'model-test',
    dimensions: DIMS,
    records: records.map(row => ({...row, vector: Array.from(row.vector)})),
  }))
}

function writeBinary(file, records) {
  const base = file.replace(/\.json$/i, '')
  fs.mkdirSync(path.dirname(file), {recursive: true})
  const buffer = Buffer.alloc(records.length * DIMS * 4)
  records.forEach((row, slot) => {
    row.vector.forEach((value, index) => {
      buffer.writeFloatLE(Number(value), (slot * DIMS + index) * 4)
    })
  })
  fs.writeFileSync(`${base}.f32`, buffer)
  fs.writeFileSync(`${base}.meta.json`, JSON.stringify({
    schema: 'semantic-recall-binary/v1',
    schema_version: 1,
    model_fingerprint: 'model-test',
    dimensions: DIMS,
    count: records.length,
    vectors: {file: 'semantic_recall.f32', dtype: 'float32-le', dimensions: DIMS,
      count: records.length, bytes: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex')},
    records: records.map((row, slot) => ({
      record_ids: row.record_ids, recorded_at: '', certainty: 'explicit',
      offset: slot * DIMS,
    })),
  }))
}

function bits(vector) {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('hex')
}

const records = [
  {record_ids: ['pet'], vector: [1, 0, 0]},
  {record_ids: ['ledger', 'ledger-alias'], vector: [0, -1, 0]},
  {record_ids: ['odd'], vector: [1 / 3, Math.PI / 7, -0.000001]},
]

test('binary load is bit-equivalent to the legacy float32 path', () => {
  const file = tempFile()
  writeLegacy(file, records)
  const legacy = new SemanticClient({artifactPath: file})
  assert.equal(legacy._load(), true)
  assert.equal(legacy.status().format, 'json')
  assert.equal(legacy.vectors.size, 4)

  fs.unlinkSync(file) // binary must win; JSON is no longer needed
  writeBinary(file, records)
  const binary = new SemanticClient({artifactPath: file})
  assert.equal(binary._load(), true)
  assert.equal(binary.status().format, 'binary')
  assert.equal(binary.dimensions, DIMS)
  for (const id of ['pet', 'ledger', 'ledger-alias', 'odd']) {
    assert.equal(bits(binary.vectors.get(id)), bits(legacy.vectors.get(id)), id)
  }

  binary.embed = async () => [3, 0, 0]
  const hits = binary.candidates('猫咪口腔', [{id: 'pet'}, {id: 'ledger'}])
  return hits.then(rows => {
    assert.equal(rows.length, 1)
    assert.equal(rows[0].doc.id, 'pet')
    assert.equal(rows[0].score, 1)
  })
})

test('single-record f32 update is picked up without restart', async () => {
  const file = tempFile()
  writeBinary(file, records)
  const client = new SemanticClient({artifactPath: file})
  client.embed = async () => [3, 0, 0]
  assert.equal(client._load(), true)
  let hits = await client.candidates('宠物牙齿', [{id: 'pet'}, {id: 'ledger'}])
  assert.deepEqual(hits.map(row => row.doc.id), ['pet'])

  const data = `${file.replace(/\.json$/i, '')}.f32`
  const handle = fs.openSync(data, 'r+')
  try {
    // pet slot 0 is [1,0,0]; rotate it to [0,1,0].
    fs.writeSync(handle, Buffer.from(Float32Array.from([0, 1, 0]).buffer), 0, 12, 0)
  } finally {
    fs.closeSync(handle)
  }
  await new Promise(resolve => setTimeout(resolve, 20))
  client._maybeReload()
  hits = await client.candidates('宠物牙齿', [{id: 'pet'}, {id: 'ledger'}])
  assert.deepEqual(hits, [])
})

test('missing or corrupt binary degrades to no candidates (BM25 stays)', async () => {
  const file = tempFile()
  const client = new SemanticClient({artifactPath: file})
  client.embed = async () => [1, 0, 0]
  assert.equal(client._load(), false)
  assert.equal(client.status().format, 'none')
  assert.equal(client.lastError, 'artifact unavailable')
  assert.deepEqual(await client.candidates('猫咪口腔', [{id: 'pet'}]), [])

  writeBinary(file, records)
  fs.writeFileSync(`${file.replace(/\.json$/i, '')}.f32`, Buffer.from([1, 2, 3]))
  const corrupt = new SemanticClient({artifactPath: file})
  assert.equal(corrupt._load(), false)
  assert.deepEqual(await corrupt.candidates('猫咪口腔', [{id: 'pet'}]), [])
})

test('corrupt binary falls back to a readable legacy JSON artifact', () => {
  const file = tempFile()
  writeBinary(file, records)
  fs.writeFileSync(`${file.replace(/\.json$/i, '')}.meta.json`, '{broken')
  writeLegacy(file, records)
  const client = new SemanticClient({artifactPath: file})
  assert.equal(client._load(), true)
  assert.equal(client.status().format, 'json')
  assert.equal(client.vectors.size, 4)
})
