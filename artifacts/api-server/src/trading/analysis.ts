import type { Candle } from "./market-data";

export type Features = {
  ema9: number; ema21: number; vwap: number; rsi: number; atr: number;
  volumeRatio: number; support: number; resistance: number; regime: string;
};
const ema = (values: number[], period: number) => values.reduce((value, next) => value + (next - value) * (2 / (period + 1)), values[0] ?? 0);
export function indicators(candles: Candle[]): Features {
  if (candles.length < 22) throw new Error("At least 22 candles are required");
  const closes = candles.map((c) => c.close);
  const changes = closes.slice(1).map((close, i) => close - closes[i]!);
  const gains = changes.slice(-14).reduce((sum, value) => sum + Math.max(value, 0), 0) / 14;
  const losses = changes.slice(-14).reduce((sum, value) => sum + Math.max(-value, 0), 0) / 14;
  const ranges = candles.slice(-14).map((c, i) => Math.max(c.high - c.low, Math.abs(c.high - (candles[candles.length - 15 + i]?.close ?? c.open))));
  const volumeAvg = candles.slice(-21, -1).reduce((sum, c) => sum + c.volume, 0) / 20;
  const pv = candles.reduce((sum, c) => sum + ((c.high + c.low + c.close) / 3) * c.volume, 0);
  const volume = candles.reduce((sum, c) => sum + c.volume, 0);
  const ema9 = ema(closes.slice(-9), 9);
  const ema21 = ema(closes.slice(-21), 21);
  return {
    ema9, ema21, vwap: volume ? pv / volume : closes.at(-1)!,
    rsi: losses === 0 ? 100 : 100 - 100 / (1 + gains / losses),
    atr: ranges.reduce((a, b) => a + b, 0) / ranges.length,
    volumeRatio: volumeAvg ? candles.at(-1)!.volume / volumeAvg : 1,
    support: Math.min(...candles.slice(-20).map((c) => c.low)),
    resistance: Math.max(...candles.slice(-20).map((c) => c.high)),
    regime: Math.abs(ema9 - ema21) / ema21 > 0.004 ? (ema9 > ema21 ? "trending_up" : "trending_down") : "ranging",
  };
}
export function strategyScore(features: Features): number {
  return Math.max(0, Math.min(100, 50 + (features.ema9 > features.ema21 ? 15 : -15) + (features.rsi > 50 ? 10 : -10) + Math.min(15, (features.volumeRatio - 1) * 15)));
}