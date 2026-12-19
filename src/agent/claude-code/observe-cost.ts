import { z } from "zod";

const result = z.object({
  type: z.literal("result"),
  total_cost_usd: z.number().nonnegative(),
});

function readCost(line: string) {
  if (!line.includes('"total_cost_usd"')) {
    return undefined;
  }
  try {
    return result.safeParse(JSON.parse(line)).data?.total_cost_usd;
  } catch {
    return undefined;
  }
}

// Harness v2 drops Claude Code's cost when converting its JSON lines into stream parts.
export function observeCost(
  stdout: ReadableStream<Uint8Array>,
  record: (cost: number) => void,
) {
  const decoder = new TextDecoder();
  let pending = "";
  return stdout.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split(
          "\n",
        );
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const cost = readCost(line);
          if (cost !== undefined) {
            record(cost);
          }
        }
        controller.enqueue(chunk);
      },
    }),
  );
}
