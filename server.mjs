// Kin waitlist web server: daily loop + manual tasks, accounts from Google Sheets.
import { fileURLToPath } from "node:url";
import path from "node:path";
import express from "express";
import { ProxyAgent } from "undici";
import { createKin, parseProxy, maskProxy } from "./kin.mjs";
import { loadAccounts, saveToken, extractSheetId } from "./sheets.mjs";

const PORT = Number(process.env.PORT) || 3000;
const DEFAULT_INTERVAL_MS = Number(process.env.LOOP_INTERVAL_MS) || 12 * 60 * 60 * 1000;
const MIN_INTERVAL_MS = 60 * 1000; // 1 minute
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sheetId = () => extractSheetId(process.env.GOOGLE_SHEET_URL || process.env.GOOGLE_SHEET_ID || "");

// ---------- logs ----------
const logs = [];
function log(text) {
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 19);
  const line = `[${stamp}] ${text}`;
  logs.push(line);
  if (logs.length > 300) logs.splice(0, logs.length - 300);
  console.log(line);
}

function fmtInterval(ms) {
  const totalMin = Math.max(1, Math.round(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

// ---------- state ----------
const loop = {
  running: false, // loop is active (waiting or running a cycle)
  cycleActive: false, // a cycle is running right now
  timer: null,
  nextRunAt: null,
  intervalMs: DEFAULT_INTERVAL_MS,
};
const manual = { name: null, stopping: false };

// Current session: its own logs and its own wallet table. Reset on each new run.
const session = {
  id: 0,
  type: null,
  startedAt: null,
  wallets: new Map(), // profile -> wallet record (insertion order = sheet order)
};

const MANUAL_TASKS = {
  x: { label: "Follow X", full: "X mission (share, like, repost, comment, follow)" },
  telegram: { label: "Join Telegram" },
  youtube: { label: "Subscribe YouTube" },
};

function resetSession(type) {
  session.id++;
  session.type = type;
  session.startedAt = Date.now();
  session.wallets.clear();
  logs.length = 0;
  return session.id;
}

function setWallet(sid, profile, patch) {
  if (sid !== session.id) return;
  const prev = session.wallets.get(profile) ?? { profile };
  session.wallets.set(profile, { ...prev, ...patch });
}

function walletPatch(acc, data, status, error = "") {
  const d = data ?? {};
  const tasks = Array.isArray(d.tasks) ? d.tasks : [];
  const done = (id) => {
    const t = tasks.find((x) => x.id === id);
    return t ? Boolean(t.done) : null;
  };
  const ci = d.checkin ?? {};
  return {
    proxy: maskProxy(acc.proxy),
    status,
    error,
    kin: typeof d.kin === "number" ? d.kin : null,
    position: typeof d.position === "number" ? d.position : null,
    telegram: done("telegram"),
    x: done("x"),
    youtube: done("youtube"),
    checkinDone: ci.done ?? null,
    streak: ci.streak ?? null,
    updatedAt: Date.now(),
  };
}

// ---------- one pass over all accounts ----------
async function runCycle(mode, isStopped, sid) {
  const l = (text) => {
    if (sid === session.id) log(text);
  };
  const kin = createKin({
    flush: async (acc) => {
      // Save right away with retries: the old refresh token dies after use.
      let lastErr;
      for (let i = 0; i < 3; i++) {
        try {
          await saveToken(acc);
          l(`${acc.profile} | saved new token to sheet`);
          return;
        } catch (e) {
          lastErr = e;
          await sleep(500);
        }
      }
      l(`${acc.profile} | SAVE TOKEN FAILED | ${lastErr?.message}`);
    },
  });

  let accounts;
  try {
    accounts = await loadAccounts({ onLog: l });
  } catch (e) {
    l(`cycle ${mode} | cannot load sheet: ${e.message}`);
    return { ok: 0, fail: 0, error: e.message };
  }
  if (!accounts.length) {
    l(`cycle ${mode} | no accounts with tokens`);
    return { ok: 0, fail: 0 };
  }

  // Prefill the session table with pending rows, in sheet order.
  if (sid === session.id) {
    for (const acc of accounts) {
      if (!session.wallets.has(acc.profile)) {
        setWallet(sid, acc.profile, {
          proxy: maskProxy(acc.proxy),
          status: "pending",
          error: "",
          kin: null,
          position: null,
          telegram: null,
          x: null,
          youtube: null,
          checkinDone: null,
          streak: null,
          updatedAt: null,
        });
      }
    }
  }

  l(`cycle ${mode} | start | accounts: ${accounts.length}`);
  let okCount = 0;
  let failCount = 0;
  let stopped = false;

  for (const acc of accounts) {
    if (isStopped()) {
      stopped = true;
      break;
    }
    setWallet(sid, acc.profile, { status: "running", error: "", updatedAt: Date.now() });
    const proxyUrl = parseProxy(acc.proxy);
    acc.agent = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
    const via = maskProxy(acc.proxy);
    try {
      // Always check the token first; refresh it automatically if expired.
      await kin.ensureToken(acc);
      let lastData = null;
      if (mode === "loop" || mode === "x") {
        if (mode === "loop") {
          if (isStopped()) {
            stopped = true;
            break;
          }
          const ci = await kin.checkin(acc);
          lastData = ci.data;
          const c = ci.checkin ?? {};
          l(
            `${acc.profile} | checkin | proxy=${via} | http=${ci.status} | done=${c.done ?? "?"} | streak=${c.streak ?? "?"} | kin=${ci.data?.kin ?? "?"}`
          );
          if (isStopped()) {
            stopped = true;
            break;
          }
        }
        const res = await kin.runX(acc, isStopped);
        lastData = res.data ?? lastData;
        if (res.stopped) {
          l(`${acc.profile} | x | stopped mid-way | steps=${res.steps?.join(",") || "-"}`);
          stopped = true;
          break;
        }
        l(
          `${acc.profile} | x | proxy=${via} | http=${res.status} | done=${res.done ?? "?"} | kin=${res.data?.kin ?? "?"} | steps=${res.steps?.join(",") || "-"}`
        );
      } else {
        const res = await kin.claimTask(acc, mode);
        lastData = res.data;
        l(
          `${acc.profile} | ${mode} | proxy=${via} | http=${res.status} | done=${res.done ?? "?"} | kin=${res.data?.kin ?? "?"}`
        );
      }
      okCount++;
      // Final wallet state for the table.
      let me = null;
      try {
        me = await kin.getMe(acc);
      } catch {}
      setWallet(sid, acc.profile, walletPatch(acc, me ?? lastData, "ok"));
    } catch (e) {
      failCount++;
      l(`${acc.profile} | ${mode} | FAIL | proxy=${via} | ${e.message}`);
      setWallet(sid, acc.profile, walletPatch(acc, null, "fail", e.message));
    } finally {
      await acc.agent?.close().catch(() => {});
    }
    await sleep(250);
  }

  l(`cycle ${mode} | done | ok=${okCount} fail=${failCount}${stopped ? " | stopped early" : ""}`);
  return { ok: okCount, fail: failCount, stopped };
}

// ---------- loop ----------
async function runLoopCycle(sid) {
  if (!loop.running || sid !== session.id) return;
  loop.cycleActive = true;
  loop.nextRunAt = null;
  try {
    await runCycle("loop", () => !loop.running || sid !== session.id, sid);
  } finally {
    loop.cycleActive = false;
  }
  if (!loop.running || sid !== session.id) return;
  loop.nextRunAt = Date.now() + loop.intervalMs;
  log(`loop | next run at ${new Date(loop.nextRunAt).toISOString().replace("T", " ").slice(0, 19)} UTC`);
  loop.timer = setTimeout(() => runLoopCycle(sid), loop.intervalMs);
}

function startLoop() {
  if (loop.running) return { ok: false, error: "Loop is already running." };
  if (manual.name) return { ok: false, error: "Stop the running task first." };
  if (loop.cycleActive) return { ok: false, error: "Loop is still stopping. Wait a moment." };
  const sid = resetSession("loop");
  loop.running = true;
  log("loop | started");
  runLoopCycle(sid);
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

function setLoopInterval(minutes) {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) {
    return { ok: false, error: "Enter a number of minutes greater than 0." };
  }
  const ms = Math.max(MIN_INTERVAL_MS, Math.round(m * 60_000));
  loop.intervalMs = ms;
  if (loop.running && !loop.cycleActive) {
    if (loop.timer) clearTimeout(loop.timer);
    loop.nextRunAt = Date.now() + ms;
    loop.timer = setTimeout(() => runLoopCycle(session.id), ms);
    log(`loop | interval set to ${fmtInterval(ms)} | next run at ${new Date(loop.nextRunAt).toISOString().replace("T", " ").slice(0, 19)} UTC`);
  } else {
    log(`loop | interval set to ${fmtInterval(ms)}`);
  }
  return { ok: true, intervalMs: ms };
}

// ---------- manual single-task run ----------
async function runManualTask(task, sid) {
  const l = (text) => {
    if (sid === session.id) log(text);
  };
  manual.name = task;
  manual.stopping = false;
  try {
    await runCycle(task, () => manual.stopping || manual.name !== task || sid !== session.id, sid);
  } finally {
    l(`task ${task} | stopped`);
    if (manual.name === task) {
      manual.name = null;
      manual.stopping = false;
    }
  }
}

function startManual(task) {
  if (!MANUAL_TASKS[task]) return { ok: false, error: "Unknown task." };
  if (loop.running || loop.cycleActive) return { ok: false, error: "Stop the loop before running a single task." };
  if (manual.name) return { ok: false, error: "Another task is running. Stop it first." };
  const sid = resetSession(task);
  log(`task ${task} | started`);
  runManualTask(task, sid);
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

// Health check for uptime pings (UptimeRobot etc). Always returns 200.
app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, time: Date.now(), loop: loop.running });
});

app.get("/api/status", (req, res) => {
  res.json({
    now: Date.now(),
    loop: {
      running: loop.running,
      stopping: loop.cycleActive && !loop.running,
      cycleActive: loop.cycleActive,
      nextRunAt: loop.nextRunAt,
      intervalMs: loop.intervalMs,
    },
    manual: {
      name: manual.name,
      stopping: manual.stopping,
    },
    session: {
      type: session.type,
      startedAt: session.startedAt,
      active: Boolean(loop.running || loop.cycleActive || manual.name),
    },
    wallets: Array.from(session.wallets.values()),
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
app.post("/api/loop/interval", (req, res) => {
  res.json(setLoopInterval(req.body?.minutes));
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
