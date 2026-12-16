# Programmatic TypeScript SDK

In addition to running as a standalone CLI/HTTP server, `@nogoo9/no-crd` exports programmatic server, Kubernetes, permission, and schema helpers from its package root (`"."` in `package.json`) so you can embed MCP orchestration directly into custom Bun, Deno, or Node.js services.

---

## 📦 Core SDK API

### Example: Initializing K8s Context, Validating PodSpecs, & Booting an Embedded Server

```typescript
import { KubeConfig } from "@kubernetes/client-node";
import {
  applySpawnerAnnotations,
  createMcpServer,
  createPodFromArgs,
  evaluatePermissions,
  handleWebRequest,
  initK8sContext,
  startHttpServer,
} from "@nogoo9/no-crd";

// 1. Initialize Kubernetes API Context (~/.kube/config or in-cluster ServiceAccount)
const kc = new KubeConfig();
kc.loadFromDefault();
const ctx = initK8sContext(kc);

// 2. Inspect effective RBAC permissions in the target namespace
const perms = await evaluatePermissions(ctx, "nogoo9");
console.log("Enabled MCP tools:", perms.enabledTools);

// 3. Create an MCP Server instance wired to your Kubernetes context
const mcpServer = await createMcpServer(ctx);

// 4. Optional: Build & create a managed pod with spawner annotation expansion
const rawSpec = applySpawnerAnnotations(
  {
    containers: [{ name: "agent", image: "alpine:latest", command: ["sleep", "3600"] }],
  },
  { "nogoo9/default-grace-period": "60" },
  {},
);
await createPodFromArgs(ctx.coreApi, "nogoo9", {
  name: "custom-agent-pod",
  spec: rawSpec,
  labels: { "nogoo9/managed-by": "nogoo9-spawner" },
});

// 5. Boot HTTP/MCP/Proxy gateway or delegate single Web Requests
// await startHttpServer(3000, mcpServer);
export { handleWebRequest, mcpServer };
```

---

## 🗂️ Zod PodSpec & Resource Schema Validation

`@nogoo9/no-crd` exports Zod schemas directly from `"@nogoo9/no-crd"` (`src/k8s/schemas.ts`) for validating Kubernetes PodSpecs, containers, volumes, and environment definitions in custom orchestrators:

```typescript
import { PodSpecSchema } from "@nogoo9/no-crd";

const parsed = PodSpecSchema.safeParse({
  containers: [
    {
      name: "workspace",
      image: "ghcr.io/nogoo9/sandbox:latest",
      ports: [{ containerPort: 3000 }],
    },
  ],
});

if (!parsed.success) {
  console.error("Invalid PodSpec:", parsed.error.format());
}
```
