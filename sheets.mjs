// Google Sheets storage: reads accounts and writes new tokens back.
import { google } from "googleapis";

const SHEET_NAME = () => process.env.GOOGLE_SHEET_NAME || "Sheet1";

// Accept the full sheet link or a plain sheet ID.
export function extractSheetId(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const m = raw.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (m) return m[1];
  return raw;
}

const SHEET_ID = () =>
  extractSheetId(process.env.GOOGLE_SHEET_URL || process.env.GOOGLE_SHEET_ID || "");

function getAuth() {
  const json = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  let creds;
  if (json) {
    creds = JSON.parse(json);
  } else {
    creds = {
      client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      private_key: String(process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n"),
    };
  }
  if (!creds.client_email || !creds.private_key) {
    throw new Error("Google credentials missing. Set GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY, or GOOGLE_SERVICE_ACCOUNT_JSON.");
  }
  return new google.auth.JWT({
    email: creds.client_email,
    key: creds.private_key,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
}

function client() {
  if (!SHEET_ID()) throw new Error("Google Sheet link is missing. Set GOOGLE_SHEET_URL.");
  return google.sheets({ version: "v4", auth: getAuth() });
}

const q = (name) => `'${String(name).replace(/'/g, "''")}'`;
const colLetter = (i) => {
  let s = "";
  let n = i + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

export async function loadAccounts({ onLog } = {}) {
  const sheets = client();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID(),
    range: `${q(SHEET_NAME())}!A:Z`,
  });
  const rows = res.data.values ?? [];
  if (!rows.length) throw new Error("Sheet is empty.");
  const header = rows[0].map((h) => String(h ?? "").trim().toLowerCase());
  const C = {
    profile: header.indexOf("profile"),
    access: header.indexOf("access_token"),
    refresh: header.indexOf("refresh_token"),
    proxy: header.indexOf("proxy"),
  };
  if (C.profile < 0 || C.access < 0 || C.refresh < 0) {
    throw new Error("Sheet header must have columns: profile, access_token, refresh_token, proxy");
  }
  const accounts = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i] ?? [];
    const profile = String(row[C.profile] ?? "").trim();
    const access = String(row[C.access] ?? "").trim();
    const refresh = String(row[C.refresh] ?? "").trim();
    const proxy = String(row[C.proxy] ?? "").trim();
    if (!profile || !access) continue;
    accounts.push({
      rowIndex: i + 1, // 1-based sheet row
      profile,
      access_token: access,
      refresh_token: refresh,
      proxy,
      changed: false,
      cols: { access: C.access, refresh: C.refresh },
    });
  }
  onLog?.(`sheet loaded: ${accounts.length} account(s)`);
  return accounts;
}

export async function saveToken(account) {
  const sheets = client();
  const rangeFor = (c) => `${q(SHEET_NAME())}!${colLetter(c)}${account.rowIndex}`;
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: SHEET_ID(),
    requestBody: {
      valueInputOption: "RAW",
      data: [
        { range: rangeFor(account.cols.access), values: [[account.access_token]] },
        { range: rangeFor(account.cols.refresh), values: [[account.refresh_token]] },
      ],
    },
  });
  account.changed = false;
}
