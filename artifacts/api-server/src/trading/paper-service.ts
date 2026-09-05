import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  db, featureSnapshotsTable, fillsTable, instrumentsTable, marketCandlesTable, marketTicksTable, modelPredictionsTable, paperAccountsTable,
  paperLedgerTable, paperOrdersTable, positionsTable, riskDecisionsTable, strategyDecisionsTable,
  tradesTable, tradingSessionsTable, tradingSettingsTable, ordersTable, paperTestRunsTable,
} from "@workspace/db";
import { indicators, strategyScore } from "./analysis";
import { getModelInference } from "./model";
import type { Candle, Quote } from "./market-data";
import { assessRisk, type PaperOrderInput } from "./paper-broker";

const activeStatuses = ["entry_filled", "protected", "trailing_active"] as const;
const n = (value: unknown) => Number(value ?? 0);
const today = () => new Date().toISOString().slice(0, 10);
const charges = (turnover: number, side: "buy" | "sell") => {
  const brokerage = Math.min(20, turnover * 0.0003); const exchange = turnover * 0.0000297;
  return brokerage + (side === "sell" ? turnover * 0.00025 : 0) + exchange + (brokerage + exchange) * 0.18 + turnover * 0.000001;
};

/** DB is the source of truth; no position, balance, or session state is cached here. */
export class PaperTradingService {
  async ensureAccount(accountId?: number) {
    const [account] = accountId
      ? await db.select().from(paperAccountsTable).where(and(eq(paperAccountsTable.id, accountId), eq(paperAccountsTable.status, "active"))).limit(1)
      : await db.select().from(paperAccountsTable).where(eq(paperAccountsTable.status, "active")).orderBy(desc(paperAccountsTable.id)).limit(1);
    if (account) return account;
    if (accountId) throw new Error("Active paper account not found");
    const initial = String(Number(process.env.PAPER_INITIAL_BALANCE ?? 100_000));
    const [created] = await db.insert(paperAccountsTable).values({ initialBalance: initial, cashBalance: initial }).returning();
    return created;
  }
  async createAccount(name: string, initialBalance: number) {
    return db.transaction(async (tx: any) => {
      const [created] = await tx.insert(paperAccountsTable).values({ name, initialBalance: String(initialBalance), cashBalance: String(initialBalance) }).returning();
      await tx.insert(paperLedgerTable).values({ accountId: created.id, type: "deposit", amount: String(initialBalance), balanceAfter: String(initialBalance), description: "Initial virtual funding" });
      return created;
    });
  }
  async resetAccount(accountId: number, confirmation: string) {
    if (confirmation !== `RESET PAPER ACCOUNT ${accountId}`) throw new Error(`Confirmation must exactly equal RESET PAPER ACCOUNT ${accountId}`);
    const open = await db.select().from(positionsTable).where(and(eq(positionsTable.accountId, accountId), inArray(positionsTable.status, activeStatuses)));
    if (open.length) throw new Error("Close all account positions before reset");
    const [running] = await db.select().from(tradingSessionsTable).where(and(eq(tradingSessionsTable.accountId, accountId), inArray(tradingSessionsTable.status, ["starting", "scanning", "trading", "closing"]))).limit(1);
    if (running) throw new Error("Stop the account's active session before reset");
    return db.transaction(async (tx: any) => {
      const [account] = await tx.select().from(paperAccountsTable).where(and(eq(paperAccountsTable.id, accountId), eq(paperAccountsTable.status, "active"))).limit(1);
      if (!account) throw new Error("Active paper account not found");
      const [replacement] = await tx.insert(paperAccountsTable).values({ name: account.name, initialBalance: account.initialBalance, cashBalance: account.initialBalance }).returning();
      await tx.update(paperAccountsTable).set({ status: "archived", archivedAt: new Date(), replacedByAccountId: replacement.id }).where(eq(paperAccountsTable.id, account.id));
      await tx.insert(paperLedgerTable).values({ accountId: replacement.id, type: "deposit", amount: replacement.initialBalance, balanceAfter: replacement.initialBalance, description: `Reset replacement for account ${account.id}` });
      return replacement;
    });
  }
  async createTestRun(input: { accountId: number; name: string; universe: string[]; pollIntervalMs: number; maxPositions: number; maxTrades: number; riskPerTrade: number; dailyLossLimit: number; dailyProfitCap: number; autoTradingEnabled: boolean; sessionEndTime: string }) {
    await this.ensureAccount(input.accountId);
    const universe = [...new Set(input.universe.map((symbol) => symbol.trim().toUpperCase()))];
    if (universe.length < 20 || universe.length > 25) throw new Error("Test run universe must contain 20-25 unique symbols");
    const [run] = await db.insert(paperTestRunsTable).values({ ...input, universe, riskPerTrade: String(input.riskPerTrade), dailyLossLimit: String(input.dailyLossLimit), dailyProfitCap: String(input.dailyProfitCap) }).returning();
    return run;
  }
  async activeSession() {
    const [session] = await db.select().from(tradingSessionsTable).where(and(eq(tradingSessionsTable.date, today()), inArray(tradingSessionsTable.status, ["scanning", "trading"]))).orderBy(desc(tradingSessionsTable.id)).limit(1);
    return session;
  }
  async status() {
    const session = await this.activeSession(); const account = await this.ensureAccount(session?.accountId ?? undefined);
    const positions = await db.select().from(positionsTable).where(and(eq(positionsTable.accountId, account.id), inArray(positionsTable.status, activeStatuses)));
    const invested = positions.reduce((sum, position) => sum + n(position.positionValue), 0);
    const unrealizedPnl = positions.reduce((sum, position) => sum + n(position.unrealizedPnl), 0);
    return { active: Boolean(session), sessionId: session?.id ?? null, testRunId: session?.testRunId ?? null, accountId: account.id, emergencyStopped: session?.emergencyStopped ?? false, openPositions: positions.length, cashBalance: n(account.cashBalance), reservedBalance: n(account.reservedBalance), invested, availableBalance: n(account.cashBalance) - n(account.reservedBalance), equity: n(account.cashBalance) + unrealizedPnl, realizedPnl: n(account.realizedPnl), unrealizedPnl };
  }
  async start(testRunId?: number, accountId?: number) {
    const [run] = testRunId ? await db.select().from(paperTestRunsTable).where(eq(paperTestRunsTable.id, testRunId)).limit(1) : [];
    if (testRunId && !run) throw new Error("Paper test run not found");
    const account = await this.ensureAccount(run?.accountId ?? accountId); const existing = await this.activeSession();
    if (existing) return this.status();
    const [settings] = await db.select().from(tradingSettingsTable).orderBy(desc(tradingSettingsTable.id)).limit(1);
    await db.transaction(async (tx: any) => {
      await tx.insert(tradingSessionsTable).values({ date: today(), status: "trading", mode: "paper", provider: process.env.MARKET_DATA_PROVIDER ?? "groww", accountId: account.id, testRunId: run?.id, dailyLossLimit: run?.dailyLossLimit ?? settings?.dailyMaxLoss ?? process.env.PAPER_DAILY_LOSS_LIMIT ?? "2000", dailyProfitCap: run?.dailyProfitCap ?? settings?.dailyProfitCap ?? process.env.PAPER_DAILY_PROFIT_CAP ?? "4000", allocatedCapital: account.cashBalance, emergencyStopped: false, startedAt: new Date() });
      if (run) await tx.update(paperTestRunsTable).set({ status: "running", startedAt: new Date() }).where(eq(paperTestRunsTable.id, run.id));
    });
    return this.status();
  }
  async stop(emergency = false, quotes = new Map<string, Quote>()) {
    const session = await this.activeSession();
    if (!session) return this.status();
    const positions = await db.select().from(positionsTable).where(and(eq(positionsTable.sessionId, session.id), inArray(positionsTable.status, activeStatuses)));
    for (const position of positions) {
      const quote = quotes.get(position.symbol);
      if (!quote) throw new Error(`A current quote is required to close ${position.symbol}`);
    }
    for (const position of positions) await this.exit(position.id, quotes.get(position.symbol)!, emergency ? "forced_close" : "end_of_day");
    await db.update(tradingSessionsTable).set({ status: "closed", emergencyStopped: emergency, stoppedAt: new Date() }).where(eq(tradingSessionsTable.id, session.id));
    if (session.testRunId) await db.update(paperTestRunsTable).set({ status: "stopped", stoppedAt: new Date() }).where(eq(paperTestRunsTable.id, session.testRunId));
    return this.status();
  }
  async enforceDailyLimits(quotes: Map<string, Quote>) {
    const session = await this.activeSession();
    if (!session) return false;
    const positions = await db.select().from(positionsTable).where(and(eq(positionsTable.sessionId, session.id), inArray(positionsTable.status, activeStatuses)));
    const unrealized = positions.reduce((sum, position) => sum + n(position.unrealizedPnl), 0);
    await db.update(tradingSessionsTable).set({ unrealizedPnl: String(unrealized), lastHeartbeatAt: new Date() }).where(eq(tradingSessionsTable.id, session.id));
    const dailyPnl = n(session.realizedPnl) + unrealized;
    const limitReached = dailyPnl <= -n(session.dailyLossLimit) || dailyPnl >= n(session.dailyProfitCap);
    if (!limitReached) return false;
    for (const position of positions) if (!quotes.has(position.symbol)) throw new Error(`A current quote is required to close ${position.symbol}`);
    await db.update(tradingSessionsTable).set({ status: "closing" }).where(eq(tradingSessionsTable.id, session.id));
    for (const position of positions) await this.exit(position.id, quotes.get(position.symbol)!, "daily_limit");
    await db.update(tradingSessionsTable).set({ status: dailyPnl < 0 ? "loss_locked" : "profit_locked", stoppedAt: new Date() }).where(eq(tradingSessionsTable.id, session.id));
    if (session.testRunId) await db.update(paperTestRunsTable).set({ status: "stopped", stoppedAt: new Date() }).where(eq(paperTestRunsTable.id, session.testRunId));
    return true;
  }
  async submit(input: PaperOrderInput, quote: Quote, strategyDecisionId?: number) {
    const session = await this.activeSession(); if (!session) throw new Error("Paper session is not accepting orders");
    const account = await this.ensureAccount(session.accountId ?? undefined);
    const positions = await db.select().from(positionsTable).where(and(eq(positionsTable.accountId, account.id), inArray(positionsTable.status, activeStatuses)));
    const [run] = session.testRunId ? await db.select().from(paperTestRunsTable).where(eq(paperTestRunsTable.id, session.testRunId)).limit(1) : [];
    const verdict = assessRisk(input, quote, {
      sessionActive: true, emergencyStopped: session.emergencyStopped, dailyPnl: n(session.realizedPnl),
      dailyLossLimit: n(session.dailyLossLimit), dailyProfitCap: n(session.dailyProfitCap),
       maxPositions: run?.maxPositions ?? Number(process.env.PAPER_MAX_POSITIONS ?? 3), maxTrades: run?.maxTrades ?? Number(process.env.PAPER_MAX_TRADES ?? 10), riskPerTrade: n(run?.riskPerTrade ?? process.env.PAPER_RISK_PER_TRADE ?? 500),
    }, n(account.cashBalance) - n(account.reservedBalance), positions.length, session.tradeCount);
    const riskRecord = { sessionId: session.id, testRunId: session.testRunId, strategyDecisionId, approved: verdict.approved, reason: verdict.reason, requestedQuantity: input.quantity, approvedQuantity: verdict.approved ? input.quantity : 0, riskAmount: String(Math.abs(quote.lastPrice - input.stopLoss) * input.quantity) };
    if (!verdict.approved) {
      await db.insert(riskDecisionsTable).values(riskRecord);
      throw new Error(verdict.reason);
    }
    const reference = input.side === "buy" ? quote.ask : quote.bid;
    const price = reference * (1 + (input.side === "buy" ? 1 : -1) * Number(process.env.PAPER_SLIPPAGE_BPS ?? 5) / 10_000);
    const entryCharges = charges(price * input.quantity, input.side);
    const reserve = price * input.quantity + entryCharges;
    if (reserve > n(account.cashBalance) - n(account.reservedBalance)) throw new Error("Insufficient balance after charges");
    const result = await db.transaction(async (tx: any) => {
      const [risk] = await tx.insert(riskDecisionsTable).values(riskRecord).returning();
      await tx.insert(instrumentsTable).values({ symbol: input.symbol, name: input.symbol, currentPrice: String(quote.lastPrice) }).onConflictDoNothing();
      const [instrument] = await tx.select().from(instrumentsTable).where(eq(instrumentsTable.symbol, input.symbol)).limit(1);
      const [paperOrder] = await tx.insert(paperOrdersTable).values({ accountId: account.id, sessionId: session.id, symbol: input.symbol, side: input.side, quantity: input.quantity, stopLoss: String(input.stopLoss), target: String(input.target), status: "filled" }).returning();
      const [legacyOrder] = await tx.insert(ordersTable).values({ instrumentId: instrument.id, accountId: account.id, paperOrderId: paperOrder.id, symbol: input.symbol, orderType: "market", side: input.side, quantity: input.quantity, price: String(price), filledPrice: String(price), filledQuantity: input.quantity, status: "complete", executionMode: "paper" }).returning();
       const [position] = await tx.insert(positionsTable).values({ instrumentId: instrument.id, symbol: input.symbol, side: input.side === "buy" ? "long" : "short", entryPrice: String(price), currentPrice: String(price), stopLoss: String(input.stopLoss), target: String(input.target), quantity: input.quantity, positionValue: String(price * input.quantity), plannedRisk: String(Math.abs(price - input.stopLoss) * input.quantity), plannedReward: String(Math.abs(input.target - price) * input.quantity), status: "entry_filled", sessionId: session.id, testRunId: session.testRunId, accountId: account.id, paperOrderId: paperOrder.id, entryOrderId: legacyOrder.id, highestPrice: String(price), lowestPrice: String(price), charges: String(entryCharges) }).returning();
      await tx.insert(fillsTable).values({ paperOrderId: paperOrder.id, symbol: input.symbol, side: input.side, quantity: input.quantity, price: String(price), charges: String(entryCharges), slippageBps: String(process.env.PAPER_SLIPPAGE_BPS ?? 5) });
      await tx.update(paperAccountsTable).set({ reservedBalance: String(n(account.reservedBalance) + reserve), chargesPaid: String(n(account.chargesPaid) + entryCharges) }).where(eq(paperAccountsTable.id, account.id));
      await tx.insert(paperLedgerTable).values({ accountId: account.id, paperOrderId: paperOrder.id, type: "reserve", amount: String(-reserve), balanceAfter: String(n(account.cashBalance) - n(account.reservedBalance) - reserve), description: `Reserved for ${input.symbol}` });
      await tx.update(tradingSessionsTable).set({ tradeCount: session.tradeCount + 1, lastHeartbeatAt: new Date() }).where(eq(tradingSessionsTable.id, session.id));
      return { id: paperOrder.id, fillPrice: price, charges: entryCharges, riskId: risk.id, position };
    });
    return result;
  }
  async exit(positionId: number, quote: Quote, reason: "target" | "stop_loss" | "forced_close" | "end_of_day" | "daily_limit") {
    return db.transaction(async (tx: any) => {
      const [position] = await tx.select().from(positionsTable).where(eq(positionsTable.id, positionId)).limit(1);
      if (!position || !activeStatuses.includes(position.status as any)) throw new Error("Paper position not found");
      const side = position.side === "long" ? "sell" : "buy"; const price = (side === "sell" ? quote.bid : quote.ask) * (1 + (side === "sell" ? -1 : 1) * Number(process.env.PAPER_SLIPPAGE_BPS ?? 5) / 10_000);
      const gross = (price - n(position.entryPrice)) * position.quantity * (position.side === "long" ? 1 : -1);
      const exitCharges = charges(price * position.quantity, side); const totalCharges = n(position.charges) + exitCharges; const pnl = gross - totalCharges;
      const [account] = await tx.select().from(paperAccountsTable).where(eq(paperAccountsTable.id, position.accountId!)).limit(1);
      const reserve = n(position.entryPrice) * position.quantity + n(position.charges);
      await tx.update(positionsTable).set({ status: "closed", currentPrice: String(price), unrealizedPnl: String(pnl), exitAt: new Date() }).where(eq(positionsTable.id, position.id));
      await tx.update(paperOrdersTable).set({ status: "closed" }).where(eq(paperOrdersTable.id, position.paperOrderId!));
      await tx.insert(fillsTable).values({ paperOrderId: position.paperOrderId!, symbol: position.symbol, side, quantity: position.quantity, price: String(price), charges: String(exitCharges), slippageBps: String(process.env.PAPER_SLIPPAGE_BPS ?? 5) });
      await tx.insert(tradesTable).values({ instrumentId: position.instrumentId, symbol: position.symbol, positionId: position.id, sessionId: position.sessionId, testRunId: position.testRunId, accountId: position.accountId, paperOrderId: position.paperOrderId, entryPrice: position.entryPrice, exitPrice: String(price), quantity: position.quantity, positionValue: position.positionValue, grossPnl: String(gross), charges: String(totalCharges), pnl: String(pnl), pnlPercent: String(gross / (n(position.entryPrice) * position.quantity) * 100), exitReason: reason, durationSeconds: Math.floor((Date.now() - position.entryAt.getTime()) / 1000), entryAt: position.entryAt, exitAt: new Date() });
      await tx.update(paperAccountsTable).set({ reservedBalance: String(Math.max(0, n(account.reservedBalance) - reserve)), cashBalance: String(n(account.cashBalance) + pnl), realizedPnl: String(n(account.realizedPnl) + pnl), chargesPaid: String(n(account.chargesPaid) + exitCharges) }).where(eq(paperAccountsTable.id, account.id));
      await tx.insert(paperLedgerTable).values({ accountId: account.id, paperOrderId: position.paperOrderId, type: "pnl", amount: String(pnl), balanceAfter: String(n(account.cashBalance) + pnl), description: `${reason}: ${position.symbol}` });
      await tx.update(tradingSessionsTable).set({ realizedPnl: String(n((await tx.select().from(tradingSessionsTable).where(eq(tradingSessionsTable.id, position.sessionId!)).limit(1))[0].realizedPnl) + pnl) }).where(eq(tradingSessionsTable.id, position.sessionId!));
      return { pnl, price };
    });
  }
  async onQuote(quote: Quote, candles?: Candle[], additionalCandles: Candle[] = []) {
    const session = await this.activeSession();
    await db.insert(marketTicksTable).values({ provider: quote.provider, sessionId: session?.id, testRunId: session?.testRunId ?? 0, symbol: quote.symbol, lastPrice: String(quote.lastPrice), bid: String(quote.bid), ask: String(quote.ask), volume: String(quote.volume), providerTimestamp: quote.timestamp });
    const persistedCandles = [...additionalCandles, ...(candles ?? [])];
    if (persistedCandles.length) {
      await db.insert(marketCandlesTable).values(persistedCandles.map((c) => ({
        provider: c.provider, sessionId: session?.id, testRunId: session?.testRunId ?? 0,
        symbol: c.symbol, interval: c.interval, openedAt: c.openedAt,
        open: String(c.open), high: String(c.high), low: String(c.low), close: String(c.close), volume: String(c.volume),
      }))).onConflictDoUpdate({
        target: [
          marketCandlesTable.provider, marketCandlesTable.testRunId, marketCandlesTable.symbol,
          marketCandlesTable.interval, marketCandlesTable.openedAt,
        ],
        set: {
          sessionId: session?.id,
          open: sql`excluded.open`, high: sql`excluded.high`, low: sql`excluded.low`,
          close: sql`excluded.close`, volume: sql`excluded.volume`,
        },
      });
    }
    const open = session
      ? await db.select().from(positionsTable).where(and(eq(positionsTable.sessionId, session.id), eq(positionsTable.symbol, quote.symbol), inArray(positionsTable.status, activeStatuses)))
      : [];
    for (const position of open) {
      const target = position.side === "long" ? quote.lastPrice >= n(position.target) : quote.lastPrice <= n(position.target);
      const stopped = position.side === "long" ? quote.lastPrice <= n(position.stopLoss) : quote.lastPrice >= n(position.stopLoss);
      if (target || stopped) await this.exit(position.id, quote, target ? "target" : "stop_loss");
      else {
        const initialRisk = Math.abs(n(position.entryPrice) - n(position.stopLoss));
        const high = Math.max(n(position.highestPrice), quote.lastPrice);
        const low = Math.min(n(position.lowestPrice || position.entryPrice), quote.lastPrice);
        const trailing = Number(process.env.PAPER_TRAILING_STOP_PERCENT ?? 0.5) / 100;
        const stopLoss = position.side === "long" && quote.lastPrice >= n(position.entryPrice) + initialRisk
          ? Math.max(n(position.stopLoss), n(position.entryPrice), high * (1 - trailing))
          : position.side === "short" && quote.lastPrice <= n(position.entryPrice) - initialRisk
            ? Math.min(n(position.stopLoss), n(position.entryPrice), low * (1 + trailing)) : n(position.stopLoss);
        await db.update(positionsTable).set({ currentPrice: String(quote.lastPrice), highestPrice: String(high), lowestPrice: String(low), stopLoss: String(stopLoss), status: stopLoss !== n(position.stopLoss) ? "trailing_active" : position.status, unrealizedPnl: String((quote.lastPrice - n(position.entryPrice)) * position.quantity * (position.side === "long" ? 1 : -1)) }).where(eq(positionsTable.id, position.id));
      }
    }
    if (!candles || candles.length < 22) return;
    const features = indicators(candles); const prediction = await getModelInference().predict(quote.symbol, features); const score = strategyScore(features);
    const decision = await db.transaction(async (tx: any) => {
      await tx.insert(featureSnapshotsTable).values({ sessionId: session?.id, testRunId: session?.testRunId ?? 0, symbol: quote.symbol, interval: candles.at(-1)!.interval, candleOpenedAt: candles.at(-1)!.openedAt, features }).onConflictDoNothing();
      const [savedPrediction] = await tx.insert(modelPredictionsTable).values({ sessionId: session?.id, testRunId: session?.testRunId ?? 0, symbol: quote.symbol, modelVersion: prediction.modelVersion, isHeuristic: prediction.isHeuristic, direction: prediction.direction, confidence: String(prediction.confidence), features }).returning();
      const action = prediction.direction === "long" && score >= 60 ? "buy" : prediction.direction === "short" && score >= 60 ? "sell" : "hold";
      const [savedDecision] = await tx.insert(strategyDecisionsTable).values({ sessionId: session?.id, testRunId: session?.testRunId, predictionId: savedPrediction.id, symbol: quote.symbol, strategy: "ema_vwap_rsi", regime: features.regime, score: String(score), action, reason: `EMA/RSI/VWAP score ${score.toFixed(1)}` }).returning();
      if (action === "hold") await tx.insert(riskDecisionsTable).values({ sessionId: session?.id, testRunId: session?.testRunId, strategyDecisionId: savedDecision.id, approved: false, reason: "Strategy hold", requestedQuantity: 0, approvedQuantity: 0 });
      return savedDecision;
    });
    if (!session || decision.action === "hold") return;
    const [run] = session.testRunId ? await db.select().from(paperTestRunsTable).where(eq(paperTestRunsTable.id, session.testRunId)).limit(1) : [];
    const [settings] = await db.select().from(tradingSettingsTable).orderBy(desc(tradingSettingsTable.id)).limit(1);
    if (!(run?.autoTradingEnabled ?? settings?.autoTradingEnabled ?? false)) return;
    const duplicate = open.some((position) => position.symbol === quote.symbol);
    if (duplicate) return;
    const riskBudget = n(run?.riskPerTrade ?? settings?.riskPerTrade ?? process.env.PAPER_RISK_PER_TRADE ?? 500);
    const riskPerShare = Math.max(features.atr, quote.lastPrice * 0.002);
    const quantity = Math.floor(riskBudget / riskPerShare);
    if (quantity < 1) return;
    const side = decision.action;
    const stopLoss = side === "buy" ? quote.lastPrice - riskPerShare : quote.lastPrice + riskPerShare;
    const target = side === "buy" ? quote.lastPrice + riskPerShare * 2 : quote.lastPrice - riskPerShare * 2;
    await this.submit({ symbol: quote.symbol, side, quantity, stopLoss, target }, quote, decision.id);
  }
}