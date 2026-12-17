import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { activeSessionCost, aggregate, money, ratesFromModels, scanSessions, statusText } from "./engine.mjs";

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULTS = { enabled: true, showToday: true, showWeek: true, showMonth: true, refreshIntervalMs: 15000, weekStartsOn: "monday", currency: "USD", decimalPlaces: 3 };

/** Local-only cumulative-cost status extension. It preserves Pi's native footer by using its own status key. */
export default function globalCostTracker(pi: any) {
  const home = process.env.USERPROFILE || process.env.HOME || ".";
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent");
  const defaultSessionsRoot = path.join(agentDir, "sessions");
  const cachePath = path.join(agentDir, "cache", "global-cost-tracker-v1.json");
  const modelsPath = path.join(agentDir, "models.json");
  const settingsPath = path.join(agentDir, "settings.json");
  const configPath = path.join(extensionDir, "config.json");
  let rates: Record<string, any> = {}, config: any = { ...DEFAULTS }, current: any;
  let queued: Promise<any> = Promise.resolve(), timer: any;
  const globalKey = Symbol.for("pi-global-cost-tracker.timer");
  const old = (globalThis as any)[globalKey]; if (old) clearInterval(old);

  async function loadConfiguration() {
    try { config = { ...DEFAULTS, ...JSON.parse(await fs.readFile(configPath, "utf8")) }; } catch { config = { ...DEFAULTS }; }
    config.refreshIntervalMs = Math.max(10_000, Math.min(300_000, Number(config.refreshIntervalMs) || DEFAULTS.refreshIntervalMs));
    config.decimalPlaces = Math.max(0, Math.min(6, Math.floor(Number(config.decimalPlaces) || DEFAULTS.decimalPlaces)));
    try { new Intl.NumberFormat(undefined, { style: "currency", currency: config.currency }); } catch { config.currency = "USD"; }
  }
  async function sessionRoots() {
    const roots = [defaultSessionsRoot];
    // Pi's explicit session-dir override can place sessions outside the default global tree.
    if (process.env.PI_CODING_AGENT_SESSION_DIR) roots.push(process.env.PI_CODING_AGENT_SESSION_DIR);
    try { const settings = JSON.parse(await fs.readFile(settingsPath, "utf8")); if (typeof settings.sessionDir === "string") roots.push(settings.sessionDir); } catch {}
    return [...new Set(roots.map((item) => path.resolve(item)))];
  }
  async function loadRates() { try { rates = ratesFromModels(JSON.parse(await fs.readFile(modelsPath, "utf8"))); } catch { rates = {}; } }
  async function refresh(ctx: any, reload = false) {
    const work = queued.then(async () => {
      if (reload || !Object.keys(rates).length) { await loadConfiguration(); await loadRates(); }
      const scanned = await scanSessions({ sessionsRoots: await sessionRoots(), cachePath, rates });
      current = { scanned, totals: aggregate(scanned.events, rates) };
      if (ctx.hasUI) ctx.ui.setStatus("global-cost-tracker", config.enabled ? statusText(current.totals, config) : undefined);
      return current;
    });
    queued = work.catch(() => {}); return work;
  }
  const fmt = (number: number) => money(number, config.decimalPlaces, config.currency);
  const lines = (heading: string, group: Record<string, number>) => Object.entries(group).sort((a: any, b: any) => b[1] - a[1]).map(([name, value]) => `${name}: ${fmt(value)}`);
  function fullReport(data: any, ctx: any, section = "all") {
    const t = data.totals, s = data.scanned, session = activeSessionCost(ctx.sessionManager.getEntries(), rates);
    if (section === "models") return ["PI USAGE COST REPORT — MODELS (LIFETIME)", ...lines("models", t.byModel)].join("\n");
    if (section === "projects") return ["PI USAGE COST REPORT — PROJECTS (LIFETIME)", ...lines("projects", t.byProject)].join("\n");
    if (["today", "yesterday", "week", "month", "lifetime"].includes(section)) return `${section[0].toUpperCase() + section.slice(1)}: ${fmt(t[section])}`;
    if (section === "session") return `Current session recorded cost: ${fmt(session)}\nGlobal today: ${fmt(t.today)}`;
    return [
      "PI USAGE COST REPORT", "========================================",
      `Session: ${fmt(session)}`, `Today: ${fmt(t.today)}`, `Yesterday: ${fmt(t.yesterday)}`,
      `This week: ${fmt(t.week)}`, `This month: ${fmt(t.month)}`, `Previous month: ${fmt(t.previousMonth)}`, `Lifetime: ${fmt(t.lifetime)}`,
      "", "PROVIDER BREAKDOWN — LIFETIME", ...lines("providers", t.byProvider),
      "", "MODEL BREAKDOWN — LIFETIME", ...lines("models", t.byModel),
      "", "PROJECT BREAKDOWN — LIFETIME", ...lines("projects", t.byProject),
      "", "ACCOUNTING", `Sessions scanned: ${s.sessions}`, `Usage records: ${s.events.length}`, `Duplicates excluded: ${s.duplicates}`, `Records missing pricing: ${t.missing}`,
      "All values are locally recorded estimated costs, not authoritative Azure billing totals.",
    ].join("\n");
  }
  function startTimer(ctx: any) {
    if (timer) clearInterval(timer);
    timer = setInterval(() => { void refresh(ctx); }, config.refreshIntervalMs);
    (globalThis as any)[globalKey] = timer;
  }

  pi.on("session_start", async (_event: any, ctx: any) => { await refresh(ctx, true); startTimer(ctx); });
  pi.on("turn_end", async (_event: any, ctx: any) => { await refresh(ctx); });
  pi.on("session_shutdown", async (_event: any, ctx: any) => { if (timer) clearInterval(timer); if ((globalThis as any)[globalKey] === timer) delete (globalThis as any)[globalKey]; if (ctx.hasUI) ctx.ui.setStatus("global-cost-tracker", undefined); });
  pi.registerCommand("cost", { description: "Show global Pi costs: /cost [today|yesterday|week|month|lifetime|models|projects|refresh|help]", handler: async (args: string, ctx: any) => {
    const action = args.trim().toLowerCase() || "all";
    const valid = ["all", "today", "yesterday", "week", "month", "lifetime", "models", "projects", "refresh", "help", "session"];
    if (!valid.includes(action)) { ctx.ui.notify("Usage: /cost [today|yesterday|week|month|lifetime|models|projects|refresh|session|help]", "warning"); return; }
    if (action === "help") { ctx.ui.notify("/cost reports the local global ledger. Use a period, models, projects, session, or refresh (which reloads pricing/configuration).", "info"); return; }
    const data = await refresh(ctx, action === "refresh");
    ctx.ui.notify(fullReport(data, ctx, action === "refresh" ? "all" : action), "info");
  }});
}
