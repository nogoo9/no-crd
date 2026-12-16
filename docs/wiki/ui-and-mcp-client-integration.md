# UI & MCP Client Integration

The `nogoo9` web dashboard ([`src/ui/`](https://github.com/nogoo9/no-crd/blob/main/src/ui/app.tsx)) provides an interactive React SPA for workspace management, template browsing, live log/event streaming, visual theme customization, and OIDC-authenticated workspace proxy navigation.

---

## 🤝 Client Authentication & Handshake Rules

Per [MCP Client Rules](https://github.com/nogoo9/no-crd/blob/main/.agents/rules/mcp-client.md), clients establish OIDC authentication and BFF gateway cookies before running authenticated MCP tool calls or post-login workspace redirects:

```mermaid
sequenceDiagram
    autonumber
    actor User as User / Browser
    participant UI as Dashboard (src/ui/app.tsx, useOidcAuth.ts)
    participant IdP as OIDC Identity Provider
    participant Gateway as Public Fastify Gateway
    participant MCPBridge as useMcpClient / HttpFallback

    User->>UI: Open Dashboard URL (optional ?redirect_uri=...)
    UI->>UI: Validate redirect_uri via isSafeRedirectUri & inspect localStorage token
    alt Token Missing / Expired
        UI->>User: Redirect to IdP PKCE Login (with nocr_oauth_state in sessionStorage)
        User-->>UI: Callback (?code=...&state=...) -> Verify state
        UI->>IdP: POST tokenEndpoint (PKCE authorization_code + code_verifier)
        IdP-->>UI: { access_token, id_token, refresh_token, refresh_expires_in }
        UI->>UI: Select access_token || id_token -> store in localStorage
        opt refresh_token issued
            UI->>Gateway: POST ${basePath}/auth/set-refresh (Bearer token)
            Gateway-->>UI: Set-Cookie nocr_refresh (AES-256-GCM HttpOnly)
        end
        UI->>Gateway: GET ${basePath}/permissions (mintGatewaySession)
        Gateway-->>UI: Set-Cookie nocr_sess (HMAC HttpOnly)
    end
    opt nocr_post_login_redirect_uri present
        UI-->>User: Redirect back to workspace (?token= only if !hasRefreshStored)
    end
    UI->>MCPBridge: connectMcpWithFallback()
    MCPBridge->>Gateway: Streamable HTTP Handshake (POST /mcp; sync x-refreshed-token)
    Gateway-->>MCPBridge: Handshake Complete
    MCPBridge->>Gateway: Call Tools (args omit jwtPayload; uses AsyncLocalStorage)
```

---

## 🧩 Modular UI Architecture (`src/ui/`)

| Component / Hook / File | Description & Key Responsibilities |
|---|---|
| [`src/ui/index.ts`](https://github.com/nogoo9/no-crd/blob/main/src/ui/index.ts) & templates | Server HTML loader injecting `window.__NOCR_BASE_URL__`, `window.__NOCR_OAUTH_CONFIG__` (`subJsonPath`, `rolesJsonPath`, `scopeJsonPath`), and `window.__NOCR_UI_CONFIG__` into `index.template.html` / `error.template.html` (HTML-escaping `<title>`, `\u003c`-escaping script JSON, `.textContent` CSS theme injection). |
| [`src/ui/app.tsx`](https://github.com/nogoo9/no-crd/blob/main/src/ui/app.tsx) | Root `Dashboard` view, navigation header, `[Sync]` control, profile dropdown (`Auto-Relogin` toggle + `Logout`), workspace filtering, and error/`403` recovery view. |
| [`src/ui/hooks/useOidcAuth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/ui/hooks/useOidcAuth.ts) | OIDC PKCE login & callback exchange, `nocr_oauth_state` CSRF validation, `POST /auth/set-refresh`, `mintGatewaySession()`, ADR-017 `redirect_uri` preservation, 10s expiry watcher (5-min warning / auto-relogin), and `POST /logout` + IdP `end_session_endpoint`. |
| [`src/ui/hooks/useMcpClient.ts`](https://github.com/nogoo9/no-crd/blob/main/src/ui/hooks/useMcpClient.ts) | `connectMcpWithFallback()` bridging host MCP transport with direct-browser fallback. |
| [`src/ui/fallback.ts`](https://github.com/nogoo9/no-crd/blob/main/src/ui/fallback.ts) | Streamable HTTP fallback transport (`initHttpFallback`, `callServerToolFallback`) syncing `x-refreshed-token` response headers back into `localStorage`. |
| [`src/ui/utils.ts`](https://github.com/nogoo9/no-crd/blob/main/src/ui/utils.ts) | `decodeJwt`, prototype-safe dot/bracket `getValueByJsonPath`, `checkTemplateAccess`, `isSafeRedirectUri`, `isNoAuthWorkspace`, `getWorkspaceIframeSandbox`, `buildWorkspaceRouteUrl`, `parseRefreshIntervalMs`, `extractToolError`, `applyThemeStyles`. |
| [`src/ui/components/WorkspaceCard.tsx`](https://github.com/nogoo9/no-crd/blob/main/src/ui/components/WorkspaceCard.tsx) | Workspace card (custom API polling, status indicators, outdated/upgrade badges, owner & launch actions). |
| [`src/ui/components/WorkspaceConsoleView.tsx`](https://github.com/nogoo9/no-crd/blob/main/src/ui/components/WorkspaceConsoleView.tsx) | Detailed workspace console (interactive iframe preview, logs, events, Pod YAML manifest, custom APIs table). |
| [`src/ui/components/Modals.tsx`](https://github.com/nogoo9/no-crd/blob/main/src/ui/components/Modals.tsx) | Modals (`TokenSettingsModal`, `SpawnWorkspaceModal`, `CreateTemplateModal`, `TemplateSpecModal`, `LogsViewModal`, `EventsViewModal`, `SystemInfoModal`, `WorkspacePreviewModal`). |
| [`src/ui/components/TweaksPanel.tsx`](https://github.com/nogoo9/no-crd/blob/main/src/ui/components/TweaksPanel.tsx) | Visual customizer panel (`TweaksWidgetPanel`) and theme selector. |
| [`src/ui/types.ts`](https://github.com/nogoo9/no-crd/blob/main/src/ui/types.ts) & [`src/ui/icons.tsx`](https://github.com/nogoo9/no-crd/blob/main/src/ui/icons.tsx) | Shared TypeScript interfaces and SVG icon dictionary. |

---

## 🔒 Template Authorization & Access Indicators

The UI uses `checkTemplateAccess()` and `getValueByJsonPath()` in [`src/ui/utils.ts`](https://github.com/nogoo9/no-crd/blob/main/src/ui/utils.ts) reading configured `window.__NOCR_OAUTH_CONFIG__` `rolesJsonPath` and `scopeJsonPath` (with default-only `$.roles`/`$.scp` fallbacks) to evaluate template restrictions:
- Restricted templates display lock icons, role/scope badges (`role:*`, `scope:*`), muted cards, and disabled `"Restricted"` controls with explanatory tooltips, while tool calls never send `args.jwtPayload`.
