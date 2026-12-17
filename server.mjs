// Kin waitlist web server: daily loop + manual tasks, accounts from Google Sheets.
import { fileURLToPath } from "node:url";
import path from "node:path";
import express from "express";
import { ProxyAgent } from "undici";
import { createKin, parseProxy, maskProxy } from "./kin.mjs";
import { loadAccounts, saveToken, extractSheetId } from "./sheets.mjs";

const sheetId = () => extractSheetId(process.env.GOOGLE_SHEET_URL || process.env.GOOGLE_SHEET_ID || "");

const PORT = Number(process.env.PORT) || 3000;
const LOOP_INTERVAL_MS = Number(process.env.LOOP_INTERVAL_MS) || 12 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- logs ----------
const logs = [];
function log(text) {
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 19);
  const line = `[${stamp}] ${text}`;
  logs.push(line);
  if (logs.length > 300) logs.splice(0, logs.length - 300);
  console.log(line);
}

// ---------- state ----------
const loop = {
  running: false, // loop is active (waiting or running a cycle)
  cycleActive: false, // a cycle is running right now
  timer: null,
  nextRunAt: null,
};
const manual = { name: null, stopping: false };

const MANUAL_TASKS = {
  x: { label: "Follow X", full: "X mission (share, like, repost, comment, follow)" },
  telegram: { label: "Join Telegram" },
  youtube: { label: "Subscribe YouTube" },
};

// ---------- one pass over all accounts ----------
async function runCycle(mode, isStopped) {
  const kin = createKin({
    flush: async (acc) => {
      try {
        await saveToken(acc);
        log(`${acc.profile} | saved new token to sheet`);
      } catch (e) {
        log(`${acc.profile} | SAVE TOKEN FAILED | ${e.message}`);
      }
    },
  });

  let accounts;
  try {
    accounts = await loadAccounts({ onLog: log });
  } catch (e) {
    log(`cycle ${mode} | cannot load sheet: ${e.message}`);
    return { ok: 0, fail: 0, error: e.message };
  }
  if (!accounts.length) {
    log(`cycle ${mode} | no accounts with tokens`);
    return { ok: 0, fail: 0 };
  }

  log(`cycle ${mode} | start | accounts: ${accounts.length}`);
  let okCount = 0;
  let failCount = 0;
  let stopped = false;

  for (const acc of accounts) {
    if (isStopped()) {
      stopped = true;
      break;
    }
    const proxyUrl = parseProxy(acc.proxy);
    acc.agent = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
    const via = maskProxy(acc.proxy);
    try {
      await kin.ensureToken(acc);
      if (mode === "loop" || mode === "x") {
        if (mode === "loop") {
          if (isStopped()) {
            stopped = true;
            break;
          }
          const ci = await kin.checkin(acc);
          const c = ci.checkin ?? {};
          log(
            `${acc.profile} | checkin | proxy=${via} | http=${ci.status} | done=${c.done ?? "?"} | streak=${c.streak ?? "?"} | kin=${ci.data.kin ?? "?"}`
          );
          if (isStopped()) {
            stopped = true;
            break;
          }
        }
        const res = await kin.runX(acc, isStopped);
        if (res.stopped) {
          log(`${acc.profile} | x | stopped mid-way | steps=${res.steps?.join(",") || "-"}`);
          stopped = true;
          break;
        }
        log(
          `${acc.profile} | x | proxy=${via} | http=${res.status} | done=${res.done ?? "?"} | kin=${res.data.kin ?? "?"} | steps=${res.steps?.join(",") || "-"}`
        );
      } else {
        const res = await kin.claimTask(acc, mode);
        log(
          `${acc.profile} | ${mode} | proxy=${via} | http=${res.status} | done=${res.done ?? "?"} | kin=${res.data.kin ?? "?"}`
        );
      }
      okCount++;
    } catch (e) {
      failCount++;
      log(`${acc.profile} | ${mode} | FAIL | proxy=${via} | ${e.message}`);
    } finally {
      await acc.agent?.close().catch(() => {});
    }
    await sleep(250);
  }

  log(`cycle ${mode} | done | ok=${okCount} fail=${failCount}${stopped ? " | stopped early" : ""}`);
  return { ok: okCount, fail: failCount, stopped };
}

// ---------- 12h loop ----------
async function runLoopCycle() {
  if (!loop.running) return;
  loop.cycleActive = true;
  loop.nextRunAt = null;
  try {
    await runCycle("loop", () => !loop.running);
  } finally {
    loop.cycleActive = false;
  }
  if (!loop.running) return;
  loop.nextRunAt = Date.now() + LOOP_INTERVAL_MS;
  log(`loop | next run at ${new Date(loop.nextRunAt).toISOString().replace("T", " ").slice(0, 19)} UTC`);
  loop.timer = setTimeout(runLoopCycle, LOOP_INTERVAL_MS);
}

function startLoop() {
  if (loop.running) return { ok: false, error: "Loop is already running." };
  if (manual.name) return { ok: false, error: "Stop the running task first." };
  if (loop.cycleActive) return { ok: false, error: "Loop is still stopping. Wait a moment." };
  loop.running = true;
  log("loop | started");
  runLoopCycle();
  return { ok: true };
}

function stopLoop() {
  if (!loop.running && !loop.cycleActive) return { ok: false, error: "Loop is not running." };
  loop.running = false;
  if (loop.timer) clearTimeout(loop.timer);
  loop.timer = null;
  loop.nextRunAt = null;
  log(loop.cycleActive ? "loop | stop requested (stops after current account)" : "loop | stopped");
  return { ok: true };
}

// ---------- manual single-task run ----------
async function runManualTask(task) {
  manual.name = task;
  manual.stopping = false;
  try {
    await runCycle(task, () => manual.stopping || manual.name !== task);
  } finally {
    log(`task ${task} | stopped`);
    manual.name = null;
    manual.stopping = false;
  }
}

function startManual(task) {
  if (!MANUAL_TASKS[task]) return { ok: false, error: "Unknown task." };
  if (loop.running || loop.cycleActive) return { ok: false, error: "Stop the loop before running a single task." };
  if (manual.name) return { ok: false, error: "Another task is running. Stop it first." };
  log(`task ${task} | started`);
  runManualTask(task);
  return { ok: true };
}

function stopManual() {
  if (!manual.name) return { ok: false, error: "No task is running." };
  manual.stopping = true;
  log(`task ${manual.name} | stop requested (stops after current account)`);
  return { ok: true };
}

// ---------- web server ----------
const app = express();
app.use(express.json());
app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), "public")));

app.get("/api/status", (req, res) => {
  res.json({
    now: Date.now(),
    loop: {
      running: loop.running,
      stopping: loop.cycleActive && !loop.running,
      cycleActive: loop.cycleActive,
      nextRunAt: loop.nextRunAt,
      intervalMs: LOOP_INTERVAL_MS,
    },
    manual: {
      name: manual.name,
      stopping: manual.stopping,
    },
    tasks: MANUAL_TASKS,
    logs: logs.slice(-200),
    sheetConfigured: Boolean(sheetId()),
  });
});

app.post("/api/loop/start", (req, res) => {
  res.json(startLoop());
});
app.post("/api/loop/stop", (req, res) => {
  res.json(stopLoop());
});
app.post("/api/task/start", (req, res) => {
  res.json(startManual(String(req.body?.task ?? "")));
});
app.post("/api/task/stop", (req, res) => {
  res.json(stopManual());
});

app.listen(PORT, () => {
  log(`server up on port ${PORT}`);
  if (!sheetId()) {
    log("GOOGLE_SHEET_URL is not set. Add the Google Sheet link and credentials, then restart.");
  }
  // Auto-start the loop when the server is up.
  startLoop();
});
