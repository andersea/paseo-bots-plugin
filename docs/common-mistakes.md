# Common mistakes

## Exposing a union at the root of a tool input schema

A provider can validate every tool before processing the first prompt. A single incompatible input schema can block the whole session, even when the user never calls that tool. Both Zod unions and discriminated unions can produce this problem when converted to JSON Schema.

For every new or changed tool, inspect the serialized input schema. Use an object at the root without top-level `oneOf`, `anyOf` or `allOf`. Keep action-specific requirements and mutually exclusive fields in the runtime parser. Check that valid inputs still work and invalid combinations fail before execution.

Run `node --experimental-strip-types --test tests/agent-scope.test.mjs tests/mail-review.test.mjs` to check built-in tool schemas and mailbox validation. [Issue #164](https://github.com/zwmmm/paseo-bots-plugin/issues/164) covers the Kiro ACP failure involving `mailbox_manage` and `mail_mark_read`.

## Rejecting independent operations as a single batch

When a helper returns independent actions, validating every item as part of the envelope can discard valid work. Check the batch shape and size first, then validate each action before applying it. Keep prompt constraints aligned with the schema and log only field names for rejected items. For [#170](https://github.com/zwmmm/paseo-bots-plugin/issues/170), run `node --experimental-strip-types --test tests/memory-tools.test.mjs` to verify mixed, invalid and oversized responses.

## Replacing full records from summaries

An automatic update or merge can lose details when the helper sees only a summary. Supply the complete replacement field from the same revision, instruct the helper to preserve unaffected details and reject replacements when the field was omitted. Apply this check to any summary-driven full-record write. The [#170 follow-up](https://github.com/zwmmm/paseo-bots-plugin/issues/170#issuecomment-8212632675) is covered by the automatic update and merge cases in `node --experimental-strip-types --test tests/memory-tools.test.mjs`.
