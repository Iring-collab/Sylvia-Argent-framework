"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const core = require("../core/effective-revision-gate.cjs");


const original = [
  {record_id: "before", status: "active"},
  {record_id: "after", status: "active", supersedes: ["before"]},
];

test("portable core keeps existing input and blocks old revision", () => {
  const before = JSON.stringify(original);
  const result = core.gateCandidates([
    {record_id: "before", score: 10},
    {record_id: "after", score: 1}
  ], original);
  assert.deepEqual(result.map(x => x.record_id), ["after"]);
  assert.equal(JSON.stringify(original), before);
});

test("incomplete source snapshot fails rather than fabricating a current candidate", () => {
  assert.throws(() => core.gateCandidates([{record_id: "after"}], [original[1]]),
    /unresolved supersedes target/);
});

test("archive and obsolete candidates require history mode and retain their status", () => {
  const records = [...original, {record_id: "archive", status: "archived"}];
  const candidates = [...records, records[1], {record_id: "unknown"}];
  assert.deepEqual(core.gateCandidates(candidates, records).map(x => x.record_id), ["after"]);
  assert.deepEqual(core.gateCandidates(candidates, records, {includeHistory: true})
    .map(x => [x.effective_status, x.historical]),
    [["superseded", true], ["active", false], ["archived", true]]);
});

test("ambiguous forks and cycles require reconciliation, not a higher rank", () => {
  const fork = [...original, {record_id: "alternative", status: "active", supersedes: ["before"]}];
  assert.throws(() => core.gateCandidates(fork, fork), /fork/);
  const cycle = [{...original[0], supersedes: ["after"]}, original[1]];
  assert.throws(() => core.gateCandidates(cycle, cycle), /cycle/);
});
