import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { connectInput, meetingOps } from "./connect-agent.ts";

type Feature = "meetings" | "chatMail";
type Enabled = (feature: Feature) => Promise<boolean>;
const queryOps = new Set([
  "bot_mem_ls", "bot_mem_search", "bot_mem_overview", "bot_mem_read", "bot_read_skill",
  "bot_delegation_status", "team_history", "mail_search", "mail_read", "mail_read_current", "meeting_read",
]);
const error = (text: string) => ({ isError: true, text });

// Only the operations selected by the server for this session are reachable.
// Management operations that can also mutate state always use the action entry.
export function sessionTools(operations: AgentToolDefinition[], enabled: Enabled) {
  const direct: AgentToolDefinition[] = [];
  const routes = new Map<string, AgentToolDefinition>();
  for (const operation of operations) {
    // The host's delegation instructions and historical receipts use these exact names.
    if (operation.name === "bot_list" || operation.name === "bot_delegate") direct.push(operation);
    else {
      routes.set(operation.name, operation);
      if (operation.name === "bot_connect") for (const op of meetingOps.keys()) routes.set(op, operation);
    }
  }
  function entry(query: boolean) {
    const name = query ? "bot_query" : "bot_action";
    const choices = [...routes.keys()].filter(op => queryOps.has(op) === query);
    if (query) choices.push("help");
    if (!choices.length) return;
    const input = z.strictObject({ op: z.enum(choices), args: z.record(z.string(), z.unknown()).optional() });
    direct.push(defineAgentTool({
      name, input,
      description: query
        ? 'Read via op and args. Get fields for any operation with op=help, args={"op":"name"}. Add args.action for a subaction.'
        : 'Use the listed names as op, with parameters in args. Get details via bot_query help. Never approve pending actions for the user.',
      async execute(raw, context) {
        const parsed = input.safeParse(raw);
        if (!parsed.success) return error("OPERATION_UNAVAILABLE");
        const { op, args = {} } = parsed.data;
        const help = op === "help";
        const key = help ? args.op : op;
        if (typeof key !== "string") return error("OPERATION_REQUIRED");
        const operation = routes.get(key);
        if (!operation) return error("OPERATION_UNAVAILABLE");
        const meeting = meetingOps.get(key);
        const control = meeting ? key : key === "bot_connect" && args.app === "minutes" ? args.action : undefined;
        if ((control === "meeting_start" || control === "meeting_status") && !await enabled("meetings"))
          return error("FEATURE_DISABLED: meetings");
        if ((key.startsWith("mail") || (key === "bot_tasks" && isMailChange(args.change))) &&
            !await enabled("chatMail")) return error("FEATURE_DISABLED: chatMail");
        if (help) return describe(operation, key, args.action);
        const result = (meeting ?? operation).input.safeParse(args);
        if (!result.success) {
          const fields = result.error.issues.slice(0, 4).map(i => i.path.join(".") || i.code);
          return error("INVALID_ARGUMENTS: " + fields.join(", ") + ". Use bot_query help for " + op);
        }
        return operation.execute(meeting ? { ...args, app: "minutes", action: key } : result.data, context);
      },
    }));
  }
  if (routes.size) { entry(true); entry(false); }
  return direct;
}

function describe(operation: AgentToolDefinition, op: string, action: unknown) {
  const meeting = meetingOps.get(op);
  const detail = { tool: queryOps.has(op) ? "bot_query" : "bot_action", op,
    description: (meeting ?? operation).description };
  let schema = meeting?.input ?? (op === "bot_connect" ? connectInput : operation.input);
  const change = schema instanceof z.ZodObject && schema.shape.change;
  if (schema instanceof z.ZodObject && change instanceof z.ZodDiscriminatedUnion) {
    const variants = change.options.filter(option => option instanceof z.ZodObject);
    if (action === undefined) return { structuredContent: { ...detail, actions: variants.map(v => v.shape.action.value),
      usage: "Repeat help with args.action for that change's fields." } };
    const variant = variants.find(v => v.shape.action.safeParse(action).success);
    if (!variant) return error("ACTION_UNAVAILABLE");
    schema = schema.extend({ change: variant });
  }
  return { structuredContent: { ...detail, input: z.toJSONSchema(schema, { io: "input" }) } };
}

function isMailChange(change: unknown) {
  return !!change && typeof change === "object" && "action" in change && typeof change.action === "string" &&
    ["prepare_mail_event", "list_mail_connections", "list_mail_actions"].includes(change.action);
}
