import type { HarnessV1NetworkSandboxSession } from "@ai-sdk/harness";

// @ai-sdk/harness 1.0.200 removed this type, but ai-sdk-sandbox-local 0.1.2 still
// takes its types from it. Remove this once ai-sdk-sandbox-local stops using it.
declare module "@ai-sdk/harness" {
  interface HarnessV1SandboxProvider {
    readonly createSession: (options?: {
      sessionId?: string;
      abortSignal?: AbortSignal;
    }) => PromiseLike<HarnessV1NetworkSandboxSession>;
    readonly resumeSession?: (options: {
      sessionId: string;
      abortSignal?: AbortSignal;
    }) => PromiseLike<HarnessV1NetworkSandboxSession>;
  }
}
