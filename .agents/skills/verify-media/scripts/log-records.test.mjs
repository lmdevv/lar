import assert from "node:assert/strict";
import { test } from "node:test";

import { logRecords } from "./log-records.mjs";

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
