import { Router, type IRouter } from "express";
import { desc, eq } from "drizzle-orm";
import {
  db, fillsTable, marketCandlesTable, modelPredictionsTable, paperAccountsTable, paperTestRunsTable, providerStatusTable, strategyDecisionsTable,
} from "@workspace/db";
import {
  EmergencyStopPaperSessionResponse, GetTradingSystemStatusResponse,
  ListRecentModelPredictionsQueryParams, ListRecentModelPredictionsResponse,
  ListRecentPaperFillsQueryParams, ListRecentPaperFillsResponse,
  ListRecentStrategyDecisionsQueryParams, ListRecentStrategyDecisionsResponse,
  StartPaperSessionResponse, StopPaperSessionResponse, SubmitPaperOrderBody,
  SubmitPaperOrderResponse, SyncMarketHistoryBody, SyncMarketHistoryResponse,
  TestMarketDataProviderResponse, StartPaperSessionBody, ListPaperAccountsResponse,
  CreatePaperAccountBody, CreatePaperAccountResponse, ResetPaperAccountParams,
  ResetPaperAccountBody, ResetPaperAccountResponse, ListPaperTestRunsResponse,
  CreatePaperTestRunBody, CreatePaperTestRunResponse,
} from "@workspace/api-zod";
import { normalizeApiData } from "../lib/api-serialize";
import { logger } from "../lib/logger";
import { configuredUniverse, getMarketDataProvider, type Quote } from "../trading/market-data";
import { PaperTradingService } from "../trading/paper-service";

const router: IRouter = Router();
const provider = getMarketDataProvider();
let timer: NodeJS.Timeout | undefined;
const latestQuotes = new Map<string, Quote>();
const service = new PaperTradingService();
async function persistProviderHealth(result: { connected: boolean; message: string }) {
  const now = new Date();
  const values = { provider: provider.name, connected: result.connected, isDemo: provider.isDemo, message: result.message, transport: provider.transport, streamingStatus: provider.streamingStatus, lastCheckedAt: now, ...(result.connected ? { lastSuccessAt: now, consecutiveFailures: 0 } : {}) };
  await db.insert(providerStatusTable).values(values).onConflictDoUpdate({
    target: providerStatusTable.provider,
    set: result.connected ? values : { connected: false, message: result.message, lastCheckedAt: now, updatedAt: now },
  });
}
async function marketCycle() {
  const session = await service.activeSession();
  const [run] = session?.testRunId ? await db.select().from(paperTestRunsTable).where(eq(paperTestRunsTable.id, session.testRunId)).limit(1) : [];
  const universe = run?.universe ?? configuredUniverse();
  const batch = await provider.quotes(universe);
  batch.quotes.forEach((quote) => latestQuotes.set(quote.symbol, quote));
  await persistProviderHealth({ connected: batch.quotes.length > 0, message: batch.failures.length ? `${batch.quotes.length}/${universe.length} quotes succeeded via REST polling` : "REST polling successful; official streaming unavailable" });
  for (const quote of batch.quotes) {
    const symbol = quote.symbol;
    try {
      const [oneMinute, fiveMinute] = await Promise.all([
        provider.candles(symbol, new Date(Date.now() - 2 * 60 * 60_000), new Date(), 1),
        provider.candles(symbol, new Date(Date.now() - 5 * 60 * 60_000), new Date(), 5),
      ]);
      await service.onQuote(quote, fiveMinute, oneMinute);
    } catch (error) {
      logger.warn({ provider: provider.name, symbol, err: error }, "Market data cycle skipped quote");
    }
  }
  if (await service.enforceDailyLimits(latestQuotes)) {
    stopLoop();
    return;
  }
  if (run) {
    const indiaTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
    if (indiaTime >= run.sessionEndTime) {
      await service.stop(false, latestQuotes);
      stopLoop();
    }
  }
}
function startLoop(intervalMs = Number(process.env.MARKET_LOOP_INTERVAL_MS ?? 15_000)) {
  if (timer) return;
  void marketCycle();
  timer = setInterval(() => void marketCycle(), intervalMs);
  timer.unref();
}
function stopLoop() {
  if (timer) clearInterval(timer);
  timer = undefined;
}

router.get("/trading-system/status", async (_req, res): Promise<void> => {
  const state = await service.status();
  res.json(GetTradingSystemStatusResponse.parse({
    mode: "paper", liveExecutionEnabled: false,
    sessionActive: state.active, emergencyStopped: state.emergencyStopped, provider: provider.name, demo: provider.isDemo,
    marketLoopRunning: Boolean(timer),
    transport: provider.transport, streamingStatus: provider.streamingStatus,
  }));
});
router.post("/trading-system/provider/test", async (_req, res): Promise<void> => {
  const result = await provider.test();
  await persistProviderHealth(result);
  const [saved] = await db.select().from(providerStatusTable).where(eq(providerStatusTable.provider, provider.name)).limit(1);
  res.json(TestMarketDataProviderResponse.parse({ ...result, transport: provider.transport, streamingStatus: provider.streamingStatus, lastCheckedAt: saved.lastCheckedAt, lastSuccessAt: saved.lastSuccessAt }));
});
router.post("/trading-system/history/sync", async (req, res): Promise<void> => {
  const parsed = SyncMarketHistoryBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const symbol = parsed.data.symbol.toUpperCase();
  try {
    const candles = await provider.candles(symbol, new Date(parsed.data.from), new Date(parsed.data.to), parsed.data.intervalMinutes ?? 5);
    if (candles.length) await db.insert(marketCandlesTable).values(candles.map((c) => ({
      provider: c.provider, symbol: c.symbol, interval: c.interval, openedAt: c.openedAt,
      open: String(c.open), high: String(c.high), low: String(c.low), close: String(c.close), volume: String(c.volume),
    }))).onConflictDoNothing();
    res.json(SyncMarketHistoryResponse.parse({ symbol, provider: provider.name, isDemo: provider.isDemo, candles: candles.length }));
  } catch (error) {
    req.log.warn({ provider: provider.name, err: error }, "Historical sync failed");
    res.status(503).json({ error: error instanceof Error ? error.message : "Historical sync failed" });
  }
});
router.post("/paper/session/start", async (req, res): Promise<void> => {
  const input = StartPaperSessionBody.safeParse(req.body ?? {});
  if (!input.success) { res.status(400).json({ error: input.error.message }); return; }
  const connectivity = await provider.test();
  await persistProviderHealth(connectivity);
  if (!connectivity.connected) {
    req.log.warn({ provider: provider.name, reason: connectivity.message }, "Paper session blocked: market data unavailable");
    res.status(503).json({ error: connectivity.message });
    return;
  }
  const state = await service.start(input.data.testRunId, input.data.accountId);
  const [run] = state.testRunId ? await db.select().from(paperTestRunsTable).where(eq(paperTestRunsTable.id, state.testRunId)).limit(1) : [];
  startLoop(run?.pollIntervalMs);
  res.json(StartPaperSessionResponse.parse(state));
});
router.post("/paper/session/stop", async (req, res): Promise<void> => {
  stopLoop();
  try {
    res.json(StopPaperSessionResponse.parse(await service.stop(false, latestQuotes)));
  } catch (error) {
    res.status(409).json({ error: error instanceof Error ? error.message : "Session stop failed" });
  }
});
router.post("/paper/session/emergency-stop", async (req, res): Promise<void> => {
  stopLoop();
  try {
    res.json(EmergencyStopPaperSessionResponse.parse(await service.stop(true, latestQuotes)));
  } catch (error) {
    req.log.warn({ err: error }, "Emergency stop requires current quotes for all positions");
    res.status(409).json({ error: error instanceof Error ? error.message : "Emergency stop failed" });
  }
});
router.post("/paper/orders", async (req, res): Promise<void> => {
  const parsed = SubmitPaperOrderBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  try {
    const symbol = parsed.data.symbol.toUpperCase();
    const quote = latestQuotes.get(symbol) ?? await provider.quote(symbol);
    latestQuotes.set(symbol, quote);
    const fill = await service.submit({ ...parsed.data, symbol }, quote);
    res.status(201).json(SubmitPaperOrderResponse.parse({
      id: fill.id, symbol, side: parsed.data.side, quantity: parsed.data.quantity,
      fillPrice: fill.fillPrice, charges: fill.charges, status: "filled", demo: provider.isDemo,
    }));
  } catch (error) {
    req.log.info({ symbol: parsed.data.symbol, reason: error instanceof Error ? error.message : "risk veto" }, "Paper order rejected");
    res.status(400).json({ error: error instanceof Error ? error.message : "Paper order rejected" });
  }
});
router.get("/trading-system/decisions", async (req, res): Promise<void> => {
  const query = ListRecentStrategyDecisionsQueryParams.safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: query.error.message }); return; }
  const rows = await db.select().from(strategyDecisionsTable).orderBy(desc(strategyDecisionsTable.createdAt)).limit(query.data.limit ?? 50);
  res.json(ListRecentStrategyDecisionsResponse.parse(normalizeApiData(rows)));
});
router.get("/trading-system/predictions", async (req, res): Promise<void> => {
  const query = ListRecentModelPredictionsQueryParams.safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: query.error.message }); return; }
  const rows = await db.select().from(modelPredictionsTable).orderBy(desc(modelPredictionsTable.createdAt)).limit(query.data.limit ?? 50);
  res.json(ListRecentModelPredictionsResponse.parse(normalizeApiData(rows)));
});
router.get("/paper/fills", async (req, res): Promise<void> => {
  const query = ListRecentPaperFillsQueryParams.safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: query.error.message }); return; }
  const rows = await db.select().from(fillsTable).orderBy(desc(fillsTable.createdAt)).limit(query.data.limit ?? 50);
  res.json(ListRecentPaperFillsResponse.parse(normalizeApiData(rows)));
});

router.get("/paper/accounts", async (_req, res): Promise<void> => {
  const rows = await db.select().from(paperAccountsTable).orderBy(desc(paperAccountsTable.createdAt));
  res.json(ListPaperAccountsResponse.parse(normalizeApiData(rows)));
});
router.post("/paper/accounts", async (req, res): Promise<void> => {
  const input = CreatePaperAccountBody.safeParse(req.body);
  if (!input.success) { res.status(400).json({ error: input.error.message }); return; }
  const account = await service.createAccount(input.data.name, input.data.initialBalance);
  res.status(201).json(CreatePaperAccountResponse.parse(normalizeApiData(account)));
});
router.post("/paper/accounts/:id/reset", async (req, res): Promise<void> => {
  const params = ResetPaperAccountParams.safeParse(req.params); const input = ResetPaperAccountBody.safeParse(req.body);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  if (!input.success) { res.status(400).json({ error: input.error.message }); return; }
  try {
    const account = await service.resetAccount(params.data.id, input.data.confirmation);
    res.status(201).json(ResetPaperAccountResponse.parse(normalizeApiData(account)));
  } catch (error) {
    res.status(409).json({ error: error instanceof Error ? error.message : "Account reset failed" });
  }
});
router.get("/paper/test-runs", async (_req, res): Promise<void> => {
  const rows = await db.select().from(paperTestRunsTable).orderBy(desc(paperTestRunsTable.createdAt));
  res.json(ListPaperTestRunsResponse.parse(normalizeApiData(rows)));
});
router.post("/paper/test-runs", async (req, res): Promise<void> => {
  const input = CreatePaperTestRunBody.safeParse(req.body);
  if (!input.success) { res.status(400).json({ error: input.error.message }); return; }
  try {
    const run = await service.createTestRun(input.data);
    res.status(201).json(CreatePaperTestRunResponse.parse(normalizeApiData(run)));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Test run creation failed" });
  }
});

export default router;