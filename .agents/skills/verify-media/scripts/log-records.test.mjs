import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { logRecords, readLogRecords } from "./log-records.mjs";

const first = { message: "App.launched", annotations: {} };

const second = { message: "App.screenOpened", annotations: { screen: "title" } };

test("reads the records of lar logs' JSON answer", () => {
  const answer = JSON.stringify({ records: [first, second], truncated: false, unavailableSince: null }, null, 2);

  assert.deepEqual(logRecords(answer), [first, second]);
});

test("reads one record per line, as lar logs --follow prints them", () => {
  assert.deepEqual(logRecords(`${JSON.stringify(first)}\n\n${JSON.stringify(second)}\n`), [first, second]);
  assert.deepEqual(logRecords(`${JSON.stringify(first)}\n`), [first]);
  assert.deepEqual(logRecords(""), []);
});

test("reads a capture's records.json, or its records.ndjson when it has that instead", () => {
  const json = mkdtempSync(join(tmpdir(), "log-records-json-"));
  const ndjson = mkdtempSync(join(tmpdir(), "log-records-ndjson-"));

  writeFileSync(join(json, "records.json"), JSON.stringify({ records: [first], truncated: false, unavailableSince: null }));
  writeFileSync(join(ndjson, "records.ndjson"), `${JSON.stringify(second)}\n`);

  assert.deepEqual(readLogRecords(json), [first]);
  assert.deepEqual(readLogRecords(ndjson), [second]);
});
