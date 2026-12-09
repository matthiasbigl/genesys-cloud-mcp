import { describe, expect, it, vi } from "vitest";

// QuickJS asserts on freeing a runtime that still holds objects, which is how a handle the
// sandbox forgot to dispose shows up. The sandbox swallows disposal errors (it drops the module
// whole), so this test records them by wrapping runtime.dispose.
const disposeErrors: unknown[] = [];
let runtimesDisposed = 0;

vi.mock("quickjs-emscripten", async (importOriginal) => {
  const actual = await importOriginal<typeof import("quickjs-emscripten")>();
  return {
    ...actual,
    newQuickJSWASMModule: async (...args: Parameters<typeof actual.newQuickJSWASMModule>) => {
      const module = await actual.newQuickJSWASMModule(...args);
      const newRuntime = module.newRuntime.bind(module);
      module.newRuntime = (options) => {
        const runtime = newRuntime(options);
        const dispose = runtime.dispose.bind(runtime);
        runtime.dispose = () => {
          try {
            dispose();
            runtimesDisposed++;
          } catch (error) {
            disposeErrors.push(error);
          }
        };
        return runtime;
      };
      return module;
    },
  };
});

const { runInSandbox } = await import("@/lib/sandbox");

const ok = async (input: unknown) => ({ status: 200, body: { echo: input }, headers: {} });
const failing = async () => {
  throw new Error("denied");
};

describe("runInSandbox handle hygiene", () => {
  const cases: Array<[string, string, (input: unknown) => Promise<unknown>]> = [
    ["value", `return { a: [1, 2] }`, ok],
    ["requests", `const r = []; for (let i = 0; i < 5; i++) r.push((await genesys.request({ method: "GET", path: "/api/v2/x" })).status); return r`, ok],
    ["parallel requests", `return (await Promise.all([1,2,3].map(() => genesys.request({})))).length`, ok],
    ["request error caught", `try { await genesys.request({}) } catch (e) { return e.message }`, failing],
    ["request error uncaught", `await genesys.request({})`, failing],
    ["logs", `console.log({ a: 1 }, "x", new Error("e")); return 1`, ok],
    ["syntax error", `return {;`, ok],
    ["thrown error", `throw new Error("x")`, ok],
    ["non-serializable return", `return () => 1`, ok],
    ["oversized return", `return "x".repeat(200000)`, ok],
    ["never settles", `await new Promise(() => {})`, ok],
    ["memory", `const a = []; for (;;) a.push("x".repeat(65536) + a.length)`, ok],
    ["unawaited request at return", `genesys.request({}); return 1`, ok],
  ];

  for (const [name, code, request] of cases) {
    it(`frees the runtime cleanly: ${name}`, async () => {
      const before = runtimesDisposed;
      disposeErrors.length = 0;
      await runInSandbox({ code, request, memoryBytes: 16 * 1024 * 1024 });
      expect(disposeErrors).toEqual([]);
      expect(runtimesDisposed).toBe(before + 1);
    });
  }

  it("frees the runtime cleanly after a timeout while a request hangs", async () => {
    disposeErrors.length = 0;
    await runInSandbox({ code: `await genesys.request({})`, request: () => new Promise(() => {}), timeoutMs: 100 });
    expect(disposeErrors).toEqual([]);
  });

  it("frees the runtime cleanly when a request settles after the run timed out", async () => {
    disposeErrors.length = 0;
    let settled = false;
    const r = await runInSandbox({
      code: `genesys.request({}); return "early"`,
      timeoutMs: 100,
      request: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        settled = true;
        return { status: 200, body: {}, headers: {} };
      },
    });
    expect(r).toMatchObject({ ok: true, value: "early" });
    expect(r.logs).toEqual(["[sandbox] 1 genesys.request call(s) were still running when the run ended; their outcome is unknown."]);
    expect(settled).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(settled).toBe(true);
    expect(disposeErrors).toEqual([]);
  });
});
