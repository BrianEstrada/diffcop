import { HarnessAgent } from "@ai-sdk/harness/agent";
import { createClaudeCode } from "@ai-sdk/harness-claude-code";
import type { LanguageModelUsage, ModelMessage, Tool } from "ai";
import { stepCountIs } from "ai";
import { localSandbox } from "@/agent/claude-code/local-sandbox";
import { ExplorationLog, explorationCall } from "@/agent/explored";
import type {
  AgentResult,
  AgentRun,
  ReviewerAgent,
  RunStats,
} from "@/agent/reviewer-agent";
import { sumStats } from "@/agent/reviewer-agent";
import { FirstAlone } from "@/util/first-alone";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export type Effort = (typeof EFFORTS)[number];

export interface ClaudeCodeReviewerAgentOptions {
  model?: string;
  maxTurns?: number;
  effort?: Effort;
}

// Read-only by design: never add write or shell tools here. Under
// "allow-reads" anything else waits for an approval, which diffcop denies.
export const REVIEWER_TOOLS = ["Read", "Glob", "Grep"] as const;

// Claude Code asks before a read outside the repository, such as a library's
// sources in ~/.gradle, or a Glob with braces. diffcop denies it and the model
// carries on without it; one that keeps asking ends the run.
export const MAX_DENIED_TURNS = 5;

export const DENIAL_REASON =
  "Denied: only files inside the repository can be read. Use one Glob pattern without braces, and review without the files outside it.";

export function approvalRequestError(toolName: string) {
  return new Error(
    `The reviewer kept asking to use ${toolName} outside what diffcop allows, after ${MAX_DENIED_TURNS} denials. Only ${REVIEWER_TOOLS.join(", ")} inside the repository are allowed.`,
  );
}

interface ApprovalRequest {
  approvalId: string;
  toolName: string;
}

export function denials(requests: ApprovalRequest[]): ModelMessage[] {
  return [
    {
      role: "tool",
      content: requests.map(({ approvalId }) => {
        return {
          type: "tool-approval-response" as const,
          approvalId: approvalId,
          approved: false,
          reason: DENIAL_REASON,
        };
      }),
    },
  ];
}

function userMessage(content: string[]): ModelMessage {
  return {
    role: "user",
    content: content.map((text) => {
      return {
        type: "text",
        text: text,
      };
    }),
  };
}

// Claude Code's own `outputFormat` tool, StructuredOutput, waits for a host
// approval under "allow-reads" that activeTools then denies, so the answer
// comes back through a host tool instead, which skips approval.
export const SUBMIT_TOOL = "submit_result";

export const SUBMIT_INSTRUCTION = `When you're done, call ${SUBMIT_TOOL} once with your answer. Your text replies are not read.`;

export const SUBMIT_REMINDER = `You ended without calling ${SUBMIT_TOOL}. Call it now with your answer.`;

export function claudeAuth(env: Record<string, string | undefined>) {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) {
    return {
      mode: "direct" as const,
      env: {
        ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
        ANTHROPIC_AUTH_TOKEN: env.ANTHROPIC_AUTH_TOKEN,
        ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
      },
    };
  }
  if (env.CLAUDE_CODE_OAUTH_TOKEN) {
    return {
      mode: "login" as const,
      env: {
        CLAUDE_CODE_OAUTH_JSON: JSON.stringify({
          accessToken: env.CLAUDE_CODE_OAUTH_TOKEN,
        }),
      },
    };
  }
  return { readHostUserCredentials: true };
}

export class ClaudeCodeReviewerAgent implements ReviewerAgent {
  readonly #options: ClaudeCodeReviewerAgentOptions;
  // The first session installs the Claude binary in a shared directory.
  readonly #setup = new FirstAlone();

  constructor(options: ClaudeCodeReviewerAgentOptions = {}) {
    this.#options = options;
  }

  async run<T>(run: AgentRun<T>): Promise<AgentResult<T>> {
    const setUp = await this.#setup.enter();
    try {
      run.abortSignal?.throwIfAborted();
      return await this.#run(run, () => {
        setUp(true);
      });
    } finally {
      setUp(false);
    }
  }

  async #run<T>(
    { cwd, prompt, output, reporter, abortSignal }: AgentRun<T>,
    onChunk: () => void,
  ): Promise<AgentResult<T>> {
    const startedAt = performance.now();
    await using sandboxSession = localSandbox(cwd);
    let submitted: { answer: T } | undefined;
    const { maxTurns } = this.#options;
    const agent = new HarnessAgent({
      harness: createClaudeCode(),
      getSandboxSession: async () => {
        return sandboxSession;
      },
      auth: claudeAuth(process.env),
      reasoning: this.#options.effort,
      stopWhen: maxTurns === undefined ? undefined : stepCountIs(maxTurns),
      model: this.#options.model,
      instructions: `${prompt.instructions}\n\n${SUBMIT_INSTRUCTION}`,
      permissionMode: "allow-reads",
      activeTools: [...REVIEWER_TOOLS, SUBMIT_TOOL],
      tools: {
        [SUBMIT_TOOL]: {
          description:
            "Submit your final answer. Call it once, as your last step.",
          inputSchema: output,
          execute: (answer) => {
            submitted = { answer: answer };
            return "Submitted. End your turn.";
          },
        } satisfies Tool<T, string>,
      },
      // Root the session at `cwd` itself, not a per-session subdirectory.
      sandboxConfig: { workDir: "." },
    });

    const session = await agent.createSession({
      sandboxSession: sandboxSession,
      abortSignal: abortSignal,
    });

    let toolCalls = 0;
    const exploration = new ExplorationLog(cwd);
    async function turn(messages: ModelMessage[]) {
      const result = await agent.stream({
        session: session,
        abortSignal: abortSignal,
        messages: messages,
      });
      const pending = new Map<string, ApprovalRequest>();

      // Text replies are narration, so only progress is reported.
      let totalUsage: LanguageModelUsage | undefined;
      let thinkingSince: number | undefined;
      for await (const part of result.stream) {
        switch (part.type) {
          case "tool-call": {
            if (part.toolName === SUBMIT_TOOL) {
              break;
            }
            toolCalls++;
            const toolName = part.toolName.toLowerCase();
            const call = explorationCall.safeParse({
              toolName: toolName,
              input: part.input,
            });
            if (call.success) {
              exploration.record(call.data);
            }
            reporter.toolCall(toolName, JSON.stringify(part.input));
            break;
          }
          case "reasoning-start":
            thinkingSince = performance.now();
            break;
          case "reasoning-end":
            if (thinkingSince !== undefined) {
              reporter.thinking(performance.now() - thinkingSince);
              thinkingSince = undefined;
            }
            break;
          case "tool-approval-request":
            pending.set(part.approvalId, {
              approvalId: part.approvalId,
              toolName: part.toolCall.toolName,
            });
            break;
          // V2 reports automatic decisions as request/response pairs.
          case "tool-approval-response":
            pending.delete(part.approvalId);
            break;
          case "finish":
            totalUsage = part.totalUsage;
            break;
          case "error":
            throw part.error;
        }
        // The harness sends `start` itself, before its setup has run.
        if (part.type !== "start") {
          onChunk();
        }
      }
      const usage = totalUsage ?? (await result.usage);
      return {
        usage: usage,
        requests: [...pending.values()],
      };
    }

    // Runs a turn, then answers its approval requests with denials until one
    // ends without any.
    let denied = 0;
    async function deniedUntilDone(content: string[]) {
      let last = await turn([userMessage(content)]);
      const done = [last];
      while (last.requests.length > 0) {
        denied++;
        if (denied > MAX_DENIED_TURNS) {
          throw approvalRequestError(last.requests[0]?.toolName ?? "a tool");
        }
        last = await turn(denials(last.requests));
        done.push(last);
      }
      return done;
    }

    const turns = await deniedUntilDone(prompt.content);
    if (submitted === undefined) {
      turns.push(...(await deniedUntilDone([SUBMIT_REMINDER])));
    }
    if (submitted === undefined) {
      throw new Error(
        `The reviewer ended twice without calling ${SUBMIT_TOOL}.`,
      );
    }

    const stats = turns
      .map(({ usage }): RunStats => {
        return {
          durationMs: 0,
          toolCalls: 0,
          inputTokens: usage.inputTokens,
          cacheReadTokens: usage.inputTokenDetails.cacheReadTokens,
          outputTokens: usage.outputTokens,
        };
      })
      .reduce(sumStats);
    return {
      // Model output, so checked here too rather than trusting the tool's check.
      output: output.parse(submitted.answer),
      stats: {
        ...stats,
        costUsd: sandboxSession.costUsd,
        durationMs: performance.now() - startedAt,
        toolCalls: toolCalls,
      },
      explored: exploration.explored(),
    };
  }
}
