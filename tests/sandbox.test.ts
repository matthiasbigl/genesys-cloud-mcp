import { describe, expect, it } from "vitest";
import { runInSandbox } from "@/lib/sandbox";

const noRequest = async () => {
  throw new Error("no request expected");
};

const run = (code: string, extra: Partial<Parameters<typeof runInSandbox>[0]> = {}) =>
  runInSandbox({ code, request: noRequest, ...extra });

describe("runInSandbox", () => {
  it("returns a JSON value", async () => {
    const r = await run(`return { a: 1, b: [1, "x", null], c: true }`);
    expect(r).toMatchObject({ ok: true, value: { a: 1, b: [1, "x", null], c: true } });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("returns undefined when the code returns nothing", async () => {
    const r = await run(`const x = 1;`);
    expect(r.ok).toBe(true);
    expect(r.value).toBeUndefined();
  });

  it("chains several requests in a loop and passes values through", async () => {
    const seen: unknown[] = [];
    const request = async (input: unknown) => {
      seen.push(input);
      const page = (input as { query: { pageNumber: number } }).query.pageNumber;
      return { status: 200, body: { entities: [{ id: `u${page}` }], pageCount: 3 }, headers: {} };
    };
    const r = await run(
      `const ids = [];
       for (let page = 1; ; page++) {
         const res = await genesys.request({ method: "GET", path: "/api/v2/users", query: { pageNumber: page } });
         ids.push(...res.body.entities.map((u) => u.id));
         if (page >= res.body.pageCount) break;
       }
       return ids;`,
      { request },
    );
    expect(r).toMatchObject({ ok: true, value: ["u1", "u2", "u3"] });
    expect(seen).toHaveLength(3);
    expect(seen[0]).toEqual({ method: "GET", path: "/api/v2/users", query: { pageNumber: 1 } });
  });

  it("runs requests concurrently with Promise.all", async () => {
    const request = async (input: unknown) => ({ status: 200, body: (input as { path: string }).path, headers: {} });
    const r = await run(
      `const rs = await Promise.all([1, 2, 3].map((i) => genesys.request({ method: "GET", path: "/api/v2/x/" + i })));
       return rs.map((x) => x.body);`,
      { request },
    );
    expect(r.value).toEqual(["/api/v2/x/1", "/api/v2/x/2", "/api/v2/x/3"]);
  });

  it("waits for requests the code did not await before reporting", async () => {
    let finished = 0;
    const request = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      finished++;
      return { status: 204, body: null, headers: {} };
    };
    const r = await run(`genesys.request({ method: "DELETE", path: "/api/v2/x/1" }); genesys.request({ method: "DELETE", path: "/api/v2/x/2" }); return "fired"`, { request });
    expect(r.value).toBe("fired");
    expect(finished).toBe(2);
  });

  it("surfaces a request error as a catchable GenesysRequestError", async () => {
    const request = async () => {
      throw new Error("GET /api/v2/x is not a documented operation");
    };
    const r = await run(
      `try { await genesys.request({ method: "GET", path: "/api/v2/x" }); }
       catch (e) { return [e.name, e.message, e instanceof Error]; }`,
      { request },
    );
    expect(r.value).toEqual(["GenesysRequestError", "GET /api/v2/x is not a documented operation", true]);
  });

  it("an uncaught request error fails the run", async () => {
    const request = async () => {
      throw new Error("nope");
    };
    const r = await run(`await genesys.request({ method: "GET", path: "/api/v2/x" });`, { request });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("GenesysRequestError: nope");
  });

  it("rejects non-serializable request input inside the guest", async () => {
    const r = await run(`try { await genesys.request({ a: 1n }); } catch (e) { return e.message }`);
    expect(r.value).toBe("genesys.request: input must be JSON-serializable");
  });

  it("bounds request input and request calls before copying them out of the guest", async () => {
    const request = async () => ({ status: 200, body: null, headers: {} });
    const big = await run(`try { await genesys.request({ body: "x".repeat(2 * 1024 * 1024) }) } catch (e) { return e.message }`, { request });
    expect(big.value).toBe("genesys.request: input is too large");
    const many = await run(
      `const ps = []; for (let i = 0; i < 250; i++) ps.push(genesys.request({ method: "GET", path: "/api/v2/x" }).then(() => "ok", (e) => e.message));
       const results = await Promise.all(ps); return [results.filter((r) => r === "ok").length, results[249]]`,
      { request },
    );
    expect(many.value).toEqual([100, "genesys.request: more than 100 calls in one run"]);
    const total = await run(
      `const s = "x".repeat(1024 * 1024); const out = []; for (let i = 0; i < 10; i++) { try { await genesys.request({ body: s }); out.push("ok") } catch (e) { out.push(e.message) } } return out`,
      { request },
    );
    expect(total.value).toEqual([...Array(7).fill("ok"), ...Array(3).fill("genesys.request: too much input in one run")]);
  });

  it("captures console output", async () => {
    const r = await run(`console.log("a", 1, { b: 2 }); console.warn("w"); console.error(new Error("boom")); return 1`);
    expect(r.logs).toEqual(["a 1 {\"b\":2}", "[warn] w", "[error] Error: boom"]);
  });

  it("caps logs", async () => {
    const r = await run(`for (let i = 0; i < 1000; i++) console.log("line " + i); return "done"`);
    expect(r.ok).toBe(true);
    expect(r.logs.length).toBe(201);
    expect(r.logs.at(-1)).toMatch(/logs truncated/);
    const big = await run(`console.log("x".repeat(100000)); console.log("after")`);
    expect(big.logs.join("").length).toBeLessThan(21 * 1024);
  });

  it("reports a syntax error", async () => {
    const r = await run(`return {;`);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/SyntaxError/);
  });

  it("reports a thrown error with its line", async () => {
    const r = await run(`const a = 1;\nthrow new TypeError("bad " + a);`);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^TypeError: bad 1/);
    expect(r.error).toMatch(/agent\.js:2/);
  });

  it("reports a thrown non-error", async () => {
    expect((await run(`throw "plain"`)).error).toBe("plain");
    expect((await run(`throw { x: 1 }`)).error).toBe("a non-Error object was thrown");
  });

  it("times out a synchronous infinite loop", async () => {
    const r = await run(`while (true) {}`, { timeoutMs: 300 });
    expect(r).toMatchObject({ ok: false, error: "Execution timed out after 0.3 s." });
    expect(r.durationMs).toBeLessThan(2000);
  });

  it("an infinite loop cannot catch the interrupt", async () => {
    const r = await run(`for (;;) { try { while (true) {} } catch (e) {} }`, { timeoutMs: 300 });
    expect(r).toMatchObject({ ok: false, error: "Execution timed out after 0.3 s." });
  });

  it("times out an infinite loop after an awaited host request", async () => {
    const request = async () => ({ status: 200, body: {}, headers: {} });
    const r = await run(`await genesys.request({ method: "GET", path: "/api/v2/x" }); while (true) {}`, {
      request,
      timeoutMs: 300,
    });
    expect(r).toMatchObject({ ok: false, error: "Execution timed out after 0.3 s." });
  });

  it("times out while a host request hangs", async () => {
    const request = () => new Promise<never>(() => {});
    const t0 = Date.now();
    const r = await run(`await genesys.request({ method: "GET", path: "/api/v2/x" })`, { request, timeoutMs: 300 });
    expect(r).toMatchObject({ ok: false, error: "Execution timed out after 0.3 s." });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("fails a run that awaits a promise that never settles", async () => {
    const r = await run(`await new Promise(() => {}); return 1`);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/never settle/);
  });

  it("fails cleanly on a memory bomb", async () => {
    const r = await run(`const a = []; for (;;) a.push("x".repeat(1 << 16) + a.length);`, { memoryBytes: 16 * 1024 * 1024 });
    expect(r).toMatchObject({ ok: false, error: "Out of memory: the code used more than 16 MB." });
  });

  it("fails cleanly on a string doubling bomb", async () => {
    const r = await run(`let s = "x"; for (;;) s += s;`);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Out of memory|string too long/i);
  });

  it("fails cleanly on deep recursion", async () => {
    const r = await run(`const f = (n) => f(n + 1) + 1; return f(0);`);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/stack overflow/i);
  });

  it("the sandbox still works after failures", async () => {
    await run(`while (true) {}`, { timeoutMs: 100 });
    await run(`let s = "x"; for (;;) s += s;`);
    expect((await run(`return 2 + 2`)).value).toBe(4);
  });

  it("exposes only genesys and console", async () => {
    const r = await run(`return {
      process: typeof process, require: typeof require, fetch: typeof fetch, module: typeof module,
      setTimeout: typeof setTimeout, XMLHttpRequest: typeof XMLHttpRequest, WebAssembly: typeof WebAssembly,
      std: typeof std, os: typeof os, Deno: typeof Deno, Bun: typeof Bun, globalThisProcess: typeof globalThis.process,
      genesysKeys: Object.keys(genesys), consoleKeys: Object.getOwnPropertyNames(console).sort(),
    }`);
    expect(r.value).toEqual({
      process: "undefined",
      require: "undefined",
      fetch: "undefined",
      module: "undefined",
      setTimeout: "undefined",
      XMLHttpRequest: "undefined",
      WebAssembly: "undefined",
      std: "undefined",
      os: "undefined",
      Deno: "undefined",
      Bun: "undefined",
      globalThisProcess: "undefined",
      genesysKeys: ["request", "fetchSigned", "transfer", "handle", "paginate", "waitFor", "sleep"],
      consoleKeys: ["debug", "error", "info", "log", "warn"],
    });
  });

  it("lists no unexpected globals", async () => {
    const r = await run(`return Object.getOwnPropertyNames(globalThis)`);
    const names = r.value as string[];
    const standard = new Set([
      "Object", "Function", "Error", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError",
      "InternalError", "AggregateError", "Array", "parseInt", "parseFloat", "isNaN", "isFinite", "decodeURI", "decodeURIComponent",
      "encodeURI", "encodeURIComponent", "escape", "unescape", "Infinity", "NaN", "undefined", "__date_clock", "Number",
      "Boolean", "String", "Math", "Reflect", "Symbol", "eval", "globalThis", "Date", "RegExp", "JSON", "Proxy", "Map",
      "Set", "WeakMap", "WeakSet", "WeakRef", "FinalizationRegistry", "ArrayBuffer", "SharedArrayBuffer", "Uint8ClampedArray",
      "Int8Array", "Uint8Array", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "BigInt64Array", "BigUint64Array",
      "Float16Array", "Float32Array", "Float64Array", "DataView", "Atomics", "Promise", "BigInt", "Iterator", "genesys", "console",
      "queueMicrotask", "structuredClone", "performance", "navigator",
    ]);
    expect(names.filter((n) => !standard.has(n))).toEqual([]);
  });

  it("cannot reach the host through the function constructor or prototypes", async () => {
    const r = await run(`
      const viaCtor = genesys.request.constructor("return typeof process")();
      const viaProto = Object.getPrototypeOf(genesys.request) === Function.prototype;
      const viaEval = eval("typeof require");
      let viaImport;
      try { await import("fs"); viaImport = "loaded"; } catch (e) { viaImport = "blocked"; }
      return { viaCtor, viaProto, viaEval, viaImport };
    `);
    expect(r.value).toEqual({ viaCtor: "undefined", viaProto: true, viaEval: "undefined", viaImport: "blocked" });
  });

  it("genesys and console cannot be replaced", async () => {
    const r = await run(`
      "use strict";
      let replaced = false;
      try { genesys = 1; replaced = true } catch {}
      try { genesys.request = () => 1; replaced = true } catch {}
      return { replaced, still: typeof genesys.request };
    `);
    expect(r.value).toEqual({ replaced: false, still: "function" });
  });

  it("tampering with JSON does not break request plumbing", async () => {
    const request = async () => ({ status: 200, body: { ok: 1 }, headers: {} });
    const r = await run(
      `JSON.parse = () => "hijacked"; JSON.stringify = () => "hijacked";
       const res = await genesys.request({ method: "GET", path: "/api/v2/x" });
       return res.body.ok;`,
      { request },
    );
    expect(r).toMatchObject({ ok: true, value: 1 });
  });

  it("requires the return value to be JSON-serializable", async () => {
    expect((await run(`return () => 1`)).error).toMatch(/not JSON-serializable/);
    expect((await run(`return 10n`)).error).toMatch(/BigInt/i);
    expect((await run(`const a = {}; a.a = a; return a`)).error).toMatch(/circular/i);
  });

  it("caps the return value", async () => {
    const r = await run(`return "x".repeat(200000)`);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/return less/);
    expect((await run(`return "x".repeat(90000)`)).ok).toBe(true);
  });

  it("a hostile getter on a thrown error is still bounded by the deadline", async () => {
    const r = await run(`const e = new Error("m"); Object.defineProperty(e, "message", { get() { while (true) {} } }); throw e;`, {
      timeoutMs: 300,
    });
    expect(r).toMatchObject({ ok: false, error: "Execution timed out after 0.3 s." });
  });

  it("fails cleanly when a builtin nests too deeply", async () => {
    const stringify = await run(`let o = {}; const root = o; for (let i = 0; i < 100000; i++) { o.a = {}; o = o.a } return JSON.stringify(root).length`);
    expect(stringify.ok).toBe(false);
    expect(stringify.error).toMatch(/stack overflow/i);
    const parse = await run(`return JSON.parse("[".repeat(100000))`);
    expect(parse.ok).toBe(false);
    const regexp = await run(`return new RegExp("(".repeat(50000) + "a" + ")".repeat(50000)).test("a")`);
    expect(regexp.ok).toBe(false);
    expect((await run(`return 1 + 1`)).value).toBe(2);
  });
});
