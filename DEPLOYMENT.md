# Deploying SIROMS to Vercel

SIROMS deploys to Vercel as two parts of one project:

| Part | Source | How Vercel serves it |
|---|---|---|
| Frontend (HTML, CSS, JS) | `frontend/` | Static files from Vercel's CDN (`outputDirectory` in `vercel.json`) |
| API (Express + Mongoose) | `backend/src/app.js` | One serverless function, `api/index.js`, which every `/api/*` request is rewritten to |

The browser calls the API on the same domain (`/api/...`), so no API URL or CORS
setting is needed in production.

## Why the old deployment returned HTTP 500

Vercel auto-detected the project as an **Express** app and picked
`backend/src/app.js` as the function entry point. That file exports
`{ createApp }` (an object holding a factory, so tests can build the app),
not an Express app or server. Vercel requires a function or server, so every
request failed with:

```
Invalid export found in module "/var/task/backend/src/app.js".
The default export must be a function or server.
```

`vercel.json` now turns framework auto-detection off (`"framework": null`).
That way, only `api/index.js` becomes a function, and no file under `backend/src/` is
treated as an entry point. `api/index.js` connects to MongoDB once per cold start,
builds the app with `createApp()`, and exports a `(req, res)` handler.

## Project settings (Vercel dashboard → Project → Settings → Build and Deployment)

| Setting | Value |
|---|---|
| **Root Directory** | *(leave empty — the repository root)*. Not `backend`: the frontend and `api/` live outside it, and Vercel only reads the `vercel.json` in the Root Directory. |
| Framework Preset | Other. `vercel.json` sets `"framework": null`, which overrides the dashboard. |
| Build Command | *(empty)*. Set by `vercel.json`; there is nothing to build. |
| Output Directory | `frontend` (set by `vercel.json`) |
| Install Command | *(default)*. `npm install` at the root runs the `postinstall` script, which runs `npm ci` in `backend/`. |
| Node.js Version | 22.x (from `engines` in the root `package.json`) |

If any of these fields was overridden in the dashboard earlier, switch the override off,
so that `vercel.json` and `package.json` take effect.

## Environment variables (Settings → Environment Variables)

Add these for **Production**, and for Preview if you use preview deployments. Never commit them.

| Variable | Required | Value |
|---|---|---|
| `MONGODB_URI` | yes | Atlas connection string for a user with `readWrite` on the SIROMS database only |
| `MONGODB_DB` | yes | Database name, e.g. `siroms` |
| `SESSION_SECRET` | yes | Random string of 32+ characters: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `NODE_ENV` | yes | `production` (Secure cookies, hides the demo staff list) |
| `SESSION_TTL_HOURS` | no | Default `12` |
| `MONGO_TRANSACTIONS` | no | Default `auto` (Atlas supports transactions) |
| `APP_TIMEZONE` | no | Default `Asia/Manila` |
| `LOGIN_RATE_LIMIT` | no | Default `20` sign-in attempts per IP per 15 minutes |
| `BCRYPT_ROUNDS` | no | Default `12` |

Do **not** set these on Vercel:

- `SEED_PASSWORD`, `ENABLE_DEMO_DIRECTORY`: development only.
- `PORT`: Vercel manages the port.
- `CORS_ORIGINS`: not needed, because the frontend and API share a domain.
- `SESSION_AUTO_REMOVE`: keep the default `native`, which works on Atlas.

`TRUST_PROXY` turns on automatically on Vercel (Vercel sets `VERCEL=1`). Express then
trusts Vercel's HTTPS proxy, so the Secure session cookie is issued and rate
limiting sees the real client IP. Without it, sign-in returns 200 but no cookie is set.

After changing environment variables, **redeploy**. Running deployments do not pick up new values.

## MongoDB Atlas network access

Vercel functions do not have fixed outbound IP addresses on the Hobby and Pro plans. In
Atlas → **Network Access**, add `0.0.0.0/0` (allow from anywhere). Rely on a strong,
unique database password and a database user limited to `readWrite` on the SIROMS
database. If your plan offers Vercel Secure Compute or static IPs, allow-list those
instead.

## If every URL returns 404 NOT_FOUND

The Root Directory is still `backend`. Vercel then ignores the root `vercel.json`, finds no
`api/` folder and no `index.html`, and publishes the files in `backend/` as static files
instead. Confirm by opening `https://<your-project>.vercel.app/API.md`: if it loads, the
Root Directory is wrong.

To stop this from going unnoticed, `backend/vercel.json` makes any build with Root Directory
`backend` fail with a message saying what to change. That file is ignored when the
Root Directory is correct. After fixing the setting, start a new deployment from the
latest commit (Deployments → Redeploy). Redeploying an old deployment reuses its old settings.

## Deploy and check

1. Push to the branch connected to Vercel, or run `vercel --prod` from the repository root.
2. Open `https://<your-project>.vercel.app/api/health`. Expect
   `{"ok":true,"data":{"status":"up","db":"connected"}}`.
   - A JSON error with code `SERVER_START_FAILED` means a variable is missing or wrong,
     or Atlas refused the connection. The function log in Vercel names the exact problem
     (the connection string is redacted).
3. Open `https://<your-project>.vercel.app/` and sign in. Reload the page: you should stay
   signed in.

## Local development is unchanged

```
cd backend
npm install
npm start          # http://localhost:3000, uses backend/.env
```

You can also run `npm start` from the repository root; it runs the backend's start
script. `api/index.js` and `vercel.json` are used only on Vercel.

## Notes and limits

- **Cold starts:** the first request after a period of inactivity connects to Atlas and
  builds indexes, which can take a few seconds. `maxDuration` is 30 s.
- **Rate limiting:** the sign-in limiter keeps its counts in memory, so on Vercel each
  function instance counts separately. It still slows guessing, but it is not a global limit.
- **Sessions:** sessions are stored in MongoDB (`sessions` collection), so they work
  across function instances.
- **Static security headers:** the CDN does not run Express for the frontend, so
  `vercel.json` sends the same security headers (including the Content Security Policy)
  that helmet sends when Express serves the frontend locally.
