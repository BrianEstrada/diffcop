import type { HarnessV2RequestTransformation } from "@ai-sdk/harness";

function matches(
  request: Request,
  target: URL,
  { match }: HarnessV2RequestTransformation,
) {
  if (
    target.hostname !== match.host ||
    match.queryString ||
    !match.headers?.length
  ) {
    return false;
  }
  if (match.method && !match.method.includes(request.method)) {
    return false;
  }
  const path = match.path;
  if (path) {
    if ("exact" in path) {
      if (path.exact !== target.pathname) {
        return false;
      }
    } else if (!(
      "startsWith" in path && target.pathname.startsWith(path.startsWith)
    )) {
      return false;
    }
  }
  return match.headers.every(({ key, value }) => {
    return (
      key &&
      "exact" in key &&
      value &&
      "exact" in value &&
      value.exact.length > 0 &&
      request.headers.get(key.exact) === value.exact
    );
  });
}

export function credentialProxy(
  upstream: URL,
  rules: readonly HarnessV2RequestTransformation[],
) {
  const base = upstream.pathname.replace(/\/+$/, "");
  const routes = new Map([
    [base + "/v1/messages", "POST"],
    [base + "/v1/messages/count_tokens", "POST"],
    [base + "/v1/models", "GET"],
  ]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async function (request) {
      const incoming = new URL(request.url);
      if (routes.get(incoming.pathname) !== request.method) {
        return new Response(null, { status: 403 });
      }
      // Only the path and query may come from the client, never the upstream origin.
      const target = new URL(upstream);
      target.pathname = incoming.pathname;
      target.search = incoming.search;
      const rule = rules.findLast((candidate) => {
        return matches(request, target, candidate);
      });
      if (!rule) {
        return new Response(null, { status: 403 });
      }
      const headers = new Headers(request.headers);
      for (const key of [
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "authorization",
        "x-api-key",
      ]) {
        headers.delete(key);
      }
      for (const [key, value] of Object.entries(rule.transform.headers)) {
        headers.set(key, value);
      }
      try {
        return await fetch(target, {
          method: request.method,
          body: request.body,
          headers: headers,
          redirect: "manual",
          decompress: false,
          signal: request.signal,
        });
      } catch {
        return new Response(null, { status: 502 });
      }
    },
  });
  return {
    url: server.url.origin + base,
    stop: () => {
      return server.stop(true);
    },
  };
}
