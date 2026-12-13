// Deal Hub tools (Operations hub, bookings, deals): real MCP handler, mock HighLevel (4050),
// mock Deal Hub (4052).
import http from "node:http";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
const REPO = pathToFileURL(
  process.argv[2] ? path.resolve(process.argv[2]) : path.dirname(import.meta.dirname),
).href;
Object.assign(process.env, {
  TOKEN_SECRET: "s".repeat(40),
  GHL_API_BASE: "http://127.0.0.1:4050",
  BASE_URL: "http://127.0.0.1:4051",
  DEALHUB_API_URL: "http://127.0.0.1:4052/",
  DEALHUB_INTERNAL_KEY: "internal-test-key",
});

const USERS = {
  pm1: { id: "pm1", name: "Pat Manager", email: "pat@x.test", roles: { type: "account", role: "user", locationIds: ["loc1"] }, permissions: {}, scopes: [] },
  off: { id: "off", name: "No Ops", email: "off@x.test", roles: { type: "account", role: "user", locationIds: ["loc1"] }, permissions: {}, scopes: [] },
};
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.setHeader("Content-Type", "application/json");
  const m = u.pathname.match(/^\/users\/(.+)$/);
  if (m) return res.end(JSON.stringify(USERS[m[1]]));
  res.end(JSON.stringify({ ok: true }));
}).listen(4050);

const JOBS = [
  { id: "r1", number: "J000101", name: "John Major", postcode: "G41 2AB", stage: { key: "s1", label: "Design" }, closed: false, mine: true },
  { id: "r2", number: "J000102", name: "Ann Smith", postcode: "G12 9XY", stage: { key: "s2", label: "Install" }, closed: false, mine: false },
  { id: "r3", number: "J000090", name: "Old Job", postcode: "G1 1AA", stage: { key: "s9", label: "Closed" }, closed: true, mine: true },
];
const hits = [];
http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    hits.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers, body: b ? JSON.parse(b) : undefined });
    res.setHeader("Content-Type", "application/json");
    if (req.headers["x-internal-key"] !== "internal-test-key") { res.statusCode = 401; return res.end(JSON.stringify({ error: "unauthorised" })); }
    if (req.headers["x-user-id"] === "off") {
      res.statusCode = 403;
      return res.end(JSON.stringify({ error: "The Operations Hub is not switched on for you in this sub-account.", reason: "ops_disabled" }));
    }
    if (u.pathname === "/api/ops/jobs") return res.end(JSON.stringify({ kind: u.searchParams.get("kind"), stages: [], jobs: JOBS }));
    if (u.pathname === "/api/ops/projects/next-number") return res.end(JSON.stringify({ number: "J000103" }));
    if (u.pathname === "/api/ops/meta") return res.end(JSON.stringify({ fields: { project: [{ key: "postcode" }], task: [{ key: "task_title" }] }, stages: {}, users: [], me: {} }));
    res.end(JSON.stringify({ ok: true, path: u.pathname }));
  });
}).listen(4052);

const { seal } = await import(`${REPO}/lib/seal.js`);
const { default: handler } = await import(`${REPO}/api/index.js`);
const { pickJobs } = await import(`${REPO}/lib/dealhub.js`);
await new Promise((r) => http.createServer(handler).listen(4051, r));

let n = 0;
async function rpc(user, method, params) {
  const token = seal("access", { at: "ghl-at", uid: user, lid: "loc1", cmp: "comp1" }, 3600);
  const r = await fetch("http://127.0.0.1:4051/mcp", {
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

const tl = (await rpc("pm1", "tools/list")).tools;
const names = tl.map((t) => t.name);
const want = ["ops_overview", "ops_list_jobs", "ops_get_job", "ops_job_activity", "ops_list_tasks", "ops_fields", "ops_find_won_deals", "ops_list_suppliers",
  "ops_create_project", "ops_log_remedial", "ops_update_job", "ops_move_stage", "ops_add_job_contact", "ops_remove_job_contact", "ops_set_job_company",
  "ops_add_item", "ops_update_item", "ops_delete_item", "ops_sync_now", "booking_link_job", "booking_set_deal", "deal_move_message"];
ok(want.every((w) => names.includes(w)), `all ${want.length} Deal Hub tools are offered`);
ok(tl.find((t) => t.name === "ops_get_job").annotations.readOnlyHint === true, "reads are read-only");
ok(tl.find((t) => t.name === "ops_delete_item").annotations.destructiveHint === true, "deleting an item is marked destructive");

// pickJobs: open only by default, then mine / stage / words / limit.
ok(pickJobs(JOBS).total === 2, "closed jobs are left out unless asked for");
ok(pickJobs(JOBS, { includeClosed: true }).total === 3, "includeClosed brings them back");
ok(pickJobs(JOBS, { mine: true }).jobs.map((j) => j.number).join() === "J000101", "mine keeps the signed-in person's jobs");
ok(pickJobs(JOBS, { stage: "install" }).jobs[0].number === "J000102", "stage matches its label");
ok(pickJobs(JOBS, { query: "g41" }).jobs[0].number === "J000101", "words match the postcode");
ok(pickJobs(JOBS, { limit: 1 }).jobs.length === 1, "limit caps the list");

// What the Deal Hub is sent.
const list = await call("pm1", "ops_list_jobs", { kind: "remedial", query: "smith" });
ok(!list.err && last().path === "/api/ops/jobs" && last().query.kind === "remedial", "list_jobs -> GET /api/ops/jobs?kind=remedial");
ok(list.data.total === 1 && list.data.jobs[0].number === "J000102", "and narrows the answer");
const h = last().headers;
ok(h["x-internal-key"] === "internal-test-key" && h["x-location-id"] === "loc1" && h["x-user-id"] === "pm1", "sends the key, the sub-account and the user");

await call("pm1", "ops_overview", { mine: true });
ok(last().path === "/api/ops/overview" && last().query.mine === "1", "overview mine -> ?mine=1");
await call("pm1", "ops_get_job", { job: "R-J000101-01" });
ok(last().path === "/api/ops/jobs/R-J000101-01", "get_job by number goes in the path");
const f = await call("pm1", "ops_fields", { kind: "task" });
ok(f.data.fields[0].key === "task_title" && !("project" in (f.data.fields || {})), "fields for one kind only");

await call("pm1", "ops_create_project", { props: { postcode: "G41 2AB" } });
ok(hits[hits.length - 2].path === "/api/ops/projects/next-number", "a project with no number asks for the next one");
ok(last().method === "POST" && last().path === "/api/ops/projects" && last().body.number === "J000103" && last().body.props.postcode === "G41 2AB",
  "create_project -> POST /api/ops/projects with that number");
await call("pm1", "ops_create_project", { number: "J000200", opportunityId: "opp9" });
ok(last().body.number === "J000200" && last().body.opportunityId === "opp9", "a given number and won deal are sent as they are");

await call("pm1", "ops_log_remedial", { project: "J000101", issue: "Larder door warped", props: { reason: "Workshop" } });
ok(last().path === "/api/ops/remedials" && last().body.projectId === "J000101" && last().body.props.remedial_name === "Larder door warped" && last().body.props.reason === "Workshop",
  "log_remedial -> POST /api/ops/remedials, the issue as remedial_name");

await call("pm1", "ops_update_job", { job: "J000101", props: { postcode: "G41 3CD" } });
ok(last().method === "PATCH" && last().path === "/api/ops/jobs/J000101" && last().body.props.postcode === "G41 3CD", "update_job -> PATCH /jobs/J000101");
await call("pm1", "ops_move_stage", { job: "J000101", stage: "Install" });
ok(last().method === "PUT" && last().path === "/api/ops/jobs/J000101/stage" && last().body.stage === "Install", "move_stage -> PUT /jobs/:job/stage");
await call("pm1", "ops_add_job_contact", { job: "J000101", contactId: "c1" });
ok(last().method === "POST" && last().path === "/api/ops/jobs/J000101/contacts" && last().body.contactId === "c1", "add_job_contact");
await call("pm1", "ops_remove_job_contact", { job: "J000101", contactId: "c1" });
ok(last().method === "DELETE" && last().path === "/api/ops/jobs/J000101/contacts/c1", "remove_job_contact");
await call("pm1", "ops_set_job_company", { job: "J000101", businessId: null });
ok(last().method === "PUT" && last().path === "/api/ops/jobs/J000101/company" && last().body.businessId === null, "set_job_company null removes it");

await call("pm1", "ops_add_item", { job: "J000101", kind: "order", props: { item: "Worktop" }, supplierId: "b7" });
ok(last().path === "/api/ops/jobs/J000101/orders" && last().body.props.item === "Worktop" && last().body.supplierId === "b7", "add_item order -> /orders with its supplier");
await call("pm1", "ops_add_item", { job: "J000101", kind: "time", props: { hours: 2 } });
ok(last().path === "/api/ops/jobs/J000101/time" && !("supplierId" in last().body), "add_item time -> /time");
await call("pm1", "ops_update_item", { itemId: "t9", done: true });
ok(last().method === "PATCH" && last().path === "/api/ops/children/t9" && last().body.done === true && !("props" in last().body), "update_item done ticks a task");
const nothing = await call("pm1", "ops_update_item", { itemId: "t9" });
ok(nothing.err && /Nothing to change/.test(nothing.text), "update_item with nothing to change is refused before the Deal Hub");
await call("pm1", "ops_delete_item", { itemId: "t9" });
ok(last().method === "DELETE" && last().path === "/api/ops/children/t9", "delete_item");
await call("pm1", "ops_sync_now", {});
ok(last().method === "POST" && last().path === "/api/ops/sync", "sync_now");

await call("pm1", "booking_link_job", { appointmentId: "ap1", job: "J000101", visit: "1st fix" });
ok(last().method === "PUT" && last().path === "/api/appointments/ap1/job" && last().body.job === "J000101" && last().body.visit === "1st fix", "booking_link_job -> PUT /api/appointments/:id/job");
await call("pm1", "booking_link_job", { appointmentId: "ap1", job: null });
ok(last().body.job === null && !("visit" in last().body), "job null unlinks");
await call("pm1", "booking_set_deal", { appointmentId: "ap1", dealId: "opp1" });
ok(last().path === "/api/appointments/ap1/deal" && last().body.dealId === "opp1", "booking_set_deal");
await call("pm1", "booking_set_deal", { appointmentId: "ap1", auto: true });
ok(last().body.mode === "auto" && !("dealId" in last().body), "auto goes back to the automatic link");
await call("pm1", "deal_move_message", { fromDealId: "opp1", messageId: "m1", toDealId: "opp2" });
ok(last().method === "PUT" && last().path === "/api/deals/opp1/messages/m1/mapping" && last().body.opportunityId === "opp2", "deal_move_message");

const refused = await call("off", "ops_overview", {});
ok(refused.err && /not switched on for you/.test(refused.text), `a person the hub is off for is refused in the Deal Hub's words: ${refused.text}`);

const init = await rpc("pm1", "initialize", { protocolVersion: "2025-06-18" });
ok(/use the ops_ tools/.test(init.instructions) && /booking_link_job/.test(init.instructions), "the instructions point Claude at the ops_ tools, not raw custom objects");

console.log(`\n${pass} checks passed`);
process.exit(0);
