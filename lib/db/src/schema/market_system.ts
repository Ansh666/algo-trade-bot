import { boolean, index, integer, jsonb, numeric, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

const auditColumns = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
};

export const marketTicksTable = pgTable("market_ticks", {
  id: serial("id").primaryKey(),
  provider: text("provider").notNull(),
  exchange: text("exchange").notNull().default("NSE"),
  segment: text("segment").notNull().default("CASH"),
  symbol: text("symbol").notNull(),
  lastPrice: numeric("last_price", { precision: 16, scale: 4 }).notNull(),
  bid: numeric("bid", { precision: 16, scale: 4 }),
  ask: numeric("ask", { precision: 16, scale: 4 }),
  volume: numeric("volume", { precision: 20, scale: 0 }).notNull().default("0"),
  providerTimestamp: timestamp("provider_timestamp", { withTimezone: true }).notNull(),
  raw: jsonb("raw"),
  ...auditColumns,
}, (table) => [index("market_ticks_symbol_time_idx").on(table.symbol, table.providerTimestamp)]);

export const marketCandlesTable = pgTable("market_candles", {
  id: serial("id").primaryKey(),
  provider: text("provider").notNull(),
  exchange: text("exchange").notNull().default("NSE"),
  segment: text("segment").notNull().default("CASH"),
  symbol: text("symbol").notNull(),
  interval: text("interval").notNull(),
  openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
  open: numeric("open", { precision: 16, scale: 4 }).notNull(),
  high: numeric("high", { precision: 16, scale: 4 }).notNull(),
  low: numeric("low", { precision: 16, scale: 4 }).notNull(),
  close: numeric("close", { precision: 16, scale: 4 }).notNull(),
  volume: numeric("volume", { precision: 20, scale: 0 }).notNull().default("0"),
  ...auditColumns,
}, (table) => [uniqueIndex("market_candles_identity_idx").on(table.provider, table.symbol, table.interval, table.openedAt)]);

export const providerStatusTable = pgTable("provider_status", {
  id: serial("id").primaryKey(),
  provider: text("provider").notNull().unique(),
  connected: boolean("connected").notNull().default(false),
  isDemo: boolean("is_demo").notNull().default(false),
  message: text("message"),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const modelPredictionsTable = pgTable("model_predictions", {
  id: serial("id").primaryKey(),
  sessionId: integer("session_id"),
  symbol: text("symbol").notNull(),
  modelVersion: text("model_version").notNull(),
  isHeuristic: boolean("is_heuristic").notNull().default(false),
  direction: text("direction", { enum: ["long", "short", "flat"] }).notNull(),
  confidence: numeric("confidence", { precision: 6, scale: 5 }).notNull(),
  features: jsonb("features").notNull(),
  ...auditColumns,
});

export const strategyDecisionsTable = pgTable("strategy_decisions", {
  id: serial("id").primaryKey(),
  sessionId: integer("session_id"),
  predictionId: integer("prediction_id"),
  symbol: text("symbol").notNull(),
  strategy: text("strategy").notNull(),
  regime: text("regime").notNull(),
  score: numeric("score", { precision: 7, scale: 3 }).notNull(),
  action: text("action", { enum: ["buy", "sell", "hold"] }).notNull(),
  reason: text("reason").notNull(),
  ...auditColumns,
});

export const riskDecisionsTable = pgTable("risk_decisions", {
  id: serial("id").primaryKey(),
  sessionId: integer("session_id"),
  strategyDecisionId: integer("strategy_decision_id"),
  approved: boolean("approved").notNull(),
  reason: text("reason").notNull(),
  requestedQuantity: integer("requested_quantity").notNull(),
  approvedQuantity: integer("approved_quantity").notNull().default(0),
  riskAmount: numeric("risk_amount", { precision: 14, scale: 2 }).notNull().default("0"),
  ...auditColumns,
});

export const paperAccountsTable = pgTable("paper_accounts", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().default("default"),
  currency: text("currency").notNull().default("INR"),
  initialBalance: numeric("initial_balance", { precision: 16, scale: 2 }).notNull(),
  cashBalance: numeric("cash_balance", { precision: 16, scale: 2 }).notNull(),
  reservedBalance: numeric("reserved_balance", { precision: 16, scale: 2 }).notNull().default("0"),
  realizedPnl: numeric("realized_pnl", { precision: 16, scale: 2 }).notNull().default("0"),
  chargesPaid: numeric("charges_paid", { precision: 16, scale: 2 }).notNull().default("0"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  ...auditColumns,
});

export const paperOrdersTable = pgTable("paper_orders", {
  id: serial("id").primaryKey(),
  accountId: integer("account_id").notNull(),
  sessionId: integer("session_id").notNull(),
  symbol: text("symbol").notNull(),
  side: text("side", { enum: ["buy", "sell"] }).notNull(),
  quantity: integer("quantity").notNull(),
  orderType: text("order_type", { enum: ["market", "limit"] }).notNull().default("market"),
  limitPrice: numeric("limit_price", { precision: 16, scale: 4 }),
  stopLoss: numeric("stop_loss", { precision: 16, scale: 4 }).notNull(),
  target: numeric("target", { precision: 16, scale: 4 }).notNull(),
  status: text("status", { enum: ["pending", "filled", "rejected", "cancelled", "closed"] }).notNull().default("pending"),
  rejectionReason: text("rejection_reason"),
  ...auditColumns,
});

export const fillsTable = pgTable("fills", {
  id: serial("id").primaryKey(),
  paperOrderId: integer("paper_order_id").notNull(),
  symbol: text("symbol").notNull(),
  side: text("side", { enum: ["buy", "sell"] }).notNull(),
  quantity: integer("quantity").notNull(),
  price: numeric("price", { precision: 16, scale: 4 }).notNull(),
  charges: numeric("charges", { precision: 14, scale: 2 }).notNull().default("0"),
  slippageBps: numeric("slippage_bps", { precision: 8, scale: 3 }).notNull().default("0"),
  ...auditColumns,
});

export const auditEventsTable = pgTable("audit_events", {
  id: serial("id").primaryKey(),
  eventType: text("event_type").notNull(),
  actor: text("actor").notNull().default("system"),
  entityType: text("entity_type"),
  entityId: text("entity_id"),
  message: text("message").notNull(),
  metadata: jsonb("metadata"),
  ...auditColumns,
});

export const paperLedgerTable = pgTable("paper_ledger", {
  id: serial("id").primaryKey(),
  accountId: integer("account_id").notNull(),
  paperOrderId: integer("paper_order_id"),
  type: text("type", { enum: ["deposit", "reserve", "release", "fill", "charge", "pnl"] }).notNull(),
  amount: numeric("amount", { precision: 16, scale: 2 }).notNull(),
  balanceAfter: numeric("balance_after", { precision: 16, scale: 2 }).notNull(),
  description: text("description").notNull(),
  ...auditColumns,
});

export const insertMarketTickSchema = createInsertSchema(marketTicksTable).omit({ id: true, createdAt: true });
export const insertMarketCandleSchema = createInsertSchema(marketCandlesTable).omit({ id: true, createdAt: true });
export type MarketTick = typeof marketTicksTable.$inferSelect;
export type MarketCandle = typeof marketCandlesTable.$inferSelect;
export type PaperOrderRecord = typeof paperOrdersTable.$inferSelect;
export type InsertMarketTick = z.infer<typeof insertMarketTickSchema>;
export type InsertMarketCandle = z.infer<typeof insertMarketCandleSchema>;