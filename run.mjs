// Kin waitlist task runner.
// Usage:
//   node run.mjs telegram
//   node run.mjs x
//   node run.mjs telegram x youtube
//   node run.mjs x --profile=ADS-004
//   node run.mjs x --only=ADS-004,ADS-007
//   node run.mjs checkin
//   node run.mjs checkin x youtube telegram
// The `x` mission does: share on X, X posts (like, repost, comment), follow task.
// `checkin` does the daily check-in (+0.2 kin per streak day).
import XLSX from "xlsx";
import { ProxyAgent } from "undici";

const FILE = "Kin token.xlsx";
const API = "https://api.kinidentity.com";
const AUTH_TOKEN_URL = "https://auth.kinidentity.com/oidc/token";
const CLIENT_ID = "8lmeh6aeryzgptogw12e4";
const REFERER = "https://waitlist.kinidentity.com/";

const args = process.argv.slice(2);
const profileFilter = args.find((a) => a.startsWith("--profile="))?.slice("--profile=".length);
const onlyArg = args.find((a) => a.startsWith("--only="))?.slice("--only=".length);
const onlySet = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;
const tasks = args.filter((a) => !a.startsWith("--"));
if (tasks.length === 0) tasks.push("telegram");

function parseProxy(value) {
  const s = String(value ?? "").trim();
  if (!s) return null;
  if (s.includes("://")) return s;
  const p = s.split(":");
  if (p.length === 4) {
    // host:port:user:pass
    const [host, port, user, pass] = p;
    return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  if (p.length === 2) return `http://${p[0]}:${p[1]}`;
  return `http://${s}`;
}

function maskProxy(value) {
  const s = String(value ?? "").trim();
  if (!s) return "direct";
  const url = parseProxy(s);
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port}`;
  } catch {
    return "proxy";
  }
}

function jwtPayload(token) {
  try {
    const part = token.split(".")[1];
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

async function refresh(account) {
  if (!account.refresh_token) throw new Error("no refresh token");
  const res = await fetch(AUTH_TOKEN_URL, {
    method: "POST",
    dispatcher: account.agent,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: account.refresh_token,
      client_id: CLIENT_ID,
      resource: API,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`refresh ${res.status}: ${data.error ?? ""} ${data.error_description ?? ""}`.trim());
  }
  account.access_token = data.access_token;
  if (data.refresh_token) account.refresh_token = data.refresh_token;
  account.changed = true;
  saveChanged(); // save right away: the old refresh token may be revoked after use
}

async function ensureToken(account, force = false) {
  const p = jwtPayload(account.access_token);
  const expired = !p?.exp || p.exp - Math.floor(Date.now() / 1000) < 60;
  if (force || expired) await refresh(account);
  return account.access_token;
}

async function request(method, path, token, account, body) {
  const res = await fetch(`${API}/api/waitlist/${path}`, {
    method,
    dispatcher: account.agent,
    headers: {
      accept: "*/*",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      Referer: REFERER,
    },
    body,
  });
  const text = await res.text().catch(() => "");
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, data, text };
}

// API call with one token refresh on 401.
async function apiCall(method, path, account, body) {
  let res = await request(method, path, account.access_token, account, body);
  if (res.status === 401) {
    await ensureToken(account, true);
    res = await request(method, path, account.access_token, account, body);
  }
  return res;
}

// Full X mission: share on X, follow task, and all X posts (like, repost, comment).
async function runX(account) {
  const meRes = await apiCall("GET", "me", account);
  if (meRes.status < 200 || meRes.status >= 300 || !meRes.data) {
    throw new Error(`me: HTTP ${meRes.status} ${String(meRes.text ?? "").slice(0, 200)}`);
  }
  const me = meRes.data;
  if (!me.member) throw new Error("me: not_member (join the waitlist first)");

  const steps = [];
  if (!me.shared || !(me.sharedOn ?? []).includes("x")) {
    const r = await apiCall("POST", "shared", account, JSON.stringify({ on: "x" }));
    if (r.status < 200 || r.status >= 300) {
      throw new Error(`share: HTTP ${r.status} ${String(r.text ?? "").slice(0, 200)}`);
    }
    steps.push("share");
  }

  for (const post of me.posts ?? []) {
    if (post.platform !== "x" || post.done) continue;
    const r = await apiCall("POST", `posts/${post.id}`, account, "{}");
    if (r.status === 404 && r.data?.error === "task_ended") {
      steps.push(`${post.action}=ended`);
      continue;
    }
    if (r.status < 200 || r.status >= 300) {
      throw new Error(`post ${post.action}: HTTP ${r.status} ${String(r.text ?? "").slice(0, 200)}`);
    }
    steps.push(post.action);
  }

  const taskRes = await apiCall("POST", "tasks/x", account, "{}");
  if (taskRes.status < 200 || taskRes.status >= 300 || !taskRes.data) {
    throw new Error(`task x: HTTP ${taskRes.status} ${String(taskRes.text ?? "").slice(0, 200)}`);
  }
  steps.push("follow");

  const t = (taskRes.data.tasks ?? []).find((x) => x.id === "x");
  return { ...taskRes, done: t?.done, steps };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const wb = XLSX.readFile(FILE);
const ws = wb.Sheets[wb.SheetNames[0]];
const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" });
const header = rows[0].map((h) => String(h).trim().toLowerCase());
const col = (name) => header.indexOf(name);
const C = {
  profile: col("profile"),
  access: col("access_token"),
  refresh: col("refresh_token"),
  proxy: col("proxy"),
};

const accounts = [];
for (let r = 1; r < rows.length; r++) {
  const row = rows[r];
  const profile = String(row[C.profile] ?? "").trim();
  const access = String(row[C.access] ?? "").trim();
  const ref = String(row[C.refresh] ?? "").trim();
  const proxy = String(row[C.proxy] ?? "").trim();
  if (!profile || !access) continue;
  if (profileFilter && profile !== profileFilter) continue;
  if (onlySet && !onlySet.has(profile)) continue;
  accounts.push({ row: r, profile, access_token: access, refresh_token: ref, proxy, changed: false });
}

function saveChanged() {
  const changed = accounts.filter((a) => a.changed);
  if (!changed.length) return;
  for (const a of changed) {
    ws[XLSX.utils.encode_cell({ r: a.row, c: C.access })].v = a.access_token;
    ws[XLSX.utils.encode_cell({ r: a.row, c: C.refresh })].v = a.refresh_token;
  }
  XLSX.writeFile(wb, FILE);
  console.log(`saved ${changed.length} new token(s) to ${FILE}`);
}

console.log(`tasks: ${tasks.join(", ")} | accounts: ${accounts.length}`);

let okCount = 0;
let failCount = 0;

for (const acc of accounts) {
  const proxyUrl = parseProxy(acc.proxy);
  acc.agent = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
  const via = maskProxy(acc.proxy);
  try {
    await ensureToken(acc);
    for (const taskId of tasks) {
      if (taskId === "x") {
        const res = await runX(acc);
        console.log(
          `${acc.profile} | x | proxy=${via} | http=${res.status} | done=${res.done ?? "?"} | kin=${res.data.kin ?? "?"} | pos=${res.data.position ?? "?"} | steps=${res.steps?.join(",") ?? "-"}`
        );
        continue;
      }
      if (taskId === "checkin") {
        const res = await apiCall("POST", "checkin", acc, "{}");
        if (res.status < 200 || res.status >= 300 || !res.data) {
          throw new Error(`checkin: HTTP ${res.status} ${String(res.text ?? "").slice(0, 200)}`);
        }
        const c = res.data.checkin ?? {};
        console.log(
          `${acc.profile} | checkin | proxy=${via} | http=${res.status} | done=${c.done ?? "?"} | streak=${c.streak ?? "?"} | next=${c.next ?? "?"} | kin=${res.data.kin ?? "?"} | pos=${res.data.position ?? "?"}`
        );
        continue;
      }
      const res = await apiCall("POST", `tasks/${taskId}`, acc, "{}");
      if (res.status < 200 || res.status >= 300 || !res.data) {
        throw new Error(`task ${taskId}: HTTP ${res.status} ${String(res.text ?? "").slice(0, 200)}`);
      }
      const t = (res.data.tasks ?? []).find((x) => x.id === taskId);
      console.log(
        `${acc.profile} | ${taskId} | proxy=${via} | http=${res.status} | done=${t?.done ?? "?"} | kin=${res.data.kin ?? "?"} | pos=${res.data.position ?? "?"}`
      );
    }
    okCount++;
  } catch (e) {
    failCount++;
    console.log(`${acc.profile} | FAIL | proxy=${via} | ${e.message}`);
  } finally {
    await acc.agent?.close().catch(() => {});
  }
  await sleep(250);
}

console.log(`done: ok=${okCount} fail=${failCount}`);
