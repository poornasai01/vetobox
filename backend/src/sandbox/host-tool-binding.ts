import type { QuickJSContext } from "quickjs-emscripten";

import type { DeferredToolQueue } from "./deferred-tool-queue.js";

import { EXECUTION_LIMITS } from "../execution/execution-limits.js";

const MAX_ARGUMENT_BYTES = EXECUTION_LIMITS.maxArgumentBytes;

const MAX_TOOL_CALLS = EXECUTION_LIMITS.maxToolCalls;

export function installHostToolBinding(
  context: QuickJSContext,
  queue: DeferredToolQueue,
): void {
  let callCount = 0;

  const dispatch = context.newFunction(
    "dispatchTool",
    (nameHandle, inputHandle) => {
      const failure = (message: string) =>
        context.newString(
          JSON.stringify({
            ok: false,
            error: message,
          }),
        );

      try {
        if (queue.resourceLimitExceeded) {
          return failure("Tool call limit exceeded");
        }
        if (queue.terminalError) {
          return failure("Tool dispatch is unavailable");
        }
        callCount += 1;

        if (callCount > MAX_TOOL_CALLS) {
          queue.exceedResourceLimit();

          return failure("Tool call limit exceeded");
        }

        if (
          context.typeof(nameHandle) !== "string" ||
          context.typeof(inputHandle) !== "string"
        ) {
          queue.rejectInvalidHostRequest();

          return failure("Invalid tool call arguments");
        }

        const name = context.getString(nameHandle);

        const serialized = context.getString(inputHandle);

        if (
          name.length > 128 ||
          Buffer.byteLength(serialized, "utf8") > MAX_ARGUMENT_BYTES
        ) {
          queue.rejectInvalidHostRequest();

          return failure("Tool call arguments exceed the size limit");
        }

        let input: unknown;

        try {
          input = JSON.parse(serialized);
        } catch {
          queue.rejectInvalidHostRequest();

          return failure("Invalid serialized tool arguments");
        }

        return queue.enqueue(name, input);
      } catch {
        return failure("Tool invocation failed");
      }
    },
  );

  try {
    context.setProp(context.global, "__vetoboxDispatch", dispatch);
  } finally {
    dispatch.dispose();
  }

  const installation = context.evalCode(`
    (() => {
      "use strict";

      const dispatch = globalThis.__vetoboxDispatch;
      const serialize = JSON.stringify;
      const parse = JSON.parse;
      const freeze = Object.freeze;
      const defineProperty = Object.defineProperty;

      delete globalThis.__vetoboxDispatch;

      const api = freeze({
        async call(name, input) {
          if (typeof name !== "string") {
            throw new Error("Invalid tool name");
          }

          const serialized = serialize(input);

          if (typeof serialized !== "string") {
            throw new Error("Invalid tool arguments");
          }

          const rawResponse =
            await dispatch(name, serialized);

          const response = parse(rawResponse);

          if (!response.ok) {
            throw new Error(response.error);
          }

          return response.result;
        }
      });

      defineProperty(globalThis, "tools", {
        value: api,
        writable: false,
        configurable: false,
        enumerable: true
      });
    })();
  `);

  if (installation.error) {
    installation.error.dispose();

    throw new Error("Failed to install sandbox tool binding");
  }

  installation.value.dispose();
}
