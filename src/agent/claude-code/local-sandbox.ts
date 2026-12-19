import type {
  HarnessV2NetworkSandboxSession,
  HarnessV2RequestTransformation,
} from "@ai-sdk/harness";
import type {
  Experimental_SandboxSession,
  Experimental_SandboxSpawnOptions,
} from "@ai-sdk/provider-utils";
import { extractLines } from "@ai-sdk/provider-utils";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { observeCost } from "@/agent/claude-code/observe-cost";
import { credentialProxy } from "@/agent/claude-code/credential-proxy";

function missing(error: Error) {
  if ("code" in error && error.code === "ENOENT") {
    return null;
  }
  throw error;
}

function fileType(info: {
  isDirectory(): boolean;
  isFile(): boolean;
}): "directory" | "file" | "other" {
  if (info.isDirectory()) {
    return "directory";
  }
  return info.isFile() ? "file" : "other";
}

function localFiles(cwd: string) {
  function pathOf(options: { path: string; abortSignal?: AbortSignal }) {
    options.abortSignal?.throwIfAborted();
    return resolve(cwd, options.path);
  }
  async function write(options: {
    path: string;
    abortSignal?: AbortSignal;
    content: string | Uint8Array | ReadableStream<Uint8Array>;
  }) {
    const content = options.content;
    if (content instanceof ReadableStream) {
      await Bun.write(pathOf(options), new Response(content));
      return;
    }
    await Bun.write(pathOf(options), content);
  }
  return {
    readFile: async function (options) {
      const file = Bun.file(pathOf(options));
      return (await file.exists()) ? file.stream() : null;
    },
    readBinaryFile: async function (options) {
      return Bun.file(pathOf(options)).bytes().catch(missing);
    },
    readTextFile: async function (options) {
      const bytes = await Bun.file(pathOf(options)).bytes().catch(missing);
      if (!bytes) {
        return null;
      }
      return extractLines({
        text: new TextDecoder().decode(bytes),
        startLine: options.startLine,
        endLine: options.endLine,
      });
    },
    writeFile: write,
    writeBinaryFile: write,
    writeTextFile: write,
    deleteFile: async function (options) {
      const result = await Bun.file(pathOf(options)).delete().catch(missing);
      return result !== null;
    },
    stat: async function (options) {
      const info = await stat(pathOf(options)).catch(missing);
      if (!info) {
        return null;
      }
      return {
        type: fileType(info),
        size: info.size,
      };
    },
    listDirectory: async function (options) {
      const entries = await readdir(pathOf(options), {
        withFileTypes: true,
      }).catch(missing);
      return (
        entries?.map((entry) => {
          return {
            name: entry.name,
            type: entry.isSymbolicLink() ? "symlink" : fileType(entry),
          };
        }) ?? null
      );
    },
  } satisfies Omit<
    Experimental_SandboxSession,
    "description" | "run" | "spawn"
  >;
}

export function localSandbox(cwd: string) {
  let costUsd: number | undefined;
  const home = resolve(homedir(), ".cache", "diffcop");
  const rules: HarnessV2RequestTransformation[] = [];
  const children = new Set<Bun.Subprocess>();
  const proxies = new Set<ReturnType<typeof credentialProxy>>();

  async function start(options: Experimental_SandboxSpawnOptions) {
    options.abortSignal?.throwIfAborted();
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: process.env.TMPDIR,
      ...options.env,
    };
    if (options.env?.ANTHROPIC_BASE_URL) {
      const proxy = credentialProxy(
        new URL(options.env.ANTHROPIC_BASE_URL),
        rules,
      );
      proxies.add(proxy);
      Object.assign(env, { ANTHROPIC_BASE_URL: proxy.url });
    }
    let command = options.command;
    if (command === "npm install --no-audit --no-fund") {
      const bootstrap = resolve(
        home,
        ".ai-sdk-harness",
        ".harness-bootstrap",
        "claude-code",
      );
      if (
        !options.workingDirectory ||
        resolve(options.workingDirectory) !== bootstrap
      ) {
        throw new Error(
          "Refusing to install Claude Code outside the harness cache.",
        );
      }
      command = "bun install";
    }
    const child = Bun.spawn(
      ["sh", "-c", options.stdin ? "exec " + command : command],
      {
        cwd: options.workingDirectory ?? cwd,
        env: env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        signal: options.abortSignal,
        onExit: function (process) {
          children.delete(process);
        },
      },
    );
    children.add(child);
    if (!options.stdin) {
      await child.stdin.end();
    }
    return child;
  }

  const session: Experimental_SandboxSession = {
    ...localFiles(cwd),
    description: "Local Claude Code session",
    run: async function (options) {
      const child = await start(options);
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return {
        exitCode: exitCode,
        stdout: stdout.slice(0, options.maxOutputLength),
        stderr: stderr.slice(0, options.maxOutputLength),
      };
    },
    spawn: async function (options: Experimental_SandboxSpawnOptions) {
      const child = await start(options);
      return {
        pid: child.pid,
        stdout: observeCost(child.stdout, (cost) => {
          costUsd = (costUsd ?? 0) + cost;
        }),
        stderr: child.stderr,
        stdin: new WritableStream<Uint8Array>({
          write: async function (chunk) {
            await child.stdin.write(chunk);
            await child.stdin.flush();
          },
          close: async function () {
            await child.stdin.end();
          },
        }),
        wait: async function () {
          return { exitCode: await child.exited };
        },
        kill: async function () {
          child.kill();
        },
      };
    },
  };
  async function destroy() {
    for (const child of children) {
      child.kill("SIGKILL");
    }
    await Promise.all(
      Array.from(children, (child) => {
        return child.exited;
      }),
    );
    await Promise.all(
      Array.from(proxies, (proxy) => {
        return proxy.stop();
      }),
    );
  }
  const sandbox = {
    ...session,
    id: crypto.randomUUID(),
    defaultWorkingDirectory: resolve(cwd),
    ports: [],
    getPortEndpoint: async function () {
      throw new Error("No ports exposed");
    },
    getPortUrl: async function () {
      throw new Error("No ports exposed");
    },
    addRequestTransformations: async function (transforms) {
      rules.push(...transforms);
    },
    restricted: () => {
      return session;
    },
    destroy: destroy,
    stop: destroy,
  } satisfies HarnessV2NetworkSandboxSession;
  return {
    ...sandbox,
    [Symbol.asyncDispose]: destroy,
    get costUsd() {
      return costUsd;
    },
  };
}
