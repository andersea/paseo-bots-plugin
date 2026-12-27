import { defineAgentTool as define } from "@getpaseo/plugin/server";
export * from "@getpaseo/plugin/server";

export const tools = [];

export function defineAgentTool(definition) {
  const tool = define(definition);
  tools.push(tool);
  return tool;
}
