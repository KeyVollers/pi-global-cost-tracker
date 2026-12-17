import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { activeSessionCost, aggregate, money, ratesFromModels, scanSessions, statusText } from "./engine.mjs";

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULTS = { enabled: true, showToday: true, showWeek: true, showMonth: true, refreshIntervalMs: 15000, weekStartsOn: "monday", currency: "USD", decimalPlaces: 3, dailySpendLimitUsd: 10 };
const LUNA_PROVIDER = "viento-cui";
const LUNA_MODEL = "gpt-5.6-luna";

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
  let queued: Promise<any> = Promise.resolve(), timer: any, lunaUnavailableNotified = false;
  const globalKey = Symbol.for("pi-global-cost-tracker.timer");
  const old = (globalThis as any)[globalKey]; if (old) clearInterval(old);

  async function loadConfiguration() {
    try { config = { ...DEFAULTS, ...JSON.parse(await fs.readFile(configPath, "utf8")) }; } catch { config = { ...DEFAULTS }; }
    config.refreshIntervalMs = Math.max(10_000, Math.min(300_000, Number(config.refreshIntervalMs) || DEFAULTS.refreshIntervalMs));
    config.decimalPlaces = Math.max(0, Math.min(6, Math.floor(Number(config.decimalPlaces) || DEFAULTS.decimalPlaces)));
    const limit = Number(config.dailySpendLimitUsd);
    config.dailySpendLimitUsd = Number.isFinite(limit) && limit >= 0 ? limit : DEFAULTS.dailySpendLimitUsd;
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
  const limitText = () => `$${config.dailySpendLimitUsd.toFixed(2)}`;
  async function switchToLunaWhenOverLimit(ctx: any) {
    // The ledger and configured model rates are USD, so this limit is deliberately
    // independent of the optional display currency.
    if (!config.enabled || current.totals.today <= config.dailySpendLimitUsd) return;
    if (ctx.model?.provider === LUNA_PROVIDER && ctx.model?.id === LUNA_MODEL) return;
    const luna = ctx.modelRegistry.find(LUNA_PROVIDER, LUNA_MODEL);
    if (!luna) {
      if (ctx.hasUI && !lunaUnavailableNotified) ctx.ui.notify(`Daily cost exceeded ${limitText()}; ${LUNA_PROVIDER}/${LUNA_MODEL} is unavailable.`, "warning");
      lunaUnavailableNotified = true;
      return;
    }
    lunaUnavailableNotified = false;
    if (await ctx.setModel(luna) && ctx.hasUI) ctx.ui.notify(`Daily cost exceeded ${limitText()}; switched this session to Luna.`, "warning");
  }
  async function saveDailySpendLimit(limit: number) {
    config.dailySpendLimitUsd = limit;
    const temporaryPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await fs.rename(temporaryPath, configPath);
  }
  async function refresh(ctx: any, reload = false) {
    const work = queued.then(async () => {
      if (reload || !Object.keys(rates).length) { await loadConfiguration(); await loadRates(); }
      const scanned = await scanSessions({ sessionsRoots: await sessionRoots(), cachePath, rates });
      current = { scanned, totals: aggregate(scanned.events, rates) };
      if (ctx.hasUI) ctx.ui.setStatus("global-cost-tracker", config.enabled ? statusText(current.totals, config) : undefined);
      await switchToLunaWhenOverLimit(ctx);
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
      `Luna switch limit: ${limitText()} USD/day`, `This week: ${fmt(t.week)}`, `This month: ${fmt(t.month)}`, `Previous month: ${fmt(t.previousMonth)}`, `Lifetime: ${fmt(t.lifetime)}`,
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
  pi.registerCommand("costlimit", { description: "Show or set the daily USD limit that switches sessions to Luna: /costlimit [amount]", handler: async (args: string, ctx: any) => {
    const raw = args.trim();
    if (!raw) { await refresh(ctx, true); ctx.ui.notify(`Daily Luna switch limit: ${limitText()} USD. Set it with /costlimit 5`, "info"); return; }
    const normalized = raw.replace(/^\$/, "").replace(/\$$/, "").replace(/,/g, "");
    const limit = Number(normalized);
    if (!Number.isFinite(limit) || limit < 0) { ctx.ui.notify("Usage: /costlimit <non-negative USD amount>, for example: /costlimit 5", "warning"); return; }
    await saveDailySpendLimit(limit);
    await refresh(ctx, true);
    ctx.ui.notify(`Daily Luna switch limit set to ${limitText()} USD.`, "info");
  }});
}
