import { defineAgentTool as define } from "@getpaseo/plugin/server";
export * from "@getpaseo/plugin/server";

export const tools = [];

export function defineAgentTool(definition) {
  const tool = define(definition);
  tools.push(tool);
  return tool;
}

// Exercise the exact public route and its session-specific operation enum.
export function operations(request) {
  return request.tools.flatMap(tool => ["bot_query", "bot_action"].includes(tool.name)
    ? tool.input.shape.op.options.filter(op => op !== "help") : [tool.name]);
}

export function operation(request, op) {
  const entry = request.tools.find(tool => tool.name === op ||
    (["bot_query", "bot_action"].includes(tool.name) && tool.input.shape.op.options.includes(op)));
  if (!entry || entry.name === op) return entry;
  return {
    name: op, input: tools.find(tool => tool.name === op)?.input,
    execute: (args, context) => entry.execute(entry.input.parse({ op, args }), context),
  };
}
