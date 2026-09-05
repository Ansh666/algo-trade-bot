import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { db, providerStatusTable } from "@workspace/db";
import { desc, sql } from "drizzle-orm";

const router: IRouter = Router();

router.get("/healthz", async (_req, res): Promise<void> => {
  let database = { connected: true, message: "Database connected" };
  try {
    await db.execute(sql`select 1`);
  } catch (error) {
    database = { connected: false, message: error instanceof Error ? error.message : "Database unavailable" };
  }
  let marketData: { connected: boolean; provider: string; message: string; lastSuccessAt: Date | null } | undefined;
  try {
    const [provider] = await db.select().from(providerStatusTable).orderBy(desc(providerStatusTable.lastCheckedAt)).limit(1);
    if (provider) marketData = { connected: provider.connected, provider: provider.provider, message: provider.message ?? "", lastSuccessAt: provider.lastSuccessAt };
  } catch {
    // Database health remains independently represented above.
  }
  const data = HealthCheckResponse.parse({ status: database.connected && (marketData?.connected ?? true) ? "ok" : "degraded", database, marketData });
  res.json(data);
});

export default router;
