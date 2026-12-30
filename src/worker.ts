/**
 * Cloudflare Workers entry point for the Xero MCP Server.
 *
 * Serves the full MCP server over the Streamable HTTP transport using the SDK's
 * Web Standard transport (Request/Response), which runs natively on Workers.
 * It reuses the exact same `createMcpServer()` factory as the stdio / Node HTTP
 * entrypoints (see `mcp-server.ts`), so there is no second tool implementation
 * to maintain.
 *
 * Every /mcp request except OPTIONS preflight requires X-Gateway-S2S signed
 * with CONDUIT_S2S_SECRET, regardless of AUTH_MODE. For local development only,
 * MCP_ALLOW_INSECURE_DEV=1 permits an empty secret. Short non-empty secrets and placeholders always fail.
 *
 * Xero credentials are resolved per request and injected through the
 * `credentialStore` AsyncLocalStorage (supported on workerd with
 * `nodejs_compat`), so a fresh server per request can serve concurrent
 * requests with different credentials.
 *
 * 1. Gateway headers (when AUTH_MODE=gateway):
 *    - X-Xero-Access-Token
 *    - X-Xero-Tenant-Id
 * 2. Worker secrets / vars (env mode):
 *    - XERO_ACCESS_TOKEN
 *    - XERO_TENANT_ID
 *
 * In env mode, `tools/list` and `initialize` work without Xero credentials.
 * Gateway mode requires both Xero headers on every MCP request.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  createMcpServer,
  resolveGatewayCredentials,
  credentialStore,
  type XeroCredentials,
} from "./mcp-server.js";
import { KNOWN_PLACEHOLDER_SECRETS, S2S_HEADER, verifyS2sHeader } from "./s2s-verify.js";

export interface Env {
  XERO_ACCESS_TOKEN?: string;
  XERO_TENANT_ID?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
}

const MIN_S2S_SECRET_LENGTH = 32;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-Xero-Access-Token, X-Xero-Tenant-Id",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function withCors(res: Response, request: Request, env: Env): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete("Access-Control-Allow-Origin");
  if (
    env.CORS_ALLOWED_ORIGINS &&
    !headers.get("Vary")?.split(",").some((name) => name.trim().toLowerCase() === "origin")
  ) {
    headers.append("Vary", "Origin");
  }
  const origin = request.headers.get("Origin");
  if (
    origin &&
    origin !== "*" &&
    env.CORS_ALLOWED_ORIGINS?.split(",").some((entry) => entry.trim() === origin)
  ) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  // Keep liveness probes open.
  if (url.pathname === "/health" || url.pathname === "/healthz") {
    return json({ status: "ok" });
  }

  if (url.pathname === "/mcp") {
    const secret = env.CONDUIT_S2S_SECRET?.trim() ?? "";
    if (
      (secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) ||
      KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase()) ||
      (!secret && env.MCP_ALLOW_INSECURE_DEV !== "1")
    ) {
      return json(
        { error: `CONDUIT_S2S_SECRET must be a non-placeholder secret of at least ${MIN_S2S_SECRET_LENGTH} characters.` },
        503,
      );
    }
    if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
      return json(
        {
          error:
            "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
        },
        401,
      );
    }

    const authMode = env.AUTH_MODE || "env";
    if (authMode !== "env" && authMode !== "gateway") {
      return json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, 400);
    }

    let creds: XeroCredentials | undefined;
    if (authMode === "gateway") {
      const { creds: gwCreds, error } = resolveGatewayCredentials(
        (name) => request.headers.get(name) ?? undefined,
      );
      if (error || !gwCreds) {
        return json(
          {
            error: "Missing credentials",
            message: error,
            required: ["X-Xero-Access-Token", "X-Xero-Tenant-Id"],
          },
          401,
        );
      }
      creds = gwCreds;
    } else if (env.XERO_ACCESS_TOKEN && env.XERO_TENANT_ID) {
      // env mode: build credentials from Worker secrets/vars if present.
      // (Absent creds are fine — tools/list still works, tools/call errors.)
      creds = {
        accessToken: env.XERO_ACCESS_TOKEN,
        tenantId: env.XERO_TENANT_ID,
      };
    }

    // Fresh server + transport per request (stateless).
    const server = createMcpServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);

    const run = async (): Promise<Response> => {
      try {
        return await transport.handleRequest(request);
      } finally {
        await transport.close();
        await server.close();
      }
    };

    // Inject per-request credentials via AsyncLocalStorage so getClient()
    // resolves them without mutating any global state.
    if (creds) {
      return credentialStore.run(creds, run);
    }
    return run();
  }

  return json({ error: "Not found", endpoints: ["/mcp", "/health"] }, 404);
}
