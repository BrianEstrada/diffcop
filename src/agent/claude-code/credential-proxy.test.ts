import { expect, test } from "bun:test";
import { createCredentialRequestTransformation } from "@ai-sdk/harness/utils";
import { credentialProxy } from "@/agent/claude-code/credential-proxy";

test.each(["x-api-key", "authorization"])(
  "brokers only matching %s requests and preserves streaming responses",
  async (name) => {
    const requests: string[] = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        requests.push(
          [
            request.method,
            request.url,
            request.headers.get(name),
            await request.text(),
          ].join(" "),
        );
        return new Response("data: ok\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const url = new URL("/api", upstream.url);
    const rule = createCredentialRequestTransformation({
      matchUrl: url.href,
      matchHeaders: { [name]: "placeholder" },
      transformHeaders: { [name]: "secret" },
    });
    const proxy = credentialProxy(url, [rule]);
    try {
      const target = proxy.url + "/v1/messages?beta=true";
      const denied = await fetch(target, {
        method: "POST",
        headers: { [name]: "wrong" },
      });
      expect(denied.status).toBe(403);
      const response = await fetch(target, {
        method: "POST",
        headers: { [name]: "placeholder" },
        body: "review",
      });
      expect(await response.text()).toBe("data: ok\n\n");
      expect(requests).toEqual([
        "POST " + url.href + "/v1/messages?beta=true secret review",
      ]);
    } finally {
      await proxy.stop();
      await upstream.stop(true);
    }
  },
);

test("rejects missing rules and mismatched routes before forwarding", async () => {
  const url = new URL("https://example.invalid");
  const proxy = credentialProxy(url, [
    createCredentialRequestTransformation({
      matchUrl: url.href,
      matchHeaders: { "x-api-key": "placeholder" },
      transformHeaders: { "x-api-key": "secret" },
      route: {
        method: ["POST"],
        path: "/v1/messages",
      },
    }),
  ]);
  try {
    const headers = { "x-api-key": "placeholder" };
    expect(
      (await fetch(proxy.url + "/v1/messages", { headers: headers })).status,
    ).toBe(403);
    expect(
      (
        await fetch(proxy.url + "/other", {
          method: "POST",
          headers: headers,
        })
      ).status,
    ).toBe(403);
    expect(
      (await fetch(proxy.url + "/v1/messages", { method: "POST" })).status,
    ).toBe(403);
  } finally {
    await proxy.stop();
  }
});
