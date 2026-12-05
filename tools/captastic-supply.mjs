// Captastic daily supply list.
// Runs once a day on GitHub (see .github/workflows/captastic-supply.yml) and writes supply.json:
// the name, circulating supply and a few reference figures of the top 500 coins.
// Visitors never contact a ranking service: Captastic loads this file from zectastic.com and
// calculates market cap and rank itself from live exchange prices (Binance and Kraken).
import { writeFileSync, readFileSync, existsSync } from 'node:fs';

const API = 'https://api.coingecko.com/api/v3/coins/markets';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function page(n) {
  const url = `${API}?vs_currency=usd&order=market_cap_desc&per_page=250&page=${n}&sparkline=true&price_change_percentage=24h,7d,30d,1y`;
  for (let tries = 0; tries < 5; tries++) {
    const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'captastic-supply' } });
    if (r.ok) return r.json();
    await wait(r.status === 429 ? 65000 : 15000);
  }
  throw new Error('Reference list not reachable');
}

const round = (v, d = 6) => (typeof v === 'number' && isFinite(v) ? +v.toPrecision(d) : null);
const keep = (x, rank) => {
  const o = {
    id: x.id, symbol: x.symbol, name: x.name,
    current_price: round(x.current_price, 8),
    circulating_supply: round(x.circulating_supply, 10),
    total_supply: round(x.total_supply, 10),
    max_supply: round(x.max_supply, 10),
    total_volume: round(x.total_volume),
    high_24h: round(x.high_24h, 8), low_24h: round(x.low_24h, 8),
    ath: round(x.ath, 8), ath_date: x.ath_date || null,
    fully_diluted_valuation: round(x.fully_diluted_valuation),
    price_change_percentage_24h_in_currency: round(x.price_change_percentage_24h_in_currency, 4),
    price_change_percentage_7d_in_currency: round(x.price_change_percentage_7d_in_currency, 4),
    price_change_percentage_30d_in_currency: round(x.price_change_percentage_30d_in_currency, 4),
    price_change_percentage_1y_in_currency: round(x.price_change_percentage_1y_in_currency, 4),
  };
  // a small 7-day line (29 points) for the top 250, used only in quiet mode and for coins on neither exchange
  const sp = x.sparkline_in_7d && x.sparkline_in_7d.price;
  if (rank < 250 && Array.isArray(sp) && sp.length > 28) {
    o.sparkline_in_7d = { price: Array.from({ length: 29 }, (_, i) => round(sp[Math.round((i * (sp.length - 1)) / 28)])) };
  }
  for (const k of Object.keys(o)) if (o[k] === null) delete o[k];
  return o;
};

const a = await page(1);
await wait(20000);
const b = await page(2);
const seen = new Set();
const d = [...a, ...b]
  .filter((x) => x && x.id && x.symbol && x.circulating_supply > 0 && !seen.has(x.id) && seen.add(x.id))
  .map(keep);

if (d.length < 400) throw new Error(`Only ${d.length} coins received, keeping the old file`);
if (existsSync('supply.json')) {
  try {
    const old = JSON.parse(readFileSync('supply.json', 'utf8'));
    if (old && Array.isArray(old.d) && d.length < old.d.length * 0.8) throw new Error('New list much shorter than before, keeping the old file');
  } catch (e) { if (String(e.message).startsWith('New list')) throw e; }
}
writeFileSync('supply.json', JSON.stringify({ t: Date.now(), n: d.length, note: 'Captastic supply list, refreshed daily. Prices come live from the exchanges.', d }));
console.log(`supply.json written with ${d.length} coins`);
