// Kin waitlist API helpers (shared by server.mjs).
const API = "https://api.kinidentity.com";
const AUTH_TOKEN_URL = "https://auth.kinidentity.com/oidc/token";
const CLIENT_ID = "8lmeh6aeryzgptogw12e4";
const REFERER = "https://waitlist.kinidentity.com/";

export function parseProxy(value) {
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

export function maskProxy(value) {
  const s = String(value ?? "").trim();
  if (!s) return "direct";
  try {
    const u = new URL(parseProxy(s));
    return `${u.hostname}:${u.port}`;
  } catch {
    return "proxy";
  }
}

export function jwtPayload(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function createKin({ flush = async () => {} } = {}) {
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
    await flush(account); // save right away: the old refresh token may be revoked after use
  }

  async function ensureToken(account, force = false) {
    const p = jwtPayload(account.access_token);
    const expired = !p?.exp || p.exp - Math.floor(Date.now() / 1000) < 60;
    if (force || expired) await refresh(account);
    return account.access_token;
  }

  async function request(method, path, account, body) {
    const res = await fetch(`${API}/api/waitlist/${path}`, {
      method,
      dispatcher: account.agent,
      headers: {
        accept: "*/*",
        "content-type": "application/json",
        authorization: `Bearer ${account.access_token}`,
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
    let res = await request(method, path, account, body);
    if (res.status === 401) {
      await ensureToken(account, true);
      res = await request(method, path, account, body);
    }
    return res;
  }

  async function getMe(account) {
    const r = await apiCall("GET", "me", account);
    if (r.status < 200 || r.status >= 300 || !r.data) {
      throw new Error(`me: HTTP ${r.status} ${String(r.text ?? "").slice(0, 150)}`);
    }
    return r.data;
  }

  // X mission: share on X, X posts (like, repost, comment), follow task.
  async function runX(account, isStopped = () => false) {
    const me = await getMe(account);
    if (!me.member) throw new Error("me: not_member (join the waitlist first)");

    const steps = [];
    if (!me.shared || !(me.sharedOn ?? []).includes("x")) {
      if (isStopped()) return { stopped: true, steps };
      const r = await apiCall("POST", "shared", account, JSON.stringify({ on: "x" }));
      if (r.status < 200 || r.status >= 300) {
        throw new Error(`share: HTTP ${r.status} ${String(r.text ?? "").slice(0, 150)}`);
      }
      steps.push("share");
    }

    for (const post of me.posts ?? []) {
      if (post.platform !== "x" || post.done) continue;
      if (isStopped()) return { stopped: true, steps };
      const r = await apiCall("POST", `posts/${post.id}`, account, "{}");
      if (r.status === 404 && r.data?.error === "task_ended") {
        steps.push(`${post.action}=ended`);
        continue;
      }
      if (r.status < 200 || r.status >= 300) {
        throw new Error(`post ${post.action}: HTTP ${r.status} ${String(r.text ?? "").slice(0, 150)}`);
      }
      steps.push(post.action);
    }

    if (isStopped()) return { stopped: true, steps };
    const taskRes = await apiCall("POST", "tasks/x", account, "{}");
    if (taskRes.status < 200 || taskRes.status >= 300 || !taskRes.data) {
      throw new Error(`task x: HTTP ${taskRes.status} ${String(taskRes.text ?? "").slice(0, 150)}`);
    }
    steps.push("follow");
    const t = (taskRes.data.tasks ?? []).find((x) => x.id === "x");
    return { ...taskRes, done: t?.done, steps };
  }

  async function checkin(account) {
    const res = await apiCall("POST", "checkin", account, "{}");
    if (res.status < 200 || res.status >= 300 || !res.data) {
      throw new Error(`checkin: HTTP ${res.status} ${String(res.text ?? "").slice(0, 150)}`);
    }
    const c = res.data.checkin ?? {};
    return { ...res, checkin: c };
  }

  async function claimTask(account, taskId) {
    const res = await apiCall("POST", `tasks/${taskId}`, account, "{}");
    if (res.status < 200 || res.status >= 300 || !res.data) {
      throw new Error(`task ${taskId}: HTTP ${res.status} ${String(res.text ?? "").slice(0, 150)}`);
    }
    const t = (res.data.tasks ?? []).find((x) => x.id === taskId);
    return { ...res, done: t?.done };
  }

  return { ensureToken, apiCall, getMe, runX, checkin, claimTask };
}
