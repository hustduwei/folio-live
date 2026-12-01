import { dateInNewYork, getMarketClock, lastSettlementAt } from "../lib/market";
import { normalizeSymbol } from "../lib/quotes";
import type { Quote } from "../lib/types";

const TAPE_CODES: Record<string, string> = {
  "^GSPC": "usINX",
  "^DJI": "usDJI",
  "^IXIC": "usIXIC",
  QQQ: "usQQQ",
  "ES=F": "fuES",
  "NQ=F": "fuNQ",
  "YM=F": "fuYM",
};

export function tencentCode(symbol: string): string {
  const normalized = normalizeSymbol(symbol);
  return TAPE_CODES[normalized] ?? `us${normalized.replace(/-/g, "")}`;
}

export function parseTencentClock(raw: string): Date | null {
  const match = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return null;
  return dateInNewYork(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
}

/** Previous close carried by a quote that already belongs to the current Longbridge day. */
export function settlementBaseline(price: number, feedPrev: number): number {
  return Number.isFinite(feedPrev) && feedPrev > 0 ? feedPrev : price;
}

function quoteMillis(quote: Quote | null | undefined): number {
  if (!quote?.marketTime) return Number.NEGATIVE_INFINITY;
  const time = Date.parse(quote.marketTime);
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

function withBaseline(quote: Quote, baseline: number, baselineAt?: string | null): Quote {
  if (!Number.isFinite(baseline) || baseline <= 0) return quote;
  const change = quote.price - baseline;
  return {
    ...quote,
    previousClose: baseline,
    change,
    changePercent: (change / baseline) * 100,
    baselineAt: baselineAt === undefined ? (quote.baselineAt ?? null) : baselineAt,
  };
}

function trustedBaseline(quotes: Quote[], dayStart: number): Quote | null {
  for (const quote of quotes) {
    if (!quote.baselineAt || !(quote.previousClose > 0)) continue;
    const at = Date.parse(quote.baselineAt);
    if (Number.isFinite(at) && Math.abs(at - dayStart) <= 2 * 60 * 1000) return quote;
  }
  return null;
}

/**
 * Longbridge, with overnight pricing on, runs a US day from 20:00 ET to the next
 * 20:00 ET. The latest price includes the regular session, post-market, and the
 * overnight session. At 20:00 the day resets against that session's close.
 * A print from before the reset is not reused as the new day's move.
 */
export function pickLiveQuote(fresh: Quote | null, fallback: Quote | undefined, now = new Date()): Quote | null {
  const candidates = [fresh, fallback].filter((quote): quote is Quote => Boolean(quote && quote.price > 0));
  if (candidates.length === 0) return null;
  const newest = candidates.reduce((best, quote) => (quoteMillis(quote) >= quoteMillis(best) ? quote : best));
  const dayStart = lastSettlementAt(now).getTime();
  if (!(quoteMillis(newest) >= dayStart)) return withBaseline(newest, newest.price, null);
  const trusted = trustedBaseline(candidates, dayStart);
  if (trusted) return withBaseline(newest, trusted.previousClose, trusted.baselineAt);
  const anchor = candidates.reduce<Quote | undefined>((best, quote) => {
    const time = quoteMillis(quote);
    if (!(time <= dayStart)) return best;
    if (!best || time > quoteMillis(best)) return quote;
    return best;
  }, undefined);
  const baseline = anchor?.price ?? (newest.previousClose > 0 ? newest.previousClose : newest.price);
  return withBaseline(newest, baseline);
}

export function quoteFromTencent(
  symbol: string,
  raw: string,
  fallback: Quote | undefined,
  now = new Date(),
): Quote | null {
  const parts = raw.split("~");
  const price = Number(parts[3]);
  const feedPrev = Number(parts[4]);
  if (!Number.isFinite(price) || price <= 0) return null;
  const at = parseTencentClock(parts[30] ?? "");
  const marketTime = at?.toISOString() ?? fallback?.marketTime ?? null;
  const previousClose = settlementBaseline(price, feedPrev);
  const change = price - previousClose;
  const high = Number(parts[33]);
  const low = Number(parts[34]);
  const volume = Number(parts[6]);
  return {
    symbol: normalizeSymbol(symbol),
    name: fallback?.name || normalizeSymbol(symbol),
    currency: fallback?.currency || "USD",
    price,
    previousClose,
    change,
    changePercent: previousClose ? (change / previousClose) * 100 : 0,
    dayHigh: Number.isFinite(high) ? high : null,
    dayLow: Number.isFinite(low) ? low : null,
    volume: Number.isFinite(volume) ? volume : null,
    spark: fallback?.spark ?? [],
    marketTime,
  };
}

export function quotesFromTencentBody(body: string, symbols: string[], fallback: Quote[], now = new Date()): Quote[] {
  const byCode = new Map<string, string>();
  for (const match of body.matchAll(/v_([A-Za-z0-9_]+)="([^"]*)"/g)) {
    byCode.set(match[1], match[2]);
  }
  return quotesFromRows(
    symbols,
    (symbol) => byCode.get(tencentCode(symbol)) ?? "",
    fallback,
    now,
  );
}

function quotesFromRows(
  symbols: string[],
  rawFor: (symbol: string) => string,
  fallback: Quote[],
  now: Date,
): Quote[] {
  const fallbackBySymbol = new Map(fallback.map((quote) => [normalizeSymbol(quote.symbol), quote]));
  const quotes: Quote[] = [];
  for (const symbol of symbols) {
    const previous = fallbackBySymbol.get(normalizeSymbol(symbol));
    const raw = rawFor(symbol);
    const quote = raw ? quoteFromTencent(symbol, raw, previous, now) : null;
    const picked = pickLiveQuote(quote, previous, now);
    if (picked) quotes.push(picked);
  }
  return quotes;
}

export async function loadTencentQuotes(symbols: string[], fallback: Quote[], now = new Date()): Promise<Quote[]> {
  const unique = [...new Set(symbols.map((symbol) => normalizeSymbol(symbol)).filter(Boolean))];
  const codes = unique.map(tencentCode);
  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("行情超时")), 8_000);
    const el = document.createElement("script");
    el.src = `https://qt.gtimg.cn/q=${codes.join(",")}&_=${Date.now()}`;
    el.async = true;
    el.onload = () => {
      window.clearTimeout(timer);
      el.remove();
      resolve();
    };
    el.onerror = () => {
      window.clearTimeout(timer);
      el.remove();
      reject(new Error("行情加载失败"));
    };
    document.head.appendChild(el);
  });
  const windowRecord = window as unknown as Record<string, string | undefined>;
  return quotesFromRows(unique, (symbol) => windowRecord[`v_${tencentCode(symbol)}`] ?? "", fallback, now);
}

const EXTENDED_MS = 12_000;
const EXTENDED_KEY = "folio-extended";
const BASELINE_KEY = "folio-baselines";

type SparkItem = {
  symbol?: string;
  response?: Array<{
    meta?: { currency?: string; fulldayPrice?: number; shortName?: string; longName?: string };
    timestamp?: number[];
    indicators?: { quote?: Array<{ close?: Array<number | null> }> };
  }>;
};

function browserStorage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function sparkUrl(symbols: string[], interval: "1d" | "1m"): string {
  const list = symbols.map((symbol) => encodeURIComponent(symbol)).join(",");
  const range = interval === "1m" ? "1d" : "5d";
  return `https://query1.finance.yahoo.com/v7/finance/spark?symbols=${list}&range=${range}&interval=${interval}&includePrePost=true`;
}

async function fetchSpark(symbols: string[], interval: "1d" | "1m"): Promise<SparkItem[]> {
  const response = await fetch(`https://r.jina.ai/${sparkUrl(symbols, interval)}`, {
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error("夜盘行情失败");
  const text = await response.text();
  let raw = text;
  try {
    const payload = JSON.parse(text) as { data?: { content?: string; text?: string } };
    raw = payload.data?.content || payload.data?.text || text;
  } catch {
    raw = text;
  }
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("夜盘行情解析失败");
  const parsed = JSON.parse(raw.slice(start, end + 1)) as { spark?: { result?: SparkItem[] } };
  return parsed.spark?.result ?? [];
}

function readExtendedCache(key: string): Quote[] | null {
  const storage = browserStorage();
  if (!storage) return null;
  try {
    const saved = JSON.parse(storage.getItem(EXTENDED_KEY) || "") as { key?: string; at?: number; quotes?: Quote[] };
    if (saved.key !== key || !saved.at || Date.now() - saved.at > EXTENDED_MS) return null;
    return Array.isArray(saved.quotes) ? saved.quotes : null;
  } catch {
    return null;
  }
}

function writeExtendedCache(key: string, quotes: Quote[]) {
  browserStorage()?.setItem(EXTENDED_KEY, JSON.stringify({ key, at: Date.now(), quotes }));
}

/** Last print at or before 20:00 ET. That print is the Longbridge day baseline. */
function cutoffPrice(item: SparkItem, settlementSec: number): number | null {
  const block = item.response?.[0];
  const times = block?.timestamp ?? [];
  const closes = block?.indicators?.quote?.[0]?.close ?? [];
  let best = -1;
  let price: number | null = null;
  for (let i = 0; i < times.length; i += 1) {
    const time = times[i];
    const close = closes[i];
    if (time == null || typeof close !== "number" || !(close > 0)) continue;
    if (time > settlementSec || settlementSec - time > 20 * 60 * 60) continue;
    if (time >= best) {
      best = time;
      price = close;
    }
  }
  return price;
}

function readCutoff(settlement: number): Map<string, number> {
  const prices = new Map<string, number>();
  const storage = browserStorage();
  if (!storage) return prices;
  try {
    const saved = JSON.parse(storage.getItem(BASELINE_KEY) || "") as { settlement?: number; prices?: Record<string, number> };
    if (saved.settlement !== settlement || !saved.prices) return prices;
    for (const [symbol, price] of Object.entries(saved.prices)) {
      if (price > 0) prices.set(normalizeSymbol(symbol), price);
    }
  } catch {
    return prices;
  }
  return prices;
}

function writeCutoff(settlement: number, prices: Map<string, number>) {
  browserStorage()?.setItem(
    BASELINE_KEY,
    JSON.stringify({ settlement, prices: Object.fromEntries(prices) }),
  );
}

function trustedCutoff(quote: Quote | undefined, dayStart: number): number | null {
  if (!quote?.baselineAt || !(quote.previousClose > 0)) return null;
  const at = Date.parse(quote.baselineAt);
  if (!Number.isFinite(at) || Math.abs(at - dayStart) > 2 * 60 * 1000) return null;
  return quote.previousClose;
}

/**
 * Latest price across the regular session, post-market, and overnight session.
 * The browser cannot read Yahoo directly, so this goes through a reader that
 * allows the page origin. During the regular session the Tencent print stays
 * in front; outside it, this price is the one Longbridge shows.
 */
export async function loadExtendedQuotes(symbols: string[], fallback: Quote[], now = new Date()): Promise<Quote[]> {
  const unique = [...new Set(symbols.map((symbol) => normalizeSymbol(symbol)).filter(Boolean))];
  if (unique.length === 0) return [];
  const key = unique.slice().sort().join(",");
  const cached = readExtendedCache(key);
  if (cached) return cached;

  try {
    const items = await fetchSpark(unique, "1d");
    const bySymbol = new Map(items.map((item) => [normalizeSymbol(item.symbol || ""), item]));
    const fallbackBySymbol = new Map(fallback.map((quote) => [normalizeSymbol(quote.symbol), quote]));
    const dayStart = lastSettlementAt(now).getTime();
    const settlementSec = Math.floor(dayStart / 1000);
    const baselines = readCutoff(dayStart);
    for (const symbol of unique) {
      const known = trustedCutoff(fallbackBySymbol.get(symbol), dayStart);
      if (known) baselines.set(symbol, known);
    }
    const missing = unique.filter((symbol) => !baselines.has(symbol));
    if (missing.length > 0) {
      try {
        const bars = await fetchSpark(missing, "1m");
        for (const item of bars) {
          const symbol = normalizeSymbol(item.symbol || "");
          const price = cutoffPrice(item, settlementSec);
          if (symbol && price) baselines.set(symbol, price);
        }
        if (baselines.size > 0) writeCutoff(dayStart, baselines);
      } catch {
        // Keep today's move on the published baseline when the cutoff bars are unavailable.
      }
    }

    const extendedSession = getMarketClock(now).state !== "open";
    const quotes: Quote[] = [];
    for (const symbol of unique) {
      const item = bySymbol.get(symbol);
      const price = Number(item?.response?.[0]?.meta?.fulldayPrice);
      if (!Number.isFinite(price) || price <= 0) continue;
      const previous = fallbackBySymbol.get(symbol);
      const baseline = baselines.get(symbol) ?? null;
      const previousClose = baseline ?? (previous?.previousClose && previous.previousClose > 0 ? previous.previousClose : price);
      const changed = !previous || Math.abs(previous.price - price) >= 0.005;
      const marketTime = extendedSession
        ? changed
          ? now.toISOString()
          : (previous?.marketTime ?? now.toISOString())
        : (previous?.marketTime ?? null);
      const change = price - previousClose;
      quotes.push({
        symbol,
        name: previous?.name || item?.response?.[0]?.meta?.shortName || item?.response?.[0]?.meta?.longName || symbol,
        currency: previous?.currency || item?.response?.[0]?.meta?.currency || "USD",
        price,
        previousClose,
        change,
        changePercent: previousClose ? (change / previousClose) * 100 : 0,
        dayHigh: previous?.dayHigh ?? null,
        dayLow: previous?.dayLow ?? null,
        volume: previous?.volume ?? null,
        spark: previous?.spark ?? [],
        marketTime,
        baselineAt: baseline ? new Date(dayStart).toISOString() : (previous?.baselineAt ?? null),
      });
    }
    if (quotes.length > 0) writeExtendedCache(key, quotes);
    return quotes;
  } catch {
    return [];
  }
}
