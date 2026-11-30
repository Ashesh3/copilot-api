import { Hono } from "hono"

import { authenticateAdminRequest } from "~/lib/admin-auth"
import { getModelRoutingSafety } from "~/lib/model-routing-safety"
import { secureHtml } from "~/lib/secure-html"
import { withSettingsActor } from "~/lib/storage/domain-settings"
import { getSession } from "~/routes/code-sessions/session-store"
import { mintRemoteWebSocketTicket } from "~/routes/remote/ws-security"

import { dashboardAccountRoutes } from "./accounts"
import {
  handleAddTrustedJwtDigest,
  handleAddModelRedirect,
  handleAddNebiusCustomProvider,
  handleAddReplacement,
  handleArchiveSession,
  handleClearIpAllowlist,
  handleClearLlmDebugLogs,
  handleDeleteCustomProvider,
  handleDeleteFlag,
  handleDeleteIpAllowlistEntry,
  handleDeleteModelRedirect,
  handleDeleteStatsigOverride,
  handleDeleteTrustedJwtDigest,
  handleDeleteReplacement,
  handleDeregisterEnvironment,
  handleDestroySession,
  handleGetLlmDebugLog,
  handleGetCurrentIpAllowlistClient,
  handleGetSessionEvents,
  handleGetSettings,
  handleGetUsage,
  handleGetUsageRouting,
  handleListCustomProviders,
  handleListEnvironments,
  handleListFlags,
  handleListIpAllowlist,
  handleListLlmDebugLogs,
  handleListModelRedirects,
  handleListModelRouting,
  handleListReplacements,
  handleListStatsigOverrides,
  handleListTrustedJwtDigests,
  handleListSessions,
  handleMoveModelRedirect,
  handleOverview,
  handleSetFlag,
  handleSetIpAllowlistEntry,
  handleSetModelRouting,
  handleSetStatsigOverride,
  handleSetTrustedJwtDigestEnabled,
  handleStartEnvironmentSession,
  handleToggleModelRedirect,
  handleToggleReplacement,
  handleUpdateModelRedirect,
  handleUpdateReplacement,
  handleUpsertCustomProvider,
} from "./api"
import {
  dashboardAuthRoutes,
  getRefreshedSessionCookieHeaders,
} from "./auth-route"
import { handleGetCacheStatus } from "./cache-status"
import { handleSetCodexCleanupModel } from "./codex-cleanup-settings"
import {
  createDashboardCredentialRoutes,
  createDashboardProviderSecretRoutes,
} from "./credentials"
import { handleExportDatabase } from "./database-export"
import { handleGetFallbacks, handleSetFallbacks } from "./fallbacks"
import { handleSetImageRouting } from "./image-routing-settings"
import {
  handleApplyInterceptAssistant,
  handleClearInterceptRecent,
  handleDropAllIntercept,
  handleDropInterceptItem,
  handleEditInterceptItem,
  handleForwardAllIntercept,
  handleForwardInterceptItem,
  handleGetInterceptItem,
  handleGetInterceptItemRequest,
  handleGetInterceptState,
  handleRejectInterceptAssistant,
  handleRevertInterceptItem,
  handleTriggerInterceptAssistant,
  handleUpdateInterceptConfig,
} from "./intercept"
import { handleReplayLlmDebugLog } from "./llm-debug-replay"
import {
  handleDeleteModelSettings,
  handleListModelSettings,
  handleSetModelSettings,
} from "./model-settings"
import { DASHBOARD_HTML } from "./page-generated"
import { handleSetPermissionReview } from "./permission-review-settings"
import { handleResetUsage } from "./usage-reset"

export const dashboardRoutes = new Hono()

// Serve the admin page (no auth on HTML; the page prompts for the API key
// which gates every /dashboard/api/* call. Brute-force is bounded by the
// shared 3-strikes IP ban in apiKeyGuard.)
dashboardRoutes.get("/", (c) => {
  return secureHtml(c, DASHBOARD_HTML)
})

dashboardRoutes.route("/auth", dashboardAuthRoutes)

// Polled in the background on every page, so it must not keep an idle
// session alive: it checks the session itself instead of the middleware
// below, which renews it.
dashboardRoutes.get("/api/cache", handleGetCacheStatus)

dashboardRoutes.use("/api/*", async (c, next) => {
  if (/\/api\/(?:llm-debug|intercept)(?:\/|$)/.test(c.req.path))
    c.header("Cache-Control", "no-store")
  const mutating = !["GET", "HEAD", "OPTIONS"].includes(c.req.method)
  const session = await authenticateAdminRequest(c.req.raw, {
    requireCsrf: mutating,
  })
  if (!session) {
    c.header("Cache-Control", "no-store")
    return c.json(
      { error: { message: "Unauthorized", type: "authentication_error" } },
      401,
    )
  }
  await withSettingsActor(`admin:${session.tokenHash}`, next)
  for (const cookie of getRefreshedSessionCookieHeaders(c.req.raw)) {
    c.header("Set-Cookie", cookie, { append: true })
  }
})

// Overview
dashboardRoutes.route("/api/accounts", dashboardAccountRoutes)
dashboardRoutes.route("/api/credentials", createDashboardCredentialRoutes())
dashboardRoutes.get("/api/overview", handleOverview)

// Sessions
dashboardRoutes.get("/api/sessions", handleListSessions)
dashboardRoutes.post("/api/sessions/:id/archive", handleArchiveSession)
dashboardRoutes.delete("/api/sessions/:id", handleDestroySession)
dashboardRoutes.get("/api/sessions/:id/events", handleGetSessionEvents)
dashboardRoutes.post("/api/sessions/:id/websocket-ticket", async (c) => {
  const sessionId = c.req.param("id")
  const codeSession = getSession(sessionId)
  if (!codeSession || codeSession.archived) {
    return c.json({ error: "Session not found" }, 404)
  }
  const adminSession = await authenticateAdminRequest(c.req.raw, {
    requireCsrf: true,
  })
  if (!adminSession) {
    return c.json({ error: "Unauthorized" }, 401)
  }
  return c.json(mintRemoteWebSocketTicket(adminSession.tokenHash, sessionId))
})

// Environments
dashboardRoutes.get("/api/environments", handleListEnvironments)
dashboardRoutes.delete("/api/environments/:id", handleDeregisterEnvironment)
dashboardRoutes.post(
  "/api/environments/:id/start",
  handleStartEnvironmentSession,
)

// Feature Flags
dashboardRoutes.get("/api/flags", handleListFlags)
dashboardRoutes.post("/api/flags", handleSetFlag)
dashboardRoutes.delete("/api/flags", handleDeleteFlag)
dashboardRoutes.get("/api/statsig-overrides", handleListStatsigOverrides)
dashboardRoutes.post("/api/statsig-overrides", handleSetStatsigOverride)
dashboardRoutes.delete("/api/statsig-overrides", handleDeleteStatsigOverride)

// Replacements
dashboardRoutes.get("/api/replacements", handleListReplacements)
dashboardRoutes.post("/api/replacements", handleAddReplacement)
dashboardRoutes.delete("/api/replacements/:id", handleDeleteReplacement)
dashboardRoutes.patch("/api/replacements/:id", handleToggleReplacement)
dashboardRoutes.put("/api/replacements/:id", handleUpdateReplacement)

// Model Redirects
dashboardRoutes.get("/api/model-redirects", handleListModelRedirects)
dashboardRoutes.get("/api/model-routing-safety", (c) =>
  c.json(getModelRoutingSafety()),
)
dashboardRoutes.post("/api/model-redirects", handleAddModelRedirect)
dashboardRoutes.delete("/api/model-redirects/:id", handleDeleteModelRedirect)
dashboardRoutes.patch("/api/model-redirects/:id", handleUpdateModelRedirect)
dashboardRoutes.patch(
  "/api/model-redirects/:id/toggle",
  handleToggleModelRedirect,
)
dashboardRoutes.post("/api/model-redirects/:id/move", handleMoveModelRedirect)

// Model Fallbacks
dashboardRoutes.get("/api/fallbacks", handleGetFallbacks)
dashboardRoutes.put("/api/fallbacks", handleSetFallbacks)

// Model Settings
dashboardRoutes.get("/api/model-settings", handleListModelSettings)
dashboardRoutes.post("/api/model-settings", handleSetModelSettings)
dashboardRoutes.delete("/api/model-settings/:model", handleDeleteModelSettings)

// Custom Providers
dashboardRoutes.route(
  "/api/custom-providers",
  createDashboardProviderSecretRoutes(),
)
dashboardRoutes.get("/api/custom-providers", handleListCustomProviders)
dashboardRoutes.post("/api/custom-providers", handleUpsertCustomProvider)
dashboardRoutes.post(
  "/api/custom-providers/nebius-qwen3",
  handleAddNebiusCustomProvider,
)
dashboardRoutes.delete("/api/custom-providers/:id", handleDeleteCustomProvider)

// Model Routing
dashboardRoutes.get("/api/model-routing", handleListModelRouting)
dashboardRoutes.post("/api/model-routing", handleSetModelRouting)

// Usage
dashboardRoutes.get("/api/usage", handleGetUsage)
dashboardRoutes.delete("/api/usage", handleResetUsage)
dashboardRoutes.get("/api/usage-routing", handleGetUsageRouting)

// IP Allowlist
dashboardRoutes.get("/api/ip-allowlist", handleListIpAllowlist)
dashboardRoutes.get(
  "/api/ip-allowlist/current",
  handleGetCurrentIpAllowlistClient,
)
dashboardRoutes.post("/api/ip-allowlist", handleSetIpAllowlistEntry)
dashboardRoutes.delete("/api/ip-allowlist", handleClearIpAllowlist)
dashboardRoutes.patch("/api/ip-allowlist/:ip", handleSetIpAllowlistEntry)
dashboardRoutes.delete("/api/ip-allowlist/:ip", handleDeleteIpAllowlistEntry)

// Trusted JWT Digests
dashboardRoutes.get("/api/trusted-jwt-digests", handleListTrustedJwtDigests)
dashboardRoutes.post("/api/trusted-jwt-digests", handleAddTrustedJwtDigest)
dashboardRoutes.patch(
  "/api/trusted-jwt-digests/:id",
  handleSetTrustedJwtDigestEnabled,
)
dashboardRoutes.delete(
  "/api/trusted-jwt-digests/:id",
  handleDeleteTrustedJwtDigest,
)

// LLM Debug Logs
dashboardRoutes.get("/api/llm-debug", handleListLlmDebugLogs)
dashboardRoutes.post("/api/llm-debug/:id/replay", handleReplayLlmDebugLog)
dashboardRoutes.get("/api/llm-debug/:id", handleGetLlmDebugLog)
dashboardRoutes.delete("/api/llm-debug", handleClearLlmDebugLogs)

// Traffic Intercept
dashboardRoutes.get("/api/intercept", handleGetInterceptState)
dashboardRoutes.put("/api/intercept/config", handleUpdateInterceptConfig)
dashboardRoutes.post("/api/intercept/forward-all", handleForwardAllIntercept)
dashboardRoutes.post("/api/intercept/drop-all", handleDropAllIntercept)
dashboardRoutes.delete("/api/intercept/recent", handleClearInterceptRecent)
dashboardRoutes.get("/api/intercept/items/:id", handleGetInterceptItem)
dashboardRoutes.put("/api/intercept/items/:id", handleEditInterceptItem)
dashboardRoutes.get(
  "/api/intercept/items/:id/request",
  handleGetInterceptItemRequest,
)
dashboardRoutes.post(
  "/api/intercept/items/:id/revert",
  handleRevertInterceptItem,
)
dashboardRoutes.post(
  "/api/intercept/items/:id/forward",
  handleForwardInterceptItem,
)
dashboardRoutes.post("/api/intercept/items/:id/drop", handleDropInterceptItem)
dashboardRoutes.post(
  "/api/intercept/items/:id/assistant",
  handleTriggerInterceptAssistant,
)
dashboardRoutes.post(
  "/api/intercept/items/:id/assistant/apply",
  handleApplyInterceptAssistant,
)
dashboardRoutes.post(
  "/api/intercept/items/:id/assistant/reject",
  handleRejectInterceptAssistant,
)

// Settings
dashboardRoutes.get("/api/settings", handleGetSettings)
dashboardRoutes.post(
  "/api/settings/permission-review",
  handleSetPermissionReview,
)
dashboardRoutes.post("/api/database/export", handleExportDatabase)
dashboardRoutes.post(
  "/api/settings/codex-cleanup-model",
  handleSetCodexCleanupModel,
)
dashboardRoutes.post("/api/settings/image-routing", handleSetImageRouting)

// The live Intercept channel is upgraded in start.ts before Hono runs, so a
// plain GET here means a reverse proxy dropped the Upgrade header.
dashboardRoutes.get("/api/intercept/ws", (c) =>
  c.json(
    {
      error: {
        message: "WebSocket upgrade required",
        type: "invalid_request_error",
      },
    },
    426,
  ),
)

// Unmatched admin API requests end here. Falling through would reach the
// data-plane API key guard, which counts a request without an API key as a
// failed login and bans the administrator's IP.
dashboardRoutes.all("/api/*", (c) =>
  c.json({ error: { message: "Not found", type: "not_found_error" } }, 404),
)
