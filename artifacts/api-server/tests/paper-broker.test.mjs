import assert from "node:assert/strict";
import test from "node:test";
import { BrokerExecutionGateway, PaperBroker, assessRisk } from "../src/trading/paper-broker.ts";

const quote = (lastPrice = 100) => ({
  provider: "demo", isDemo: true, exchange: "NSE", segment: "CASH", symbol: "TEST",
  lastPrice, bid: lastPrice - 0.05, ask: lastPrice + 0.05, volume: 1_000, timestamp: new Date(),
});
const state = { sessionActive: true, emergencyStopped: false, dailyPnl: 0, dailyLossLimit: 100, dailyProfitCap: 200, maxPositions: 2, maxTrades: 4 };
const order = { symbol: "TEST", side: "buy", quantity: 10, stopLoss: 95, target: 110 };

test("paper execution reserves funds and closing preserves wallet accounting", () => {
  const broker = new PaperBroker(10_000, 0);
  const position = broker.submit(order, quote(), state);
  assert.ok(broker.snapshot().reserved > 1_000);
  const fill = broker.close(position.id, quote(110));
  const wallet = broker.snapshot();
  assert.equal(wallet.reserved, 0);
  assert.equal(wallet.positions.length, 0);
  assert.ok(fill.pnl > 0);
  assert.ok(Math.abs(wallet.cash - (10_000 + fill.pnl)) < 0.0001);
});

test("risk engine vetoes limits, insufficient funds, and sub-1:2 reward risk", () => {
  assert.equal(assessRisk(order, quote(), { ...state, emergencyStopped: true }, 10_000, 0, 0).approved, false);
  assert.equal(assessRisk(order, quote(), state, 10_000, 2, 0).approved, false);
  assert.equal(assessRisk(order, quote(), state, 10_000, 0, 4).approved, false);
  assert.equal(assessRisk({ ...order, target: 105 }, quote(), state, 10_000, 0, 0).approved, false);
  assert.equal(assessRisk(order, quote(), state, 50, 0, 0).approved, false);
});

test("market marks trigger targets and stops", () => {
  const targetBroker = new PaperBroker();
  targetBroker.submit(order, quote(), state);
  assert.equal(targetBroker.mark(quote(111))[0].reason, "target");
  const stopBroker = new PaperBroker();
  stopBroker.submit(order, quote(), state);
  assert.equal(stopBroker.mark(quote(94))[0].reason, "stop_loss");
});

test("emergency stop closes all simulated positions atomically", () => {
  const broker = new PaperBroker();
  broker.submit(order, quote(), state);
  assert.equal(broker.emergencyStop(new Map([["TEST", quote(101)]])).length, 1);
  assert.equal(broker.snapshot().positions.length, 0);
});

test("live execution gateway remains blocked", () => {
  const previous = process.env.LIVE_EXECUTION_ENABLED;
  delete process.env.LIVE_EXECUTION_ENABLED;
  assert.throws(() => new BrokerExecutionGateway().execute("live"), /disabled/);
  process.env.LIVE_EXECUTION_ENABLED = "true";
  assert.throws(() => new BrokerExecutionGateway().execute("paper"), /disabled/);
  assert.throws(() => new BrokerExecutionGateway().execute("live"), /No live broker/);
  if (previous === undefined) delete process.env.LIVE_EXECUTION_ENABLED;
  else process.env.LIVE_EXECUTION_ENABLED = previous;
});