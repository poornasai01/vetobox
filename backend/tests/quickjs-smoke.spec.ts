import { describe, expect, it } from "vitest";
import { getQuickJS } from "quickjs-emscripten";

describe("QuickJS WASM smoke tests", () => {
  it("initializes the WebAssembly runtime", async () => {
    const QuickJS = await getQuickJS();

    expect(QuickJS).toBeDefined();
    expect(typeof QuickJS.newContext).toBe("function");
  });

  it("executes JavaScript inside the sandbox", async () => {
    const QuickJS = await getQuickJS();
    const context = QuickJS.newContext();

    try {
      const result = context.evalCode("21 * 2");
      const handle = context.unwrapResult(result);

      try {
        expect(context.getNumber(handle)).toBe(42);
      } finally {
        handle.dispose();
      }
    } finally {
      context.dispose();
    }
  });

  it("returns structured JavaScript values", async () => {
    const QuickJS = await getQuickJS();
    const context = QuickJS.newContext();

    try {
      const result = context.evalCode(`
        ({
          name: "VetoBox",
          active: true,
          amount: 4500
        })
      `);

      const handle = context.unwrapResult(result);

      try {
        expect(context.dump(handle)).toEqual({
          name: "VetoBox",
          active: true,
          amount: 4500,
        });
      } finally {
        handle.dispose();
      }
    } finally {
      context.dispose();
    }
  });

  it("does not expose host environment capabilities", async () => {
    const QuickJS = await getQuickJS();
    const context = QuickJS.newContext();

    try {
      const result = context.evalCode(`
        ({
          process: typeof process,
          require: typeof require,
          fetch: typeof fetch,
          Buffer: typeof Buffer
        })
      `);

      const handle = context.unwrapResult(result);

      try {
        expect(context.dump(handle)).toEqual({
          process: "undefined",
          require: "undefined",
          fetch: "undefined",
          Buffer: "undefined",
        });
      } finally {
        handle.dispose();
      }
    } finally {
      context.dispose();
    }
  });

  it("isolates global state between contexts", async () => {
    const QuickJS = await getQuickJS();

    const first = QuickJS.newContext();
    const second = QuickJS.newContext();

    try {
      const firstResult = first.unwrapResult(
        first.evalCode("globalThis.secret = 123"),
      );

      firstResult.dispose();

      const secondResult = second.unwrapResult(
        second.evalCode("typeof globalThis.secret"),
      );

      try {
        expect(second.getString(secondResult)).toBe(
          "undefined",
        );
      } finally {
        secondResult.dispose();
      }
    } finally {
      second.dispose();
      first.dispose();
    }
  });
});