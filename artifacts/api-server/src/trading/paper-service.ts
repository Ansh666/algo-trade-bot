import { and, desc, eq, inArray } from "drizzle-orm";
import {
  db, fillsTable, instrumentsTable, marketTicksTable, modelPredictionsTable, paperAccountsTable,
  paperLedgerTable, paperOrdersTable, positionsTable, riskDecisionsTable, strategyDecisionsTable,
  tradesTable, tradingSessionsTable, tradingSettingsTable, ordersTable,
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
  async ensureAccount() {
    const [account] = await db.select().from(paperAccountsTable).orderBy(desc(paperAccountsTable.id)).limit(1);
    if (account) return account;
    const initial = String(Number(process.env.PAPER_INITIAL_BALANCE ?? 100_000));
    const [created] = await db.insert(paperAccountsTable).values({ initialBalance: initial, cashBalance: initial }).returning();
    return created;
  }
  async activeSession() {
    const [session] = await db.select().from(tradingSessionsTable).where(and(eq(tradingSessionsTable.date, today()), inArray(tradingSessionsTable.status, ["scanning", "trading"]))).orderBy(desc(tradingSessionsTable.id)).limit(1);
    return session;
  }
  async status() {
    const account = await this.ensureAccount(); const session = await this.activeSession();
    const positions = await db.select().from(positionsTable).where(inArray(positionsTable.status, activeStatuses));
    return { active: Boolean(session), emergencyStopped: session?.emergencyStopped ?? false, openPositions: positions.length, availableBalance: n(account.cashBalance) - n(account.reservedBalance), realizedPnl: n(account.realizedPnl) };
  }
  async start() {
    const account = await this.ensureAccount(); const existing = await this.activeSession();
    if (existing) return this.status();
    const [settings] = await db.select().from(tradingSettingsTable).orderBy(desc(tradingSettingsTable.id)).limit(1);
    await db.insert(tradingSessionsTable).values({ date: today(), status: "trading", mode: "paper", provider: process.env.MARKET_DATA_PROVIDER ?? "groww", dailyLossLimit: settings?.dailyMaxLoss ?? "2000", dailyProfitCap: settings?.dailyProfitCap ?? "4000", allocatedCapital: account.cashBalance, emergencyStopped: false, startedAt: new Date() });
    return this.status();
  }
  async stop(emergency = false, quotes = new Map<string, Quote>()) {
    const session = await this.activeSession();
    if (!session) return this.status();
    if (emergency) {
      const positions = await db.select().from(positionsTable).where(inArray(positionsTable.status, activeStatuses));
      for (const position of positions) {
        const quote = quotes.get(position.symbol);
        if (!quote) throw new Error(`A current quote is required to close ${position.symbol}`);
      }
      for (const position of positions) await this.exit(position.id, quotes.get(position.symbol)!, "forced_close");
    }
    await db.update(tradingSessionsTable).set({ status: "closed", emergencyStopped: emergency, stoppedAt: new Date() }).where(eq(tradingSessionsTable.id, session.id));
    return this.status();
  }
  async submit(input: PaperOrderInput, quote: Quote) {
    const session = await this.activeSession(); if (!session) throw new Error("Paper session is not accepting orders");
    const account = await this.ensureAccount();
    const positions = await db.select().from(positionsTable).where(inArray(positionsTable.status, activeStatuses));
    const verdict = assessRisk(input, quote, {
      sessionActive: true, emergencyStopped: session.emergencyStopped, dailyPnl: n(session.realizedPnl),
      dailyLossLimit: n(session.dailyLossLimit), dailyProfitCap: n(session.dailyProfitCap),
      maxPositions: Number(process.env.PAPER_MAX_POSITIONS ?? 3), maxTrades: Number(process.env.PAPER_MAX_TRADES ?? 10),
    }, n(account.cashBalance) - n(account.reservedBalance), positions.length, session.tradeCount);
    const [risk] = await db.insert(riskDecisionsTable).values({ sessionId: session.id, approved: verdict.approved, reason: verdict.reason, requestedQuantity: input.quantity, approvedQuantity: verdict.approved ? input.quantity : 0, riskAmount: String(Math.abs(quote.lastPrice - input.stopLoss) * input.quantity) }).returning();
    if (!verdict.approved) throw new Error(verdict.reason);
    const reference = input.side === "buy" ? quote.ask : quote.bid;
    const price = reference * (1 + (input.side === "buy" ? 1 : -1) * Number(process.env.PAPER_SLIPPAGE_BPS ?? 5) / 10_000);
    const entryCharges = charges(price * input.quantity, input.side);
    const reserve = price * input.quantity + entryCharges;
    if (reserve > n(account.cashBalance) - n(account.reservedBalance)) throw new Error("Insufficient balance after charges");
    const result = await db.transaction(async (tx: any) => {
      await tx.insert(instrumentsTable).values({ symbol: input.symbol, name: input.symbol, currentPrice: String(quote.lastPrice) }).onConflictDoNothing();
      const [instrument] = await tx.select().from(instrumentsTable).where(eq(instrumentsTable.symbol, input.symbol)).limit(1);
      const [paperOrder] = await tx.insert(paperOrdersTable).values({ accountId: account.id, sessionId: session.id, symbol: input.symbol, side: input.side, quantity: input.quantity, stopLoss: String(input.stopLoss), target: String(input.target), status: "filled" }).returning();
      const [legacyOrder] = await tx.insert(ordersTable).values({ instrumentId: instrument.id, accountId: account.id, paperOrderId: paperOrder.id, symbol: input.symbol, orderType: "market", side: input.side, quantity: input.quantity, price: String(price), filledPrice: String(price), filledQuantity: input.quantity, status: "complete", executionMode: "paper" }).returning();
      const [position] = await tx.insert(positionsTable).values({ instrumentId: instrument.id, symbol: input.symbol, side: input.side === "buy" ? "long" : "short", entryPrice: String(price), currentPrice: String(price), stopLoss: String(input.stopLoss), target: String(input.target), quantity: input.quantity, positionValue: String(price * input.quantity), plannedRisk: String(Math.abs(price - input.stopLoss) * input.quantity), plannedReward: String(Math.abs(input.target - price) * input.quantity), status: "entry_filled", sessionId: session.id, accountId: account.id, paperOrderId: paperOrder.id, entryOrderId: legacyOrder.id, highestPrice: String(price), lowestPrice: String(price), charges: String(entryCharges) }).returning();
      await tx.insert(fillsTable).values({ paperOrderId: paperOrder.id, symbol: input.symbol, side: input.side, quantity: input.quantity, price: String(price), charges: String(entryCharges), slippageBps: String(process.env.PAPER_SLIPPAGE_BPS ?? 5) });
      await tx.update(paperAccountsTable).set({ reservedBalance: String(n(account.reservedBalance) + reserve), chargesPaid: String(n(account.chargesPaid) + entryCharges) }).where(eq(paperAccountsTable.id, account.id));
      await tx.insert(paperLedgerTable).values({ accountId: account.id, paperOrderId: paperOrder.id, type: "reserve", amount: String(-reserve), balanceAfter: String(n(account.cashBalance) - n(account.reservedBalance) - reserve), description: `Reserved for ${input.symbol}` });
      await tx.update(tradingSessionsTable).set({ tradeCount: session.tradeCount + 1, lastHeartbeatAt: new Date() }).where(eq(tradingSessionsTable.id, session.id));
      return { id: paperOrder.id, fillPrice: price, charges: entryCharges, riskId: risk.id, position };
    });
    return result;
  }
  async exit(positionId: number, quote: Quote, reason: "target" | "stop_loss" | "forced_close") {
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
      await tx.insert(tradesTable).values({ instrumentId: position.instrumentId, symbol: position.symbol, positionId: position.id, sessionId: position.sessionId, accountId: position.accountId, paperOrderId: position.paperOrderId, entryPrice: position.entryPrice, exitPrice: String(price), quantity: position.quantity, positionValue: position.positionValue, grossPnl: String(gross), charges: String(totalCharges), pnl: String(pnl), pnlPercent: String(gross / (n(position.entryPrice) * position.quantity) * 100), exitReason: reason, durationSeconds: Math.floor((Date.now() - position.entryAt.getTime()) / 1000), entryAt: position.entryAt, exitAt: new Date() });
      await tx.update(paperAccountsTable).set({ reservedBalance: String(Math.max(0, n(account.reservedBalance) - reserve)), cashBalance: String(n(account.cashBalance) + pnl), realizedPnl: String(n(account.realizedPnl) + pnl), chargesPaid: String(n(account.chargesPaid) + exitCharges) }).where(eq(paperAccountsTable.id, account.id));
      await tx.insert(paperLedgerTable).values({ accountId: account.id, paperOrderId: position.paperOrderId, type: "pnl", amount: String(pnl), balanceAfter: String(n(account.cashBalance) + pnl), description: `${reason}: ${position.symbol}` });
      await tx.update(tradingSessionsTable).set({ realizedPnl: String(n((await tx.select().from(tradingSessionsTable).where(eq(tradingSessionsTable.id, position.sessionId!)).limit(1))[0].realizedPnl) + pnl) }).where(eq(tradingSessionsTable.id, position.sessionId!));
      return { pnl, price };
    });
  }
  async onQuote(quote: Quote, candles?: Candle[]) {
    await db.insert(marketTicksTable).values({ provider: quote.provider, symbol: quote.symbol, lastPrice: String(quote.lastPrice), bid: String(quote.bid), ask: String(quote.ask), volume: String(quote.volume), providerTimestamp: quote.timestamp });
    const open = await db.select().from(positionsTable).where(and(eq(positionsTable.symbol, quote.symbol), inArray(positionsTable.status, activeStatuses)));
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
    const session = await this.activeSession();
    await db.transaction(async (tx: any) => {
      const [savedPrediction] = await tx.insert(modelPredictionsTable).values({ sessionId: session?.id, symbol: quote.symbol, modelVersion: prediction.modelVersion, isHeuristic: prediction.isHeuristic, direction: prediction.direction, confidence: String(prediction.confidence), features }).returning();
      const action = prediction.direction === "long" && score >= 60 ? "buy" : prediction.direction === "short" && score >= 60 ? "sell" : "hold";
      const [decision] = await tx.insert(strategyDecisionsTable).values({ sessionId: session?.id, predictionId: savedPrediction.id, symbol: quote.symbol, strategy: "ema_vwap_rsi", regime: features.regime, score: String(score), action, reason: `EMA/RSI/VWAP score ${score.toFixed(1)}` }).returning();
      if (action === "hold") await tx.insert(riskDecisionsTable).values({ sessionId: session?.id, strategyDecisionId: decision.id, approved: false, reason: "Strategy hold", requestedQuantity: 0, approvedQuantity: 0 });
    });
  }
}