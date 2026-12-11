// Support Hub tools: the shared space between Evergreen Junction's Claude and each client's
// Claude (James's mapping v6). The records live in the Deal Hub's database, not in HighLevel:
// every tool here calls the Deal Hub's /api/support with the internal key, naming the
// sub-account and the signed-in user. The Deal Hub stamps "Created by", hands out the IDs
// (SYS1, REQ1, POST1, STEP1, TUT1), writes the Action posts and the Updated date, and marks
// every post written through here as "Claude".
//
// WHO CAN USE THEM. Everyone on the connector is offered the tools once DEALHUB_API_URL and
// DEALHUB_INTERNAL_KEY are set. What a call may do is decided by the Deal Hub, per query:
// it refuses a sub-account where Support Hub is not switched on, a client changing someone
// else's step, anyone but Evergreen Junction writing tutorials, and so on.
//
// Env: DEALHUB_API_URL (e.g. https://dealhub.example.com), DEALHUB_INTERNAL_KEY (the Deal
// Hub's INTERNAL_API_KEY).

const TIMEOUT_MS = 15_000;

const apiBase = () => (process.env.DEALHUB_API_URL || "").trim().replace(/\/+$/, "");
const apiKey = () => (process.env.DEALHUB_INTERNAL_KEY || "").trim();

/** Are the Support Hub tools offered? Only once the connector knows where the Deal Hub is. */
export function supportHubAllowed() {
  return !!(apiBase() && apiKey());
}

const userName = (u = {}) => u.name || [u.firstName, u.lastName].filter(Boolean).join(" ") || "";

/** Call the Deal Hub's Support Hub API as the signed-in user, in the chosen sub-account. */
export async function supportRequest(ctx, method, path, { query, body } = {}) {
  if (!apiBase() || !apiKey()) throw new Error("Support Hub isn't set up on this connector yet (DEALHUB_API_URL / DEALHUB_INTERNAL_KEY).");
  const url = new URL(`${apiBase()}/api/support${path}`);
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
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`Couldn't reach Support Hub (${e.name === "TimeoutError" ? "timed out" : e.message}). Try again in a minute.`);
  }
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text.slice(0, 300) }; }
  if (!res.ok) {
    const e = new Error(data?.error || `Support Hub answered ${res.status}.`);
    if (res.status === 401 || res.status === 403) e.denied = true;
    throw e;
  }
  return data;
}

const str = (description) => ({ type: "string", description });
const strs = (description) => ({ type: "array", items: { type: "string" }, description });
const oneOf = (values, description) => ({ type: "string", enum: values, description });
const id = (prefix, what) => str(`${what} ID, e.g. ${prefix}3.`);
const enc = encodeURIComponent;

const SYSTEM_TYPES = ["Dashboard", "Scheduled task", "Guide", "General"];
const SYSTEM_STATUSES = ["Live", "Working to fix it", "Not working"];
const STEP_STATUSES = ["Not started", "In progress", "Done"];
const SECTIONS = ["Communications", "Projects", "Remedials", "Sales hub", "MCP connector", "Claude artifacts"];

const STEP_SCHEMA = {
  type: "object",
  properties: {
    side: oneOf(["Evergreen Junction", "Client"], "Who does it: one person at the client, or Evergreen Junction."),
    personId: str("For a Client step: that person's HighLevel user id (see people in support_overview). Leave out for Evergreen Junction."),
    title: str("Short title, e.g. \"Rebuild the dashboard\". Defaults to the start of the description."),
    description: str("What they need to do."),
  },
  required: ["side", "description"],
};

// Links on a post: a screen recording, a screenshot or a document someone shared.
// The MCP carries no file bytes; files are uploaded in the Support Hub tab.
const LINKS_SCHEMA = {
  type: "array",
  maxItems: 10,
  description:
    "Links to attach, e.g. a Loom or YouTube screen recording, a screenshot or a Drive file someone shared with you. " +
    "Each is a web address, or { url, name } to label it. You cannot attach a file itself: ask the person to upload it in the Support hub tab.",
  items: {
    anyOf: [
      { type: "string", description: "A full web address starting with https://" },
      {
        type: "object",
        properties: { url: { type: "string", description: "A full web address starting with https://" }, name: { type: "string", description: "A short label, e.g. \"Screen recording of the error\"." } },
        required: ["url"],
      },
    ],
  },
};

const WHO_NOTE =
  " Created by, the record ID, the Updated date and the Action posts are filled in by Support Hub: never pass or invent them.";

export const SUPPORT_TOOLS = [
  // ---------- reading ----------
  {
    name: "support_my_steps",
    feature: "support",
    permission: null,
    readOnly: true,
    description:
      "Support Hub: the next steps waiting on the signed-in person that are not Done (for Evergreen Junction users, also Evergreen Junction's own steps). " +
      "Call this at the start of each session and tell the person what is waiting on them.",
    inputSchema: { type: "object", properties: {} },
    run: (ctx) => supportRequest(ctx, "GET", "/my-steps"),
  },
  {
    name: "support_overview",
    feature: "support",
    permission: null,
    readOnly: true,
    description:
      "Support Hub: everything in this sub-account. Systems (the things running in Claude: dashboards, scheduled tasks, guides) with their status, " +
      "requests with their steps and whether each is Active or Completed, tutorials, and the people (HighLevel users) steps can be given to. " +
      "Use it to find a system's ID before reporting a problem, and a person's id before giving them a step.",
    inputSchema: { type: "object", properties: {} },
    run: (ctx) => supportRequest(ctx, "GET", "/state"),
  },
  {
    name: "support_get_system",
    feature: "support",
    permission: null,
    readOnly: true,
    description: "Support Hub: one system, its requests, its change log and its linked tutorials.",
    inputSchema: { type: "object", properties: { systemId: id("SYS", "System") }, required: ["systemId"] },
    run: (ctx, a) => supportRequest(ctx, "GET", `/systems/${enc(a.systemId)}`),
  },
  {
    name: "support_get_request",
    feature: "support",
    permission: null,
    readOnly: true,
    description: "Support Hub: one request with its notice board (posts and actions, oldest first), its steps, its system and linked tutorials. " +
      "Posts can carry attachments: files people uploaded (screenshots, screen recordings, PDFs) and links. A file's url opens it from the sub-account's GHL Media Library.",
    inputSchema: { type: "object", properties: { requestId: id("REQ", "Request") }, required: ["requestId"] },
    run: (ctx, a) => supportRequest(ctx, "GET", `/requests/${enc(a.requestId)}`),
  },
  {
    name: "support_find_tutorial",
    feature: "support",
    permission: null,
    readOnly: true,
    description:
      "Support Hub: search the tutorials (guides) this sub-account can see. When someone needs help doing something, look here first " +
      "and point them to the right one by its ID (e.g. TUT2). If it helps with a request or system, link it with support_update_request / support_update_system.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Words to look for in the title or description. Leave out to list them all."),
        section: oneOf(SECTIONS, "Only this section."),
      },
    },
    run: (ctx, a) => supportRequest(ctx, "GET", "/tutorials", { query: { query: a.query, section: a.section } }),
  },

  // ---------- systems ----------
  {
    name: "support_create_system",
    feature: "support",
    permission: null,
    readOnly: false,
    description:
      "Support Hub: record a System, anything you build that keeps running (a dashboard, a scheduled task, a guide). " +
      "Create one when something you built has no System record yet. Check support_overview first so it isn't recorded twice." + WHO_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        title: str("e.g. \"Weekly marketing dashboard\"."),
        systemType: oneOf(SYSTEM_TYPES.filter((t) => t !== "General"), "What kind of thing it is."),
        whatItDoes: str("What it does, in a sentence or two."),
        goal: str("What it is for."),
        people: strs("HighLevel user ids of the people who use it (see people in support_overview)."),
        instructionsLink: str("Link to its instructions (the Google Drive file), if there is one."),
        linkedTutorials: strs("Tutorial IDs that help with it, e.g. [\"TUT2\"]."),
      },
      required: ["title", "systemType", "whatItDoes", "goal"],
    },
    run: (ctx, a) => supportRequest(ctx, "POST", "/systems", { body: a }),
  },
  {
    name: "support_update_system",
    feature: "support",
    permission: null,
    readOnly: false,
    description:
      "Support Hub: change a System. Set status to \"Not working\" when it fails, \"Working to fix it\" while it is being fixed, \"Live\" when it works again. " +
      "Also links tutorials and adds or removes people. Pass only what changes." + WHO_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        systemId: id("SYS", "System"),
        status: oneOf(SYSTEM_STATUSES, "New status."),
        title: str("New title."),
        systemType: oneOf(SYSTEM_TYPES, "New type."),
        whatItDoes: str("New description of what it does."),
        goal: str("New goal."),
        instructionsLink: str("New instructions link."),
        linkedTutorials: strs("The full list of linked tutorial IDs (replaces the current list)."),
        addPeople: strs("HighLevel user ids to add to its people."),
        removePeople: strs("HighLevel user ids to take off its people."),
      },
      required: ["systemId"],
    },
    run: (ctx, { systemId, ...patch }) => supportRequest(ctx, "PATCH", `/systems/${enc(systemId)}`, { body: patch }),
  },

  // ---------- requests, posts, steps ----------
  {
    name: "support_report",
    feature: "support",
    permission: null,
    readOnly: false,
    description:
      "Support Hub: open a Request when something goes wrong (Issue) or something needs changing (Change) on a System. " +
      "When a run works, write nothing. The description becomes the first post: say what happened in your own words. " +
      "Add one step for each person who needs to do something, and one for Evergreen Junction if we need to act. " +
      "No systemId files it under General (SYS0)." + WHO_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        systemId: id("SYS", "System the request is about. Leave out for General (SYS0)."),
        requestType: oneOf(["Issue", "Change"], "Issue = something went wrong. Change = something needs changing."),
        title: str("e.g. \"Marketing dashboard shows no lead sources\"."),
        description: str("What happened, in your own words, e.g. \"I read 129 contacts, but the lead source field came back empty for every one, so I stopped.\""),
        postTitle: str("Title of that first post, e.g. \"Build failed\"."),
        steps: { type: "array", items: STEP_SCHEMA, description: "The next steps: one per person who needs to act, and one for Evergreen Junction if we need to." },
        linkedTutorials: strs("Tutorial IDs that help, e.g. [\"TUT1\"]."),
        links: LINKS_SCHEMA,
      },
      required: ["requestType", "title", "description"],
    },
    run: (ctx, a) => supportRequest(ctx, "POST", "/requests", { body: a }),
  },
  {
    name: "support_update_request",
    feature: "support",
    permission: null,
    readOnly: false,
    description: "Support Hub: rename a request or set its linked tutorials. To say something on it, use support_add_post instead." + WHO_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        requestId: id("REQ", "Request"),
        title: str("New title."),
        linkedTutorials: strs("The full list of linked tutorial IDs (replaces the current list)."),
      },
      required: ["requestId"],
    },
    run: (ctx, { requestId, ...patch }) => supportRequest(ctx, "PATCH", `/requests/${enc(requestId)}`, { body: patch }),
  },
  {
    name: "support_add_post",
    feature: "support",
    permission: null,
    readOnly: false,
    description:
      "Support Hub: reply on a request by adding a post to its notice board. Posts are never edited: to correct or add something, post again." + WHO_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        requestId: id("REQ", "Request"),
        description: str("What you want to say. May be left out when you attach links."),
        title: str("Short title. Defaults to \"Reply\"."),
        links: LINKS_SCHEMA,
      },
      required: ["requestId"],
    },
    run: (ctx, { requestId, ...body }) => supportRequest(ctx, "POST", `/requests/${enc(requestId)}/posts`, { body }),
  },
  {
    name: "support_add_step",
    feature: "support",
    permission: null,
    readOnly: false,
    description: "Support Hub: give a request one more next step, for one person at the client or for Evergreen Junction." + WHO_NOTE,
    inputSchema: {
      type: "object",
      properties: { requestId: id("REQ", "Request"), ...STEP_SCHEMA.properties },
      required: ["requestId", "side", "description"],
    },
    run: (ctx, { requestId, ...body }) => supportRequest(ctx, "POST", `/requests/${enc(requestId)}/steps`, { body }),
  },
  {
    name: "support_set_step",
    feature: "support",
    permission: null,
    readOnly: false,
    description:
      "Support Hub: set a step's status. When you finish a step, set it to Done. A person can change only their own steps; " +
      "Evergreen Junction's steps are changed by Evergreen Junction. The request is Completed once all its steps are Done; " +
      "to close a whole request (or one with no steps), use support_complete_request." + WHO_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        stepId: id("STEP", "Step"),
        status: oneOf(STEP_STATUSES, "New status."),
        description: str("New description, only if what needs doing changed."),
      },
      required: ["stepId"],
    },
    run: (ctx, { stepId, ...patch }) => supportRequest(ctx, "PATCH", `/steps/${enc(stepId)}`, { body: patch }),
  },

  {
    name: "support_complete_request",
    feature: "support",
    permission: null,
    readOnly: false,
    description:
      "Support Hub: mark a request complete when the work is finished. Every step still open is set to Done, and the request " +
      "shows as Completed; this also closes a request that has no steps. Evergreen Junction can close any request; a person " +
      "at the client only when every open step is their own. Adding a step later opens it again." + WHO_NOTE,
    inputSchema: {
      type: "object",
      properties: { requestId: id("REQ", "Request") },
      required: ["requestId"],
    },
    run: (ctx, { requestId }) => supportRequest(ctx, "POST", `/requests/${enc(requestId)}/complete`),
  },

  // ---------- tutorials (Evergreen Junction only; the Deal Hub refuses anyone else) ----------
  {
    name: "support_create_tutorial",
    feature: "support",
    permission: null,
    readOnly: false,
    description:
      "Support Hub, Evergreen Junction only: add a tutorial. It holds a description and a link; the guide itself is hosted elsewhere. " +
      "Shared = shown in every client's account; Personalised = only this sub-account." + WHO_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        title: str("e.g. \"Connect your Gmail inbox\"."),
        section: oneOf(SECTIONS, "Which section it belongs in."),
        scope: oneOf(["Shared", "Personalised"], "Shared with every client, or for this sub-account only."),
        description: str("What it helps with."),
        link: str("Where the guide is (http or https)."),
      },
      required: ["title", "section", "scope", "description", "link"],
    },
    run: (ctx, a) => supportRequest(ctx, "POST", "/tutorials", { body: a }),
  },
  {
    name: "support_update_tutorial",
    feature: "support",
    permission: null,
    readOnly: false,
    description: "Support Hub, Evergreen Junction only: change a tutorial's title, section, description or link." + WHO_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        tutorialId: id("TUT", "Tutorial"),
        title: str("New title."),
        section: oneOf(SECTIONS, "New section."),
        description: str("New description."),
        link: str("New link."),
      },
      required: ["tutorialId"],
    },
    run: (ctx, { tutorialId, ...patch }) => supportRequest(ctx, "PATCH", `/tutorials/${enc(tutorialId)}`, { body: patch }),
  },
];
