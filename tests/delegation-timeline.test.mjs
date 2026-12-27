import assert from "node:assert/strict";
import { test } from "node:test";
import { delegationTimeline } from "../client/delegation-timeline.ts";

test("only a confirmed initial tool call renders a linked delegation receipt", () => {
  const item = { type: "tool_call", callId: "host-id", name: "paseo.bot_delegate", status: "completed", error: null,
    detail: { type: "unknown", input: { target: "@小保安.bot", task: "review" },
      output: { structuredContent: { status: "started", targetName: "小保安", agentId: "child" } } } };
  assert.deepEqual(delegationTimeline.transform({ item, phase: "complete" }),
    { items: [{ type: "plugin", kind: "bot-delegation-started", version: 1, data: { name: "小保安", agentId: "child" } }] });
  assert.equal(delegationTimeline.transform({ item, phase: "streaming" }), undefined);
  for (const detail of [
    { ...item.detail, input: { retryTaskId: "prior" } },
    { ...item.detail, output: { structuredContent: { status: "confirming", targetName: "小保安", agentId: "child" } } },
  ]) {
    assert.equal(delegationTimeline.transform({ item: { ...item, detail }, phase: "complete" }), undefined);
  }
});

test("a remote delegation opens the run on its own host", () => {
  const item = { type: "tool_call", name: "bot_delegate", status: "completed",
    detail: { input: { target: "Artist", task: "Draw" }, output: { structuredContent: {
      status: "started", hostId: "home", agentId: "child", targetName: "Artist",
    } } } };
  assert.equal(delegationTimeline.transform({ item, phase: "complete" }).items[0].data.hostId, "home");
});
