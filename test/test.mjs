// Tests against a stand-in Paystack on localhost. Never calls the real API.
// Run: npm test
import { createServer as createHttpServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadKey, resolveBaseUrl, buildPath, redact, OPERATIONS } from "../lib.js";

const FAKE_KEY = "sk_test_standin0000000000000000000000000000";
let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `  -> ${detail}`}`);
}

// ---- stand-in Paystack ----------------------------------------------------
const seen = [];
const standin = createHttpServer((req, res) => {
  seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
  res.setHeader("Content-Type", "application/json");
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/transaction") {
    return res.end(JSON.stringify({
      status: true, message: "Transactions retrieved",
      data: [{ id: 1, reference: "ref1", amount: 10000000, status: "success",
        authorization: { authorization_code: "AUTH_secret123", last4: "4081", signature: "SIG_x" },
        customer: { email: "a@b.c" } }],
      meta: { total: 1, perPage: 2, page: 1 },
    }));
  }
  if (u.pathname === "/customer/fail%40x.com" || u.pathname === "/customer/fail@x.com") {
    res.statusCode = 400;
    return res.end(JSON.stringify({ status: false, message: `Bad key ${FAKE_KEY}` }));
  }
  if (u.pathname === "/balance") {
    return res.end(JSON.stringify({ status: true, message: "Balances retrieved", data: [{ currency: "NGN", balance: 500 }] }));
  }
  res.end(JSON.stringify({ status: true, message: "ok", data: { path: u.pathname } }));
});
await new Promise((r) => standin.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${standin.address().port}`;

// ---- unit checks ----------------------------------------------------------
check("19 operations, all GET paths under the allowlist", OPERATIONS.length === 19);
check("no state-changing paths in the allowlist",
  !OPERATIONS.some((o) => /pause|resume|export|manage|charge|transfer|refund\/?$|initialize|create|disable|enable/i.test(o.path) && o.path !== "/refund"));
check("rejects a publishable key", (() => { try { loadKey({ PAYSTACK_SECRET_KEY: "pk_live_abc" }); return false; } catch { return true; } })());
check("accepts a live secret key", loadKey({ PAYSTACK_SECRET_KEY: "sk_live_abc123" }) === "sk_live_abc123");
check("refuses a non-local base URL", (() => { try { resolveBaseUrl({ PAYSTACK_BASE_URL: "https://evil.example" }); return false; } catch { return true; } })());
check("defaults to api.paystack.co", resolveBaseUrl({}) === "https://api.paystack.co");
check("path traversal rejected", (() => { try { buildPath("/customer/{code}", { code: "../balance" }); return false; } catch { return true; } })());
check("'..' rejected", (() => { try { buildPath("/plan/{code}", { code: ".." }); return false; } catch { return true; } })());
check("slash rejected", (() => { try { buildPath("/plan/{code}", { code: "a/b" }); return false; } catch { return true; } })());
check("emails allowed in paths", buildPath("/customer/{code}", { code: "ada@example.com" }) === "/customer/ada%40example.com");
const r = redact({ a: { authorization_code: "AUTH_x", list: [{ signature: "S" }] }, authorization_code: null });
check("redacts nested authorization codes", r.a.authorization_code === "[redacted]" && r.a.list[0].signature === "[redacted]");

// ---- end to end over stdio --------------------------------------------------
const serverPath = fileURLToPath(new URL("../server.js", import.meta.url));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  env: { ...process.env, PAYSTACK_SECRET_KEY: FAKE_KEY, PAYSTACK_BASE_URL: base },
  stderr: "pipe",
});
const client = new Client({ name: "test", version: "1.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
check("server lists 19 tools", tools.length === 19, String(tools.length));
check("every tool is marked read-only", tools.every((t) => t.annotations?.readOnlyHint === true));
check("tool descriptions say test mode", tools.every((t) => t.description.includes("test, read-only")));

seen.length = 0;
const tx = await client.callTool({ name: "list_transactions", arguments: { status: "success", per_page: 2, from: "2026-11-01" } });
const txText = tx.content[0].text;
check("list_transactions succeeds", !tx.isError, txText);
check("hits GET /transaction with the query", seen[0]?.method === "GET" && seen[0]?.url === "/transaction?status=success&from=2026-11-01&per_page=2", seen[0]?.url);
check("sends the key as a bearer token", seen[0]?.auth === `Bearer ${FAKE_KEY}`);
check("authorization code masked in output", !txText.includes("AUTH_secret123") && txText.includes("[redacted]"));
check("signature masked in output", !txText.includes("SIG_x"));
check("card last4 still shown", txText.includes("4081"));

seen.length = 0;
const smuggle = await client.callTool({ name: "get_balance", arguments: { method: "POST", path: "/refund", amount: 5 } });
check("extra args can't change method or path", !smuggle.isError && seen.length === 1 && seen[0].method === "GET" && seen[0].url === "/balance", JSON.stringify(seen));

seen.length = 0;
const trav = await client.callTool({ name: "get_customer", arguments: { code: "../transaction" } });
check("traversal attempt returns an error", trav.isError === true);
check("traversal attempt made no request", seen.length === 0);

const bad = await client.callTool({ name: "get_customer", arguments: { code: "fail@x.com" } });
check("Paystack errors come back as tool errors", bad.isError === true);
check("key is scrubbed from error text", !bad.content[0].text.includes(FAKE_KEY), bad.content[0].text);

const unknown = await client.callTool({ name: "create_refund", arguments: { transaction: "1" } }).catch((e) => ({ thrown: e }));
check("unknown tools (e.g. create_refund) are not callable", Boolean(unknown.thrown) || unknown.isError === true);

const badEnum = await client.callTool({ name: "list_transactions", arguments: { status: "everything" } }).catch((e) => ({ thrown: e }));
check("invalid arguments are rejected", Boolean(badEnum.thrown) || badEnum.isError === true);

check("stand-in only ever received GETs", seen.every((s) => s.method === "GET"));

await client.close();

// ---- startup refusals ---------------------------------------------------------
function startup(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [serverPath], { env: { PATH: process.env.PATH, ...env } });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("exit", (code) => resolve({ code, err }));
    setTimeout(() => p.kill(), 4000);
  });
}
const noKey = await startup({});
check("refuses to start without a key", noKey.code === 1 && /PAYSTACK_SECRET_KEY/.test(noKey.err), noKey.err);
const remote = await startup({ PAYSTACK_SECRET_KEY: FAKE_KEY, PAYSTACK_BASE_URL: "https://example.com" });
check("refuses to start with a non-local base URL", remote.code === 1, remote.err);

standin.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
