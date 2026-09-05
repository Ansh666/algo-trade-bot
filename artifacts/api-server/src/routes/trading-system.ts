import { Router, type IRouter } from "express";
import { desc } from "drizzle-orm";
import {
  db, fillsTable, marketCandlesTable, modelPredictionsTable, strategyDecisionsTable,
} from "@workspace/db";
import {
  EmergencyStopPaperSessionResponse, GetTradingSystemStatusResponse,
  ListRecentModelPredictionsQueryParams, ListRecentModelPredictionsResponse,
  ListRecentPaperFillsQueryParams, ListRecentPaperFillsResponse,
  ListRecentStrategyDecisionsQueryParams, ListRecentStrategyDecisionsResponse,
  StartPaperSessionResponse, StopPaperSessionResponse, SubmitPaperOrderBody,
  SubmitPaperOrderResponse, SyncMarketHistoryBody, SyncMarketHistoryResponse,
  TestMarketDataProviderResponse,
} from "@workspace/api-zod";
import { normalizeApiData } from "../lib/api-serialize";
import { logger } from "../lib/logger";
import { getMarketDataProvider, NSE_UNIVERSE, type Quote } from "../trading/market-data";
import { PaperTradingService } from "../trading/paper-service";

const router: IRouter = Router();
const provider = getMarketDataProvider();
let timer: NodeJS.Timeout | undefined;
const latestQuotes = new Map<string, Quote>();
const service = new PaperTradingService();
async function marketCycle() {
  for (const symbol of NSE_UNIVERSE) {
    try {
      const quote = await provider.quote(symbol);
      latestQuotes.set(symbol, quote);
      const candles = await provider.candles(symbol, new Date(Date.now() - 5 * 60 * 60_000), new Date(), 5);
      await service.onQuote(quote, candles);
    } catch (error) {
      logger.warn({ provider: provider.name, symbol, err: error }, "Market data cycle skipped quote");
      break;
    }
  }
}
function startLoop() {
  if (timer) return;
  void marketCycle();
  timer = setInterval(() => void marketCycle(), Number(process.env.MARKET_LOOP_INTERVAL_MS ?? 15_000));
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
  }));
});
router.post("/trading-system/provider/test", async (_req, res): Promise<void> => {
  res.json(TestMarketDataProviderResponse.parse(await provider.test()));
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
  const connectivity = await provider.test();
  if (!connectivity.connected) {
    req.log.warn({ provider: provider.name, reason: connectivity.message }, "Paper session blocked: market data unavailable");
    res.status(503).json({ error: connectivity.message });
    return;
  }
  const state = await service.start();
  startLoop();
  res.json(StartPaperSessionResponse.parse(state));
});
router.post("/paper/session/stop", async (_req, res): Promise<void> => {
  stopLoop();
  res.json(StopPaperSessionResponse.parse(await service.stop()));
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

export default router;