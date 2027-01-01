import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tempDir } from "./temp-dir.mjs";
export * from "../../server/schedules.ts";

export function registerPlugin(contribute, { settings = {}, registerSettings, parseInputs = false } = {}) {
  const hooks = new Map(), handlers = new Map(), contracts = new Map();
  const dispose = contribute({
    registerSettings: registerSettings ?? (() => ({ read: async () => ({ status: "ready", values: settings }) })),
    addHook: (name, handler) => hooks.set(name, handler),
    handle(contract, handler) {
      contracts.set(contract.name, contract);
      handlers.set(contract.name, parseInputs ? (input, context) => handler(contract.input.parse(input), context) : handler);
    },
  });
  return { hooks, handlers, contracts, dispose };
}

export async function pluginHost(t) {
  // Node runs teardown callbacks in order. Stop the workers before removing their files.
  let plugin;
  t.after(() => plugin?.dispose());
  const home = await tempDir(t);
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  });
  return { home, start(contribute, options) {
    plugin = registerPlugin(contribute, options);
    return plugin;
  } };
}

// Let the real inbox, sender and event workers finish a poll before checking the result.
export function workerClock(t) {
  const polls = new Map();
  const idle = async () => {
    await t.waitFor(() => assert.equal(polls.size, 3), { interval: 2 });
    return [...polls.values()].sort((a, b) => a - b);
  };
  return {
    idle,
    sleep(ms, value, options) {
      if (ms === 15_000 || options?.ref !== false) return delay(ms === 350 ? 0 : ms, value, options);
      const { signal } = options;
      return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const abort = () => { polls.delete(wake); reject(signal.reason); };
        const wake = () => {
          polls.delete(wake);
          signal.removeEventListener("abort", abort);
          resolve(value);
        };
        signal.addEventListener("abort", abort, { once: true });
        polls.set(wake, ms);
      });
    },
    async poll() {
      await idle();
      for (const wake of polls.keys()) wake();
      await idle();
    },
  };
}

// Each test file has its own Node process and one cached server module.
const repo = new URL("../../", import.meta.url).href;
let daemon;
let wait = delay;
export const localDaemon = () => async work => work(daemon);
export const setTimeout = (...args) => wait(...args);

export async function loadPlugin({ scheduler, sleep = delay, captureTools = false } = {}) {
  daemon = scheduler;
  wait = sleep;
  const loader = registerHooks({ resolve(specifier, { parentURL }, next) {
    if (!parentURL?.startsWith(repo) || parentURL.includes("/node_modules/") || !parentURL.endsWith(".ts")) return next(specifier);
    if (parentURL === repo + "index.server.ts") {
      if (scheduler && specifier === "./server/schedules") return next(import.meta.url);
      if (sleep !== delay && specifier === "node:timers/promises") return next(import.meta.url);
    }
    if (captureTools && specifier === "@getpaseo/plugin/server") return next(new URL("./agent-tools.mjs", import.meta.url).href);
    return next(specifier.startsWith(".") && !extname(specifier) ? specifier + ".ts" : specifier);
  } });
  try {
    return await import("../../index.server.ts");
  } finally {
    loader.deregister();
  }
}
