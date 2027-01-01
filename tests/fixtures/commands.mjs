import { writeFile } from "node:fs/promises";

// A shebang cannot quote an interpreter path. Workers may also run without PATH.
export async function writeNodeCommand(path, source) {
  await writeFile(path + ".cjs", source);
  const node = process.execPath.replaceAll("'", "'\\''");
  await writeFile(path, `#!/bin/sh\nexec '${node}' "$0.cjs" "$@"\n`, { mode: 0o700 });
}
