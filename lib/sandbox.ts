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
  timeoutMs: 55_000,
  memoryBytes: 64 * 1024 * 1024,
  maxStackBytes: 256 * 1024,
  maxLogLines: 200,
  maxLogChars: 20 * 1024,
  maxResultChars: 100 * 1024,
  maxRequestInputChars: 1.5 * 1024 * 1024,
  maxRequestInputCharsPerRun: 8 * 1024 * 1024,
  maxRequestCallsPerRun: 100,
  maxSleepMs: 5_000,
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
 * reach: the guest only ever sees the frozen `genesys` and `console` objects. paginate, waitFor and
 * their helpers run in the guest on top of request and sleep, so every page and poll is an ordinary,
 * counted call.
 */
const PRELUDE = String.raw`(function (hostCall, hostLog, maxResultChars, maxLogChars, maxSleepMs, deadline) {
  "use strict";
  const now = Date.now;
  const round = Math.round;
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
  const isArray = Array.isArray;
  const keys = Object.keys;
  const assign = Object.assign;
  const decode = decodeURIComponent;
  const push = Function.prototype.call.bind(Array.prototype.push);
  const split = Function.prototype.call.bind(String.prototype.split);
  const indexOf = Function.prototype.call.bind(String.prototype.indexOf);
  const slice = Function.prototype.call.bind(String.prototype.slice);
  const replace = Function.prototype.call.bind(String.prototype.replace);
  const toUpper = Function.prototype.call.bind(String.prototype.toUpperCase);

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
  function bridge(op, name, input) {
    let text;
    try {
      text = stringify(input);
    } catch (e) {
      return PromiseCtor.reject(new TypeErrorCtor("genesys." + name + ": input must be JSON-serializable"));
    }
    let pending;
    try {
      pending = hostCall(op, text === undefined ? "null" : text);
    } catch (e) {
      return PromiseCtor.reject(e);
    }
    return call(then, pending, parse);
  }
  const request = function request(input) {
    return bridge("request", "request", input);
  };
  const fetchSigned = function fetchSigned(url, options) {
    const input = assign({}, options === undefined ? {} : options);
    input.url = url;
    return bridge("fetchSigned", "fetchSigned", input);
  };
  const transfer = function transfer(options) {
    return bridge("transfer", "transfer", options === undefined ? {} : options);
  };
  const handle = function handle(url) {
    return bridge("handle", "handle", { url: url });
  };
  const sleep = function sleep(ms) {
    return bridge("sleep", "sleep", ms);
  };
  // A request the host gives up on at until (epoch ms): it resolves to null then, the call still counted.
  function requestUntil(input, until) {
    return bridge("requestUntil", "waitFor", { input: input, until: until });
  }
  // "/api/v2/x?a=1&b=2" (or a full URL) to { path, query }; repeated keys become arrays.
  function splitUri(uri) {
    const noOrigin = replace(StringCtor(uri), /^https?:\/\/[^/]+/, "");
    const at = indexOf(noOrigin, "?");
    const path = at < 0 ? noOrigin : slice(noOrigin, 0, at);
    const query = {};
    if (at >= 0) {
      const pairs = split(slice(noOrigin, at + 1), "&");
      for (let i = 0; i < pairs.length; i++) {
        if (!pairs[i]) continue;
        const eq = indexOf(pairs[i], "=");
        const k = decode(replace(eq < 0 ? pairs[i] : slice(pairs[i], 0, eq), /\+/g, " "));
        const v = eq < 0 ? "" : decode(replace(slice(pairs[i], eq + 1), /\+/g, " "));
        if (query[k] === undefined) query[k] = v;
        else if (isArray(query[k])) push(query[k], v);
        else query[k] = [query[k], v];
      }
    }
    return { path: path, query: query };
  }
  function itemsOf(body) {
    if (body && isArray(body.entities)) return body.entities;
    if (body && typeof body === "object") {
      const names = keys(body);
      for (let i = 0; i < names.length; i++) if (isArray(body[names[i]])) return body[names[i]];
    }
    return [];
  }
  const paginate = async function paginate(options) {
    if (!options || typeof options.path !== "string") throw new TypeErrorCtor("genesys.paginate: pass { path, query?, maxItems? }");
    const maxItems = options.maxItems === undefined ? 1000 : options.maxItems;
    if (typeof maxItems !== "number" || !(maxItems > 0)) throw new TypeErrorCtor("genesys.paginate: maxItems must be a positive number");
    let path = options.path;
    let query = assign({}, options.query === undefined ? {} : options.query);
    const items = [];
    let lastCursor;
    for (;;) {
      const res = await request({ method: "GET", path: path, query: query });
      if (res.status >= 400) throw failure(res, path, "paginate");
      const body = res.body;
      const page = itemsOf(body);
      for (let i = 0; i < page.length && items.length < maxItems; i++) push(items, page[i]);
      if (items.length >= maxItems || page.length === 0 || !body) return items;
      if (typeof body.cursor === "string" && body.cursor) {
        if (body.cursor === lastCursor) return items;
        lastCursor = body.cursor;
        query = assign({}, query, { cursor: body.cursor });
      } else if (typeof body.nextUri === "string" && body.nextUri) {
        const next = splitUri(body.nextUri);
        path = next.path;
        query = next.query;
      } else if (typeof body.pageNumber === "number" && typeof body.pageCount === "number" && body.pageNumber < body.pageCount) {
        query = assign({}, query, { pageNumber: body.pageNumber + 1 });
      } else {
        return items;
      }
    }
  };
  function failure(res, path, who) {
    const message = res.body && typeof res.body.message === "string" ? res.body.message : "";
    return new ErrorCtor("genesys." + who + ": GET " + path + " answered " + res.status + (message ? ": " + message : ""));
  }
  // The state or status values that end a Genesys async job, upper case without _ or spaces: flow
  // export and import jobs, analytics and audit queries, data table, recording, knowledge and bulk jobs.
  const TERMINAL = freeze({
    COMPLETE: true, COMPLETED: true, PARTIALCOMPLETED: true, SUCCESS: true, SUCCEEDED: true, FULFILLED: true, FINISHED: true,
    FAILED: true, FAILURE: true, PARTIALFAILURE: true, VALIDATIONFAILED: true, ERROR: true, INTERNALERROR: true,
    CANCELLED: true, CANCELED: true, ABORTED: true, TERMINATED: true, STOPPED: true, EXPIRED: true,
  });
  function stateOf(body) {
    if (!body || typeof body !== "object") return undefined;
    if (typeof body.state === "string") return body.state;
    if (typeof body.status === "string") return body.status;
    return undefined;
  }
  function finished(body) {
    const state = stateOf(body);
    if (state !== undefined) return TERMINAL[replace(toUpper(state), /[^A-Z]/g, "")] === true;
    // A script upload's status: { succeeded, url, message }.
    if (body && typeof body === "object" && typeof body.succeeded === "boolean") return body.succeeded || !!body.message;
    return false;
  }
  const waitFor = async function waitFor(options) {
    if (!options || typeof options.path !== "string") throw new TypeErrorCtor("genesys.waitFor: pass { path, query?, done?, intervalMs?, timeoutMs? }");
    const done = options.done === undefined ? finished : options.done;
    if (typeof done !== "function") throw new TypeErrorCtor("genesys.waitFor: done must be a function (body) => boolean");
    const interval = options.intervalMs === undefined ? 2000 : options.intervalMs;
    if (typeof interval !== "number" || !(interval >= 0 && interval <= maxSleepMs)) {
      throw new TypeErrorCtor("genesys.waitFor: intervalMs must be a number from 0 to " + maxSleepMs);
    }
    const timeout = options.timeoutMs;
    if (timeout !== undefined && (typeof timeout !== "number" || !(timeout > 0))) throw new TypeErrorCtor("genesys.waitFor: timeoutMs must be a positive number");
    const started = now();
    // A second is left to the code, to return what it has.
    const stopAt = timeout === undefined || started + timeout > deadline - 1000 ? deadline - 1000 : started + timeout;
    let polls = 0;
    let last;
    const notDone = function () {
      const state = stateOf(last);
      return new ErrorCtor(
        "genesys.waitFor: GET " + options.path + " was not done after " + polls + " polls in " + StringCtor(round((now() - started) / 100) / 10) + " s" +
          (state === undefined ? "" : " (last state " + state + ")") + ". Return the job id and poll again in another run.",
      );
    };
    for (;;) {
      if (now() >= stopAt) throw notDone();
      const res = await requestUntil({ method: "GET", path: options.path, query: options.query }, stopAt);
      if (res === null) throw notDone();
      polls++;
      if (res.status >= 400) throw failure(res, options.path, "waitFor");
      last = res.body;
      if (done(last)) return last;
      const left = stopAt - now();
      if (left <= 0) throw notDone();
      await sleep(interval < left ? interval : left);
    }
  };
  const lock = (name, value) => define(globalThis, name, { value: freeze(value), writable: false, configurable: false, enumerable: false });
  lock("genesys", { request, fetchSigned, transfer, handle, paginate, waitFor, sleep });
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
  /** genesys.fetchSigned; without it the guest's calls fail. */
  fetchSigned?: (input: unknown) => Promise<unknown>;
  /** genesys.transfer and genesys.handle; without them the guest's calls fail. */
  transfer?: (input: unknown) => Promise<unknown>;
  handle?: (input: unknown) => Promise<unknown>;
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
  const ops: Record<string, (input: unknown) => Promise<unknown>> = {
    request: opts.request,
    fetchSigned: opts.fetchSigned ?? (async () => Promise.reject(new Error("fetchSigned is not available here"))),
    transfer: opts.transfer ?? (async () => Promise.reject(new Error("transfer is not available here"))),
    handle: opts.handle ?? (async () => Promise.reject(new Error("handle is not available here"))),
    requestUntil: async (input: unknown) => {
      const { input: request, until } = (input ?? {}) as { input?: unknown; until?: unknown };
      if (typeof until !== "number" || !Number.isFinite(until)) throw new TypeError("genesys.waitFor: invalid input");
      const pending = opts.request(request);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, Math.min(until, deadline) - Date.now()));
      });
      // Past until the answer no longer matters; a late failure must not surface as an unhandled rejection.
      pending.catch(() => {});
      try {
        return await Promise.race([pending, late]);
      } finally {
        clearTimeout(timer);
      }
    },
    sleep: async (ms: unknown) => {
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) throw new TypeError("genesys.sleep: pass a number of milliseconds");
      if (ms > SANDBOX_LIMITS.maxSleepMs) throw new RangeError(`genesys.sleep: at most ${SANDBOX_LIMITS.maxSleepMs} ms per call`);
      if (Date.now() + ms >= deadline) throw new RangeError("genesys.sleep: that would pass the run's time limit; return what you have");
      await new Promise((resolve) => setTimeout(resolve, ms));
      return null;
    },
  };

  const hostRequest = vm.newFunction("call", (opHandle, textHandle) => {
    const op = opHandle && vm.typeof(opHandle) === "string" ? vm.getString(opHandle) : "";
    const fn = Object.hasOwn(ops, op) ? ops[op] : undefined;
    const name = `genesys.${fn ? op : "request"}`;
    // Checked before the input is copied out of the guest: a guest loop that never yields would
    // otherwise pile up copies in host memory, where no QuickJS limit applies.
    if (!fn || !textHandle || vm.typeof(textHandle) !== "string") throw new TypeError(`${name}: invalid input`);
    const length = vm.getProp(textHandle, "length").consume((h) => vm.getNumber(h));
    if (length > SANDBOX_LIMITS.maxRequestInputChars) throw new RangeError(`${name}: input is too large`);
    if (op !== "sleep" && ++requestCalls > SANDBOX_LIMITS.maxRequestCallsPerRun) {
      throw new RangeError(`${name}: more than ${SANDBOX_LIMITS.maxRequestCallsPerRun} calls in one run`);
    }
    requestInputChars += length;
    if (requestInputChars > SANDBOX_LIMITS.maxRequestInputCharsPerRun) throw new RangeError(`${name}: too much input in one run`);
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
      .then(() => fn(JSON.parse(text)))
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
    const sleepLimit = vm.newNumber(SANDBOX_LIMITS.maxSleepMs);
    handles.push(sleepLimit);
    const runDeadline = vm.newNumber(deadline);
    handles.push(runDeadline);
    const setup = vm.callFunction(preludeFn, vm.undefined, hostRequest, hostLog, limit, logLimit, sleepLimit, runDeadline);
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
