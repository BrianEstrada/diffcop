import { beforeEach, describe, expect, mock, test } from "bun:test";
import { z } from "zod";
import {
  approvalRequestError,
  ClaudeCodeReviewerAgent,
  claudeAuth,
  DENIAL_REASON,
  MAX_DENIED_TURNS,
  REVIEWER_TOOLS,
  SUBMIT_REMINDER,
  SUBMIT_TOOL,
} from "@/agent/claude-code/claude-code-agent";
import type { ReviewReporter } from "@/reporter/review-reporter";

interface Answer {
  ok: boolean;
}

interface FakeSettings {
  permissionMode: string;
  instructions: string;
  activeTools: string[];
  tools: Record<
    string,
    { inputSchema: z.ZodType<Answer>; execute: (input: Answer) => string }
  >;
}

// An approval request a turn pauses on, instead of finishing.
interface Asks {
  asks: string;
}

// What each turn submits; undefined ends the turn without submitting.
let turns: (Answer | Asks | undefined)[] = [];
let automatic = false;
let sent: unknown[] = [];
let instructions: string[] = [];
// "session", "turn" and "chunk" (a turn's first part after `start`) as each happens.
let order: string[] = [];
// How many of the next sessions fail to start.
let sessionFailures = 0;

// Bun swaps the binding the agent module already imported.
await mock.module("@ai-sdk/harness/agent", () => {
  return {
    HarnessAgent: class {
      readonly #settings: FakeSettings;

      constructor(settings: FakeSettings) {
        this.#settings = settings;
        expect(settings.permissionMode).toBe("allow-reads");
        expect(settings.activeTools).toEqual([
          "Read",
          "Glob",
          "Grep",
          SUBMIT_TOOL,
        ]);
        instructions.push(settings.instructions);
      }

      async createSession() {
        order.push("session");
        await Bun.sleep(1);
        if (sessionFailures > 0) {
          sessionFailures--;
          throw new Error("bun install failed");
        }
        return {};
      }

      async stream({ messages }: { messages: unknown[] }) {
        sent.push(messages);
        order.push("turn");
        const answer = turns.shift();
        const parts: unknown[] = [];
        if (automatic) {
          const call = {
            toolName: "Read",
            toolCallId: "read-1",
            input: { file_path: "/repo/file.ts" },
          };
          parts.push(
            {
              type: "tool-call",
              ...call,
            },
            {
              type: "tool-approval-request",
              approvalId: "read",
              toolCall: call,
            },
            {
              type: "tool-approval-response",
              approvalId: "read",
              approved: true,
              toolCall: call,
            },
          );
        }
        if (answer !== undefined && "asks" in answer) {
          parts.push({
            type: "tool-approval-request",
            approvalId: `approval-${sent.length}`,
            toolCall: {
              toolCallId: `call-${sent.length}`,
              toolName: answer.asks,
              input: { path: "/elsewhere" },
            },
          });
          return {
            stream: (async function* () {
              yield { type: "start" };
              await Bun.sleep(1);
              order.push("chunk");
              yield* parts;
            })(),
            usage: Promise.resolve({
              inputTokens: 10,
              outputTokens: 5,
              inputTokenDetails: { cacheReadTokens: 2 },
            }),
          };
        }
        if (answer !== undefined) {
          parts.push({
            type: "tool-call",
            toolName: SUBMIT_TOOL,
            input: answer,
          });
          const submit = this.#settings.tools[SUBMIT_TOOL];
          submit?.execute(submit.inputSchema.parse(answer));
        }
        parts.push({
          type: "finish",
        });
        return {
          stream: (async function* () {
            yield { type: "start" };
            await Bun.sleep(1);
            order.push("chunk");
            yield* parts;
          })(),
          usage: Promise.resolve({
            inputTokens: 10,
            outputTokens: 5,
            inputTokenDetails: { cacheReadTokens: 2 },
          }),
        };
      }
    },
  };
});

describe("REVIEWER_TOOLS", () => {
  test("only grants read-only tools", () => {
    expect([...REVIEWER_TOOLS]).toEqual(["Read", "Glob", "Grep"]);
  });
});

describe("approvalRequestError", () => {
  test("names the denied tool and the allowed ones", () => {
    expect(approvalRequestError("glob").message).toBe(
      "The reviewer kept asking to use glob outside what diffcop allows, after 5 denials. Only Read, Glob, Grep inside the repository are allowed.",
    );
  });
});

describe("claudeAuth", () => {
  test("uses the host login when no explicit credential is configured", () => {
    expect(claudeAuth({})).toEqual({ readHostUserCredentials: true });
  });
  test("converts setup tokens into the v2 login format", () => {
    expect(claudeAuth({ CLAUDE_CODE_OAUTH_TOKEN: "setup" })).toEqual({
      mode: "login",
      env: { CLAUDE_CODE_OAUTH_JSON: JSON.stringify({ accessToken: "setup" }) },
    });
  });
  test("prefers API keys without exposing unrelated environment variables", () => {
    expect(
      claudeAuth({
        ANTHROPIC_API_KEY: "key",
        CLAUDE_CODE_OAUTH_TOKEN: "setup",
        GITHUB_TOKEN: "secret",
      }),
    ).toEqual({
      mode: "direct",
      env: {
        ANTHROPIC_API_KEY: "key",
        ANTHROPIC_AUTH_TOKEN: undefined,
        ANTHROPIC_BASE_URL: undefined,
      },
    });
  });
});

const silent: ReviewReporter = {
  started: async () => {},
  warning: async () => {},
  toolCall: () => {},
  thinking: () => {},
  verifying: async () => {},
  completed: async () => {},
  failed: async () => {},
};

function review(agent = new ClaudeCodeReviewerAgent()) {
  return agent.run({
    cwd: "/repo",
    prompt: {
      instructions: "Find bugs.",
      content: ["x"],
    },
    output: z.object({ ok: z.boolean() }),
    reporter: silent,
  });
}

describe("ClaudeCodeReviewerAgent", () => {
  beforeEach(() => {
    automatic = false;
    turns = [];
    sent = [];
    instructions = [];
    order = [];
    sessionFailures = 0;
  });

  test("records an automatically approved read without sending another response", async () => {
    automatic = true;
    turns = [{ ok: true }];
    const result = await review();
    expect(sent).toHaveLength(1);
    expect(result.explored.filesRead).toEqual(["file.ts"]);
    expect(result.stats.toolCalls).toBe(1);
  });

  test("returns what the reviewer submits", async () => {
    turns = [{ ok: true }];
    const result = await review();
    expect(result.output).toEqual({ ok: true });
    expect(result.stats.toolCalls).toBe(0);
    expect(sent).toHaveLength(1);
    expect(instructions[0]).toContain(SUBMIT_TOOL);
  });

  test("reminds a reviewer that ends without submitting, and sums both turns", async () => {
    turns = [undefined, { ok: false }];
    const result = await review();
    expect(result.output).toEqual({ ok: false });
    expect(JSON.stringify(sent[1])).toContain(SUBMIT_REMINDER);
    expect(result.stats).toMatchObject({
      inputTokens: 20,
      cacheReadTokens: 4,
      outputTokens: 10,
    });
  });

  test("denies a read outside the repository and lets the reviewer carry on", async () => {
    turns = [{ asks: "glob" }, { ok: true }];
    const result = await review();
    expect(result.output).toEqual({ ok: true });
    expect(sent[1]).toEqual([
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "approval-1",
            approved: false,
            reason: DENIAL_REASON,
          },
        ],
      },
    ]);
  });

  test("starts one session alone until its first chunk, then the rest at once", async () => {
    turns = [{ ok: true }, { ok: true }, { ok: true }];
    const agent = new ClaudeCodeReviewerAgent();
    await Promise.all([review(agent), review(agent), review(agent)]);
    expect(order.slice(0, 5)).toEqual([
      "session",
      "turn",
      "chunk",
      "session",
      "session",
    ]);
  });

  test("fails only one run when a session fails to start, and the next goes alone", async () => {
    turns = [{ ok: true }, { ok: true }];
    sessionFailures = 1;
    const agent = new ClaudeCodeReviewerAgent();
    const settled = await Promise.allSettled([
      review(agent),
      review(agent),
      review(agent),
    ]);
    expect(
      settled.map(({ status }) => {
        return status;
      }),
    ).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(order.slice(0, 5)).toEqual([
      "session",
      "session",
      "turn",
      "chunk",
      "session",
    ]);
  });

  test("starts no session for a run that's already cancelled", async () => {
    const abort = new AbortController();
    abort.abort();
    expect(
      new ClaudeCodeReviewerAgent().run({
        cwd: "/repo",
        prompt: {
          instructions: "Find bugs.",
          content: ["x"],
        },
        output: z.object({ ok: z.boolean() }),
        reporter: silent,
        abortSignal: abort.signal,
      }),
    ).rejects.toThrow();
    await Bun.sleep(2);
    expect(order).toEqual([]);
  });

  test("fails when the reviewer keeps asking after every denial", async () => {
    turns = Array.from({ length: MAX_DENIED_TURNS + 1 }, () => {
      return { asks: "glob" };
    });
    expect(review()).rejects.toThrow(approvalRequestError("glob").message);
  });

  test("fails when the reviewer ends twice without submitting", async () => {
    turns = [undefined, undefined];
    expect(review()).rejects.toThrow(
      `The reviewer ended twice without calling ${SUBMIT_TOOL}.`,
    );
  });
});
