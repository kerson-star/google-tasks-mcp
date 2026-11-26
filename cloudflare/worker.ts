// Cloudflare Workers entry point (see DEPLOY.cloudflare.md). Wrangler bundles
// this file with esbuild; it is not part of the tsc build of src/.
//
// Storage is D1 (binding DB). Token encryption is the static AES-256-GCM
// cipher; its PBKDF2 key derivation (100k rounds) runs once per isolate at
// startup, where Workers allow far more CPU than the free plan's ~10 ms per
// request.
import { env as startupEnv } from "cloudflare:workers";
import { ConfigError, loadConfig } from "../src/config.ts";
import { StaticCipher } from "../src/crypto/static.ts";
import type { AppDeps } from "../src/deps.ts";
import { createApp } from "../src/server/app.ts";
import { createLogger } from "../src/utils/logger.ts";
import { type D1DatabaseLike, D1Store } from "./d1-store.ts";

interface Env {
  DB: D1DatabaseLike;
  [name: string]: unknown;
}
interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

const logger = createLogger({ component: "worker" });

/** Only the string-valued entries (vars and secrets); bindings are objects. */
function stringVars(env: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string") out[name] = value;
  }
  return out;
}

// Derive the token key at startup when the secret is already set. If it is
// not (first deploy, before secrets exist), the first request derives it.
let cipher: { secret: string; cipher: StaticCipher } | undefined;
try {
  const secret = stringVars((startupEnv ?? {}) as Record<string, unknown>).ENCRYPTION_SECRET;
  if (secret && secret.length >= 32) cipher = { secret, cipher: new StaticCipher(secret) };
} catch {
  // Left for the first request, which reports the problem.
}

let cached: { fingerprint: string; app: ReturnType<typeof createApp> } | undefined;

function appFor(env: Env, origin: string): ReturnType<typeof createApp> {
  const vars = stringVars(env);
  // Rebuild when any variable or secret changes (Workers can swap env
  // without reloading the code).
  const fingerprint = JSON.stringify(Object.entries(vars).sort());
  if (cached?.fingerprint === fingerprint) return cached.app;

  // Defaults for this platform; each can be overridden in the dashboard.
  vars.ISSUER_URL ??= origin;
  vars.GOOGLE_REDIRECT_URI ??= vars.ISSUER_URL.replace(/\/+$/, "") + "/callback";
  vars.TRUST_PROXY_HOPS ??= "1"; // the fetch handler puts CF-Connecting-IP in X-Forwarded-For

  const config = loadConfig(vars);
  if (config.cipher !== "static") throw new ConfigError("CIPHER must be static on Cloudflare Workers");
  if (!config.google.clientId) throw new ConfigError("GOOGLE_CLIENT_ID is not set");
  if (!config.google.clientSecret) throw new ConfigError("GOOGLE_CLIENT_SECRET is not set");
  if (!env.DB) throw new ConfigError("The D1 binding DB is missing");

  const secret = config.encryptionSecret!;
  if (cipher?.secret !== secret) cipher = { secret, cipher: new StaticCipher(secret) };

  const clock = Date.now;
  const deps: AppDeps = {
    store: new D1Store(env.DB, clock),
    clock,
    config,
    cipher: cipher.cipher,
    fetch: (input, init) => fetch(input, init),
  };
  cached = { fingerprint, app: createApp(deps) };
  logger.info("App configured", { issuer: config.issuerUrl });
  return cached.app;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    // Cloudflare sets CF-Connecting-IP to the real client address. Make it the
    // only X-Forwarded-For entry so rate limits key on it and cannot be spoofed.
    const ip = request.headers.get("cf-connecting-ip");
    if (ip) {
      const headers = new Headers(request.headers);
      headers.set("x-forwarded-for", ip);
      request = new Request(request, { headers });
    }

    let app: ReturnType<typeof createApp>;
    try {
      app = appFor(env, new URL(request.url).origin);
    } catch (error) {
      // ConfigError messages name the missing setting, never a secret value.
      const description = error instanceof ConfigError ? error.message : "Server configuration failed";
      logger.error("Configuration error", { error: String(error) });
      return Response.json({ error: "server_not_configured", error_description: description }, { status: 503 });
    }
    return app.fetch(request, env, ctx as never);
  },

  /** Daily cron (wrangler.jsonc): delete expired rows. Expiry is enforced on read regardless. */
  async scheduled(_event: unknown, env: Env, ctx: ExecutionContextLike): Promise<void> {
    ctx.waitUntil(new D1Store(env.DB, Date.now).sweep());
  },
};
