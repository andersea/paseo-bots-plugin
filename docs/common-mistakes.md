# Common mistakes

## Exposing a union at the root of a tool input schema

A provider can validate every tool before processing the first prompt. A single incompatible input schema can block the whole session, even when the user never calls that tool. Both Zod unions and discriminated unions can produce this problem when converted to JSON Schema.

For every new or changed tool, inspect the serialized input schema. Use an object at the root without top-level `oneOf`, `anyOf` or `allOf`. Keep action-specific requirements and mutually exclusive fields in the runtime parser. Check that valid inputs still work and invalid combinations fail before execution.

Run `node --experimental-strip-types --test tests/agent-scope.test.mjs tests/mail-review.test.mjs` to check built-in tool schemas and mailbox validation. [Issue #164](https://github.com/zwmmm/paseo-bots-plugin/issues/164) covers the Kiro ACP failure involving `mailbox_manage` and `mail_mark_read`.

## Rejecting independent operations as a single batch

When a helper returns independent actions, validating every item as part of the envelope can discard valid work. Check the batch shape and size first, then validate each action before applying it. Keep prompt constraints aligned with the schema and log only field names for rejected items. For [#170](https://github.com/zwmmm/paseo-bots-plugin/issues/170), run `node --experimental-strip-types --test tests/memory-tools.test.mjs` to verify mixed, invalid and oversized responses.

## Replacing full records from summaries

An automatic update or merge can lose details when the helper sees only a summary. Supply the complete replacement field from the same revision, instruct the helper to preserve unaffected details and reject replacements when the field was omitted. Apply this check to any summary-driven full-record write. The [#170 follow-up](https://github.com/zwmmm/paseo-bots-plugin/issues/170#issuecomment-8212632675) is covered by the automatic update and merge cases in `node --experimental-strip-types --test tests/memory-tools.test.mjs`.

## Treating a stored main chat ID as a live delivery target

An archived or deleted chat can remain bound until another chat takes over. Background results and launch failures can arrive before anyone opens the sidebar. Resolve the target inside the same queue as chat creation, check Bot ownership and private MCP eligibility, and use the normal creation and binding path when no eligible chat remains. Keep the run ID stable across retries and check the saved target's timeline before appending again.

Run `node --experimental-strip-types --test tests/schedule-main-chat.test.mjs` to verify concurrent results, unavailable targets, and failures before and after the host writes a card.

## Passing undefined fields to JSON settings

Clearing a model, thinking level, or mode can leave explicit `undefined` fields in a selection. Optional schema fields can retain those keys, which the host rejects when validating a JSON write. Omit unset fields at the settings boundary for both immediate and queued saves. Preserve explicit values such as `false` and `null`.

For [Issue #169](https://github.com/zwmmm/paseo-bots-plugin/issues/169), run `node --experimental-strip-types --test tests/memory-tools.test.mjs` to check the host write contract. Select a custom memory extraction model and reload settings to verify the provider and model persist.
