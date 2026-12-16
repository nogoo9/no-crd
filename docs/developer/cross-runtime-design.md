# Isomorphic Cross-Runtime Design

`@nogoo9/no-crd` is designed from the ground up to run across **Node.js**, **Bun**, and **Deno**, abstracting runtime differences in TLS certificate bindings, `Buffer` polyfills, module aliases (`deno.json`), and raw HTTP socket upgrades.

---

## ☸️ The Kubernetes Certificate Compatibility Problem

The standard `@kubernetes/client-node` library leverages Node.js's native `https.Agent` constructor to bind custom client certificates (cert/key) and verify server CAs.

Because **Bun** and **Deno** ignore standard Node `https.Agent` objects when executing web-standard `fetch` calls, requests to TLS-secured Kubernetes APIs will drop credentials, resulting in connection errors or `401 Unauthorized` responses.

### Our Solution: `BunDenoHttpLibrary`

In [`src/k8s/client.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/client.ts), we inject a custom isomorphic HTTP driver (paired with [`src/polyfill.ts`](https://github.com/nogoo9/no-crd/blob/main/src/polyfill.ts) and [`deno.json`](https://github.com/nogoo9/no-crd/blob/main/deno.json)) that wraps outgoing Kubernetes API calls into `@kubernetes/client-node`'s expected `ResponseContext` Observable:

```typescript
export class BunDenoHttpLibrary {
  private fallback = new IsomorphicFetchHttpLibrary();
  constructor(private kc: k8s.KubeConfig) {}

  send(request: RequestContext): Observable<ResponseContext> {
    const isBun = typeof Bun !== "undefined";
    const isDeno = typeof (globalThis as any).Deno !== "undefined";

    // Fall back to Node Fetch if running on standard Node.js
    if (!isBun && !isDeno) {
      return this.fallback.send(request);
    }

    const url = request.getUrl();
    const method = request.getHttpMethod().toString();
    const body = request.getBody();
    const headers = request.getHeaders();
    const signal = request.getSignal();

    // Extract TLS credentials from the Agent configured by @kubernetes/client-node
    const agent = request.getAgent();
    const agentOpts = agent?.options || {};
    const cert = agentOpts.cert ? agentOpts.cert.toString("utf8") : undefined;
    const key = agentOpts.key ? agentOpts.key.toString("utf8") : undefined;
    const ca = agentOpts.ca ? agentOpts.ca.toString("utf8") : undefined;

    let fetchPromise: Promise<Response>;
    let denoClient: any = null;

    if (isBun) {
      const tls: any = {};
      if (cert) tls.cert = cert;
      if (key) tls.key = key;
      if (ca) tls.ca = ca;
      if (
        !config.tls.rejectUnauthorized ||
        agentOpts.rejectUnauthorized === false ||
        this.kc.getCurrentCluster()?.skipTLSVerify
      ) {
        tls.rejectUnauthorized = false;
      }

      fetchPromise = globalThis.fetch(url, { method, body, headers, signal, tls } as any);
    } else {
      // Deno: Instantiate a Deno.HttpClient configured with client cert/key/CA
      const options: any = { method, body, headers, signal };
      const clientOpts: any = {};
      if (cert) clientOpts.cert = cert;
      if (key) clientOpts.key = key;
      if (ca) clientOpts.caCerts = [ca];

      if (Object.keys(clientOpts).length > 0) {
        denoClient = (globalThis as any).Deno.createHttpClient(clientOpts);
        options.client = denoClient;
      }

      fetchPromise = globalThis.fetch(url, options);
    }

    const resultPromise = fetchPromise
      .then(async (resp) => {
        const respHeaders: Record<string, string> = {};
        resp.headers.forEach((value, name) => {
          respHeaders[name] = value;
        });
        const textData = await resp.text();
        return new ResponseContext(resp.status, respHeaders, {
          text: () => Promise.resolve(textData),
          binary: () => Promise.resolve(Buffer.from(textData)),
        } as any);
      })
      .finally(() => {
        if (denoClient) {
          try { denoClient.close(); } catch (_) {}
        }
      });

    return from(resultPromise);
  }
}
```

This ensures TLS client authentication and verification work cleanly without insecure flags inside Kubernetes deployments.

---

## 🔌 WebSocket Proxying & Cross-Runtime E2E Boundary (ADR-028 / ADR-029)

When running the HTTP server under **Bun** (prior to full resolution of [oven-sh/bun#28871](https://github.com/oven-sh/bun/pull/28871)), manual `101 Switching Protocols` writes inside `node:http` `upgrade` handlers drop upgraded TCP sockets (`1006`).

### Implementation & Testing Architecture
- **Raw Parser Detachment & Binary Piping (ADR-028)**: [`src/server/ws-proxy.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/ws-proxy.ts) detaches Node's HTTP parser (`socket.parser = null`) after `authorizeAndResolveWorkspaceProxy()`, pipes binary `Buffer` frames with backpressure control, and emits refreshed `Set-Cookie` headers directly on the `101` handshake.
- **E2E Boundary (ADR-029)**: Real TCP WebSocket tests inside [`src/server/ws-e2e.test.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/ws-e2e.test.ts) use `test.skipIf(isBun)` transparently under `bun test`, while the standalone Node.js suite ([`scripts/test-e2e-ws-node.ts`](https://github.com/nogoo9/no-crd/blob/main/scripts/test-e2e-ws-node.ts), `WS-1` through `WS-6`) runs under `node --test` via `bun run test:e2e-ws`.
- **Production Deployment**: If workspaces require WebSockets (`ttyd`, VNC, VS Code), run the server on **Node.js**:
```bash
nocrd9 --runtime node --transport http --port 3000
```
or directly:
```bash
node dist/server-entry.js
```
