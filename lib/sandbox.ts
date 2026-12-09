import {
  newQuickJSWASMModule,
  newVariant,
  RELEASE_SYNC,
  type CustomizeVariantOptions,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from "quickjs-emscripten";

export type SandboxResult = { ok: boolean; value?: unknown; error?: string; logs: string[]; durationMs: number };

export const SANDBOX_LIMITS = {
  timeoutMs: 30_000,
  memoryBytes: 64 * 1024 * 1024,
  maxStackBytes: 256 * 1024,
  maxLogLines: 200,
  maxLogChars: 20 * 1024,
  maxResultChars: 100 * 1024,
  maxRequestInputChars: 1.5 * 1024 * 1024,
  maxRequestInputCharsPerRun: 8 * 1024 * 1024,
  maxRequestCallsPerRun: 200,
  maxErrorChars: 2_000,
} as const;

const AGENT_FILENAME = "agent.js";

// The plain (not asyncified) build: guest code awaits host promises through ordinary promise jobs.
// An asyncified host function cannot be called from a promise job, so after the guest's first
// `await` a second asyncified call would never return. Emscripten's own stdout/stderr (an abort
// message after a guest overflows the stack) is silenced: the run reports its own error.
const VARIANT = newVariant(RELEASE_SYNC, {
  emscriptenModule: { print: () => {}, printErr: () => {} } as CustomizeVariantOptions["emscriptenModule"],
});

/**
 * Runs inside the guest before the agent's code. It closes over pristine builtins, so the agent
 * replacing JSON or Error later changes nothing here, and keeps the two host functions out of
 * reach: the guest only ever sees the frozen `genesys` and `console` objects.
 */
const PRELUDE = String.raw`(function (hostRequest, hostLog, maxResultChars, maxLogChars) {
  "use strict";
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const ErrorCtor = Error;
  const TypeErrorCtor = TypeError;
  const StringCtor = String;
  const PromiseCtor = Promise;
  const then = Promise.prototype.then;
  const freeze = Object.freeze;
  const define = Object.defineProperty;
  const call = Function.prototype.call.bind(Function.prototype.call);

  function format(value) {
    if (typeof value === "string") return value;
    if (value instanceof ErrorCtor) return StringCtor(value.name) + ": " + StringCtor(value.message);
    try {
      const text = stringify(value);
      return text === undefined ? StringCtor(value) : text;
    } catch (e) {
      try { return StringCtor(value); } catch (e2) { return "[unprintable]"; }
    }
  }
  function logger(level) {
    return function () {
      let line = "";
      for (let i = 0; i < arguments.length; i++) line += (i ? " " : "") + format(arguments[i]);
      hostLog(level, line.length > maxLogChars ? line.slice(0, maxLogChars) : line);
    };
  }
  const request = function request(input) {
    let text;
    try {
      text = stringify(input);
    } catch (e) {
      return PromiseCtor.reject(new TypeErrorCtor("genesys.request: input must be JSON-serializable"));
    }
    let pending;
    try {
      pending = hostRequest(text === undefined ? "null" : text);
    } catch (e) {
      return PromiseCtor.reject(e);
    }
    return call(then, pending, parse);
  };
  const lock = (name, value) => define(globalThis, name, { value: freeze(value), writable: false, configurable: false, enumerable: false });
  lock("genesys", { request });
  lock("console", { log: logger("log"), info: logger("info"), warn: logger("warn"), error: logger("error"), debug: logger("debug") });

  return function serialize(value) {
    if (value === undefined) return undefined;
    const text = stringify(value);
    if (text === undefined) throw new TypeErrorCtor("the returned value is not JSON-serializable (" + typeof value + ")");
    if (text.length > maxResultChars) {
      throw new ErrorCtor("the returned value is " + text.length + " characters of JSON, more than the " + maxResultChars + " allowed; return less (select the fields you need, summarize, or paginate)");
    }
    return text;
  };
})`;

class LogBuffer {
  readonly lines: string[] = [];
  private bytes = 0;
  private truncated = false;

  push(level: string, text: string) {
    if (this.truncated) return;
    const line = level === "log" ? text : `[${level}] ${text}`;
    const room = SANDBOX_LIMITS.maxLogChars - this.bytes;
    if (this.lines.length >= SANDBOX_LIMITS.maxLogLines || room <= 0) {
      this.truncate();
      return;
    }
    const kept = line.length > room ? line.slice(0, room) : line;
    this.lines.push(kept);
    this.bytes += kept.length;
    if (kept.length < line.length) this.truncate();
  }

  /** A line from the sandbox itself; it is kept even when the agent's logs were truncated. */
  note(text: string) {
    this.lines.push(`[sandbox] ${text}`);
  }

  private truncate() {
    this.truncated = true;
    this.lines.push(`[logs truncated at ${SANDBOX_LIMITS.maxLogLines} lines / ${SANDBOX_LIMITS.maxLogChars / 1024} KB]`);
  }
}

type Outcome = Pick<SandboxResult, "ok" | "value" | "error">;

class SandboxFailure extends Error {}

/** QuickJS's own stack limit is approximate under WebAssembly; V8's stack is the backstop. */
function isHostStackOverflow(error: unknown): boolean {
  return error instanceof RangeError && /call stack size/i.test(error.message);
}

function clip(text: string): string {
  return text.length > SANDBOX_LIMITS.maxErrorChars ? `${text.slice(0, SANDBOX_LIMITS.maxErrorChars)}...` : text;
}

/** Turns a guest exception into text and disposes it. Reading name/message/stack may run guest getters; the deadline bounds them. */
function takeGuestError(ctx: QuickJSContext, handle: QuickJSHandle): string {
  try {
    return describeGuestError(ctx, handle);
  } finally {
    if (handle.alive) handle.dispose();
  }
}

function describeGuestError(ctx: QuickJSContext, handle: QuickJSHandle): string {
  try {
    const type = ctx.typeof(handle);
    if (type === "string") return clip(ctx.getString(handle));
    if (type === "number") return String(ctx.getNumber(handle));
    if (type !== "object") return `thrown ${type}`;
    const read = (key: string) => {
      const prop = ctx.getProp(handle, key);
      try {
        return ctx.typeof(prop) === "string" ? ctx.getString(prop) : undefined;
      } finally {
        prop.dispose();
      }
    };
    const name = read("name");
    const message = read("message");
    const stack = read("stack");
    if (name === undefined && message === undefined) return "a non-Error object was thrown";
    let text = `${name ?? "Error"}: ${message ?? ""}`;
    if (stack?.trim()) text += `\n${stack.trimEnd()}`;
    return clip(text);
  } catch {
    return "an error was thrown that could not be read";
  }
}

export async function runInSandbox(opts: {
  code: string;
  request: (input: unknown) => Promise<unknown>;
  timeoutMs?: number;
  memoryBytes?: number;
}): Promise<SandboxResult> {
  const t0 = performance.now();
  const timeoutMs = opts.timeoutMs ?? SANDBOX_LIMITS.timeoutMs;
  const memoryBytes = opts.memoryBytes ?? SANDBOX_LIMITS.memoryBytes;
  const deadline = Date.now() + timeoutMs;
  const logs = new LogBuffer();

  let timedOut = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadlineReached = new Promise<void>((resolve) => {
    deadlineTimer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
  });

  // A fresh WebAssembly module per run: no heap is ever shared between two runs, so not even a
  // QuickJS memory-safety bug could let one run read another run's (another org's) data.
  const module = await newQuickJSWASMModule(VARIANT);
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(memoryBytes);
  runtime.setMaxStackSize(SANDBOX_LIMITS.maxStackBytes);
  runtime.setInterruptHandler(() => {
    if (Date.now() >= deadline) timedOut = true;
    return timedOut;
  });
  const vm = runtime.newContext();

  let disposed = false;
  const handles: QuickJSHandle[] = [];
  const deferreds = new Set<QuickJSDeferredPromise>();
  const inflight = new Set<Promise<void>>();
  let hostFailure: string | undefined;

  const hostLog = vm.newFunction("log", (levelHandle, lineHandle) => {
    if (!levelHandle || !lineHandle) return;
    if (vm.typeof(levelHandle) !== "string" || vm.typeof(lineHandle) !== "string") return;
    logs.push(vm.getString(levelHandle), vm.getString(lineHandle));
  });
  handles.push(hostLog);

  let requestCalls = 0;
  let requestInputChars = 0;
  const hostRequest = vm.newFunction("request", (textHandle) => {
    // Checked before the input is copied out of the guest: a guest loop that never yields would
    // otherwise pile up copies in host memory, where no QuickJS limit applies.
    if (!textHandle || vm.typeof(textHandle) !== "string") throw new TypeError("genesys.request: invalid input");
    const length = vm.getProp(textHandle, "length").consume((h) => vm.getNumber(h));
    if (length > SANDBOX_LIMITS.maxRequestInputChars) throw new RangeError("genesys.request: input is too large");
    if (++requestCalls > SANDBOX_LIMITS.maxRequestCallsPerRun) {
      throw new RangeError(`genesys.request: called more than ${SANDBOX_LIMITS.maxRequestCallsPerRun} times in one run`);
    }
    requestInputChars += length;
    if (requestInputChars > SANDBOX_LIMITS.maxRequestInputCharsPerRun) throw new RangeError("genesys.request: too much input in one run");
    const text = vm.getString(textHandle);

    const deferred = vm.newPromise();
    deferreds.add(deferred);
    const settle = (fn: () => void) => {
      if (disposed || !deferred.alive) return;
      try {
        fn();
      } catch {
        hostFailure = "the sandbox could not take the API response (out of memory?)";
      } finally {
        deferred.dispose();
        deferreds.delete(deferred);
      }
    };
    // Settled only asynchronously: the host function must hand back a live promise handle.
    const task = Promise.resolve()
      .then(() => opts.request(JSON.parse(text)))
      .then(
        (value) =>
          settle(() => {
            const str = vm.newString(JSON.stringify(value ?? null));
            deferred.resolve(str);
            str.dispose();
          }),
        (error: unknown) =>
          settle(() => {
            const message = error instanceof Error ? error.message : "request failed";
            const handle = vm.newError({ name: "GenesysRequestError", message });
            deferred.reject(handle);
            handle.dispose();
          }),
      );
    inflight.add(task);
    void task.finally(() => inflight.delete(task));
    return deferred.handle;
  });
  handles.push(hostRequest);

  const execute = async (): Promise<Outcome> => {
    const prelude = vm.evalCode(PRELUDE, "prelude.js");
    if (prelude.error) {
      prelude.error.dispose();
      throw new SandboxFailure("sandbox setup failed");
    }
    const preludeFn = prelude.value;
    handles.push(preludeFn);
    const limit = vm.newNumber(SANDBOX_LIMITS.maxResultChars);
    handles.push(limit);
    const logLimit = vm.newNumber(SANDBOX_LIMITS.maxLogChars);
    handles.push(logLimit);
    const setup = vm.callFunction(preludeFn, vm.undefined, hostRequest, hostLog, limit, logLimit);
    if (setup.error) {
      setup.error.dispose();
      throw new SandboxFailure("sandbox setup failed");
    }
    const serialize = setup.value;
    handles.push(serialize);

    // The agent's code is the body of an async function; kept on the wrapper's first line so the
    // line numbers in its stack traces match what the agent wrote.
    const evaluated = vm.evalCode(`(async () => {${opts.code}\n})()`, AGENT_FILENAME);
    if (evaluated.error) throw new SandboxFailure(takeGuestError(vm, evaluated.error));
    const resultPromise = evaluated.value;
    handles.push(resultPromise);

    for (;;) {
      const jobs = runtime.executePendingJobs();
      if (jobs.error) throw new SandboxFailure(takeGuestError(vm, jobs.error));
      if (hostFailure) throw new SandboxFailure(hostFailure);
      if (Date.now() >= deadline) {
        timedOut = true;
        throw new SandboxFailure("timeout");
      }
      const state = vm.getPromiseState(resultPromise);
      if (state.type === "rejected") throw new SandboxFailure(takeGuestError(vm, state.error));
      if (state.type === "fulfilled") {
        const serialized = state.value.consume((value) => vm.callFunction(serialize, vm.undefined, value));
        if (serialized.error) throw new SandboxFailure(takeGuestError(vm, serialized.error));
        const text = serialized.value.consume((h) => (vm.typeof(h) === "string" ? vm.getString(h) : undefined));
        return { ok: true, value: text === undefined ? undefined : JSON.parse(text) };
      }
      if (runtime.hasPendingJob()) continue;
      if (inflight.size === 0) {
        throw new SandboxFailure("the code awaited a promise that can never settle (nothing is pending)");
      }
      await Promise.race([...inflight, deadlineReached]);
    }
  };

  let outcome: Outcome;
  try {
    outcome = await execute();
  } catch (error) {
    outcome = { ok: false, error: describeFailure(error, { timedOut, timeoutMs, memoryBytes }) };
  } finally {
    // Requests the code started but did not await still finish before the run reports, so the
    // result and the call log describe every change that was made. The deadline still bounds it.
    if (inflight.size > 0) await Promise.race([Promise.allSettled([...inflight]), deadlineReached]);
    if (inflight.size > 0) logs.note(`${inflight.size} genesys.request call(s) were still running when the run ended; their outcome is unknown.`);
    disposed = true;
    clearTimeout(deadlineTimer);
    // Disposal can fail after the guest overflowed a stack: QuickJS may then leak objects and
    // assert on freeing the runtime. The module belongs to this run alone, so it is dropped whole.
    const quietly = (fn: () => void) => {
      try {
        fn();
      } catch {}
    };
    for (const deferred of deferreds) quietly(() => deferred.dispose());
    deferreds.clear();
    for (const handle of handles.reverse()) quietly(() => handle.alive && handle.dispose());
    quietly(() => vm.dispose());
    quietly(() => runtime.dispose());
  }
  return { ...outcome, logs: logs.lines, durationMs: Math.round(performance.now() - t0) };
}

function describeFailure(error: unknown, run: { timedOut: boolean; timeoutMs: number; memoryBytes: number }): string {
  if (run.timedOut) return `Execution timed out after ${run.timeoutMs / 1000} s.`;
  if (isHostStackOverflow(error)) return "Stack overflow: the code nested too deeply (deep recursion or a deeply nested value).";
  const message = error instanceof SandboxFailure ? error.message : "the sandbox failed";
  if (/out of memory/i.test(message)) return `Out of memory: the code used more than ${run.memoryBytes / 1024 / 1024} MB.`;
  if (/stack overflow/i.test(message)) return `Stack overflow (recursion too deep): ${message}`;
  return message;
}
