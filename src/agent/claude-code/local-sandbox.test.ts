import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localSandbox } from "@/agent/claude-code/local-sandbox";

test("pipes stdin and keeps the Claude protocol intact across split result lines", async () => {
  const sandbox = localSandbox(process.cwd());
  try {
    const processHandle = await sandbox.spawn({
      command: "cat",
      stdin: true,
    });
    const output = new Response(processHandle.stdout).text();
    const writer = processHandle.stdin.getWriter();
    const pieces = [
      '{"type":"assistant","total_cost_usd":12}\n{"type":"res',
      'ult","total_cost_usd":0.25}\n',
      '{"type":"result","total_cost_usd":"unknown"}\n',
    ];
    for (const piece of pieces) {
      await writer.write(new TextEncoder().encode(piece));
    }
    await writer.close();
    expect(await output).toBe(pieces.join(""));
    expect(await processHandle.wait()).toEqual({ exitCode: 0 });
    expect(sandbox.costUsd).toBe(0.25);
  } finally {
    await sandbox.destroy();
  }
});

test("keeps sandbox file operations relative to the session and cleans up running processes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diffcop-"));
  const sandbox = localSandbox(cwd);
  try {
    const file = { path: "file.txt" };
    expect(await sandbox.stat(file)).toBeNull();
    await sandbox.writeTextFile({
      ...file,
      content: "test",
    });
    expect(await sandbox.readTextFile(file)).toBe("test");
    expect(await sandbox.listDirectory({ path: "." })).toEqual([
      {
        name: "file.txt",
        type: "file",
      },
    ]);
    expect(await sandbox.deleteFile(file)).toBe(true);
    expect(await sandbox.deleteFile(file)).toBe(false);
    const child = await sandbox.spawn({ command: "exec sleep 30" });
    await sandbox.destroy();
    expect((await child.wait()).exitCode).not.toBe(0);
  } finally {
    await sandbox.destroy();
    await rm(cwd, {
      recursive: true,
      force: true,
    });
  }
});

test("rejects bootstrap installs in the reviewed directory", async () => {
  const sandbox = localSandbox(process.cwd());
  try {
    expect(
      sandbox.run({ command: "npm install --no-audit --no-fund" }),
    ).rejects.toThrow("outside the harness cache");
  } finally {
    await sandbox.destroy();
  }
});
