// Explicit MCP identity wins over the display name, including on historical calls.
export function paseoTool({ mcp, name }: { mcp?: unknown; name?: unknown }) {
  if (mcp != null) {
    return typeof mcp === "object" && "server" in mcp && mcp.server === "paseo" &&
      "tool" in mcp && typeof mcp.tool === "string" ? mcp.tool : undefined;
  }
  return typeof name === "string" ? name.replace(/^(?:paseo[._]|mcp__paseo__)/, "") : undefined;
}
