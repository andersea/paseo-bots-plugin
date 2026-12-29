# Common mistakes

## Rebuilding large dependency graphs on every plugin load

Paseo checks imports and bundles both entry points when loading a directory plugin. Direct runtime imports of a large SDK, mail client or parser can bring hundreds of files back into that work. Re-export the required values through the corresponding client or server dependency entry point. Keep type imports separate, keep host modules external and preserve the SDK's protocol validation.

Run `npm run prepare` and `node --test tests/plugin-build.test.mjs` to check both input budgets and the server size. For timing, run the installed host's `compileDirectoryPlugin` on clean production installs in fresh processes. Compare wall time and CPU time on the same machine. Measure preparation separately.

## Exposing a union at the root of a tool input schema

A provider can validate every tool before processing the first prompt. A single incompatible input schema can block the whole session, even when the user never calls that tool. Both Zod unions and discriminated unions can produce this problem when converted to JSON Schema.

For every new or changed tool, inspect the serialized input schema. Use an object at the root without top-level `oneOf`, `anyOf` or `allOf`. Keep action-specific requirements and mutually exclusive fields in the runtime parser. Check that valid inputs still work and invalid combinations fail before execution.

Run `node --experimental-strip-types --test tests/agent-scope.test.mjs tests/mail-review.test.mjs` to check built-in tool schemas and mailbox validation. [Issue #164](https://github.com/zwmmm/paseo-bots-plugin/issues/164) covers the Kiro ACP failure involving `mailbox_manage` and `mail_mark_read`.

## Blocking one audio source on another

A silent frame still advances the capture clock. Missing callbacks do not. Waiting for another frame to finish a stalled source can hold up every later utterance on a shared recognizer. Flush partial PCM, release the pending sentence on the watchdog signal and measure the missing interval from capture timestamps when the source returns. Keep the other track running. Run `node --experimental-strip-types --test tests/doubao.test.mjs` to check overlap, stalled input, partial frames, queue limits and recovery.

Let each recovery attempt wait for its first frame or a deadline before rebuilding the same source. Replacing a pending stream at every poll can keep slow devices offline indefinitely.

## Losing the verified prefix after a failed append

A partial write to a transcript or its index must not invalidate the earlier committed rows. Use explicit positions, advance the committed cursor only after both writes succeed and keep a bounded retry batch. Never cite uncommitted display text. Run `node --experimental-strip-types --test tests/meeting-transcript.test.mjs` to exercise disk pressure and recovery.

## Dropping queued frames on stop

Immediately killing a producer can discard frames it has already captured. Close its input, stop capture, drain queued output and wait for exit with a bounded timeout before finalizing the recognizer. Keep revocation immediate. Sample process memory asynchronously so measurement does not block stream consumption. Verify with the synthetic replay in the Agent guide, ending during speech and comparing each last source timestamp against the stop time.

## Mistaking a blocked worker for slow recognition

A native helper that repeatedly writes to an undrained pipe can stall after a predictable number of calls. Nonblocking mode on the read end does not protect the writer. Keep each pointer probe independent, bound its write to one byte and close both descriptors. Reproduce with full utterances without memory sampling and check where the worker waits. A signal sent by a deadline handler is distinct from a spontaneous exit. Track the initiating failure separately from the eventual exit code or signal. Never log protocol bodies, PCM or transcript text.

Run `node --experimental-strip-types --test tests/doubao-worker.test.mjs` for failure classification and the [Agent guide](agent-guide.md#local-chinese-meetings) soak for single-process acceptance. Count launches as well as sampled PIDs. Keep intentional fault injection out of the memory run.
