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
