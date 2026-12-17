import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { aggregate, money, parseSession, periodStarts, recordFromEntry, scanSessions, statusText, usageCost } from "./engine.mjs";

const root = await mkdtemp(path.join(os.tmpdir(), "pi-cost-test-"));
try {
  // Calendar boundary: Monday starts a local ISO-like week, and month comparison is exclusive at its start.
  const monday = new Date(2026, 2, 2, 12);
  assert.equal(periodStarts(monday).week.getDay(), 1);
  assert.equal(periodStarts(monday).week.getDate(), 2);
  assert.deepEqual(usageCost({ input: 1_000_000 }, { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 }), { cost: 2, source: "rate" });
  assert.equal(usageCost({ cost: { total: 3 }, input: 999 }, { input: 2 }).cost, 3);
  assert.equal(usageCost({ cost: { total: 0 }, input: 1_000_000 }, { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 }).cost, 0, "zero recorded cost is valid");
  assert.equal(usageCost({ input: 1_000_000 }, { input: 2 }).cost, undefined, "incomplete pricing is never fabricated");
  assert.match(money(0.0012), /0\.0012/); assert.equal(statusText({ today: 1, week: 2, month: 3 }, { showWeek: false }).includes("Week"), false);
  const compaction = recordFromEntry({ type: "compaction", id: "compact", timestamp: "2026-03-02T01:00:00Z", usage: { cost: { total: 0.5 } } }, {});
  assert.equal(compaction?.kind, "compaction", "persisted compaction usage is included");

  const sessions = path.join(root, "sessions", "project"); await mkdir(sessions, { recursive: true });
  const header = JSON.stringify({ type: "session", version: 3, cwd: "C:/project" });
  const event = (id, stamp, cost) => JSON.stringify({ type: "message", id, timestamp: stamp, message: { role: "assistant", provider: "p", model: "m", usage: { input: 1, cost: { total: cost } } } });
  await writeFile(path.join(sessions, "a.jsonl"), `${header}\n${event("shared", "2026-03-02T09:00:00Z", 1)}\nnot json\n${event("unique", "2026-03-01T09:00:00Z", 2)}\n`);
  // Simulate a fork: shared history must be charged once, but new branch work remains charged.
  await writeFile(path.join(sessions, "fork.jsonl"), `${header}\n${event("shared", "2026-03-02T09:00:00Z", 1)}\n${event("fork-only", "2026-03-02T10:00:00Z", 4)}\n{\n`);
  const cache = path.join(root, "cache.json");
  const first = await scanSessions({ sessionsRoot: path.join(root, "sessions"), cachePath: cache });
  assert.equal(first.events.length, 3); assert.equal(first.duplicates, 1); assert.equal(first.malformed, 2);
  const totals = aggregate(first.events, {}, monday);
  assert.equal(totals.today, 5); assert.equal(totals.yesterday, 2); assert.equal(totals.week, 5);
  const second = await scanSessions({ sessionsRoot: path.join(root, "sessions"), cachePath: cache });
  assert.equal(second.reparsed, 0, "unchanged files must use the persistent cache");
  // A changed file must be rebuilt, so incomplete-write snapshots cannot permanently retain stale entries.
  const file = path.join(sessions, "fork.jsonl"); await writeFile(file, `${header}\n${event("fresh", "2026-03-02T10:00:00Z", 6)}\n`); await utimes(file, new Date(), new Date());
  const third = await scanSessions({ sessionsRoot: path.join(root, "sessions"), cachePath: cache });
  assert.equal(third.reparsed, 1); assert.equal(aggregate(third.events, {}, monday).today, 7);
  const parsed = parseSession(`${header}\n{`, "x"); assert.equal(parsed.records.length, 0); assert.equal(parsed.malformed, 1);
  // Corrupted cache is discarded and rebuilt from authoritative JSONL rather than stopping accounting.
  await writeFile(cache, "not valid json"); const rebuilt = await scanSessions({ sessionsRoot: path.join(root, "sessions"), cachePath: cache }); assert.equal(rebuilt.reparsed, 2);
  // Month/year boundary, prior month, lifetime, and distinct equal-cost requests.
  const now = new Date(2026, 0, 1, 12), iso = (day) => new Date(2025, 11, day, 12).toISOString();
  const boundary = aggregate([
    { id: "a", timestamp: new Date(2026, 0, 1, 1).toISOString(), usage: { cost: { total: 1 } }, provider: "p", model: "m", cwd: "x" },
    { id: "b", timestamp: iso(31), usage: { cost: { total: 2 } }, provider: "p", model: "m", cwd: "x" },
    { id: "c", timestamp: iso(30), usage: { cost: { total: 2 } }, provider: "p", model: "m", cwd: "y" },
  ], {}, now);
  assert.equal(boundary.month, 1); assert.equal(boundary.previousMonth, 4); assert.equal(boundary.lifetime, 5); assert.equal(boundary.byProject.y, 2);
  console.log("global-cost-tracker engine tests passed");
} finally { await rm(root, { recursive: true, force: true }); }
