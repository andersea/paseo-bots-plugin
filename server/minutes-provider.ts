import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { defaultMinutesLanguage } from "../shared/minutes-language.ts";
import type { ConnectProvider } from "./connect-provider.ts";

const bundledMinutes = "/Applications/Minutes.app/Contents/MacOS/minutes";
const execute = promisify(execFile);

export function createMinutesCli({ replay, onDisconnect }: { replay?: string; onDisconnect(): Promise<void> }) {
  const simulated = Boolean(replay && isAbsolute(replay) && replay !== bundledMinutes);
  const executable = simulated ? replay! : bundledMinutes;
  async function command(args: string[], signal?: AbortSignal, env = process.env) {
    const { stdout } = await execute(executable, args, { timeout: 2500, maxBuffer: 1024 * 1024, signal, env });
    return stdout;
  }
  async function version(signal?: AbortSignal) {
    const [output, transcript, events] = await Promise.all([
      command(["--version"], signal), command(["transcript", "--help"], signal), command(["events", "--help"], signal),
    ]);
    if (!/^minutes \d+\.\d+\.\d+/m.test(output) || !transcript.includes("--status") || !events.includes("--since-seq")) {
      throw new Error("unsupported");
    }
    return output.split(/\r?\n/u, 1)[0]!;
  }

  const provider: ConnectProvider = {
    async inspect({ signal }) {
      if (!simulated && process.platform !== "darwin") return "platform_unsupported";
      try {
        await access(executable, constants.X_OK);
        await version(signal);
        return "ready";
      } catch {
        return "install_required";
      }
    },
    async authorize({ signal, commit }) {
      await commit({ kind: "minutes", account: await version(signal), language: defaultMinutesLanguage });
    },
    async tools() { return []; },
    async read() { throw new Error("CONNECT_TOOL_DENIED"); },
    async dispose() { await onDisconnect(); },
  };

  const data = process.env.MINUTES_DATA_DIR;
  const root = simulated ? process.env.PASEO_BOTS_MINUTES_REPLAY_DIR! :
    data && isAbsolute(data) ? data : join(homedir(), ".minutes");
  const configPath = simulated ? join(root, "fixture.toml") : process.env.MINUTES_CONFIG_PATH ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "minutes/config.toml");
  return { provider, simulated, executable, command, root, configPath };
}
