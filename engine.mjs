import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export const ENGINE_VERSION = 1;

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const amount = (value) => (finite(value) && value >= 0 ? value : undefined);

/** Derive period starts in local time; Date's calendar setters preserve local DST rules. */
export function periodStarts(now = new Date()) {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const week = new Date(day);
  week.setDate(week.getDate() - ((week.getDay() + 6) % 7));
  const month = new Date(day);
  month.setDate(1);
  const yesterday = new Date(day);
  yesterday.setDate(yesterday.getDate() - 1);
  const previousMonth = new Date(month);
  previousMonth.setMonth(previousMonth.getMonth() - 1);
  return { day, yesterday, week, month, previousMonth };
}

export function usageCost(usage, rate) {
  const recorded = amount(usage?.cost?.total);
  if (recorded !== undefined) return { cost: recorded, source: "recorded" };
  if (!rate || !["input", "output", "cacheRead", "cacheWrite"].every((key) => finite(rate[key]))) {
    return { cost: undefined, source: "missing" };
  }
  const tokens = (key) => amount(usage?.[key]) ?? 0;
  return {
    cost: (tokens("input") * rate.input + tokens("output") * rate.output + tokens("cacheRead") * rate.cacheRead + tokens("cacheWrite") * rate.cacheWrite) / 1_000_000,
    source: "rate",
  };
}

export function recordFromEntry(entry, session) {
  const isAssistant = entry?.type === "message" && entry.message?.role === "assistant";
  const isUsage = entry?.type === "usage";
  const isCompaction = entry?.type === "compaction";
  const isBranch = entry?.type === "branch_summary";
  const usage = isAssistant ? entry.message.usage : (isUsage || isCompaction || isBranch ? entry.usage : undefined);
  if (!usage || typeof entry?.id !== "string" || !entry.id) return undefined;
  const provider = isAssistant ? entry.message.provider : entry.provider;
  const model = isAssistant ? entry.message.model : entry.model;
  const timestamp = new Date(entry.timestamp ?? (finite(entry.message?.timestamp) ? entry.message.timestamp : NaN));
  if (Number.isNaN(timestamp.getTime())) return undefined;
  return { id: entry.id, timestamp: timestamp.toISOString(), provider: typeof provider === "string" ? provider : "unknown", model: typeof model === "string" ? model : "unknown", usage, cwd: session.cwd || "unknown", kind: isAssistant ? "assistant" : entry.type };
}

/** Reads JSONL defensively. An invalid final line is treated as a concurrent partial write. */
export function parseSession(text, file) {
  const records = [];
  let header;
  const lines = text.split(/\n/);
  let malformed = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].replace(/\r$/, "").trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.type === "session" && !header) header = entry;
      else records.push(entry);
    } catch { malformed++; }
  }
  return { file, header: header ?? {}, records, malformed };
}

export async function discoverSessionFiles(root) {
  const files = [];
  async function walk(directory) {
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { return; }
    await Promise.all(entries.map(async (entry) => {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(full);
    }));
  }
  await walk(root);
  return files.sort();
}

function fileKey(stat) { return `${stat.size}:${stat.mtimeMs}`; }

export async function readCache(cachePath) {
  try {
    const parsed = JSON.parse(await fs.readFile(cachePath, "utf8"));
    return parsed?.version === ENGINE_VERSION && parsed.files && typeof parsed.files === "object" ? parsed : { version: ENGINE_VERSION, files: {} };
  } catch { return { version: ENGINE_VERSION, files: {} }; }
}

export async function writeCache(cachePath, cache) {
  const temp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.mkdir(path.dirname(cachePath), { recursive: true });
  try {
    await fs.writeFile(temp, JSON.stringify(cache), { encoding: "utf8", mode: 0o600 });
    await fs.rename(temp, cachePath);
  } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
}

/**
 * Incremental, rebuildable scan. Cache holds only accounting metadata, never content.
 * A changed file is re-parsed as an atomic snapshot to handle truncation/replacement safely.
 */
export async function scanSessions({ sessionsRoot, sessionsRoots, cachePath, rates = {}, persistCache = true }) {
  const previous = await readCache(cachePath);
  const next = { version: ENGINE_VERSION, savedAt: new Date().toISOString(), files: {} };
  const roots = [...new Set(sessionsRoots ?? [sessionsRoot])].filter((root) => typeof root === "string" && root);
  const files = [...new Set((await Promise.all(roots.map(discoverSessionFiles))).flat())].sort();
  let reparsed = 0, malformed = 0;
  for (const file of files) {
    let stat;
    try { stat = await fs.stat(file); } catch { continue; }
    const key = fileKey(stat);
    if (previous.files[file]?.key === key && Array.isArray(previous.files[file].events)) {
      next.files[file] = previous.files[file];
      continue;
    }
    let text;
    try { text = await fs.readFile(file, "utf8"); } catch { continue; }
    const parsed = parseSession(text, file);
    const session = { cwd: typeof parsed.header.cwd === "string" ? parsed.header.cwd : "unknown" };
    next.files[file] = { key, session, malformed: parsed.malformed, events: parsed.records.map((entry) => recordFromEntry(entry, session)).filter(Boolean) };
    reparsed++; malformed += parsed.malformed;
  }
  if (persistCache) await writeCache(cachePath, next).catch(() => {});
  const all = Object.values(next.files).flatMap((file) => file.events);
  const unique = new Map(), duplicates = [];
  for (const event of all) {
    // Pi's fork/clone copies the entry verbatim, including its ID. ID is therefore the durable request identity.
    if (unique.has(event.id)) duplicates.push(event); else unique.set(event.id, event);
  }
  const events = [...unique.values()];
  const missing = events.filter((event) => usageCost(event.usage, rates[`${event.provider}/${event.model}`]).cost === undefined).length;
  return { events, duplicates: duplicates.length, sessions: files.length, malformed, missing, reparsed, cache: next };
}

export function aggregate(events, rates = {}, now = new Date()) {
  const starts = periodStarts(now);
  const end = now.getTime();
  const totals = { today: 0, yesterday: 0, week: 0, month: 0, previousMonth: 0, lifetime: 0 };
  const byProvider = {}, byModel = {}, byProject = {};
  let missing = 0;
  for (const event of events) {
    const time = new Date(event.timestamp).getTime();
    const result = usageCost(event.usage, rates[`${event.provider}/${event.model}`]);
    if (result.cost === undefined) { missing++; continue; }
    const cost = result.cost;
    totals.lifetime += cost;
    if (time >= starts.day.getTime() && time <= end) totals.today += cost;
    if (time >= starts.yesterday.getTime() && time < starts.day.getTime()) totals.yesterday += cost;
    if (time >= starts.week.getTime() && time <= end) totals.week += cost;
    if (time >= starts.month.getTime() && time <= end) totals.month += cost;
    if (time >= starts.previousMonth.getTime() && time < starts.month.getTime()) totals.previousMonth += cost;
    const add = (group, key) => { group[key] = (group[key] ?? 0) + cost; };
    add(byProvider, event.provider); add(byModel, `${event.provider}/${event.model}`); add(byProject, event.cwd);
  }
  return { ...totals, byProvider, byModel, byProject, missing };
}

export function money(value, places = 3, currency = "USD") {
  if (!finite(value)) return "?";
  const digits = Math.abs(value) < 0.01 ? Math.max(4, places) : places;
  return new Intl.NumberFormat(undefined, { style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
}
export function statusText(totals, options = {}) {
  const places = options.decimalPlaces ?? 3, currency = options.currency ?? "USD";
  return [["Today", "today", options.showToday], ["Week", "week", options.showWeek], ["Month", "month", options.showMonth]]
    .filter(([, , enabled]) => enabled !== false).map(([label, key]) => `${label}:${money(totals[key], places, currency)}`).join(" | ");
}
export function activeSessionCost(entries, rates = {}) {
  return aggregate(entries.map((entry) => recordFromEntry(entry, { cwd: "active" })).filter(Boolean), rates).lifetime;
}

export function ratesFromModels(raw) {
  const rates = {};
  for (const [provider, config] of Object.entries(raw?.providers ?? {})) {
    for (const model of config?.models ?? []) {
      if (model?.id && model?.cost) rates[`${provider}/${model.id}`] = model.cost;
    }
  }
  return rates;
}

export function fingerprint(event) { return createHash("sha256").update(`${event.id}\0${event.timestamp}`).digest("hex"); }
