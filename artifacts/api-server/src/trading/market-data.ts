export type Quote = {
  provider: string; isDemo: boolean; exchange: "NSE"; segment: "CASH"; symbol: string;
  lastPrice: number; bid: number; ask: number; volume: number; timestamp: Date;
};
export type Candle = {
  provider: string; symbol: string; interval: string; openedAt: Date;
  open: number; high: number; low: number; close: number; volume: number;
};
export interface MarketDataProvider {
  readonly name: string;
  readonly isDemo: boolean;
  quote(symbol: string): Promise<Quote>;
  quotes(symbols: string[]): Promise<{ quotes: Quote[]; failures: { symbol: string; message: string }[] }>;
  candles(symbol: string, from: Date, to: Date, intervalMinutes: number): Promise<Candle[]>;
  test(): Promise<{ connected: boolean; provider: string; isDemo: boolean; message: string }>;
  readonly transport: "rest_polling";
  readonly streamingStatus: "unavailable";
}

const numberAt = (value: unknown, keys: string[]): number | undefined => {
  if (!value || typeof value !== "object") return undefined;
  for (const key of keys) {
    const candidate = (value as Record<string, unknown>)[key];
    const parsed = typeof candidate === "number" ? candidate : Number(candidate);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};
const unwrap = (payload: unknown): Record<string, unknown> => {
  if (!payload || typeof payload !== "object") throw new Error("Provider returned an invalid payload");
  const root = payload as Record<string, unknown>;
  const nested = root.payload ?? root.data;
  return nested && typeof nested === "object" && !Array.isArray(nested) ? nested as Record<string, unknown> : root;
};

export class GrowwMarketDataProvider implements MarketDataProvider {
  readonly name = "groww";
  readonly isDemo = false;
  readonly transport = "rest_polling" as const;
  readonly streamingStatus = "unavailable" as const;
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  constructor(token = process.env.GROWW_ACCESS_TOKEN) {
    this.token = token;
    this.baseUrl = (process.env.GROWW_API_BASE_URL ?? "https://api.groww.in").replace(/\/$/, "");
  }
  private async get(path: string, query: URLSearchParams): Promise<unknown> {
    if (!this.token) throw new Error("GROWW_ACCESS_TOKEN is required for the Groww provider");
    const attempts = Math.max(1, Number(process.env.GROWW_REST_MAX_ATTEMPTS ?? 3));
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const response = await fetch(`${this.baseUrl}${path}?${query}`, {
          headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(Number(process.env.GROWW_REQUEST_TIMEOUT_MS ?? 10_000)),
        });
        if (!response.ok) {
          const retryable = response.status === 429 || response.status >= 500;
          if (!retryable || attempt === attempts) throw new Error(`Groww request failed (${response.status})`);
          throw new Error(`Groww request retryable failure (${response.status})`);
        }
        return response.json();
      } catch (error) {
        lastError = error;
        if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** (attempt - 1)));
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Groww request failed");
  }
  async quote(symbol: string): Promise<Quote> {
    const data = unwrap(await this.get("/v1/live-data/quote", new URLSearchParams({
      exchange: "NSE", segment: "CASH", trading_symbol: symbol,
    })));
    const lastPrice = numberAt(data, ["last_price", "ltp", "lastPrice"]);
    if (lastPrice === undefined) throw new Error("Groww quote payload did not contain a last price");
    const spread = Math.max(lastPrice * 0.0002, 0.05);
    const timestamp = new Date(String(data.timestamp ?? data.last_trade_time ?? new Date().toISOString()));
    return {
      provider: this.name, isDemo: false, exchange: "NSE", segment: "CASH", symbol,
      lastPrice, bid: numberAt(data, ["bid_price", "bid"]) ?? lastPrice - spread,
      ask: numberAt(data, ["ask_price", "ask"]) ?? lastPrice + spread,
      volume: numberAt(data, ["volume", "total_traded_volume"]) ?? 0,
      timestamp: Number.isNaN(timestamp.valueOf()) ? new Date() : timestamp,
    };
  }
  async quotes(symbols: string[]) {
    // No official Groww streaming or batch contract is present in this repository.
    // Use bounded, resilient REST polling rather than inventing an undocumented protocol.
    const concurrency = Math.max(1, Number(process.env.GROWW_POLL_CONCURRENCY ?? 5));
    const quotes: Quote[] = []; const failures: { symbol: string; message: string }[] = [];
    for (let offset = 0; offset < symbols.length; offset += concurrency) {
      const batch = symbols.slice(offset, offset + concurrency);
      const results = await Promise.allSettled(batch.map((symbol) => this.quote(symbol)));
      results.forEach((result, index) => {
        if (result.status === "fulfilled") quotes.push(result.value);
        else failures.push({ symbol: batch[index]!, message: result.reason instanceof Error ? result.reason.message : "Provider error" });
      });
    }
    return { quotes, failures };
  }
  async candles(symbol: string, from: Date, to: Date, intervalMinutes: number): Promise<Candle[]> {
    const payload = await this.get("/v1/historical/candle/range", new URLSearchParams({
      exchange: "NSE", segment: "CASH", trading_symbol: symbol,
      start_time: from.toISOString(), end_time: to.toISOString(),
      interval_in_minutes: String(intervalMinutes),
    }));
    const root = unwrap(payload);
    const rows = (root.candles ?? root.data ?? root) as unknown;
    if (!Array.isArray(rows)) throw new Error("Groww candle payload did not contain candles");
    return rows.map((row) => {
      if (Array.isArray(row)) return {
        provider: this.name, symbol, interval: `${intervalMinutes}m`, openedAt: new Date(String(row[0])),
        open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]), volume: Number(row[5] ?? 0),
      };
      const value = unwrap(row);
      return {
        provider: this.name, symbol, interval: `${intervalMinutes}m`,
        openedAt: new Date(String(value.timestamp ?? value.time)),
        open: numberAt(value, ["open"])!, high: numberAt(value, ["high"])!,
        low: numberAt(value, ["low"])!, close: numberAt(value, ["close"])!,
        volume: numberAt(value, ["volume"]) ?? 0,
      };
    }).filter((c) => [c.open, c.high, c.low, c.close].every(Number.isFinite) && !Number.isNaN(c.openedAt.valueOf()));
  }
  async test() {
    try {
      await this.quote("RELIANCE");
      return { connected: true, provider: this.name, isDemo: false, message: "Groww market data connected" };
    } catch (error) {
      return { connected: false, provider: this.name, isDemo: false, message: error instanceof Error ? error.message : "Provider error" };
    }
  }
}

export class DemoMarketDataProvider implements MarketDataProvider {
  readonly name = "demo";
  readonly isDemo = true;
  readonly transport = "rest_polling" as const;
  readonly streamingStatus = "unavailable" as const;
  private price(symbol: string, step = 0) {
    return 100 + ([...symbol].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 2400) + step * 0.25;
  }
  async quote(symbol: string): Promise<Quote> {
    const lastPrice = this.price(symbol);
    return { provider: "demo", isDemo: true, exchange: "NSE", segment: "CASH", symbol, lastPrice, bid: lastPrice - 0.05, ask: lastPrice + 0.05, volume: 100_000, timestamp: new Date() };
  }
  async quotes(symbols: string[]) { return { quotes: await Promise.all(symbols.map((symbol) => this.quote(symbol))), failures: [] }; }
  async candles(symbol: string, from: Date, _to: Date, intervalMinutes: number): Promise<Candle[]> {
    return Array.from({ length: 60 }, (_, index) => {
      const open = this.price(symbol, index);
      return { provider: "demo", symbol, interval: `${intervalMinutes}m`, openedAt: new Date(from.getTime() + index * intervalMinutes * 60_000), open, high: open + 1, low: open - 1, close: open + 0.3, volume: 90_000 + index * 500 };
    });
  }
  async test() { return { connected: true, provider: "demo", isDemo: true, message: "DEMO deterministic market data active" }; }
}

export interface UpstoxMarketDataProvider extends MarketDataProvider {}
export interface ZerodhaMarketDataProvider extends MarketDataProvider {}
export const getMarketDataProvider = (): MarketDataProvider => {
  const selected = (process.env.MARKET_DATA_PROVIDER ?? "groww").toLowerCase();
  if (selected === "demo") return new DemoMarketDataProvider();
  if (selected === "groww") return new GrowwMarketDataProvider();
  throw new Error(`Unsupported market data provider: ${selected}`);
};

export const NSE_UNIVERSE = [
  "RELIANCE", "HDFCBANK", "ICICIBANK", "INFY", "TCS", "BHARTIARTL", "SBIN", "ITC",
  "LT", "AXISBANK", "KOTAKBANK", "HINDUNILVR", "BAJFINANCE", "MARUTI", "SUNPHARMA",
  "TATAMOTORS", "NTPC", "POWERGRID", "M&M", "TITAN", "ULTRACEMCO", "ONGC",
  "ADANIENT", "WIPRO", "HCLTECH",
] as const;

export const configuredUniverse = (): string[] => {
  const configured = (process.env.NSE_UNIVERSE ?? NSE_UNIVERSE.join(","))
    .split(",").map((symbol) => symbol.trim().toUpperCase()).filter(Boolean);
  const unique = [...new Set(configured)];
  if (unique.length < 20 || unique.length > 25 || unique.some((symbol) => !/^[A-Z0-9&-]+$/.test(symbol))) {
    throw new Error("NSE_UNIVERSE must contain 20-25 unique NSE symbols");
  }
  return unique;
};