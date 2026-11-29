// Read-only Paystack MCP server.
//
// Unlike Paystack's official server, this one accepts live keys. To make
// that safe it can only call the fixed list of endpoints in OPERATIONS
// below, all of them reads. It cannot charge, refund, transfer, or change a
// subscription, and "GET" alone is not trusted: some Paystack GETs change
// state (e.g. /bulkcharge/pause/{code}), so nothing outside the list is
// reachable, whatever arguments a caller sends.
//
// Key: PAYSTACK_SECRET_KEY, or PAYSTACK_KEY_FILE (a file holding just the
// key). Endpoints and parameters come from Paystack's OpenAPI spec
// (PaystackOSS/paystack-mcp-server, src/data/paystack.openapi.yaml).

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const PAYSTACK_API = "https://api.paystack.co";
const MAX_OUTPUT_CHARS = 60_000;
const TIMEOUT_MS = 20_000;

// Fields masked in every response. An authorization code plus the secret
// key is enough to charge a saved card, so it should never reach a chat log.
const REDACT_KEYS = new Set(["authorization_code", "signature"]);

export function loadKey(env = process.env) {
  let key = env.PAYSTACK_SECRET_KEY?.trim();
  if (!key && env.PAYSTACK_KEY_FILE) {
    key = readFileSync(env.PAYSTACK_KEY_FILE, "utf8").trim();
  }
  if (!key) {
    throw new Error("Set PAYSTACK_SECRET_KEY or PAYSTACK_KEY_FILE.");
  }
  if (!/^sk_(live|test)_[A-Za-z0-9]+$/.test(key)) {
    throw new Error("The Paystack key must be a secret key (sk_live_… or sk_test_…).");
  }
  return key;
}

// Only Paystack itself, or a stand-in on this machine for tests: the key is
// sent with every request, so it must never go to any other host.
export function resolveBaseUrl(env = process.env) {
  const override = env.PAYSTACK_BASE_URL?.trim();
  if (!override) return PAYSTACK_API;
  const url = new URL(override);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!local) {
    throw new Error("PAYSTACK_BASE_URL may only point at localhost (for tests).");
  }
  return url.origin;
}

export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = REDACT_KEYS.has(k) && v ? "[redacted]" : redact(v);
    }
    return out;
  }
  return value;
}

// Path segments: ids, codes (PLN_x, SUB_x, CUS_x), references and emails.
const SEGMENT = /^[A-Za-z0-9_@+\-.]{1,200}$/;

export function buildPath(template, params) {
  return template.replace(/\{(\w+)\}/g, (_, name) => {
    const raw = String(params[name] ?? "");
    if (!SEGMENT.test(raw) || raw === "." || raw === "..") {
      throw new Error(`Invalid ${name}: ${JSON.stringify(raw)}`);
    }
    return encodeURIComponent(raw);
  });
}

// ---- schema pieces -------------------------------------------------------

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$/, "Use YYYY-MM-DD or an ISO timestamp")
  .describe("Date, e.g. 2026-11-01");
const page = z.number().int().min(1).max(10_000).optional().describe("Page number, from 1");
const perPage = z.number().int().min(1).max(100).optional().describe("Results per page (default 20, max 100)");
const kobo = z.number().int().min(0).optional().describe("Amount in the smallest unit (kobo for NGN: ₦100 = 10000)");
const ident = (what) => z.string().min(1).max(200).describe(what);

// Every endpoint this server can reach. Nothing else is callable.
const OPERATIONS = [
  {
    name: "list_transactions",
    path: "/transaction",
    description: "List transactions, newest first. Amounts are in kobo.",
    query: {
      status: z.enum(["success", "failed", "abandoned", "reversed"]).optional(),
      from: date.optional(),
      to: date.optional(),
      customer_code: z.string().max(100).optional().describe("Only this customer (CUS_…)"),
      amount: kobo,
      channel: z.enum(["card", "pos", "bank", "dedicated_nuban", "ussd", "bank_transfer"]).optional(),
      per_page: perPage,
      page,
    },
  },
  {
    name: "get_transaction",
    path: "/transaction/{id}",
    description: "One transaction by its numeric id.",
    pathParams: { id: ident("Transaction id (numeric)") },
  },
  {
    name: "verify_transaction",
    path: "/transaction/verify/{reference}",
    description: "Look up a transaction by its reference and see whether it succeeded. Read-only.",
    pathParams: { reference: ident("Transaction reference") },
  },
  {
    name: "transaction_timeline",
    path: "/transaction/timeline/{id}",
    description: "Step-by-step log of what the customer did at checkout (useful for failed or abandoned payments).",
    pathParams: { id: ident("Transaction id or reference") },
  },
  {
    name: "transaction_totals",
    path: "/transaction/totals",
    description: "Total volume and count of transactions in a date range.",
    query: { from: date.optional(), to: date.optional() },
  },
  {
    name: "list_customers",
    path: "/customer",
    description: "List customers.",
    query: { from: date.optional(), to: date.optional(), perPage, page },
  },
  {
    name: "get_customer",
    path: "/customer/{code}",
    description: "One customer by email or customer code, including their subscriptions and saved cards (codes masked).",
    pathParams: { code: ident("Customer email or code (CUS_…)") },
  },
  {
    name: "list_plans",
    path: "/plan",
    description: "List subscription plans.",
    query: {
      interval: z.enum(["daily", "weekly", "monthly", "biannually", "annually"]).optional(),
      amount: kobo,
      perPage,
      page,
    },
  },
  {
    name: "get_plan",
    path: "/plan/{code}",
    description: "One plan by id or code (PLN_…), with its subscriptions.",
    pathParams: { code: ident("Plan id or code (PLN_…)") },
  },
  {
    name: "list_subscriptions",
    path: "/subscription",
    description: "List subscriptions, optionally for one plan or customer.",
    query: {
      plan: z.number().int().optional().describe("Numeric plan id"),
      customer: z.string().max(100).optional().describe("Numeric customer id"),
      from: date.optional(),
      to: date.optional(),
      perPage,
      page,
    },
  },
  {
    name: "get_subscription",
    path: "/subscription/{code}",
    description: "One subscription by id or code (SUB_…): status, next payment date, invoices.",
    pathParams: { code: ident("Subscription id or code (SUB_…)") },
  },
  {
    name: "get_balance",
    path: "/balance",
    description: "Current balance per currency, in kobo.",
  },
  {
    name: "balance_ledger",
    path: "/balance/ledger",
    description: "History of balance changes.",
    query: { from: date.optional(), to: date.optional(), perPage, page },
  },
  {
    name: "list_settlements",
    path: "/settlement",
    description: "Payouts from Paystack to the bank account.",
    query: { perPage, page },
  },
  {
    name: "settlement_transactions",
    path: "/settlement/{id}/transactions",
    description: "Transactions included in one settlement.",
    pathParams: { id: ident("Settlement id (numeric)") },
  },
  {
    name: "list_refunds",
    path: "/refund",
    description: "List refunds (read-only: this server cannot create one).",
    query: { from: date.optional(), to: date.optional(), perPage, page },
  },
  {
    name: "get_refund",
    path: "/refund/{id}",
    description: "One refund by id.",
    pathParams: { id: ident("Refund id (numeric)") },
  },
  {
    name: "list_disputes",
    path: "/dispute",
    description: "List chargebacks/disputes.",
    query: {
      status: z.enum(["awaiting-merchant-feedback", "awaiting-bank-feedback", "pending", "resolved"]).optional(),
      transaction: z.string().max(100).optional().describe("Transaction id"),
      from: date.optional(),
      to: date.optional(),
      perPage,
      page,
    },
  },
  {
    name: "get_dispute",
    path: "/dispute/{id}",
    description: "One dispute by id.",
    pathParams: { id: ident("Dispute id (numeric)") },
  },
];

export { OPERATIONS };

export async function paystackGet({ baseUrl, key, op, args, fetchImpl = fetch }) {
  const path = buildPath(op.path, args);
  const url = new URL(baseUrl + path);
  for (const name of Object.keys(op.query ?? {})) {
    const v = args[name];
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(name, String(v));
  }
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`Paystack returned HTTP ${res.status} with a non-JSON body.`);
  }
  if (!res.ok || body.status === false) {
    throw new Error(`Paystack HTTP ${res.status}: ${body.message ?? "request failed"}`);
  }
  return redact({ message: body.message, data: body.data, meta: body.meta });
}

export function createServer({ key, baseUrl, fetchImpl }) {
  const mode = key.startsWith("sk_live_") ? "live" : "test";
  const server = new McpServer({ name: "paystack-readonly-mcp", version: "1.0.0" });

  for (const op of OPERATIONS) {
    const shape = { ...(op.pathParams ?? {}), ...(op.query ?? {}) };
    server.registerTool(
      op.name,
      {
        description: `[Paystack ${mode}, read-only] ${op.description}`,
        inputSchema: shape,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      },
      async (args) => {
        try {
          const result = await paystackGet({ baseUrl, key, op, args: args ?? {}, fetchImpl });
          let text = JSON.stringify({ mode, ...result }, null, 1);
          if (text.length > MAX_OUTPUT_CHARS) {
            text = text.slice(0, MAX_OUTPUT_CHARS) + "\n…[truncated: use a smaller perPage or a date range]";
          }
          return { content: [{ type: "text", text }] };
        } catch (err) {
          // Never echo the key, even if an error message somehow contains it.
          const msg = String(err?.message ?? err).split(key).join("[key]");
          return { isError: true, content: [{ type: "text", text: msg }] };
        }
      },
    );
  }
  return server;
}
