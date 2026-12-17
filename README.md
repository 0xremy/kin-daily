# Kin Waitlist Runner (Web UI)

Web server with a 12-hour loop (check-in + X tasks) and 3 single-task buttons.
Accounts come from a Google Sheet. Tokens saved by the runner go back to the sheet.

## 1. Google Sheet setup

1. Put your accounts in a sheet with a header row: `profile`, `access_token`, `refresh_token`, `proxy`.
   Put all 100 accounts in the **first tab** (or set `GOOGLE_SHEET_NAME`).
2. Create a Google Cloud project, enable **Google Sheets API**, create a **Service Account**, and add a **JSON key**.
3. Open the sheet and click **Share**. Add the service account email as **Editor**.
4. Copy the full sheet link from the browser address bar.

## 2. Environment variables (Render)

| Name | Value |
| --- | --- |
| `GOOGLE_SHEET_URL` | The full sheet link. The server extracts the sheet ID. |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | `client_email` from the service account JSON. |
| `GOOGLE_PRIVATE_KEY` | `private_key` from the JSON (keep the `\n` parts, paste it as one value). |
| `GOOGLE_SHEET_NAME` | Optional. Tab name, default `Sheet1`. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Optional. Use the full JSON file text instead of email + key. |
| `LOOP_INTERVAL_MS` | Optional. Default `43200000` (12 hours). |
| `PORT` | Set by Render automatically. |

## 3. Run on Render

- Create a **Web Service** from this repo.
- Build command: `npm install`
- Start command: `npm start`
- Add the environment variables above.
- Open the page after deploy. The loop starts by itself on server start.

Note: on Render's free tier the service sleeps when idle, so the loop will not run on time.
Use an always-on instance, or ping the URL every 5-10 minutes to keep it awake.
For pinging, use the health path: `https://<your-service>.onrender.com/health`. It always returns 200.

## Local run

```bash
npm install
# set the env vars, then:
npm start
```

Open http://localhost:3000

## UI

- **Daily loop**: Start/Stop button. Runs check-in and the X mission (share, like, repost, comment, follow) right away, then every 12 hours. Starts automatically when the server is up.
- **Single tasks**: Follow X, Join Telegram, Subscribe YouTube. Each has Start/Stop. They are enabled only when the loop is off, and only one task can run at a time.
- **Logs**: live log of the last 200 lines.

## CLI (xlsx files, same logic)

`node run.mjs telegram`, `node run.mjs x`, `node run.mjs youtube`, `node run.mjs checkin` still work with `Kin token.xlsx`.
