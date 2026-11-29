import type { Context } from "hono"

import { isAdminSessionActive } from "~/lib/admin-auth"
import { getCacheDatabaseStatus } from "~/lib/cache-database"

/**
 * Size of the cache database, so the dashboard can warn before eviction.
 * Checks the admin session without renewing it or reissuing its cookies.
 */
export async function handleGetCacheStatus(c: Context): Promise<Response> {
  c.header("Cache-Control", "no-store")
  if (!(await isAdminSessionActive(c.req.raw)))
    return c.json(
      { error: { message: "Unauthorized", type: "authentication_error" } },
      401,
    )
  return c.json(getCacheDatabaseStatus())
}
