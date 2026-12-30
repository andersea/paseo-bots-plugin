# Common mistakes

## Exposing a union at the root of a tool input schema

A provider can validate every tool before processing the first prompt. A single incompatible input schema can block the whole session, even when the user never calls that tool. Both Zod unions and discriminated unions can produce this problem when converted to JSON Schema.

For every new or changed tool, inspect the serialized input schema. Use an object at the root without top-level `oneOf`, `anyOf` or `allOf`. Keep action-specific requirements and mutually exclusive fields in the runtime parser. Check that valid inputs still work and invalid combinations fail before execution.

Run `node --experimental-strip-types --test tests/agent-scope.test.mjs tests/mail-review.test.mjs` to check built-in tool schemas and mailbox validation. [Issue #164](https://github.com/zwmmm/paseo-bots-plugin/issues/164) covers the Kiro ACP failure involving `mailbox_manage` and `mail_mark_read`.

## Treating a stored main chat ID as a live delivery target

An archived or deleted chat can remain bound until another chat takes over. Background results and launch failures can arrive before anyone opens the sidebar. Resolve the target inside the same queue as chat creation, check Bot ownership and private MCP eligibility, and use the normal creation and binding path when no eligible chat remains. Keep the run ID stable across retries and check the saved target's timeline before appending again.

Run `node --experimental-strip-types --test tests/schedule-main-chat.test.mjs` to verify concurrent results, unavailable targets, and failures before and after the host writes a card.
