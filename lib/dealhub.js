// Deal Hub tools: the Operations hub (projects, remedials and what hangs off them), linking
// bookings to jobs and deals, and moving a message to another deal. Like the Support Hub
// tools (support.js), these call the Deal Hub's own API with the internal key, naming the
// sub-account and the signed-in user, so each call does exactly what the same person could do
// in the Deal Hub: the Deal Hub numbers new jobs, puts them in their first stage, makes the
// stage's steps, links deals, contacts and companies, and writes the audit log.
//
// WHO CAN USE THEM. Offered once DEALHUB_API_URL and DEALHUB_INTERNAL_KEY are set. The Deal Hub
// decides each call: the Operations hub must be switched on for that person in that sub-account
// (403 "The Operations Hub is not switched on for you in this sub-account.").

const TIMEOUT_MS = 20_000;

const apiBase = () => (process.env.DEALHUB_API_URL || "").trim().replace(/\/+$/, "");
const apiKey = () => (process.env.DEALHUB_INTERNAL_KEY || "").trim();

/** Are the Deal Hub tools offered? Only once the connector knows where the Deal Hub is. */
export function dealHubAllowed() {
  return !!(apiBase() && apiKey());
}

const userName = (u = {}) => u.name || [u.firstName, u.lastName].filter(Boolean).join(" ") || "";

/** Call the Deal Hub's API (path starts with /api/) as the signed-in user, in the chosen sub-account. */
export async function dealHubRequest(ctx, method, path, { query, body, what = "the Deal Hub", timeoutMs = TIMEOUT_MS } = {}) {
  if (!apiBase() || !apiKey()) throw new Error(`${what} isn't set up on this connector yet (DEALHUB_API_URL / DEALHUB_INTERNAL_KEY).`);
  const url = new URL(`${apiBase()}${path}`);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  const u = ctx.user || {};
  const headers = {
    "X-Internal-Key": apiKey(),
    "X-Location-Id": ctx.locationId,
    "X-User-Id": ctx.userId,
    "X-User-Name": encodeURIComponent(userName(u)),
    "X-User-Email": encodeURIComponent(u.email || ""),
    "X-User-Type": encodeURIComponent(u.roles?.type || ""),
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`Couldn't reach ${what} (${e.name === "TimeoutError" ? "timed out" : e.message}). Try again in a minute.`);
  }
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text.slice(0, 300) }; }
  if (!res.ok) {
    const e = new Error(data?.error || `${what} answered ${res.status}.`);
    if (res.status === 401 || res.status === 403) e.denied = true;
    throw e;
  }
  return data;
}

const ops = (ctx, method, path, opts = {}) => dealHubRequest(ctx, method, `/api/ops${path}`, { what: "the Operations hub", ...opts });

const str = (description) => ({ type: "string", description });
const bool = (description) => ({ type: "boolean", description });
const oneOf = (values, description) => ({ type: "string", enum: values, description });
const enc = encodeURIComponent;
const JOB = str("The job: its number (e.g. J000123, or R-J000123-01 for a remedial) or its record id.");
const PROPS = (kind) => ({
  type: "object",
  additionalProperties: true,
  description:
    `Field values by field key, e.g. { "postcode": "G41 2AB" }. Use ops_fields (kind ${kind}) for the keys, ` +
    "types and dropdown options; for a dropdown give the option's label or key. People fields take the person's name or sign-in email. " +
    "Dates are YYYY-MM-DD; amounts are numbers. A blank string clears a field.",
});
const ITEM_KINDS = ["task", "note", "order", "time"];
const ITEM_PATH = { task: "tasks", note: "notes", order: "orders", time: "time" };
const VISITS = ["Survey", "Pre-installation site visit", "1st fix", "2nd fix", "Painting", "Delivery", "Handover", "Fitter visit"];

const lc = (v) => String(v ?? "").toLowerCase();
const stageLabel = (s) => (s && typeof s === "object" ? s.label || s.key : s) || "";

/** Pure: the jobs list narrowed the way a person asks for it. Exported for tests. */
export function pickJobs(jobs, { query, mine, includeClosed, stage, limit } = {}) {
  const q = lc(query).trim();
  let out = (jobs || []).filter((j) => includeClosed || !j.closed);
  if (mine) out = out.filter((j) => j.mine);
  if (stage) out = out.filter((j) => lc(stageLabel(j.stage)) === lc(stage) || lc(j.stage?.key) === lc(stage));
  if (q) {
    out = out.filter((j) => [j.number, j.name, j.address, j.postcode, j.client?.name, j.pm, j.workshop, stageLabel(j.stage)]
      .some((v) => lc(v).includes(q)));
  }
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return { total: out.length, jobs: out.slice(0, n) };
}

const NOTE =
  " The Deal Hub saves it to the CRM first and records who did it in the audit log; do not invent ids, numbers or dates it fills in.";

export const DEALHUB_TOOLS = [
  // ---------- Operations hub: reading ----------
  {
    name: "ops_overview",
    feature: "dealhub",
    permission: null,
    readOnly: true,
    description:
      "Operations hub: the overview page. Headline figures (live projects, 1st fixes in the next 14 days, deliveries at risk, still to book, " +
      "open remedials, client updates due) and the lists behind them: needs attention now, still to book, coming up, client updates due, " +
      "remedials needing action. Start here for \"what needs doing\" questions.",
    inputSchema: { type: "object", properties: { mine: bool("Only the signed-in person's jobs (My jobs). Default: all jobs.") } },
    run: (ctx, a) => ops(ctx, "GET", "/overview", { query: { mine: a.mine ? "1" : undefined } }),
  },
  {
    name: "ops_list_jobs",
    feature: "dealhub",
    permission: null,
    readOnly: true,
    description:
      "Operations hub: list projects or remedials with their stage, PM, workshop, client, open and overdue tasks, what needs attention and the next visit. " +
      "Closed jobs are left out unless includeClosed. Use ops_get_job for one job's full page.",
    inputSchema: {
      type: "object",
      properties: {
        kind: oneOf(["project", "remedial"], "Projects or remedials. Default project."),
        query: str("Words to look for in the number, name, address, postcode, client, PM, workshop or stage."),
        mine: bool("Only jobs the signed-in person is on (My projects / My remedials)."),
        includeClosed: bool("Include closed jobs."),
        stage: str("Only this stage (its label)."),
        limit: { type: "integer", minimum: 1, maximum: 200, description: "At most this many (default 50)." },
      },
    },
    run: async (ctx, a) => {
      const r = await ops(ctx, "GET", "/jobs", { query: { kind: a.kind === "remedial" ? "remedial" : "project" } });
      const picked = pickJobs(r.jobs, a);
      return { kind: r.kind, stages: r.stages, ...(r.reasons ? { reasons: r.reasons } : {}), total: picked.total, shown: picked.jobs.length, jobs: picked.jobs };
    },
  },
  {
    name: "ops_get_job",
    feature: "dealhub",
    permission: null,
    readOnly: true,
    description:
      "Operations hub: one project or remedial, as its page shows it: facts, stage and the steps to do in it, needs attention, contacts and company, " +
      "tasks, order lines (parts & deliveries), bookings (schedule), payments or cost, time logged, notes and file links. " +
      "Each task, note, order line and time entry has an id for ops_update_item / ops_delete_item.",
    inputSchema: { type: "object", properties: { job: JOB }, required: ["job"] },
    run: (ctx, a) => ops(ctx, "GET", `/jobs/${enc(a.job)}`),
  },
  {
    name: "ops_job_activity",
    feature: "dealhub",
    permission: null,
    readOnly: true,
    description: "Operations hub: a job's Activity tab: messages with the client, calls and team activity, newest first. Read only.",
    inputSchema: { type: "object", properties: { job: JOB }, required: ["job"] },
    run: (ctx, a) => ops(ctx, "GET", `/jobs/${enc(a.job)}/activity`),
  },
  {
    name: "ops_list_tasks",
    feature: "dealhub",
    permission: null,
    readOnly: true,
    description: "Operations hub: every task across all jobs, with its job, who it is for (mine), due date and whether it is done or overdue.",
    inputSchema: { type: "object", properties: {} },
    run: (ctx) => ops(ctx, "GET", "/tasks"),
  },
  {
    name: "ops_fields",
    feature: "dealhub",
    permission: null,
    readOnly: true,
    description:
      "Operations hub: the fields you can set on each kind of record (key, name, type and dropdown options), the stages of projects and remedials, " +
      "and the sub-account's people. Call before creating or changing a job or item, so you use real field keys and options.",
    inputSchema: {
      type: "object",
      properties: { kind: oneOf(["project", "remedial", ...ITEM_KINDS], "Only this kind's fields. Leave out for all.") },
    },
    run: async (ctx, a) => {
      const m = await ops(ctx, "GET", "/meta");
      if (!a.kind) return m;
      return { kind: a.kind, fields: m.fields?.[a.kind] || [], stages: m.stages, users: m.users, me: m.me };
    },
  },
  {
    name: "ops_find_won_deals",
    feature: "dealhub",
    permission: null,
    readOnly: true,
    description: "Operations hub: won deals a new project can be made from (name, value, contact). Use the id as opportunityId in ops_create_project.",
    inputSchema: { type: "object", properties: { query: str("Words in the deal or contact name.") } },
    run: (ctx, a) => ops(ctx, "GET", "/won-deals", { query: { q: a.query } }),
  },
  {
    name: "ops_list_suppliers",
    feature: "dealhub",
    permission: null,
    readOnly: true,
    description: "Operations hub: the companies to pick a supplier from for an order line (those used before first). Use the id as supplierId.",
    inputSchema: { type: "object", properties: {} },
    run: (ctx) => ops(ctx, "GET", "/suppliers"),
  },

  // ---------- Operations hub: jobs ----------
  {
    name: "ops_create_project",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description:
      "Operations hub: make a new project, as New project does. It starts in the first stage with that stage's steps as tasks. " +
      "Leave number out to use the next free J number. With opportunityId (a won deal, see ops_find_won_deals) it is linked to the deal and its " +
      "contact, and takes the deal's address. businessId links a company." + NOTE,
    inputSchema: {
      type: "object",
      properties: {
        number: str("Project number, e.g. J000124. Leave out for the next free one."),
        opportunityId: str("The won deal it comes from."),
        businessId: str("The company (CRM business id)."),
        props: PROPS("project"),
      },
    },
    run: async (ctx, a) => {
      const number = a.number || (await ops(ctx, "GET", "/projects/next-number")).number;
      return ops(ctx, "POST", "/projects", { body: { number, opportunityId: a.opportunityId, businessId: a.businessId, props: a.props } });
    },
  },
  {
    name: "ops_log_remedial",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description:
      "Operations hub: log a remedial against a project, as Log remedial does. It gets the next remedial number (R-J000123-01, -02 …), " +
      "starts in the first stage with its steps, takes the project's team, contacts and company, and is linked to the project." + NOTE,
    inputSchema: {
      type: "object",
      properties: {
        project: str("The project: its number (e.g. J000123) or record id."),
        issue: str("What the issue is, e.g. \"Larder door warped\"."),
        businessId: str("A different company from the project's."),
        props: PROPS("remedial"),
      },
      required: ["project", "issue"],
    },
    run: (ctx, a) => ops(ctx, "POST", "/remedials", {
      body: { projectId: a.project, businessId: a.businessId, props: { ...(a.props || {}), remedial_name: a.issue } },
    }),
  },
  {
    name: "ops_update_job",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description:
      "Operations hub: change a project's or remedial's facts (address, PM, designers, workshop, install team, dates, payments, links …), as Edit does. " +
      "Send only the fields that change. To move its stage use ops_move_stage." + NOTE,
    inputSchema: { type: "object", properties: { job: JOB, props: PROPS("project or remedial") }, required: ["job", "props"] },
    run: (ctx, a) => ops(ctx, "PATCH", `/jobs/${enc(a.job)}`, { body: { props: a.props } }),
  },
  {
    name: "ops_move_stage",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description: "Operations hub: move a job to another stage, as the stage bar does. The new stage's steps are made as tasks." + NOTE,
    inputSchema: { type: "object", properties: { job: JOB, stage: str("The stage's label or key (see ops_fields stages).") }, required: ["job", "stage"] },
    run: (ctx, a) => ops(ctx, "PUT", `/jobs/${enc(a.job)}/stage`, { body: { stage: a.stage } }),
  },
  {
    name: "ops_add_job_contact",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description: "Operations hub: add a contact to a job (Contacts on the Overview). The first contact is the client, used for booking and Activity." + NOTE,
    inputSchema: { type: "object", properties: { job: JOB, contactId: str("The CRM contact id (search_contacts).") }, required: ["job", "contactId"] },
    run: (ctx, a) => ops(ctx, "POST", `/jobs/${enc(a.job)}/contacts`, { body: { contactId: a.contactId } }),
  },
  {
    name: "ops_remove_job_contact",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description: "Operations hub: take a contact off a job. The contact itself is kept. Check with the user first." + NOTE,
    inputSchema: { type: "object", properties: { job: JOB, contactId: str("The CRM contact id.") }, required: ["job", "contactId"] },
    run: (ctx, a) => ops(ctx, "DELETE", `/jobs/${enc(a.job)}/contacts/${enc(a.contactId)}`),
  },
  {
    name: "ops_set_job_company",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description: "Operations hub: set the company on a job, or remove it (businessId null)." + NOTE,
    inputSchema: {
      type: "object",
      properties: { job: JOB, businessId: { type: ["string", "null"], description: "The CRM business id, or null to remove the company." } },
      required: ["job", "businessId"],
    },
    run: (ctx, a) => ops(ctx, "PUT", `/jobs/${enc(a.job)}/company`, { body: { businessId: a.businessId || null } }),
  },

  // ---------- Operations hub: tasks, notes, order lines, time ----------
  {
    name: "ops_add_item",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description:
      "Operations hub: add a task, note, order line (Parts & deliveries) or time entry (Add time) to a job. " +
      "Task: task_title (required), task_description, due_date, task_assignee. Note: note_title (required), note_body, note_type. " +
      "Order line: item (required), order_status, order_by_date, needed_by_date, delivery_date, po_number, deliver_to, confirmation_ref, cost, line_description; " +
      "supplierId and ownerId are separate. Time: hours (required, more than 0 and at most 24), person, entry_date (default today), activity_type, entry_description. " +
      "ops_fields gives every key and option." + NOTE,
    inputSchema: {
      type: "object",
      properties: {
        job: JOB,
        kind: oneOf(ITEM_KINDS, "What to add."),
        props: PROPS("task, note, order or time"),
        supplierId: str("Order lines: the supplier's company id (ops_list_suppliers)."),
        ownerId: str("Order lines: the user who owns the line (ops_fields users)."),
      },
      required: ["job", "kind", "props"],
    },
    run: (ctx, a) => ops(ctx, "POST", `/jobs/${enc(a.job)}/${ITEM_PATH[a.kind]}`, {
      body: { props: a.props, ...(a.supplierId ? { supplierId: a.supplierId } : {}), ...(a.ownerId ? { ownerId: a.ownerId } : {}) },
    }),
  },
  {
    name: "ops_update_item",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description:
      "Operations hub: change a task, note, order line or time entry (its id is in ops_get_job). done: true ticks a task off (and false re-opens it). " +
      "Send only what changes." + NOTE,
    inputSchema: {
      type: "object",
      properties: {
        itemId: str("The item's record id."),
        props: PROPS("task, note, order or time"),
        done: bool("Tasks: mark done (true) or not done (false)."),
        supplierId: str("Order lines: a new supplier's company id."),
        ownerId: { type: ["string", "null"], description: "Order lines: the new owner's user id, or null for none." },
      },
      required: ["itemId"],
    },
    run: (ctx, { itemId, ...a }) => {
      const body = {};
      if (a.props) body.props = a.props;
      if (typeof a.done === "boolean") body.done = a.done;
      if (a.supplierId) body.supplierId = a.supplierId;
      if (a.ownerId !== undefined) body.ownerId = a.ownerId;
      if (!Object.keys(body).length) throw new Error("Nothing to change: pass props, done, supplierId or ownerId.");
      return ops(ctx, "PATCH", `/children/${enc(itemId)}`, { body });
    },
  },
  {
    name: "ops_delete_item",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    destructive: true,
    description: "Operations hub: delete a task, note, order line or time entry. It is deleted in the CRM and cannot be undone: check with the user first.",
    inputSchema: { type: "object", properties: { itemId: str("The item's record id.") }, required: ["itemId"] },
    run: (ctx, a) => ops(ctx, "DELETE", `/children/${enc(a.itemId)}`),
  },
  {
    name: "ops_sync_now",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description: "Operations hub: read every project, remedial and item from the CRM again (Set up → Sync now). Use when something changed in the CRM itself and the hub has not caught up.",
    inputSchema: { type: "object", properties: {} },
    run: (ctx) => ops(ctx, "POST", "/sync", { timeoutMs: 60_000 }),
  },

  // ---------- bookings and deals ----------
  {
    name: "booking_link_job",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description:
      "Link a calendar booking to a project or remedial, so it shows on the Install schedule as that job's visit and on the job's Schedule tab. " +
      "The link is the job number in the booking's title, so the booking is renamed \"J000123 · 1st fix · <what it said>\". " +
      "job null unlinks it. The customer is not emailed. Find the booking's id with get_calendar_events.",
    inputSchema: {
      type: "object",
      properties: {
        appointmentId: str("The booking's id."),
        job: { type: ["string", "null"], description: "The job number (J000123, R-J000123-01) or record id; null to unlink." },
        visit: oneOf(VISITS, "Which visit it is (optional)."),
      },
      required: ["appointmentId", "job"],
    },
    run: (ctx, a) => dealHubRequest(ctx, "PUT", `/api/appointments/${enc(a.appointmentId)}/job`, {
      body: { job: a.job || null, ...(a.visit ? { visit: a.visit } : {}) },
    }),
  },
  {
    name: "booking_set_deal",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description:
      "Link a calendar booking to one of its customer's deals, kept in the Deal Hub (the CRM has no such link). dealId null removes it; " +
      "auto: true goes back to the automatic link (the customer's one open deal).",
    inputSchema: {
      type: "object",
      properties: {
        appointmentId: str("The booking's id."),
        dealId: { type: ["string", "null"], description: "The deal (opportunity) id, or null to remove." },
        auto: bool("Use the automatic link again instead."),
      },
      required: ["appointmentId"],
    },
    run: (ctx, a) => dealHubRequest(ctx, "PUT", `/api/appointments/${enc(a.appointmentId)}/deal`, {
      body: a.auto ? { mode: "auto" } : { dealId: a.dealId || null },
    }),
  },
  {
    name: "deal_move_message",
    feature: "dealhub",
    permission: null,
    readOnly: false,
    description:
      "Move one message (SMS, email, call) to a different deal's timeline in the Deal Hub, or off every deal (toDealId null). " +
      "Kept in the Deal Hub only, and never changed back by a sync.",
    inputSchema: {
      type: "object",
      properties: {
        fromDealId: str("The deal the message is on now."),
        messageId: str("The message's id (get_conversation_messages)."),
        toDealId: { type: ["string", "null"], description: "The deal to move it to, or null for none." },
      },
      required: ["fromDealId", "messageId", "toDealId"],
    },
    run: (ctx, a) => dealHubRequest(ctx, "PUT", `/api/deals/${enc(a.fromDealId)}/messages/${enc(a.messageId)}/mapping`, {
      body: { opportunityId: a.toDealId || null },
    }),
  },
];
