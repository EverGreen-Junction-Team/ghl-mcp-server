// MCP tools. Each tool names the HighLevel user permission it needs; a user only sees
// (and can only call) tools whose permission is enabled on their HighLevel user.
//
// "Only assigned data" users are limited to records assigned to them: lookups are refused,
// creates are assigned to them, and search results are filtered again on this server
// (we don't rely only on HighLevel honouring the filter).
//
// View-only users: HighLevel lists what a user may change in `user.scopes` (e.g. "contacts.write").
// When that list exists, tools that change data also need the matching write scope.

import { OPERATION_TOOLS, operationCount } from "./operations.js";
import { appScopeStatus } from "./agency.js";
import { CRM_NAME } from "./ghl.js";
import { SUPPORT_TOOLS, supportHubAllowed } from "./support.js";
import { DEALHUB_TOOLS, dealHubAllowed } from "./dealhub.js";
import { MODULE_SCOPES, assignedOnlyFor, assignedOnlyReason, declaredAssignedOnly, ENFORCING } from "./assigned.js";
export { assignedOnlyFor, assignedOnlyReason };

const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "number", description });

/**
 * Custom fields on a deal, in the shape the API takes: each entry names the field by `id` or
 * `key` and carries its value. Needs no permission of its own -- it rides on the same
 * opportunities.write as the rest of the update, which is why this doesn't widen what a user
 * can reach. Finding the id is the catch: a field already set on the deal comes back from
 * search_opportunities, but one that has never been set has to be looked up by key.
 */
const CUSTOM_FIELDS_SCHEMA = {
  type: "array",
  description:
    "Custom fields to set, e.g. [{ \"key\": \"client_type\", \"field_value\": \"Homeowner\" }]. " +
    "Identify each field by id or key, not by its display name. Read the deal first with search_opportunities " +
    "to see the fields it already has and their ids. Only the fields you pass are touched; the rest are left alone.",
  items: {
    type: "object",
    properties: {
      id: str("Custom field ID. Pass this or key."),
      key: str("Custom field key, e.g. client_type. Pass this or id."),
      field_value: {
        description: "The value. Use an array for a multi-select field.",
        anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "array", items: { type: "string" } }],
      },
    },
    required: ["field_value"],
  },
};

/** Reject entries that name no field: the API silently ignores them, which looks like a success. */
function customFieldsFor(list) {
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || !list.length) throw new Error("customFields must be a non-empty array.");
  const nameless = list.findIndex((f) => !f || (!f.id && !f.key));
  if (nameless !== -1) {
    throw new Error(
      `customFields[${nameless}] names no field: give an id or a key. A display name like "Client type" won't work — ` +
        `read the deal with search_opportunities to see the ids of fields already on it.`
    );
  }
  return list;
}
const limit = { type: "number", description: "Max results (1-100, default 20)" };
const clampLimit = (n) => Math.min(Math.max(Number(n) || 20, 1), 100);

const userScopes = (user) => (Array.isArray(user?.scopes) ? user.scopes : null);

/** Keep only records assigned to the user (defence in depth on search results). */
function keepAssigned(ctx, data, key, field = "assignedTo") {
  if (!ctx.assignedOnly || !data || !Array.isArray(data[key])) return data;
  const kept = data[key].filter((r) => r && r[field] === ctx.userId);
  const out = { ...data, [key]: kept };
  if (kept.length !== data[key].length) {
    for (const t of ["total", "count"]) if (typeof out[t] === "number") out[t] = kept.length;
    if (out.meta && typeof out.meta.total === "number") out.meta = { ...out.meta, total: kept.length };
  }
  return out;
}

/**
 * Who a record should belong to.
 *
 * A user limited to their own records still picks the owner. HighLevel's "assigned data only"
 * setting limits *which records* they can touch, not *which fields* they can set, and its own UI
 * lets such a user hand off a record they hold. Every update path here checks the record is
 * theirs first (loadContact / loadOpportunity), so the one thing left to decide is who a record
 * goes to when no owner is named: for a limited user, themselves.
 *
 * Handing a record over does take it out of their own view, and they can't take it back. That is
 * also what happens when they do it in HighLevel, so it isn't ours to prevent.
 */
function ownerFor(ctx, wanted) {
  if (wanted) return wanted;
  return ctx.assignedOnly ? ctx.userId : wanted;
}

// A refusal has to be actionable: say that this server blocked it (not HighLevel), which
// HighLevel setting did it, and who holds the record, so the caller can do something next.
function denyIfNotAssigned(ctx, record, what, field = "assignedTo") {
  if (!ctx.assignedOnly || !record) return;
  const owner = record[field];
  if (owner === ctx.userId) return;
  const verb = ctx.writing ? "change" : "see";
  const setting = ctx.assignedOnlyBecause === "assignedDataOnly"
    ? `"only assigned data" is switched on for your ${CRM_NAME} user`
    : `"${ctx.assignedOnlyBecause}" is marked assigned-only on your ${CRM_NAME} user`;
  throw new Error(
    `Can't ${verb} this one: ${owner ? `it's assigned to user ${owner}` : "it isn't assigned to anyone"}, ` +
      `and you can only ${verb} ${what} assigned to you because ${setting}. ` +
      `Ask an admin to reassign it to you, or to lift that restriction.` +
      (owner ? " Use list_users to see who that is." : "")
  );
}

async function loadContact(ctx, contactId) {
  const data = await ctx.ghl("GET", `/contacts/${encodeURIComponent(contactId)}`);
  const contact = data.contact || data;
  denyIfNotAssigned(ctx, contact, "contacts");
  return contact;
}

async function loadOpportunity(ctx, opportunityId) {
  const data = await ctx.ghl("GET", `/opportunities/${encodeURIComponent(opportunityId)}`);
  const opportunity = data.opportunity || data;
  denyIfNotAssigned(ctx, opportunity, "opportunities");
  return opportunity;
}

async function loadAppointment(ctx, appointmentId) {
  const data = await ctx.ghl("GET", `/calendars/events/appointments/${encodeURIComponent(appointmentId)}`);
  const appointment = data.appointment || data.event || data;
  denyIfNotAssigned(ctx, appointment, "appointments", "assignedUserId");
  return appointment;
}

const CONTACT_FIELDS = {
  firstName: str("First name"),
  lastName: str("Last name"),
  email: str("Email"),
  phone: str("Phone, E.164 format e.g. +14155550123"),
  companyName: str("Company name"),
  tags: { type: "array", items: { type: "string" }, description: "Tags" },
  assignedTo: str("User ID of the owner this contact is assigned to. Look the user up by name or email first; this is an ID, not a name."),
};

function pickContactFields(args) {
  const out = {};
  for (const k of Object.keys(CONTACT_FIELDS)) if (args[k] !== undefined) out[k] = args[k];
  return out;
}

export const TOOLS = [
  // ---------- always available ----------
  {
    name: "whoami",
    permission: null,
    readOnly: true,
    description:
      `Show the signed-in ${CRM_NAME} user, their role, sub-account, and which permissions/tools they have. ` +
      "Also reports which scopes the app itself was granted. Call this when something was refused and the user's " +
      "permissions look correct: a scope missing from the app blocks everyone, and is fixed on the Marketplace app, not on the user.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      const u = ctx.user;
      return {
        user: { id: u.id, name: u.name || [u.firstName, u.lastName].filter(Boolean).join(" "), email: u.email },
        role: u.roles,
        locationId: ctx.locationId,
        locationName: ctx.locationName,
        ...(ctx.multiLocation
          ? {
              connectedSubAccounts: await ctx.listLocations(),
              subAccountNote: "This connection covers several sub-accounts. Pass locationId to choose one; changes always need it.",
            }
          : {}),
        assignedDataOnly: ctx.user.permissions?.assignedDataOnly === true,
        // What HighLevel says, and separately whether this server acts on it. The two differ
        // by default: the restriction is reported but not enforced here, so a user who looks
        // assigned-only below still reaches everything their permissions and scopes allow.
        assignedOnlyDeclaredForViewing: Object.keys(MODULE_SCOPES).filter((m) => declaredAssignedOnly(ctx.user, m, false)),
        assignedOnlyDeclaredForChanging: Object.keys(MODULE_SCOPES).filter((m) => declaredAssignedOnly(ctx.user, m, true)),
        assignedOnlyEnforcedHere: ENFORCING,
        assignedOnlyForViewing: Object.keys(MODULE_SCOPES).filter((m) => assignedOnlyFor(ctx.user, m, false)),
        assignedOnlyForChanging: Object.keys(MODULE_SCOPES).filter((m) => assignedOnlyFor(ctx.user, m, true)),
        scopes: userScopes(u),
        scopesAssignedToOnly: Array.isArray(u.scopesAssignedToOnly) ? u.scopesAssignedToOnly : null,
        enabledPermissions: Object.entries(u.permissions || {}).filter(([, v]) => v === true).map(([k]) => k),
        availableTools: ctx.allowedToolNames,
        catalogOperationsAvailable: await operationCount(u),
        // The app's own scopes, which are a separate gate from everything above: a scope
        // that was never granted blocks everyone, whatever their user permissions say.
        appScopes: await appScopeStatus(),
      };
    },
  },

  // ---------- contacts ----------
  {
    name: "list_locations",
    permission: null,
    readOnly: true,
    description:
      `List the ${CRM_NAME} sub-accounts this connection can work in, with their ids and names. ` +
      "Use it to turn a sub-account the user names into the locationId other tools take.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      const locations = await ctx.listLocations();
      return {
        subAccounts: locations.map((l) => ({ id: l.id, name: l.name, isDefault: l.id === ctx.locationId })),
        default: ctx.locationId,
        note: ctx.multiLocation
          ? "Pass locationId to any tool to pick one. Changes require it: ask the user which sub-account, don't guess."
          : "This connection covers only this sub-account.",
      };
    },
  },
  {
    name: "list_users",
    permission: null,
    readOnly: true,
    description:
      `List the ${CRM_NAME} users in this sub-account, with their IDs, names and emails. ` +
      "Use it to turn a person's name into the user ID that assignedTo takes.",
    inputSchema: { type: "object", properties: { query: str("Filter by name or email") } },
    async run(ctx, a) {
      const data = await ctx.ghl("GET", "/users/", { query: { locationId: ctx.locationId } });
      const wanted = String(a.query || "").trim().toLowerCase();
      const users = (data.users || [])
        .filter((u) => u && u.deleted !== true)
        .map((u) => ({
          id: u.id,
          name: u.name || [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email,
          email: u.email,
          role: u.roles?.role,
          isYou: u.id === ctx.userId,
        }))
        .filter((u) => !wanted || `${u.name} ${u.email}`.toLowerCase().includes(wanted));
      return { users, note: "Pass one of these ids as assignedTo to set who a contact or deal belongs to." };
    },
  },
  {
    name: "search_contacts",
    module: "contacts",
    permission: "contactsEnabled",
    readOnly: true,
    description: "Search contacts in the sub-account by name, email, phone or other text.",
    inputSchema: { type: "object", properties: { query: str("Search text"), limit } },
    async run(ctx, a) {
      const body = { locationId: ctx.locationId, pageLimit: clampLimit(a.limit) };
      if (a.query) body.query = a.query;
      if (ctx.assignedOnly) body.filters = [{ field: "assignedTo", operator: "eq", value: ctx.userId }];
      return keepAssigned(ctx, await ctx.ghl("POST", "/contacts/search", { body }), "contacts");
    },
  },
  {
    name: "get_contact",
    module: "contacts",
    permission: "contactsEnabled",
    readOnly: true,
    description: "Get one contact by ID.",
    inputSchema: { type: "object", properties: { contactId: str("Contact ID") }, required: ["contactId"] },
    async run(ctx, a) {
      return loadContact(ctx, a.contactId);
    },
  },
  {
    name: "create_contact",
    module: "contacts",
    writeScopes: ["contacts.write"],
    permission: "contactsEnabled",
    description: "Create a new contact.",
    inputSchema: { type: "object", properties: CONTACT_FIELDS },
    async run(ctx, a) {
      const body = { locationId: ctx.locationId, ...pickContactFields(a) };
      const owner = ownerFor(ctx, a.assignedTo);
      if (owner) body.assignedTo = owner;
      return ctx.ghl("POST", "/contacts/", { body });
    },
  },
  {
    name: "update_contact",
    module: "contacts",
    writeScopes: ["contacts.write"],
    permission: "contactsEnabled",
    description: "Update fields on an existing contact, including who it is assigned to.",
    inputSchema: {
      type: "object",
      properties: { contactId: str("Contact ID"), ...CONTACT_FIELDS },
      required: ["contactId"],
    },
    async run(ctx, a) {
      await loadContact(ctx, a.contactId);
      const body = pickContactFields(a);
      if (a.assignedTo !== undefined) body.assignedTo = ownerFor(ctx, a.assignedTo);
      return ctx.ghl("PUT", `/contacts/${encodeURIComponent(a.contactId)}`, { body });
    },
  },
  {
    name: "add_contact_note",
    module: "contacts",
    writeScopes: ["contacts.write"],
    permission: "contactsEnabled",
    description: "Add a note to a contact.",
    inputSchema: {
      type: "object",
      properties: {
        contactId: str("Contact ID"),
        note: str("Note text"),
        authorId: str("Who the note is from (user ID from list_users). Defaults to the signed-in user."),
      },
      required: ["contactId", "note"],
    },
    async run(ctx, a) {
      await loadContact(ctx, a.contactId);
      return ctx.ghl("POST", `/contacts/${encodeURIComponent(a.contactId)}/notes`, {
        body: { body: a.note, userId: a.authorId || ctx.userId },
      });
    },
  },
  {
    name: "list_contact_notes",
    module: "contacts",
    permission: "contactsEnabled",
    readOnly: true,
    description: "List the notes on a contact, with their IDs, text and authors. Read this before changing a note.",
    inputSchema: { type: "object", properties: { contactId: str("Contact ID") }, required: ["contactId"] },
    async run(ctx, a) {
      await loadContact(ctx, a.contactId);
      return ctx.ghl("GET", `/contacts/${encodeURIComponent(a.contactId)}/notes`);
    },
  },
  {
    name: "update_contact_note",
    module: "contacts",
    writeScopes: ["contacts.write"],
    permission: "contactsEnabled",
    description: "Change a note on a contact. Only the fields you pass are touched.",
    inputSchema: {
      type: "object",
      properties: {
        contactId: str("Contact ID"),
        noteId: str("Note ID, from list_contact_notes"),
        note: str("New note text"),
        authorId: str("Who the note is from (user ID from list_users)"),
      },
      required: ["contactId", "noteId"],
    },
    async run(ctx, a) {
      await loadContact(ctx, a.contactId);
      const body = {};
      if (a.note !== undefined) body.body = a.note;
      if (a.authorId !== undefined) body.userId = a.authorId;
      if (!Object.keys(body).length) throw new Error("Nothing to change: pass note or authorId.");
      return ctx.ghl("PUT", `/contacts/${encodeURIComponent(a.contactId)}/notes/${encodeURIComponent(a.noteId)}`, { body });
    },
  },
  {
    name: "delete_contact_note",
    module: "contacts",
    writeScopes: ["contacts.write"],
    permission: "contactsEnabled",
    destructive: true,
    description: "Delete a note from a contact. This can't be undone -- check with the user first.",
    inputSchema: {
      type: "object",
      properties: { contactId: str("Contact ID"), noteId: str("Note ID, from list_contact_notes") },
      required: ["contactId", "noteId"],
    },
    async run(ctx, a) {
      await loadContact(ctx, a.contactId);
      return ctx.ghl("DELETE", `/contacts/${encodeURIComponent(a.contactId)}/notes/${encodeURIComponent(a.noteId)}`);
    },
  },

  // ---------- tasks ----------
  // Tasks hang off a contact: there is no endpoint that puts one on a company or a deal, and
  // searching them across the sub-account is a different scope the app has to be granted.
  {
    name: "list_contact_tasks",
    module: "contacts",
    permission: "contactsEnabled",
    readOnly: true,
    description: "List the tasks on a contact, with their IDs, due dates, owners and whether they're done.",
    inputSchema: { type: "object", properties: { contactId: str("Contact ID") }, required: ["contactId"] },
    async run(ctx, a) {
      await loadContact(ctx, a.contactId);
      return ctx.ghl("GET", `/contacts/${encodeURIComponent(a.contactId)}/tasks`);
    },
  },
  {
    name: "create_contact_task",
    module: "contacts",
    writeScopes: ["contacts.write"],
    permission: "contactsEnabled",
    description: "Add a task to a contact, due at a given time and owned by whoever you name.",
    inputSchema: {
      type: "object",
      properties: {
        contactId: str("Contact ID"),
        title: str("What the task is"),
        dueDate: str("When it's due, ISO 8601, e.g. 2026-11-25T11:00:00Z"),
        body: str("Longer description"),
        assignedTo: str("Who it's for (user ID from list_users). Defaults to the signed-in user."),
        completed: { type: "boolean", description: "Create it already done. Defaults to false." },
      },
      required: ["contactId", "title", "dueDate"],
    },
    async run(ctx, a) {
      await loadContact(ctx, a.contactId);
      return ctx.ghl("POST", `/contacts/${encodeURIComponent(a.contactId)}/tasks`, {
        body: {
          title: a.title,
          dueDate: a.dueDate,
          completed: a.completed === true,
          ...(a.body !== undefined ? { body: a.body } : {}),
          // Unlike a contact, a task with no owner has nobody to do it, so it falls to
          // whoever is asking rather than being left unassigned.
          assignedTo: a.assignedTo || ctx.userId,
        },
      });
    },
  },
  {
    name: "update_contact_task",
    module: "contacts",
    writeScopes: ["contacts.write"],
    permission: "contactsEnabled",
    description:
      "Change a task on a contact: retitle it, move its due date, hand it to someone else, " +
      "or mark it done with completed: true. Only the fields you pass are touched.",
    inputSchema: {
      type: "object",
      properties: {
        contactId: str("Contact ID"),
        taskId: str("Task ID, from list_contact_tasks"),
        title: str("New title"),
        dueDate: str("New due date, ISO 8601"),
        body: str("New description"),
        assignedTo: str("Hand it to this user (user ID from list_users)"),
        completed: { type: "boolean", description: "true marks it done, false reopens it" },
      },
      required: ["contactId", "taskId"],
    },
    async run(ctx, a) {
      await loadContact(ctx, a.contactId);
      const body = {};
      for (const f of ["title", "dueDate", "body", "assignedTo"]) if (a[f] !== undefined) body[f] = a[f];
      if (a.completed !== undefined) body.completed = a.completed === true;
      if (!Object.keys(body).length) {
        throw new Error("Nothing to change: pass title, dueDate, body, assignedTo or completed.");
      }
      return ctx.ghl("PUT", `/contacts/${encodeURIComponent(a.contactId)}/tasks/${encodeURIComponent(a.taskId)}`, { body });
    },
  },
  {
    name: "delete_contact_task",
    module: "contacts",
    writeScopes: ["contacts.write"],
    permission: "contactsEnabled",
    destructive: true,
    description:
      "Delete a task from a contact. This can't be undone -- check with the user first. " +
      "To close a task without losing it, use update_contact_task with completed: true instead.",
    inputSchema: {
      type: "object",
      properties: { contactId: str("Contact ID"), taskId: str("Task ID, from list_contact_tasks") },
      required: ["contactId", "taskId"],
    },
    async run(ctx, a) {
      await loadContact(ctx, a.contactId);
      return ctx.ghl("DELETE", `/contacts/${encodeURIComponent(a.contactId)}/tasks/${encodeURIComponent(a.taskId)}`);
    },
  },

  // ---------- opportunities ----------
  {
    name: "list_pipelines",
    module: "opportunities",
    permission: "opportunitiesEnabled",
    readOnly: true,
    description: "List opportunity pipelines and their stages.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      return ctx.ghl("GET", "/opportunities/pipelines", { query: { locationId: ctx.locationId } });
    },
  },
  {
    name: "search_opportunities",
    module: "opportunities",
    permission: "opportunitiesEnabled",
    readOnly: true,
    description: "Search opportunities (deals), optionally by text, pipeline or status.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Search text"),
        pipelineId: str("Pipeline ID"),
        status: { type: "string", enum: ["open", "won", "lost", "abandoned", "all"] },
        limit,
      },
    },
    async run(ctx, a) {
      const data = await ctx.ghl("GET", "/opportunities/search", {
        query: {
          location_id: ctx.locationId,
          q: a.query,
          pipeline_id: a.pipelineId,
          status: a.status,
          limit: clampLimit(a.limit),
          assigned_to: ctx.assignedOnly ? ctx.userId : undefined,
        },
      });
      return keepAssigned(ctx, data, "opportunities");
    },
  },
  {
    name: "create_opportunity",
    module: "opportunities",
    writeScopes: ["opportunities.write"],
    permission: "opportunitiesEnabled",
    description: "Create an opportunity (deal) for a contact in a pipeline stage, with its custom fields if you have them.",
    inputSchema: {
      type: "object",
      properties: {
        name: str("Opportunity name"),
        pipelineId: str("Pipeline ID"),
        pipelineStageId: str("Stage ID"),
        contactId: str("Contact ID"),
        monetaryValue: num("Deal value"),
        assignedTo: str("User ID of the owner this deal is assigned to. Look the user up by name or email first; this is an ID, not a name."),
        customFields: CUSTOM_FIELDS_SCHEMA,
      },
      required: ["name", "pipelineId", "pipelineStageId", "contactId"],
    },
    async run(ctx, a) {
      if (ctx.assignedOnly) await loadContact(ctx, a.contactId);
      return ctx.ghl("POST", "/opportunities/", {
        body: {
          locationId: ctx.locationId,
          name: a.name,
          pipelineId: a.pipelineId,
          pipelineStageId: a.pipelineStageId,
          contactId: a.contactId,
          monetaryValue: a.monetaryValue,
          status: "open",
          ...(() => {
            const cf = customFieldsFor(a.customFields);
            return cf ? { customFields: cf } : {};
          })(),
          ...(() => {
            const owner = ownerFor(ctx, a.assignedTo);
            return owner ? { assignedTo: owner } : {};
          })(),
        },
      });
    },
  },
  {
    name: "update_opportunity",
    module: "opportunities",
    writeScopes: ["opportunities.write"],
    permission: "opportunitiesEnabled",
    description:
      "Update an opportunity (deal): rename it, move it to another pipeline stage, set its value or status, " +
      "change who it is assigned to, or set its custom fields.",
    inputSchema: {
      type: "object",
      properties: {
        opportunityId: str("Opportunity ID"),
        name: str("Opportunity name"),
        pipelineId: str("Pipeline ID, when moving it to another pipeline"),
        pipelineStageId: str("Stage ID, to move the deal to another stage"),
        monetaryValue: num("Deal value"),
        status: { type: "string", enum: ["open", "won", "lost", "abandoned"], description: "Deal status" },
        assignedTo: str("User ID of the owner this deal is assigned to. Look the user up by name or email first; this is an ID, not a name."),
        customFields: CUSTOM_FIELDS_SCHEMA,
      },
      required: ["opportunityId"],
    },
    async run(ctx, a) {
      const current = await loadOpportunity(ctx, a.opportunityId);
      const body = {};
      for (const k of ["name", "pipelineId", "pipelineStageId", "monetaryValue", "status"]) {
        if (a[k] !== undefined) body[k] = a[k];
      }
      if (a.assignedTo !== undefined) body.assignedTo = ownerFor(ctx, a.assignedTo);
      const customFields = customFieldsFor(a.customFields);
      if (customFields) body.customFields = customFields;
      if (!Object.keys(body).length) throw new Error("Nothing to change: pass at least one field to update.");
      // HighLevel wants the pipeline on a stage move, even when it isn't changing.
      if (body.pipelineStageId && !body.pipelineId && current.pipelineId) body.pipelineId = current.pipelineId;
      return ctx.ghl("PUT", `/opportunities/${encodeURIComponent(a.opportunityId)}`, { body });
    },
  },

  // ---------- conversations ----------
  {
    name: "search_conversations",
    module: "conversations",
    permission: "conversationsEnabled",
    readOnly: true,
    description: "Search conversations, optionally for one contact.",
    inputSchema: { type: "object", properties: { contactId: str("Contact ID"), query: str("Search text"), limit } },
    async run(ctx, a) {
      const data = await ctx.ghl("GET", "/conversations/search", {
        query: {
          locationId: ctx.locationId,
          contactId: a.contactId,
          query: a.query,
          limit: clampLimit(a.limit),
          assignedTo: ctx.assignedOnly ? ctx.userId : undefined,
        },
      });
      return keepAssigned(ctx, data, "conversations");
    },
  },
  {
    name: "get_conversation_messages",
    module: "conversations",
    permission: "conversationsEnabled",
    readOnly: true,
    description: "Get recent messages in a conversation.",
    inputSchema: {
      type: "object",
      properties: { conversationId: str("Conversation ID"), limit },
      required: ["conversationId"],
    },
    async run(ctx, a) {
      const id = encodeURIComponent(a.conversationId);
      if (ctx.assignedOnly) {
        const conv = await ctx.ghl("GET", `/conversations/${id}`);
        denyIfNotAssigned(ctx, conv.conversation || conv, "conversations");
      }
      return ctx.ghl("GET", `/conversations/${id}/messages`, { query: { limit: clampLimit(a.limit) } });
    },
  },
  {
    name: "send_message",
    module: "conversations",
    writeScopes: ["conversations/message.write","conversations.write"],
    permission: "conversationsEnabled",
    description: "Send an SMS or email to a contact.",
    inputSchema: {
      type: "object",
      properties: {
        contactId: str("Contact ID"),
        type: { type: "string", enum: ["SMS", "Email"] },
        message: str("Message text"),
        subject: str("Email subject (Email only)"),
      },
      required: ["contactId", "type", "message"],
    },
    async run(ctx, a) {
      if (ctx.assignedOnly) await loadContact(ctx, a.contactId);
      const body = { type: a.type, contactId: a.contactId, message: a.message };
      if (a.type === "Email") {
        body.subject = a.subject || "(no subject)";
        body.html = a.message;
      }
      return ctx.ghl("POST", "/conversations/messages", { body });
    },
  },

  // ---------- calendars ----------
  {
    name: "list_calendars",
    module: "calendars",
    permission: "appointmentsEnabled",
    readOnly: true,
    description: "List calendars in the sub-account.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      return ctx.ghl("GET", "/calendars/", { query: { locationId: ctx.locationId } });
    },
  },
  {
    name: "get_calendar_events",
    module: "calendars",
    permission: "appointmentsEnabled",
    readOnly: true,
    description: "List appointments between two dates (ISO 8601) for a calendar, or your own if no calendar is given.",
    inputSchema: {
      type: "object",
      properties: {
        startTime: str("Start, ISO 8601 e.g. 2026-11-10T00:00:00Z"),
        endTime: str("End, ISO 8601"),
        calendarId: str("Calendar ID (optional)"),
      },
      required: ["startTime", "endTime"],
    },
    async run(ctx, a) {
      const start = Date.parse(a.startTime);
      const end = Date.parse(a.endTime);
      if (Number.isNaN(start) || Number.isNaN(end)) throw new Error("startTime and endTime must be ISO 8601 dates");
      const byUser = ctx.assignedOnly || !a.calendarId;
      const data = await ctx.ghl("GET", "/calendars/events", {
        query: {
          locationId: ctx.locationId,
          startTime: start,
          endTime: end,
          calendarId: byUser ? undefined : a.calendarId,
          userId: byUser ? ctx.userId : undefined,
        },
      });
      return keepAssigned(ctx, data, "events", "assignedUserId");
    },
  },
  {
    name: "create_appointment",
    module: "calendars",
    writeScopes: ["calendars/events.write"],
    permission: "appointmentsEnabled",
    description: "Book an appointment on a calendar for a contact.",
    inputSchema: {
      type: "object",
      properties: {
        calendarId: str("Calendar ID. Use list_calendars to find it."),
        contactId: str("Contact ID the appointment is for."),
        startTime: str("Start, ISO 8601 with offset e.g. 2026-11-20T09:00:00+00:00"),
        endTime: str("End, ISO 8601. Left out, the calendar's own slot length decides."),
        title: str("Title shown on the calendar"),
        assignedUserId: str("User ID of the owner. Look the user up by name or email first; this is an ID, not a name."),
        address: str("Where it takes place, or a meeting link"),
        appointmentStatus: str("One of: new, confirmed, cancelled, showed, noshow, invalid"),
      },
      required: ["calendarId", "contactId", "startTime"],
    },
    async run(ctx, a) {
      const body = {
        locationId: ctx.locationId,
        calendarId: a.calendarId,
        contactId: a.contactId,
        startTime: a.startTime,
      };
      for (const k of ["endTime", "title", "address", "appointmentStatus"]) {
        if (a[k] !== undefined) body[k] = a[k];
      }
      const owner = ownerFor(ctx, a.assignedUserId);
      if (owner) body.assignedUserId = owner;
      return ctx.ghl("POST", "/calendars/events/appointments", { body });
    },
  },
  {
    name: "update_appointment",
    module: "calendars",
    writeScopes: ["calendars/events.write"],
    permission: "appointmentsEnabled",
    // Cancelling is a status change, not a delete: it is what a rep means, it keeps the
    // record, and GHL can still notify the contact. Hard deletion stays in the catalog.
    description: 'Reschedule, reassign, rename or cancel an appointment. To cancel one, set appointmentStatus to "cancelled".',
    inputSchema: {
      type: "object",
      properties: {
        appointmentId: str("Appointment (event) ID"),
        startTime: str("New start, ISO 8601 with offset"),
        endTime: str("New end, ISO 8601"),
        title: str("Title shown on the calendar"),
        appointmentStatus: str("One of: new, confirmed, cancelled, showed, noshow, invalid"),
        assignedUserId: str("User ID of the owner this appointment is assigned to. Look the user up by name or email first; this is an ID, not a name."),
        address: str("Where it takes place, or a meeting link"),
        calendarId: str("Move it to another calendar"),
      },
      required: ["appointmentId"],
    },
    async run(ctx, a) {
      await loadAppointment(ctx, a.appointmentId);
      const body = {};
      for (const k of ["startTime", "endTime", "title", "appointmentStatus", "address", "calendarId"]) {
        if (a[k] !== undefined) body[k] = a[k];
      }
      if (a.assignedUserId !== undefined) body.assignedUserId = ownerFor(ctx, a.assignedUserId);
      if (!Object.keys(body).length) throw new Error("Nothing to change: pass at least one field to update.");
      return ctx.ghl("PUT", `/calendars/events/appointments/${encodeURIComponent(a.appointmentId)}`, { body });
    },
  },

  // ---------- Support Hub: records in the Deal Hub, not HighLevel (see support.js) ----------
  ...SUPPORT_TOOLS,

  // ---------- Deal Hub: the Operations hub, bookings ↔ jobs and deals (see dealhub.js) ----------
  ...DEALHUB_TOOLS,

  // ---------- everything else in the HighLevel API (see operations.js) ----------
  ...OPERATION_TOOLS,
];

/** Is this tool allowed for this HighLevel user? */
export function isAllowed(tool, user) {
  // Support Hub: offered once the Deal Hub is configured; the Deal Hub decides each call (support.js).
  if (tool.feature === "support" && !supportHubAllowed()) return false;
  // Deal Hub: the same; the Deal Hub refuses anyone the Operations hub is off for (dealhub.js).
  if (tool.feature === "dealhub" && !dealHubAllowed()) return false;
  if (!tool.permission) return true;
  if (user?.permissions?.[tool.permission] !== true) return false;
  // View-only: a tool that changes data needs one of its write scopes, when HighLevel
  // gives us the user's scope list. (No list = older role setup: module permission decides.)
  const scopes = userScopes(user);
  if (tool.writeScopes && scopes && scopes.length) return tool.writeScopes.some((s) => scopes.includes(s));
  return true;
}

/** Why a tool isn't allowed, for the error message. */
export function deniedReason(tool, user) {
  if (tool.feature === "support" && !supportHubAllowed()) return "Support Hub set up on this connector";
  if (tool.feature === "dealhub" && !dealHubAllowed()) return "the Deal Hub set up on this connector";
  if (tool.permission && user?.permissions?.[tool.permission] !== true) return `the "${tool.permission}" permission`;
  if (tool.writeScopes) return `edit access (${tool.writeScopes.join(" or ")})`;
  return "access";
}
