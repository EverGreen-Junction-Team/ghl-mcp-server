// Support Hub tools: real MCP handler, mock HighLevel (4040), mock Deal Hub (4042).
import http from "node:http";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
const REPO = pathToFileURL(
  process.argv[2] ? path.resolve(process.argv[2]) : path.dirname(import.meta.dirname),
).href;
Object.assign(process.env, {
  TOKEN_SECRET: "s".repeat(40),
  GHL_API_BASE: "http://127.0.0.1:4040",
  BASE_URL: "http://127.0.0.1:4041",
  DEALHUB_API_URL: "http://127.0.0.1:4042/",
  DEALHUB_INTERNAL_KEY: "internal-test-key",
});

const USERS = {
  named1: { id: "named1", name: "Michele Client", email: "michele@x.test", roles: { type: "account", role: "user", locationIds: ["loc1"] }, permissions: {}, scopes: [] },
  ejuser: { id: "ejuser", firstName: "James", lastName: "Ej", email: "ej.person@example.test", roles: { type: "agency", role: "admin" }, permissions: {}, scopes: [] },
  other: { id: "other", name: "Not Named", email: "other@x.test", roles: { type: "account", role: "admin", locationIds: ["loc1"] }, permissions: {}, scopes: [] },
};

http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.setHeader("Content-Type", "application/json");
  const m = u.pathname.match(/^\/users\/(.+)$/);
  if (m) return res.end(JSON.stringify(USERS[m[1]]));
  res.end(JSON.stringify({ ok: true }));
}).listen(4040);

// The Deal Hub: records what it was sent and answers like the real one.
const hits = [];
http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    hits.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers, body: b ? JSON.parse(b) : undefined });
    res.setHeader("Content-Type", "application/json");
    if (req.headers["x-internal-key"] !== "internal-test-key") { res.statusCode = 401; return res.end(JSON.stringify({ error: "unauthorised" })); }
    if (req.headers["x-user-id"] === "other") {
      res.statusCode = 403;
      return res.end(JSON.stringify({ error: "Support Hub is not switched on in this sub-account.", reason: "support_disabled" }));
    }
    if (u.pathname === "/api/support/steps/STEP9") {
      res.statusCode = 403;
      return res.end(JSON.stringify({ error: "STEP9 belongs to someone else. Only they, or Evergreen Junction, can change it.", code: "forbidden" }));
    }
    if (u.pathname === "/api/support/requests" && req.method === "POST") {
      return res.end(JSON.stringify({ request: { id: "REQ2", systemId: "SYS3", status: "Active" }, post: { id: "POST1" }, steps: [{ id: "STEP1" }, { id: "STEP2" }] }));
    }
    res.end(JSON.stringify({ ok: true, path: u.pathname }));
  });
}).listen(4042);

const { seal } = await import(`${REPO}/lib/seal.js`);
const { default: handler } = await import(`${REPO}/api/index.js`);
await new Promise((r) => http.createServer(handler).listen(4041, r));

let n = 0;
async function rpc(user, method, params) {
  const token = seal("access", { at: "ghl-at", uid: user, lid: "loc1", cmp: "comp1" }, 3600);
  const r = await fetch("http://127.0.0.1:4041/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const call = async (user, name, args) => {
  const r = await rpc(user, "tools/call", { name, arguments: args });
  const text = r.content[0].text;
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { err: !!r.isError, data, text };
};
const last = () => hits[hits.length - 1];
let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass++; console.log("  ok -", msg); };

// Who is offered the tools: everyone. The Deal Hub decides each call.
const supportNames = async (user) => (await rpc(user, "tools/list")).tools.map((t) => t.name).filter((x) => x.startsWith("support_"));
const named = await supportNames("named1");
ok(named.length === 15, `every user is offered all 15 Support Hub tools (${named.length})`);
ok((await supportNames("other")).length === 15, "with no user list on the connector");

const tl = (await rpc("named1", "tools/list")).tools;
ok(tl.find((t) => t.name === "support_my_steps").annotations.readOnlyHint === true, "reads are marked read-only");
ok(tl.find((t) => t.name === "support_report").annotations.readOnlyHint === false, "writes are not");
ok(/start of each session/.test(tl.find((t) => t.name === "support_my_steps").description), "my_steps tells Claude to check at the start of each session");
ok(/When a run works, write nothing/.test(tl.find((t) => t.name === "support_report").description), "report carries the rule: a run that works writes nothing");
ok(!/created_?by/i.test(JSON.stringify(tl.find((t) => t.name === "support_add_post").inputSchema)), "Created by is never something Claude passes");

// What the Deal Hub is sent.
const steps = await call("named1", "support_my_steps", {});
ok(!steps.err && last().method === "GET" && last().path === "/api/support/my-steps", "my_steps -> GET /api/support/my-steps");
const h = last().headers;
ok(h["x-internal-key"] === "internal-test-key", "sends the internal key");
ok(h["x-location-id"] === "loc1" && h["x-user-id"] === "named1", "names the sub-account and the signed-in user");
ok(decodeURIComponent(h["x-user-name"]) === "Michele Client" && decodeURIComponent(h["x-user-email"]) === "michele@x.test" && h["x-user-type"] === "account",
  "and their name, email and type, encoded");

await call("ejuser", "support_overview", {});
ok(last().path === "/api/support/state" && decodeURIComponent(last().headers["x-user-name"]) === "James Ej" && last().headers["x-user-type"] === "agency",
  "an agency user is sent as type agency (the Evergreen Junction side), name from first + last");

const rep = await call("named1", "support_report", {
  systemId: "SYS3", requestType: "Issue", title: "Marketing dashboard shows no lead sources",
  description: "I read 129 contacts, but the lead source field came back empty.", postTitle: "Build failed",
  steps: [{ side: "Evergreen Junction", description: "Fix the instructions" }, { side: "Client", personId: "named1", description: "Rebuild the dashboard" }],
});
ok(!rep.err && rep.data.request.id === "REQ2", "report returns the Deal Hub's IDs");
ok(last().method === "POST" && last().path === "/api/support/requests" && last().body.steps.length === 2 && last().body.systemId === "SYS3",
  "report -> POST /api/support/requests with its steps");
ok(!("locationId" in last().body), "the connection's locationId isn't passed on in the body");

await call("named1", "support_add_post", { requestId: "REQ2", description: "Rebuilt it, works now." });
ok(last().path === "/api/support/requests/REQ2/posts" && last().body.description === "Rebuilt it, works now." && !("requestId" in last().body),
  "add_post -> POST /requests/REQ2/posts, the id in the path only");
const recording = { url: "https://www.loom.com/share/abc123", name: "Screen recording of the error" };
await call("named1", "support_add_post", { requestId: "REQ2", links: [recording, "https://drive.google.com/file/d/xyz"] });
ok(last().path === "/api/support/requests/REQ2/posts" && last().body.links.length === 2 && last().body.links[0].name === recording.name
  && !("description" in last().body), "add_post sends links, and may leave the words out");
ok(!tl.find((t) => t.name === "support_add_post").inputSchema.required.includes("description"), "add_post needs no description when links are attached");
ok(/upload it in the Support hub tab/.test(JSON.stringify(tl.find((t) => t.name === "support_report").inputSchema.properties.links)),
  "report's links tell Claude files are uploaded in the tab");

await call("named1", "support_set_step", { stepId: "STEP2", status: "Done" });
ok(last().method === "PATCH" && last().path === "/api/support/steps/STEP2" && last().body.status === "Done", "set_step -> PATCH /steps/STEP2");

await call("named1", "support_complete_request", { requestId: "REQ6" });
ok(last().method === "POST" && last().path === "/api/support/requests/REQ6/complete", "complete_request -> POST /requests/REQ6/complete");

await call("named1", "support_update_system", { systemId: "SYS3", status: "Live", addPeople: ["named1"] });
ok(last().method === "PATCH" && last().path === "/api/support/systems/SYS3" && last().body.status === "Live", "update_system -> PATCH /systems/SYS3");

await call("named1", "support_find_tutorial", { query: "gmail inbox", section: "Communications" });
ok(last().path === "/api/support/tutorials" && last().query.query === "gmail inbox" && last().query.section === "Communications", "find_tutorial passes query and section");
await call("named1", "support_find_tutorial", {});
ok(Object.keys(last().query).length === 0, "and sends no empty ones");

await call("named1", "support_get_request", { requestId: "REQ2/../x" });
ok(last().path === "/api/support/requests/REQ2%2F..%2Fx", "ids are encoded into the path, so one can't reach another route");

// Not set up: no tools, and a call is refused here without going anywhere.
const before = hits.length;
const savedUrl = process.env.DEALHUB_API_URL;
delete process.env.DEALHUB_API_URL;
ok((await supportNames("named1")).length === 0, "without DEALHUB_API_URL nobody is offered them");
const unset = await call("named1", "support_my_steps", {});
ok(unset.err && /Support Hub set up/.test(unset.text) && hits.length === before, "and a call is refused here: " + unset.text);
process.env.DEALHUB_API_URL = savedUrl;

const refused = await call("named1", "support_set_step", { stepId: "STEP9", status: "Done" });
ok(refused.err && /belongs to someone else/.test(refused.text), "the Deal Hub's refusal reaches Claude in its own words: " + refused.text);

// A sub-account where Support Hub is off: the Deal Hub says so, and Claude passes it on.
const off = await call("other", "support_overview", {});
ok(off.err && /not switched on in this sub-account/.test(off.text), "a sub-account that is switched off is refused by the Deal Hub: " + off.text);

console.log(`\n${pass} checks passed`);
await new Promise((r) => process.stdout.write("", r));
process.exit(0);
