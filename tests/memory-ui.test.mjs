import assert from "node:assert/strict";
import { test } from "node:test";
import { countMemoryFilters, filterMemories, parseTagInput } from "../client/memory-filter.ts";

test("filters active, pinned, archived and expired memories and searches across fields", () => {
  const base = {
    category: "events", tags: [], entities: [], importance: 3, pinned: false, source: "bot",
    archived: false, revision: 1, accessCount: 0, history: [],
    createdAt: "2026-11-28T00:00:00Z", updatedAt: "2026-11-28T10:00:00Z",
  };
  const sample = [
    { ...base, id: "1", uri: "mem://preferences/weekly-report", category: "preferences", pinned: true,
      l0: "周报三段代码围栏", l1: "周一上午输出", l2: "不写套话", tags: ["周报", "排版"] },
    { ...base, id: "2", uri: "mem://events/december-trip", l0: "12月出差",
      l1: "客户拜访", l2: "12月5日出发", tags: ["出差"], entities: ["上海"] },
    { ...base, id: "3", uri: "mem://events/old-plan", archived: true, l0: "旧计划", l1: "已归档", l2: "不再执行" },
  ];
  function check(filter, ids, query = "") {
    assert.deepEqual(filterMemories(sample, filter, query).map(m => m.id), ids, query || filter);
  }
  const counts = { all: 2, pinned: 1, preferences: 1, events: 1, archived: 1, facts: 0, rules: 0, experience: 0 };
  assert.deepEqual(countMemoryFilters(sample), counts);
  check("all", ["1", "2"]);
  check("pinned", ["1"]);
  check("events", ["2"]);
  check("archived", ["3"]);
  check("all", ["2"], "上海");
  for (const query of ["周报三段", "周一上午", "套话", "排版", " WEEKLY-REPORT "]) check("all", ["1"], query);

  sample.push({ ...base, id: "4", uri: "mem://events/expired-meeting", expiresAt: "2020-01-01T00:00:00Z",
    l0: "已过期会议", l1: "昨天", l2: "已过期" });
  assert.deepEqual(countMemoryFilters(sample), { ...counts, archived: 2 });
  check("archived", ["3", "4"]);
  check("all", ["1", "2"]);
  assert.deepEqual(parseTagInput("周报, 排版， 周报 , "), ["周报", "排版"]);
  assert.equal(parseTagInput("x".repeat(80))[0].length, 64);
});
