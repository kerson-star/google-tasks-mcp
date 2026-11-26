# Deploying to Cloudflare Workers (free plan)

A personal or small-team server on Cloudflare's free Workers plan: no credit
card, no expiry date. State lives in a D1 database (SQLite), Google tokens are
encrypted with `ENCRYPTION_SECRET`, and the Worker answers at
`https://google-tasks-mcp.<your-subdomain>.workers.dev`.

Code: `cloudflare/worker.ts` (entry point) and `cloudflare/d1-store.ts` (the
`Store` backend). Configuration: `wrangler.jsonc`.

## Free plan limits that matter

- 100,000 requests a day, D1 5 million rows read and 100,000 written a day.
  Past a limit, requests fail until midnight UTC; nothing is billed.
- About 10 ms of CPU per request. The 100k-round PBKDF2 key derivation is
  therefore done once per isolate at startup, not per request.

## 1. Google OAuth client (Google Cloud console, no billing needed)

1. Create a project and enable the **Google Tasks API**.
2. **Google Auth Platform**: consent screen **Internal** for a Workspace-only
   server (no verification, no 7-day token expiry), or **External** with
   yourself as a test user. Scopes: `openid`, `email`,
   `https://www.googleapis.com/auth/tasks`.
3. **Clients → Create client → Web application**. Authorized redirect URI:
   `https://google-tasks-mcp.<your-subdomain>.workers.dev/callback`.

## 2. Worker

1. Cloudflare dashboard → **Workers & Pages → Create → Import a repository**,
   pick your fork. Leave the build command empty; deploy command
   `npx wrangler deploy`. The first deploy creates the D1 database
   (`google-tasks-mcp`) and binds it as `DB`.
2. **Settings → Variables and Secrets**:
   - Variable `GOOGLE_CLIENT_ID`
   - Secret `GOOGLE_CLIENT_SECRET`
   - Secret `ENCRYPTION_SECRET`: 32+ random characters
     (`openssl rand -hex 32`). Keep it: changing it logs everyone out.
3. Optional variables: `ISSUER_URL` and `GOOGLE_REDIRECT_URI` (default: the
   Worker's own URL and URL + `/callback`; set both if you add a custom
   domain), `ALLOWED_DOMAIN`, `LOG_LEVEL`.

`wrangler.jsonc` already sets `ALLOWED_REDIRECT_URIS` to Claude's callbacks,
`ALLOWED_ORIGINS=https://claude.ai`, `PUBLIC_PAGES=false` and
`ANALYTICS=false`, and keeps dashboard variables across deploys
(`keep_vars`).

## 3. Check

```bash
BASE=https://google-tasks-mcp.<your-subdomain>.workers.dev
curl -s $BASE/health                                   # {"status":"ok"}
curl -s $BASE/.well-known/oauth-authorization-server   # issuer = $BASE
curl -si -X POST $BASE/mcp | grep -i www-authenticate  # 401 + resource_metadata
```

A `503 server_not_configured` names the missing setting.

## 4. Connect

Claude: Settings → Connectors → Add custom connector →
`https://google-tasks-mcp.<your-subdomain>.workers.dev/mcp`, then Connect.

To accept other MCP clients, add their redirect URIs (or `loopback`) to
`ALLOWED_REDIRECT_URIS`.
