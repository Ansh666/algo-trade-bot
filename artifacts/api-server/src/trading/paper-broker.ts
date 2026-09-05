import type { Quote } from "./market-data";

export type Side = "buy" | "sell";
export type PaperOrderInput = { symbol: string; side: Side; quantity: number; stopLoss: number; target: number };
export type PaperPosition = PaperOrderInput & { id: number; entryPrice: number; reserved: number; charges: number; highWatermark: number; lowWatermark: number };
export type RiskState = { sessionActive: boolean; emergencyStopped: boolean; dailyPnl: number; dailyLossLimit: number; dailyProfitCap: number; maxPositions: number; maxTrades: number; riskPerTrade?: number };
export function assessRisk(order: PaperOrderInput, quote: Quote, state: RiskState, available: number, openPositions: number, trades: number) {
  if (!state.sessionActive || state.emergencyStopped) return { approved: false, reason: "Paper session is not accepting orders" };
  if (state.dailyPnl <= -state.dailyLossLimit || state.dailyPnl >= state.dailyProfitCap) return { approved: false, reason: "Daily P&L limit reached" };
  if (openPositions >= state.maxPositions) return { approved: false, reason: "Maximum open positions reached" };
  if (trades >= state.maxTrades) return { approved: false, reason: "Maximum daily trades reached" };
  if (!Number.isInteger(order.quantity) || order.quantity <= 0) return { approved: false, reason: "Quantity must be a positive integer" };
  if (order.side === "buy" && (order.stopLoss >= quote.lastPrice || order.target <= quote.lastPrice)) return { approved: false, reason: "Long stop and target must bracket entry price" };
  if (order.side === "sell" && (order.stopLoss <= quote.lastPrice || order.target >= quote.lastPrice)) return { approved: false, reason: "Short stop and target must bracket entry price" };
  const risk = Math.abs(quote.lastPrice - order.stopLoss);
  const reward = Math.abs(order.target - quote.lastPrice);
  if (risk <= 0 || reward / risk < 2) return { approved: false, reason: "Minimum 1:2 risk/reward is required" };
  if (state.riskPerTrade && risk * order.quantity > state.riskPerTrade) return { approved: false, reason: "Per-trade risk limit exceeded" };
  if (quote.lastPrice * order.quantity > available) return { approved: false, reason: "Insufficient available paper balance" };
  return { approved: true, reason: "Approved" };
}
export class PaperBroker {
  private cash: number;
  private reserved = 0;
  private realizedPnl = 0;
  private chargesPaid = 0;
  private nextId = 1;
  private positions = new Map<number, PaperPosition>();
  private readonly slippageBps: number;
  private readonly trailingStopPercent: number;
  constructor(initialBalance = 100_000, slippageBps = 5, trailingStopPercent = 0.5) {
    this.cash = initialBalance;
    this.slippageBps = slippageBps;
    this.trailingStopPercent = trailingStopPercent;
  }
  snapshot() { return { cash: this.cash, reserved: this.reserved, available: this.cash - this.reserved, realizedPnl: this.realizedPnl, chargesPaid: this.chargesPaid, positions: [...this.positions.values()] }; }
  private charges(turnover: number, side: Side) {
    const brokerage = Math.min(20, turnover * 0.0003);
    const stt = side === "sell" ? turnover * 0.00025 : 0;
    const exchange = turnover * 0.0000297;
    return brokerage + stt + exchange + (brokerage + exchange) * 0.18 + turnover * 0.000001;
  }
  submit(order: PaperOrderInput, quote: Quote, state: RiskState) {
    const verdict = assessRisk(order, quote, state, this.cash - this.reserved, this.positions.size, this.nextId - 1);
    if (!verdict.approved) throw new Error(verdict.reason);
    const reference = order.side === "buy" ? quote.ask : quote.bid;
    const fillPrice = reference * (1 + (order.side === "buy" ? 1 : -1) * this.slippageBps / 10_000);
    const turnover = fillPrice * order.quantity;
    const charges = this.charges(turnover, order.side);
    const reserved = turnover + charges;
    if (reserved > this.cash - this.reserved) throw new Error("Insufficient balance after charges");
    const position: PaperPosition = { ...order, id: this.nextId++, entryPrice: fillPrice, reserved, charges, highWatermark: fillPrice, lowWatermark: fillPrice };
    this.reserved += reserved; this.chargesPaid += charges; this.positions.set(position.id, position);
    return position;
  }
  mark(quote: Quote) {
    const closed = [];
    for (const position of this.positions.values()) {
      if (position.symbol !== quote.symbol) continue;
      position.highWatermark = Math.max(position.highWatermark, quote.lastPrice);
      position.lowWatermark = Math.min(position.lowWatermark, quote.lastPrice);
      const initialRisk = Math.abs(position.entryPrice - position.stopLoss);
      if (position.side === "buy" && quote.lastPrice >= position.entryPrice + initialRisk) {
        position.stopLoss = Math.max(position.stopLoss, position.entryPrice, position.highWatermark * (1 - this.trailingStopPercent / 100));
      } else if (position.side === "sell" && quote.lastPrice <= position.entryPrice - initialRisk) {
        position.stopLoss = Math.min(position.stopLoss, position.entryPrice, position.lowWatermark * (1 + this.trailingStopPercent / 100));
      }
      const exit = position.side === "buy"
        ? quote.lastPrice <= position.stopLoss || quote.lastPrice >= position.target
        : quote.lastPrice >= position.stopLoss || quote.lastPrice <= position.target;
      const targetReached = position.side === "buy" ? quote.lastPrice >= position.target : quote.lastPrice <= position.target;
      if (exit) closed.push(this.close(position.id, quote, targetReached ? "target" : "stop_loss"));
    }
    return closed;
  }
  close(id: number, quote: Quote, reason = "forced_close") {
    const position = this.positions.get(id);
    if (!position) throw new Error("Paper position not found");
    const exitPrice = (position.side === "buy" ? quote.bid : quote.ask) * (1 + (position.side === "buy" ? -1 : 1) * this.slippageBps / 10_000);
    const grossPnl = (exitPrice - position.entryPrice) * position.quantity * (position.side === "buy" ? 1 : -1);
    const exitCharges = this.charges(exitPrice * position.quantity, position.side === "buy" ? "sell" : "buy");
    const pnl = grossPnl - position.charges - exitCharges;
    this.reserved -= position.reserved; this.cash += pnl; this.realizedPnl += pnl; this.chargesPaid += exitCharges; this.positions.delete(id);
    return { positionId: id, symbol: position.symbol, exitPrice, grossPnl, charges: position.charges + exitCharges, pnl, reason };
  }
  emergencyStop(quotes: Map<string, Quote>) {
    return this.stopSession(quotes, "emergency_stop");
  }
  stopSession(quotes: Map<string, Quote>, reason = "session_stop") {
    const positions = [...this.positions.values()];
    for (const position of positions) if (!quotes.has(position.symbol)) throw new Error(`A current quote is required to close ${position.symbol}`);
    return positions.map((position) => this.close(position.id, quotes.get(position.symbol)!, reason));
  }
}

export class BrokerExecutionGateway {
  execute(mode: "paper" | "live"): never {
    if (process.env.LIVE_EXECUTION_ENABLED !== "true" || mode !== "live") throw new Error("Live broker execution is disabled");
    throw new Error("No live broker order transport is implemented");
  }
}