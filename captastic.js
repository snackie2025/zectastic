/* Captastic · market, watchlist and portfolio in one fast page.
   Privacy: no account, no cookies, no analytics. Everything you save stays in this browser.
   Data: CoinGecko (ranking, supply, logos; general lists only), Binance (live prices for the whole market),
   Kraken (tokenised stocks, one general request), DexScreener (only for tokens you add by address). */
(function(){
  'use strict';
  var REST = ['https://data-api.binance.vision/api/v3', 'https://api.binance.com/api/v3'];
  var WSB = ['wss://stream.binance.com:9443', 'wss://data-stream.binance.vision'];
  var MIN = 60000, DAY = 86400000;
  var RANGES = {
    '24h': {iv: '30m', n: 48,   days: 1,     key: 'price_change_percentage_24h_in_currency', ttl: 5 * MIN},
    '7d':  {iv: '2h',  n: 84,   days: 7,     key: 'price_change_percentage_7d_in_currency',  ttl: 15 * MIN},
    '30d': {iv: '8h',  n: 90,   days: 30,    key: 'price_change_percentage_30d_in_currency', ttl: 60 * MIN},
    '1y':  {iv: '1w',  n: 53,   days: 365,   key: 'price_change_percentage_1y_in_currency',  ttl: 360 * MIN},
    'all': {iv: '1M',  n: 1000, days: 'max', key: null,                                      ttl: 360 * MIN}
  };
  var TABS = {market: '/captastic', watch: '/watchlist', port: '/portfolio'};

  /* ---------- small helpers ---------- */
  function get(k, d){ try{ var v = localStorage.getItem(k); return v === null ? d : v; }catch(e){ return d; } }
  function set(k, v){ try{ localStorage.setItem(k, v); }catch(e){} }
  function del(k){ try{ localStorage.removeItem(k); }catch(e){} }
  function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function $(id){ return document.getElementById(id); }
  var calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Keep the address clean (/captastic instead of /captastic.html).
  try{
    var p0 = location.pathname, c0 = p0.replace(/\.html$/, '');
    if(c0 !== p0) history.replaceState(history.state, '', c0 + location.search);
  }catch(e){}

  /* ---------- settings ---------- */
  var tab = document.body.dataset.tab;
  if(!TABS[tab]) tab = 'market';
  var cur = get('cap_cur', 'usd'); if(['usd', 'eur', 'btc'].indexOf(cur) < 0) cur = 'usd';
  var range = get('cap_range', '7d'); if(!RANGES[range]) range = '7d';
  var tiles = get('cap_layout', 'list') === 'tiles';
  var mview = get('cap_mview', 'list') === 'heat' ? 'heat' : 'list';
  var filter = get('cap_filter', get('cap_real', '0') === '1' ? 'real' : 'all'); if(filter !== 'privacy') filter = 'all';
  var quiet = get('cap_quiet', '0') === '1';
  var hide = get('cap_hide', '0') === '1';
  var sortBy = {k: 'rank', asc: true};
  try{ var s0 = JSON.parse(get('cap_sort', 'null')); if(s0 && s0.k) sortBy = {k: String(s0.k), asc: !!s0.asc}; }catch(e){}
  var DOTS = '••••••';

  var watch = readWatch();
  function readWatch(){ try{ var a = JSON.parse(get('cap_watch', '["zcash"]')); return new Set(Array.isArray(a) ? a.filter(function(x){ return typeof x === 'string'; }) : []); }catch(e){ return new Set(); } }
  function saveWatch(){ set('cap_watch', JSON.stringify(Array.from(watch))); }

  /* ---------- portfolios (same storage as before, plus buy prices and value history) ---------- */
  var MAXP = 3, NAME_MAX = 24;
  function cleanNum(d){
    var out = {};
    if(d && typeof d === 'object') for(var k in d) if(typeof d[k] === 'number' && isFinite(d[k]) && d[k] > 0) out[k] = d[k];
    return out;
  }
  function cleanHist(a){
    return Array.isArray(a) ? a.filter(function(x){ return Array.isArray(x) && typeof x[0] === 'number' && typeof x[1] === 'number' && isFinite(x[1]) && x[1] >= 0; }).slice(-400) : [];
  }
  function cleanName(v, i){ v = String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, NAME_MAX); return v || 'Portfolio ' + (i + 1); }
  function cleanPort(p, i){ return {name: cleanName(p && p.name, i), hold: cleanNum(p && (p.hold || p.holdings)), cost: cleanNum(p && p.cost), hist: cleanHist(p && p.hist)}; }
  function readPorts(){
    var list = [], a = 0;
    try{
      var d = JSON.parse(get('cap_ports', 'null'));
      if(d && Array.isArray(d.list)){ d.list.slice(0, MAXP).forEach(function(p, i){ list.push(cleanPort(p, i)); }); a = d.a | 0; }
    }catch(e){}
    if(!list.length){
      var old = {}; try{ old = cleanNum(JSON.parse(get('cap_hold', '{}'))); }catch(e){}
      list.push({name: 'Portfolio 1', hold: old, cost: {}, hist: []});
    }
    if(a < 0 || a >= list.length) a = 0;
    return {a: a, list: list};
  }
  var ports = readPorts();
  var P = ports.list[ports.a];
  function savePorts(){ set('cap_ports', JSON.stringify(ports)); }
  if(get('cap_hold', null) !== null){ savePorts(); if(get('cap_ports', null) !== null) del('cap_hold'); }
  function heldAny(id){ return ports.list.some(function(p){ return p.hold[id] > 0; }); }

  /* ---------- state ---------- */
  var coins = [], btc = null, pairs = {}, tk = {}, cache = {}, gen = 0, needMap = false;
  var EUR = {id: '~eur'}, eurFirst = null;
  var more = [], moreAt = 0, moreBusy = null, every = [], topIds = {}, byId = {};
  var listAt = 0, fails = 0;
  var glob = null;

  /* ---------- numbers ---------- */
  // live price for one coin: Binance and Kraken, the middle of the two when both have it
  function liveOf(c){
    var s = pairs[c.id], b = s && tk[s], k = krPair[c.id], kx = k && ktk[k], now = Date.now();
    if(b && now - b.t > 3 * MIN) b = null;
    if(kx && now - kx.t > 5 * MIN) kx = null;
    if(b && kx && Math.abs(b.c / kx.c - 1) < 0.03) return {c: (b.c + kx.c) / 2, o: b.o, v: (b.v || 0) + kx.v * kx.c, h: Math.max(b.h || 0, kx.h), l: Math.min(b.l || Infinity, kx.l || Infinity), t: b.t, both: true};
    if(b) return b;
    return kx ? {c: kx.c, o: 0, v: kx.v * kx.c, h: kx.h, l: kx.l, t: kx.t} : null;
  }
  function volUsd(c){ var x = liveOf(c); return x && x.v ? x.v : c.total_volume; }
  function hl24(c){ var x = liveOf(c); return x && x.h && x.l && isFinite(x.l) ? {lo: x.l, hi: x.h} : {lo: c.low_24h, hi: c.high_24h}; }
  function usd(c){ var x = liveOf(c); return x ? x.c : c.current_price; }
  function btcUsd(){ return btc ? usd(btc) : null; }
  function eurUsd(){ var x = tk.EURUSDT; if(x && Date.now() - x.t < 3 * MIN) return x.c; var k = krEur && ktk[krEur]; if(k) return k.c; return (x && x.c) || null; }
  function quote(){ return cur === 'usd' ? 1 : cur === 'btc' ? btcUsd() : eurUsd(); }
  function toCur(v){ var q = quote(); return v == null || !q ? null : v / q; }
  function price(c){ return toCur(usd(c)); }
  function supplyOf(c){ return c.circulating_supply || (c.market_cap && c.current_price ? c.market_cap / c.current_price : 0); }
  function capUsd(c){ var s = supplyOf(c); return s ? usd(c) * s : c.market_cap; }
  function cap(c){ return toCur(capUsd(c)); }
  function cgPct(c, rg){
    var k = RANGES[rg || range].key;
    if(!k || c[k] == null) return null;
    if(cur === 'usd') return c[k];
    if(cur === 'eur'){ var q = eurUsd(); return eurFirst && q ? ((1 + c[k] / 100) / (q / eurFirst) - 1) * 100 : c[k]; }
    if(!btc || btc[k] == null) return null;
    return ((1 + c[k] / 100) / (1 + btc[k] / 100) - 1) * 100;
  }
  function live24(c){
    var x = liveOf(c);
    if(x && x.o){
      var r = x.c / x.o;
      if(cur === 'usd') return (r - 1) * 100;
      var b = cur === 'btc' ? (btc && liveOf(btc)) : tk.EURUSDT;
      if(b && b.o) return (r / (b.c / b.o) - 1) * 100;
    }
    return cgPct(c, '24h');
  }
  // change over the chosen period; "first" is the first price of a loaded chart, when there is one
  function chgOf(c, first){
    if(range === '24h') return live24(c);
    var p = price(c);
    if(first != null && p != null) return (p / first - 1) * 100;
    return cgPct(c);
  }

  /* ---------- formatting ---------- */
  var compact = new Intl.NumberFormat('en-US', {notation: 'compact', maximumFractionDigits: 2});
  function sign(){ return cur === 'btc' ? '₿' : cur === 'eur' ? '€' : '$'; }
  function fmtPrice(v){
    if(v == null || !isFinite(v)) return '–';
    if(v <= 0) return sign() + '0';
    if(cur !== 'btc' && v >= 1) return sign() + v.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
    if(cur === 'btc' && v >= 1) return '₿' + v.toFixed(4);
    var d = Math.min(14, Math.max(cur === 'btc' ? 8 : 2, 3 - Math.floor(Math.log10(v))));
    return sign() + v.toFixed(d);
  }
  // a price for the big hero numbers: currency sign and decimals smaller than the whole number
  function bigNum(t){
    var m = String(t).match(/^([^0-9\u2013]*)([0-9,]+)(\.[0-9]+)?$/);
    if(!m) return esc(t);
    return '<small>' + esc(m[1]) + '</small>' + esc(m[2]) + (m[3] ? '<small class="dec">' + esc(m[3]) + '</small>' : '');
  }
  function fmtMoney(v){   // totals: no tiny decimals
    if(v == null || !isFinite(v)) return '–';
    if(cur === 'btc') return fmtBtc(v);
    return sign() + v.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
  }
  function fmtBtc(v){ return '₿' + (v >= 100 ? v.toFixed(2) : v >= 1 ? v.toFixed(4) : v >= 0.001 ? v.toFixed(5) : v.toFixed(8)); }
  function fmtCap(v){ return v == null || !isFinite(v) ? '–' : sign() + compact.format(v); }
  function fmtNum(v){ return v == null || !isFinite(v) ? '–' : compact.format(v); }
  function pctTxt(v, d){ return (v >= 0 ? '+' : '') + v.toFixed(d == null ? (Math.abs(v) >= 1000 ? 0 : Math.abs(v) < 10 ? 2 : 1) : d) + '%'; }
  function fmtPct(v){
    if(v == null || !isFinite(v)) return '<span class="muted">–</span>';
    return '<span class="' + (v >= 0 ? 'up' : 'down') + '">' + pctTxt(v, Math.abs(v) >= 1000 ? 0 : 1) + '</span>';
  }
  function fmtAmt(n){ return n.toLocaleString('en-US', {maximumFractionDigits: 8, useGrouping: false}); }
  function parseAmt(v){   // accepts 1234.5, 1,234.5, 1234,5 and 1.234,5
    var t = String(v).replace(/[\s$€₿]/g, ''), c = t.lastIndexOf(','), d = t.lastIndexOf('.');
    if(c > d) t = t.replace(/\./g, '').replace(',', '.'); else t = t.replace(/,/g, '');
    var n = t === '' ? NaN : Number(t);
    return isFinite(n) && n > 0 ? n : null;
  }
  function rgLabel(rg){ return rg === 'all' ? 'max' : rg; }
  function coinIcon(c, size){
    // no outside images: a letter badge keeps every coin request-free
    return '<span class="badge">' + esc(String(c.symbol || c.name || '?').charAt(0).toUpperCase()) + '</span>';
  }

  /* ---------- which coins count as real coins (stablecoins, wrapped and staked tokens are left out) ---------- */
  var NOT_REAL = new Set(['tether','usd-coin','dai','ethena-usde','usds','first-digital-usd','paypal-usd','usd1-wlfi','true-usd','binance-usd','usdd','ripple-usd','usdtb','falcon-finance','global-dollar','susds','ethena-staked-usde','blackrock-usd-institutional-digital-liquidity-fund','tether-gold','pax-gold','figure-heloc','staked-ether','wrapped-steth','wrapped-bitcoin','weth','wrapped-beacon-eth','coinbase-wrapped-btc','wrapped-eeth','jito-staked-sol','kelp-dao-restaked-eth','lombard-staked-btc','binance-staked-sol','rocket-pool-eth','mantle-staked-ether','solv-btc','wbnb','bridged-usdc','usual-usd','stasis-eurs','euro-coin','syrupusdc','ondo-us-dollar-yield']);
  // coins built for private payments or private networks (the "Privacy coins" filter)
  var PRIVACY = new Set(['zcash','monero','dash','zano','secret','horizen','firo','beam','railgun','oasis-network','iron-fish','pirate-chain','aleo','namada','verge','nym','tornado-cash','dero','session-token','arrr','penumbra','mobilecoin','incognito-privacy-token']);
  function isReal(c){
    if(NOT_REAL.has(c.id)) return false;
    var n = String(c.name || ''), s = String(c.symbol || '');
    if(/wrapped|staked|bridged|restaked|heloc|treasur|tokeni[sz]ed|\bgold\b|liquidity fund/i.test(n)) return false;
    if(/usd|eur|gbp/i.test(s + ' ' + n) && Math.abs((+c.current_price || 0) - 1) < 0.05) return false;
    return true;
  }

  /* ---------- small charts ---------- */
  function sample(a, n){
    if(a.length <= n) return a;
    var out = []; for(var i = 0; i < n; i++) out.push(a[Math.round(i * (a.length - 1) / (n - 1))]);
    return out;
  }
  function spark(a, wide, h0){
    var ts = a.ts && a.ts.length === a.length ? sample(a.ts, 120) : null;
    a = sample(a, 120);
    var w = wide ? 240 : 120, h = h0 || (wide ? 56 : 32), min = Math.min.apply(null, a), max = Math.max.apply(null, a), r = max - min;
    if(r <= Math.abs(max) * 1e-9){ min -= 1; r = 2; }
    var pts = a.map(function(v, i){ return (i / (a.length - 1) * w).toFixed(1) + ',' + (h - 2 - (v - min) / r * (h - 4)).toFixed(1); }).join(' ');
    var up = a[a.length - 1] >= a[0];
    var fill = wide ? '<polygon points="0,' + h + ' ' + pts + ' ' + w + ',' + h + '" fill="currentColor" opacity=".08"/>' : '';
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" ' + (wide ? 'preserveAspectRatio="none"' : 'width="' + w + '" height="' + h + '"') +
      ' class="' + (up ? 'up' : 'down') + ' spark" data-v="' + a.map(function(v){ return +(+v).toPrecision(10); }).join(',') + '"' +
      (ts ? ' data-t="' + ts.map(function(t){ return Math.round(t / 1000); }).join(',') + '"' : '') +
      ' data-min="' + min + '" data-r="' + r + '" aria-hidden="true">' + fill + '<polyline points="' + pts +
      '" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>';
  }
  function when(t, span){
    var d = new Date(t * 1000);
    return span <= 2 * 86400 ? d.toLocaleString('en-US', {weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}) :
      span <= 40 * 86400 ? d.toLocaleString('en-US', {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}) :
      d.toLocaleDateString('en-US', {month: 'short', day: 'numeric', year: 'numeric'});
  }
  // point at a small chart (or drag a finger over it) to read the price at that moment
  (function(){
    var tip = document.createElement('div'), dot = document.createElement('div'), line = document.createElement('div');
    tip.className = 'ch-tip'; dot.className = 'ch-dot'; line.className = 'ch-line';
    [line, dot, tip].forEach(function(el){ el.hidden = true; document.body.appendChild(el); });
    var on = null, hideT = 0;
    function hideTip(){ tip.hidden = dot.hidden = line.hidden = true; on = null; }
    function show(svg, x){
      var v = (svg.getAttribute('data-v') || '').split(',').map(Number);
      if(v.length < 2) return;
      var t = svg.getAttribute('data-t'), ts = t ? t.split(',').map(Number) : null;
      var box = svg.getBoundingClientRect(), vb = svg.viewBox.baseVal;
      var f = Math.min(1, Math.max(0, (x - box.left) / box.width)), i = Math.round(f * (v.length - 1));
      var min = +svg.getAttribute('data-min'), r = +svg.getAttribute('data-r') || 1;
      var px = box.left + i / (v.length - 1) * box.width;
      var py = box.top + (vb.height - 2 - (v[i] - min) / r * (vb.height - 4)) / vb.height * box.height;
      var chg = v[0] ? (v[i] / v[0] - 1) * 100 : null;
      var money = svg.getAttribute('data-money') === '1';
      tip.innerHTML = '<b>' + esc(money ? fmtMoney(v[i]) : fmtPrice(v[i])) + '</b>' +
        (chg != null && isFinite(chg) && i > 0 ? ' <span class="' + (chg >= 0 ? 'up' : 'down') + '">' + pctTxt(chg, 2) + '</span>' : '') +
        (ts ? '<i>' + esc(when(ts[i], ts[ts.length - 1] - ts[0])) + '</i>' : '');
      var col = getComputedStyle(svg).color;
      dot.style.background = col; dot.style.boxShadow = '0 0 0 4px ' + col.replace('rgb(', 'rgba(').replace(')', ',.25)');
      dot.style.left = px + 'px'; dot.style.top = py + 'px';
      line.style.left = px + 'px'; line.style.top = box.top + 'px'; line.style.height = box.height + 'px';
      tip.hidden = dot.hidden = line.hidden = false;
      var tw = tip.offsetWidth, th = tip.offsetHeight;
      var tx = Math.min(innerWidth - tw - 8, Math.max(8, px - tw / 2)), ty = box.top - th - 10;
      if(ty < 8) ty = box.bottom + 10;
      tip.style.left = tx + 'px'; tip.style.top = ty + 'px';
      on = svg;
    }
    function find(e){ var el = e.target; return el && el.closest ? el.closest('svg.spark') : null; }
    document.addEventListener('pointermove', function(e){
      var svg = find(e);
      if(svg){ clearTimeout(hideT); show(svg, e.clientX); } else if(on && e.pointerType === 'mouse') hideTip();
    }, {passive: true});
    document.addEventListener('pointerdown', function(e){ var svg = find(e); if(svg){ clearTimeout(hideT); show(svg, e.clientX); } else hideTip(); }, {passive: true});
    document.addEventListener('pointerup', function(e){ if(e.pointerType !== 'mouse' && on){ clearTimeout(hideT); hideT = setTimeout(hideTip, 2500); } }, {passive: true});
    document.addEventListener('pointerleave', hideTip);
    addEventListener('scroll', hideTip, {passive: true});
    addEventListener('blur', hideTip);
  })();

  /* ---------- data: Binance ---------- */
  var restIdx = 0;
  function bget(path, i){
    i = i || 0;
    var b = (restIdx + i) % REST.length;
    return fetch(REST[b] + path).then(function(r){ if(!r.ok) throw new Error(r.status); return r.json(); })
      .then(function(d){ restIdx = b; return d; }, function(e){ if(i + 1 < REST.length) return bget(path, i + 1); throw e; });
  }
  function pool(n){
    var active = 0, q = [];
    function next(){
      if(active >= n || !q.length) return;
      active++; var j = q.shift();
      j[0]().then(j[1], j[2]).then(function(){ active--; next(); });
    }
    return function(fn){ return new Promise(function(res, rej){ q.push([fn, res, rej]); next(); }); };
  }
  var bpool = pool(6);
  function loadSnapshot(){
    return bget('/ticker/price').then(function(d){
      var now = Date.now();
      d.forEach(function(x){ if(x.symbol.slice(-4) === 'USDT' && !tk[x.symbol]) tk[x.symbol] = {c: +x.price, o: 0, t: now}; });
    }).catch(function(){ needMap = true; });
  }
  // Match each coin to its Binance USDT market; the price check guards against two coins sharing a ticker.
  function mapPairs(){
    pairs = {};
    every.forEach(function(c){
      if(c.custom) return;
      var s = String(c.symbol || '').toUpperCase() + 'USDT', x = tk[s];
      if(!x) return;
      if(c.current_price && Math.abs(x.c / c.current_price - 1) < 0.2) pairs[c.id] = s;
    });
    if(tk.EURUSDT) pairs[EUR.id] = 'EURUSDT';
  }
  var wsI = 0, wsDelay = 2000;
  function connect(){
    var ws, opened = false;
    try{ ws = new WebSocket(WSB[wsI % WSB.length] + '/ws/!miniTicker@arr'); }catch(e){ return retry(); }
    ws.onopen = function(){ opened = true; wsDelay = 2000; status(true, 'Live'); };
    // Binance sends the whole market every second; only the newest message is read, at most every 1.5 s.
    var raw = null, waitT = 0, first = true;
    ws.onmessage = function(e){ raw = e.data; if(!waitT) waitT = setTimeout(take, first ? 0 : busy() ? 4000 : 1500); };
    function take(){
      waitT = 0; first = false;
      var msg = raw; raw = null; if(!msg) return;
      var d; try{ d = JSON.parse(msg); }catch(err){ return; }
      if(!Array.isArray(d)) return;
      var now = Date.now();
      for(var i = 0; i < d.length; i++){ var x = d[i]; if(x.s && x.s.slice(-4) === 'USDT') tk[x.s] = {c: +x.c, o: +x.o, t: now, v: +x.q, h: +x.h, l: +x.l}; }
      listAt = now;
      if(needMap && coins.length){ needMap = false; mapPairs(); refreshCharts(false); }
      dirty();
    }
    ws.onerror = function(){ try{ ws.close(); }catch(e){} };
    ws.onclose = function(){ clearTimeout(waitT); waitT = 0; raw = null; if(!opened) wsI++; status(false, wsI >= WSB.length && !opened ? 'Delayed' : 'Reconnecting'); retry(); };
  }
  function busy(){ var a = document.activeElement; return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA'); }
  function retry(){ setTimeout(connect, wsDelay); wsDelay = Math.min(wsDelay * 2, 30000); }
  function status(on, text){ $('status').classList.toggle('on', on); $('statusText').textContent = text; }

  /* ---------- data: our own supply list (zectastic.com/supply.json, refreshed once a day) ----------
     Exchanges publish prices, not supply. A small daily job on our own site writes the circulating supply,
     name and a few reference figures of the top 500 coins into supply.json. Visitors only ever load that file
     from zectastic.com itself; market cap and rank are then calculated here, live, from exchange prices. */
  var SUPPLY_KEY = 'cap_supply', MORE_FRESH = 5 * MIN, supplyAt = 0, all = [];
  var KEEP = ['id', 'symbol', 'name', 'current_price', 'circulating_supply', 'total_supply', 'max_supply', 'total_volume',
    'high_24h', 'low_24h', 'ath', 'ath_date', 'fully_diluted_valuation', 'price_change_percentage_24h_in_currency',
    'price_change_percentage_7d_in_currency', 'price_change_percentage_30d_in_currency', 'price_change_percentage_1y_in_currency', 'sparkline_in_7d'];
  function cleanCoin(x){
    if(!x || typeof x.id !== 'string' || !x.symbol) return null;
    var o = {};
    KEEP.forEach(function(k){ if(x[k] != null) o[k] = x[k]; });
    o.market_cap = (+o.current_price || 0) * (+o.circulating_supply || 0);
    return o;
  }
  function readList(){
    try{ var o = JSON.parse(get(SUPPLY_KEY, 'null')); if(o && Array.isArray(o.d) && o.d.length && o.t) return o; }catch(e){}
    return null;
  }
  function saveList(o){ set(SUPPLY_KEY, JSON.stringify(o)); }
  // rank by live market cap: live exchange price x our supply
  function rerank(){
    if(!all.length) return;
    all.sort(function(a, b){ return (capUsd(b) || 0) - (capUsd(a) || 0); });
    // only real coins get a rank, so the list counts 1, 2, 3 ... without gaps.
    // stablecoins, wrapped and staked tokens stay findable but have no rank.
    var real = [], rest = [];
    all.forEach(function(c){ if(isReal(c)){ real.push(c); c.market_cap_rank = real.length; } else { rest.push(c); c.market_cap_rank = null; } });
    coins = real.slice(0, 100); more = real.slice(100).concat(rest);
    btc = byId.bitcoin || all.filter(function(c){ return c.id === 'bitcoin'; })[0] || null;
    var old = topIds;
    joinLists();
    var moved = false; coins.forEach(function(c){ if(!old[c.id]) moved = true; });
    computeGlobal();
    return moved;
  }
  function applyList(d, t){
    all = d.map(cleanCoin).filter(Boolean);
    supplyAt = t; moreAt = t; listAt = Math.max(listAt, Date.now() - 4 * MIN);
    coins = all.slice(0, 100); more = all.slice(100);
    joinLists(); mapPairs(); mapKraken();
    rerank(); joinLists(); mapPairs(); mapKraken();
    var el = $('gSup'); if(el) el.textContent = new Date(t).toLocaleDateString('en-GB', {day: 'numeric', month: 'short'});
    rebuild();
  }
  function joinLists(){
    topIds = {}; coins.forEach(function(c){ topIds[c.id] = 1; });
    every = coins.concat(more);
    var extra = customCoins().concat(stockCoins());
    if(extra.length) every = every.concat(extra);
    byId = {}; every.forEach(function(c){ byId[c.id] = c; });
  }
  function readMore(){ return null; }
  function needMore(){ return false; }
  function loadMore(){ return Promise.resolve(); }
  function loadList(also){
    var c = readList();
    var fresh = c && Date.now() - c.at < 60 * MIN;
    if(fresh) return Promise.resolve(also).then(function(){ if(c.t !== supplyAt || !all.length) applyList(c.d, c.t); return true; });
    var f = fetch('/supply.json?h=' + Math.floor(Date.now() / 3600000), {cache: 'no-cache'}).then(function(r){ if(!r.ok) throw new Error(r.status); return r.json(); });
    return Promise.all([f, also]).then(function(res){
      var j = res[0];
      if(!j || !Array.isArray(j.d) || j.d.length < 50) throw new Error('empty');
      fails = 0;
      saveList({t: j.t, at: Date.now(), d: j.d});
      if(j.t !== supplyAt || !all.length) applyList(j.d, j.t);
      return true;
    }).catch(function(){
      fails++;
      if(c && !all.length) applyList(c.d, c.t);
      if(!all.length) $('mMsg').textContent = 'The coin list is not available right now. Trying again in a few seconds.';
      return !!c;
    });
  }
  function cycle(also){
    loadList(also).then(function(ok){
      setTimeout(cycle, ok ? 30 * MIN : Math.min(15000 * Math.pow(2, fails - 1), 5 * MIN));
    });
  }
  // re-rank every minute so a coin passing another shows up without reloading
  setInterval(function(){ if(all.length && rerank()){ orderKey.market = null; } if(all.length) dirty(); }, MIN);

  /* ---------- data: Kraken, the second exchange (only the coins on our list, one request a minute) ---------- */
  var KR = 'https://api.kraken.com/0/public', krSym = {}, krEur = null, krPair = {}, ktk = {}, krAt = 0;
  function krName(s){ return s === 'XBT' ? 'BTC' : s === 'XDG' ? 'DOGE' : s; }
  function loadKrakenPairs(){
    try{ var o = JSON.parse(get('cap_krp', 'null')); if(o && o.t && Date.now() - o.t < 24 * 60 * MIN && o.s){ krSym = o.s; krEur = o.e || null; return Promise.resolve(); } }catch(e){}
    return fetch(KR + '/AssetPairs').then(function(r){ if(!r.ok) throw new Error(r.status); return r.json(); }).then(function(j){
      var res = (j && j.result) || {}, s = {}, e = null;
      for(var k in res){
        var w = res[k] && res[k].wsname; if(!w || k.indexOf('.') >= 0) continue;
        var a = w.split('/'); if(a.length !== 2) continue;
        if(a[1] === 'USD'){ if(a[0] === 'EUR') e = k; else s[krName(a[0])] = k; }
      }
      krSym = s; krEur = e;
      set('cap_krp', JSON.stringify({t: Date.now(), s: s, e: e}));
    }).catch(function(){});
  }
  function mapKraken(){
    krPair = {};
    every.forEach(function(c){
      if(c.custom) return;
      var k = krSym[String(c.symbol || '').toUpperCase()], x = k && ktk[k];
      if(!x) return;
      if(c.current_price && Math.abs(x.c / c.current_price - 1) < 0.2) krPair[c.id] = k;
    });
  }
  function loadKraken(){
    var want = {};
    every.forEach(function(c){ var k = !c.custom && krSym[String(c.symbol || '').toUpperCase()]; if(k) want[k] = 1; });
    if(krEur) want[krEur] = 1;
    var keys = Object.keys(want);
    if(!keys.length) return Promise.resolve();
    return fetch(KR + '/Ticker?pair=' + keys.join(',')).then(function(r){ if(!r.ok) throw new Error(r.status); return r.json(); }).then(function(j){
      var res = (j && j.result) || {}, now = Date.now();
      for(var k in res){
        var x = res[k], c = +(x.c && x.c[0]);
        if(c > 0) ktk[k] = {c: c, v: +(x.v && x.v[1]) || 0, h: +(x.h && x.h[1]) || 0, l: +(x.l && x.l[1]) || 0, t: now};
      }
      krAt = now; listAt = Math.max(listAt, now);
      mapKraken(); dirty();
    }).catch(function(){});
  }
  function krakenSeries(key, ivMin, from){
    return bpool(function(){ return fetch(KR + '/OHLC?pair=' + encodeURIComponent(key) + '&interval=' + ivMin).then(function(r){ if(!r.ok) throw new Error(r.status); return r.json(); }); })
      .then(function(j){
        var res = (j && j.result) || {}, rows = null;
        for(var k in res) if(k !== 'last' && Array.isArray(res[k])) rows = res[k];
        if(!rows) return null;
        return rows.filter(function(x){ return x[0] * 1000 >= (from || 0); })
          .map(function(x){ return {t: x[0] * 1000, o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[6] * +x[5]}; });
      });
  }

  /* ---------- whole-market figures, calculated here from our own list ---------- */
  function computeGlobal(){
    var tot = 0, prev = 0, b = 0, e = 0;
    all.forEach(function(c){
      var v = capUsd(c) || 0; tot += v;
      var x = live24(c); prev += x == null || x <= -100 ? v : v / (1 + x / 100);
      if(c.id === 'bitcoin') b = v; if(c.id === 'ethereum') e = v;
    });
    glob = {cap: tot, btc: tot ? b / tot * 100 : null, eth: tot ? e / tot * 100 : null, chg: prev ? (tot / prev - 1) * 100 : null, n: all.length};
    drawGlobal();
  }
  function loadGlobal(){ if(all.length) computeGlobal(); }
  function drawGlobal(){
    if(!glob) return;
    $('gCap').textContent = fmtCap(toCur(glob.cap));
    $('gCapChg').innerHTML = glob.chg != null ? fmtPct(glob.chg) : '';
    $('gBtc').textContent = glob.btc != null ? glob.btc.toFixed(1) + '%' : '–';
    $('gEth').textContent = glob.eth != null ? glob.eth.toFixed(1) + '%' : '–';
    $('gN').textContent = glob.n ? String(glob.n) : '–';
  }

  /* ---------- tokens added by address, and stocks (portfolio) ---------- */
  var DEX = 'https://api.dexscreener.com/latest/dex/tokens/';
  function isAddress(v){ return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v) || /^0x[0-9a-fA-F]{40}$/.test(v); }
  function cleanToken(x){
    if(!x || typeof x.address !== 'string' || !isAddress(x.address)) return null;
    return {address: x.address, name: String(x.name || 'Token').slice(0, 40), symbol: String(x.symbol || '').slice(0, 12),
      price: +x.price > 0 ? +x.price : null, h24: typeof x.h24 === 'number' && isFinite(x.h24) ? x.h24 : null, cap: +x.cap > 0 ? +x.cap : null};
  }
  function readCustom(){
    var out = {};
    try{ var d = JSON.parse(get('cap_custom', '{}')); for(var k in d){ var t = cleanToken(d[k]); if(t && k === 'x:' + t.address) out[k] = t; } }catch(e){}
    return out;
  }
  function saveCustom(){ set('cap_custom', JSON.stringify(custom)); }
  var custom = readCustom(), customAt = 0;
  function cleanStocks(d){
    var out = {};
    if(d && typeof d === 'object') for(var k in d){
      var t = String(k).toUpperCase(), x = d[k];
      if(!/^[A-Z0-9.]{1,10}$/.test(t) || !x || typeof x !== 'object') continue;
      out[t] = {price: +x.price > 0 ? +x.price : null, h24: typeof x.h24 === 'number' && isFinite(x.h24) ? x.h24 : null};
    }
    return out;
  }
  function readStocks(){ try{ return cleanStocks(JSON.parse(get('cap_stocks', '{}'))); }catch(e){ return {}; } }
  function saveStocks(){ set('cap_stocks', JSON.stringify(stocks)); }
  var stocks = readStocks();
  function stockCoins(){
    return Object.keys(stocks).map(function(t){
      var x = stocks[t];
      return {id: 's:' + t, custom: true, stock: true, symbol: 'stock', name: t, image: '', current_price: x.price, market_cap: null, market_cap_rank: null, circulating_supply: null, price_change_percentage_24h_in_currency: x.h24};
    });
  }
  function customCoins(){
    return Object.keys(custom).map(function(id){
      var x = custom[id];
      return {id: id, custom: true, symbol: x.symbol, name: x.name, image: '', current_price: x.price, market_cap: x.cap, market_cap_rank: null, circulating_supply: null, price_change_percentage_24h_in_currency: x.h24};
    });
  }
  function krakenStocks(){
    return fetch('https://api.kraken.com/0/public/Ticker?asset_class=tokenized_asset').then(function(r){ if(!r.ok) throw new Error(r.status); return r.json(); })
      .then(function(j){
        var m = {}, res = (j && j.result) || {};
        for(var k in res){ var a = k.match(/^([A-Z0-9.]+)x\/?Z?USD$/); if(!a) continue; var c = +(res[k].c && res[k].c[0]), o = +res[k].o; if(c > 0) m[a[1]] = {c: c, o: o > 0 ? o : null}; }
        return m;
      });
  }
  function refreshStocks(){
    var held = Object.keys(stocks).filter(function(t){ return heldAny('s:' + t); });
    if(!held.length) return Promise.resolve();
    return krakenStocks().then(function(m){
      held.forEach(function(t){ var x = m[t]; if(x){ stocks[t].price = x.c; stocks[t].h24 = x.o ? (x.c / x.o - 1) * 100 : null; } });
      saveStocks(); customAt = Date.now(); joinLists(); if(coins.length) rebuild();
    }).catch(function(){});
  }
  function fetchTokens(addresses){
    return fetch(DEX + addresses.join(',')).then(function(r){ if(!r.ok) throw new Error(r.status); return r.json(); })
      .then(function(j){
        var best = {};
        ((j && j.pairs) || []).forEach(function(p){
          var a = p && p.baseToken && p.baseToken.address, pr = p && +p.priceUsd;
          if(!a || !(pr > 0)) return;
          var key = addresses.filter(function(x){ return x.toLowerCase() === String(a).toLowerCase(); })[0];
          if(!key) return;
          var liq = (p.liquidity && +p.liquidity.usd) || 0;
          if(!best[key] || liq > best[key].liq) best[key] = {liq: liq, price: pr, name: p.baseToken.name, symbol: p.baseToken.symbol,
            h24: p.priceChange && typeof p.priceChange.h24 === 'number' ? p.priceChange.h24 : null, cap: +p.marketCap || +p.fdv || null};
        });
        return best;
      });
  }
  function refreshCustom(){
    var ids = Object.keys(custom).filter(heldAny).slice(0, 30);
    if(!ids.length) return;
    fetchTokens(ids.map(function(id){ return custom[id].address; })).then(function(best){
      ids.forEach(function(id){ var b = custom[id] && best[custom[id].address]; if(b){ custom[id].price = b.price; custom[id].h24 = b.h24; custom[id].cap = b.cap; } });
      customAt = Date.now(); saveCustom(); joinLists(); if(coins.length) rebuild();
    }).catch(function(){});
  }

  /* ---------- chart history ---------- */
  // [[time, usd price], ...] or null. In quiet mode only the general list's own 7-day line is used.
  function fromSpark(c, rg){
    var s = (c.sparkline_in_7d && c.sparkline_in_7d.price) || [], now = supplyAt || Date.now();
    if(s.length < 2) return null;
    var step = 7 * DAY / (s.length - 1);
    var a = s.map(function(v, i){ return [now - (s.length - 1 - i) * step, v]; });
    return rg === '24h' ? a.slice(-Math.max(2, Math.round(DAY / step) + 1)) : a;
  }
  function loadSeries(c, rg){
    var k = c.id + ':' + rg, R = RANGES[rg], sym = pairs[c.id], ttl = sym ? 5 * MIN : R.ttl, hit = cache[k];
    if((rg === '24h' || rg === '7d') && quiet) return Promise.resolve(fromSpark(c, rg));
    if(quiet) return Promise.resolve(null);
    if(hit && Date.now() - hit.t < ttl) return hit.p;
    var p;
    if(sym) p = bpool(function(){ return bget('/klines?symbol=' + sym + '&interval=' + R.iv + '&limit=' + R.n); }).then(function(d){ return d.map(function(x){ return [x[6], +x[4]]; }); });
    else if(c.custom) p = Promise.resolve(null);
    else if(krPair[c.id]){
      var KIV = {'24h': 30, '7d': 240, '30d': 240, '1y': 10080, 'all': 21600}[rg];
      p = krakenSeries(krPair[c.id], KIV, R.days === 'max' ? 0 : Date.now() - R.days * DAY).then(function(d){ return d && d.map(function(x){ return [x.t, x.c]; }); });
    }
    else p = Promise.resolve(rg === '24h' || rg === '7d' ? fromSpark(c, rg) : null);
    var entry = {t: Date.now(), p: null};
    entry.p = p.then(function(a){ if(a && a.length > 1) return a; entry.t = Date.now() - ttl + MIN; return null; }, function(){ entry.t = Date.now() - ttl + MIN; return null; });
    cache[k] = entry;
    return entry.p;
  }
  function near(a, t){
    var lo = 0, hi = a.length - 1;
    while(hi - lo > 1){ var m = (lo + hi) >> 1; if(a[m][0] <= t) lo = m; else hi = m; }
    return Math.abs(a[lo][0] - t) <= Math.abs(a[hi][0] - t) ? a[lo][1] : a[hi][1];
  }
  function withT(vals, a){ vals.ts = a.map(function(x){ return x[0]; }); return vals; }
  function seriesIn(c, rg, cu){
    if(cu === 'usd') return loadSeries(c, rg).then(function(a){ return a && withT(a.map(function(x){ return x[1]; }), a); });
    if(cu === 'eur'){
      var rates = pairs[EUR.id] && !quiet ? loadSeries(EUR, rg) : Promise.resolve(null);
      return Promise.all([loadSeries(c, rg), rates]).then(function(r){
        var a = r[0], b = r[1], flat = eurUsd();
        if(!a || (!b && !flat)) return null;
        return withT(a.map(function(x){ return x[1] / (b ? near(b, x[0]) : flat); }), a);
      });
    }
    if(!btc) return Promise.resolve(null);
    if(c.id === 'bitcoin') return loadSeries(c, rg).then(function(a){ return a && withT(a.map(function(){ return 1; }), a); });
    return Promise.all([loadSeries(c, rg), loadSeries(btc, rg)]).then(function(r){
      var a = r[0], b = r[1];
      if(!a || !b) return null;
      var from = b[0][0] - 31 * DAY, out = [], ts = [];
      a.forEach(function(x){ if(x[0] >= from){ var q = near(b, x[0]); if(q){ out.push(x[1] / q); ts.push(x[0]); } } });
      if(out.length < 2) return null;
      out.ts = ts; return out;
    });
  }

  /* =====================================================================
     PAGE
     ===================================================================== */
  var R = {market: {}, watch: {}, port: {}, zec: {}};   // row state per section: id -> row
  var orderKey = {market: null, watch: null, port: null};
  var fresh = false, freshId = null, glide = false;
  var io = 'IntersectionObserver' in window ? new IntersectionObserver(function(es){
    es.forEach(function(e){ var r = e.target._row; if(e.isIntersecting && r && r.need) loadChart(r); });
  }, {rootMargin: '300px 0px'}) : null;

  function wbHtml(c){
    var on = watch.has(c.id);
    return '<button type="button" class="wb' + (on ? ' on' : '') + '" data-w="' + esc(c.id) + '" aria-pressed="' + on + '" title="' +
      (on ? 'Remove from watchlist' : 'Add to watchlist') + '" aria-label="' + (on ? 'Remove ' : 'Add ') + esc(c.name) + (on ? ' from watchlist' : ' to watchlist') + '">' + (on ? '◈' : '+') + '</button>';
  }
  function skRows(n){
    var h = '';
    for(var i = 0; i < n; i++) h += '<tr><td class="w"><span class="sk s" style="width:26px;height:26px;border-radius:8px"></span></td><td class="rank"><span class="sk s" style="width:18px"></span></td>' +
      '<td class="l"><div class="coin"><span class="sk c"></span><span class="sk w"></span></div></td><td><span class="sk"></span></td><td><span class="sk s"></span></td>' +
      '<td><span class="sk"></span></td><td><span class="sk"></span></td><td><span class="sk ch"></span></td></tr>';
    return h;
  }

  /* ---------- lists ---------- */
  function sortVal(c, k){
    if(k === 'rank') return c.market_cap_rank || 1e9;
    if(k === 'name') return String(c.name).toLowerCase();
    if(k === 'price') return usd(c) || 0;
    if(k === 'chg'){ var r = R[tab][c.id]; var v = chgOf(c, r && r.first); return v == null ? -1e9 : v; }
    if(k === 'cap') return capUsd(c) || 0;
    if(k === 'vol') return volUsd(c) || 0;
    return 0;
  }
  function sorted(list){
    var k = sortBy.k, dir = sortBy.asc ? 1 : -1;
    return list.slice().sort(function(a, b){
      var x = sortVal(a, k), y = sortVal(b, k);
      if(x < y) return -dir; if(x > y) return dir;
      return (a.market_cap_rank || 1e9) - (b.market_cap_rank || 1e9);
    });
  }
  function marketList(){
    if(filter === 'privacy') return every.filter(function(c){ return PRIVACY.has(c.id); }).sort(function(a, b){ return (a.market_cap_rank || 1e9) - (b.market_cap_rank || 1e9); });
    return coins; // already the top 100 real coins, see rerank()
  }
  function watchList(){ return every.filter(function(c){ return watch.has(c.id) && !c.custom; }); }
  function portList(){ return every.filter(function(c){ return P.hold[c.id] > 0; }); }

  function rebuild(){
    if(!coins.length) return;
    if(tab === 'market'){ buildZec(); if(mview === 'heat') buildHeat(); else buildTable('market'); drawMovers(true); }
    else if(tab === 'watch') buildTable('watch');
    else buildPort();
    notes();
    dirty();
  }

  function buildTable(sec){
    var list = sec === 'market' ? marketList() : watchList();
    var view = sorted(list);
    var asTiles = sec === 'watch' && tiles && view.length > 0;
    var key = (asTiles ? 'T:' : 'L:') + view.map(function(c){ return c.id; }).join(',');
    var rows = R[sec];
    if(key === orderKey[sec]){ view.forEach(function(c){ if(rows[c.id]) rows[c.id].c = c; }); return; }
    orderKey[sec] = key;
    var body = $(sec === 'market' ? 'mRows' : 'wRows'), box = $(sec === 'market' ? 'mBox' : 'wBox'), tl = $('wTiles');
    for(var id in rows) rows[id].dead = true;
    rows = R[sec] = {};
    var allIn = fresh; fresh = false;
    if(sec === 'watch'){ box.hidden = asTiles; tl.hidden = !asTiles; }
    if(asTiles){
      body.innerHTML = '';
      tl.innerHTML = view.map(function(c, i){
        return '<div class="tile' + (c.id === 'zcash' ? ' z' : '') + '" data-id="' + esc(c.id) + '"><div class="t-head"><span class="sy">' + esc(String(c.symbol).toUpperCase()) + '</span><span class="nm">' + esc(c.name) + '</span></div>' +
          '<div class="t-price"></div><div class="t-sub"><span></span><span class="t-rg"></span><span class="t-rank">#' + (c.market_cap_rank || i + 1) + '</span></div>' +
          '<div class="t-chart"></div><div class="t-foot"><span>Cap</span><span></span></div></div>';
      }).join('');
      view.forEach(function(c, i){
        var t = tl.children[i].children;
        mkRow(rows, c, {price: t[1], chg: t[2].children[0], chart: t[3], cap: t[4].children[1], vol: null, wide: true});
      });
    }else{
      if(sec === 'watch') tl.innerHTML = '';
      body.innerHTML = view.map(function(c, i){
        var cls = (c.id === 'zcash' ? 'z' : '') + (!calm && allIn ? ' in' : '');
        return '<tr data-id="' + esc(c.id) + '"' + (cls.trim() ? ' class="' + cls.trim() + '"' : '') + (!calm && allIn ? ' style="--i:' + Math.min(i, 14) + '"' : '') + '>' +
          '<td class="l"><span class="rk">' + (c.market_cap_rank || '') + '</span><span class="sy">' + esc(String(c.symbol).toUpperCase()) + (watch.has(c.id) && sec === 'market' ? '<i class="wd" title="On your watchlist"></i>' : '') + '</span><span class="nm">' + esc(c.name) + '</span></td>' +
          '<td class="px"></td><td class="ch"></td><td class="d"></td><td class="d"></td><td class="d sp"></td></tr>';
      }).join('');
      var trs = body.children;
      view.forEach(function(c, i){
        var td = trs[i].children;
        mkRow(rows, c, {tr: trs[i], price: td[1], chg: td[2], cap: td[3], vol: td[4], chart: td[5], wide: false});
      });
    }
    markSort();
  }
  function mkRow(rows, c, o){
    var r = {c: c, tr: o.tr || null, price: o.price, chg: o.chg, chart: o.chart, cap: o.cap, vol: o.vol, wide: o.wide, first: null, pv: null, pt: '', ct: '', gt: '', vt: '', need: true};
    rows[c.id] = r;
    if(r.chart){ r.chart._row = r; if(io) io.observe(r.chart); else loadChart(r); }
    return r;
  }
  function loadChart(r){
    r.need = false;
    var g = gen, rg = range, cu = cur;
    seriesIn(r.c, rg, cu).then(function(a){
      if(g !== gen || r.dead) return;
      if(!a){ r.first = null; r.chart.innerHTML = '<span class="muted">–</span>'; }
      else{ r.first = a[0]; r.chart.innerHTML = spark(a, r.wide, r.h); }
      dirty();
    });
  }
  function refreshCharts(blank){
    gen++;
    var lbl = rgLabel(range);
    ['mChgHead', 'wChgHead', 'pChgHead', 'pRg', 'heatRg', 'mvRg1', 'mvRg2'].forEach(function(id){ var el = $(id); if(el) el.textContent = lbl; });
    Array.prototype.forEach.call(document.querySelectorAll('.t-rg'), function(el){ el.textContent = lbl; });
    eurFirst = null;
    if(cur === 'eur' && range !== '24h' && pairs[EUR.id] && !quiet) loadSeries(EUR, range).then(function(a){ eurFirst = a ? a[0][1] : null; dirty(); });
    ['market', 'watch', 'zec'].forEach(function(sec){
      var rows = R[sec];
      for(var id in rows){
        var r = rows[id]; if(!r.chart) continue;
        r.first = null; r.need = true;
        if(blank) r.chart.innerHTML = '';
        if(io){ io.unobserve(r.chart); io.observe(r.chart); } else loadChart(r);
      }
    });
  }
  function markSort(){
    Array.prototype.forEach.call(document.querySelectorAll('th[data-sort]'), function(th){
      var on = th.dataset.sort === sortBy.k;
      th.classList.toggle('sorted', on); th.classList.toggle('asc', on && sortBy.asc);
      th.setAttribute('aria-sort', on ? (sortBy.asc ? 'ascending' : 'descending') : 'none');
    });
  }

  /* ---------- movers ---------- */
  var mvKey = '';
  function drawMovers(force){
    if(tab !== 'market' || !coins.length || $('movers').hidden) return;
    var list = coins.filter(isReal).map(function(c){ var r = R.market[c.id]; return {c: c, v: chgOf(c, r && r.first)}; }).filter(function(x){ return x.v != null && isFinite(x.v); });
    list.sort(function(a, b){ return b.v - a.v; });
    var up = list.slice(0, 3), down = list.slice(-3).reverse();
    var cell = function(x){ return '<div class="mv" data-id="' + esc(x.c.id) + '">' + coinIcon(x.c, 22) + '<span class="t"><span class="s">' + esc(x.c.symbol) + '</span><span class="p ' + (x.v >= 0 ? 'up' : 'down') + '">' + pctTxt(x.v, 1) + '</span></span></div>'; };
    var h1 = up.map(cell).join(''), h2 = down.map(cell).join('');
    if(!force && h1 + h2 === mvKey) return;
    mvKey = h1 + h2;
    $('mvUp').innerHTML = h1; $('mvDown').innerHTML = h2;
  }

  /* ---------- heatmap ---------- */
  var heatCells = [], heatKey = '';
  function squarify(items, x, y, w, h){
    var out = [], total = items.reduce(function(s, i){ return s + i.v; }, 0);
    if(!total) return out;
    var k = w * h / total, rest = items.map(function(i){ return {it: i, a: i.v * k}; });
    function worst(row, len){
      var s = 0, mx = 0, mn = Infinity;
      row.forEach(function(r){ s += r.a; if(r.a > mx) mx = r.a; if(r.a < mn) mn = r.a; });
      return Math.max(len * len * mx / (s * s), s * s / (len * len * mn));
    }
    while(rest.length){
      var len = Math.min(w, h), row = [rest[0]], i = 1;
      while(i < rest.length && worst(row.concat(rest[i]), len) <= worst(row, len)){ row.push(rest[i]); i++; }
      var s = row.reduce(function(t, r){ return t + r.a; }, 0);
      if(w >= h){
        var cw = s / h, cy = y;
        row.forEach(function(r){ var ch = r.a / cw; out.push({it: r.it, x: x, y: cy, w: cw, h: ch}); cy += ch; });
        x += cw; w -= cw;
      }else{
        var rh = s / w, cx = x;
        row.forEach(function(r){ var cw2 = r.a / rh; out.push({it: r.it, x: cx, y: y, w: cw2, h: rh}); cx += cw2; });
        y += rh; h -= rh;
      }
      rest = rest.slice(i);
    }
    return out;
  }
  function heatColor(p){
    var lim = {'24h': 8, '7d': 20, '30d': 35, '1y': 100, 'all': 300}[range] || 10;
    if(p == null || !isFinite(p)) return '#1A1B1F';
    var t = Math.max(-1, Math.min(1, p / lim)), a = Math.pow(Math.abs(t), .7);
    var base = [26, 27, 31], end = t >= 0 ? [31, 160, 107] : [199, 33, 63];
    return 'rgb(' + base.map(function(b, i){ return Math.round(b + (end[i] - b) * a); }).join(',') + ')';
  }
  function buildHeat(){
    var box = $('heat');
    var list = marketList().filter(function(c){ return capUsd(c) > 0; }).slice().sort(function(a, b){ return capUsd(b) - capUsd(a); });
    var W = box.clientWidth, H = box.clientHeight;
    var key = list.map(function(c){ return c.id; }).join(',') + '|' + W + 'x' + H;
    if(key === heatKey) return;
    heatKey = key;
    // square-root weights keep the small coins readable next to bitcoin
    var cells = squarify(list.map(function(c){ return {c: c, v: Math.sqrt(capUsd(c))}; }), 0, 0, W, H);
    box.innerHTML = cells.map(function(r){
      var c = r.it.c, m = Math.min(r.w, r.h), fs = Math.max(10, Math.min(38, m / 3.6));
      var inner = r.w > 46 && r.h > 30 ? '<span class="hs" style="font-size:' + fs.toFixed(0) + 'px">' + esc(c.symbol) + '</span><span class="hp" style="font-size:' + Math.max(9.5, fs * .45).toFixed(1) + 'px"></span>' +
        (r.w > 110 && r.h > 80 ? '<span class="hv" style="font-size:' + Math.max(9, fs * .38).toFixed(1) + 'px"></span>' : '') : '';
      return '<div class="hc" data-id="' + esc(c.id) + '" title="' + esc(c.name) + '" style="left:' + r.x.toFixed(1) + 'px;top:' + r.y.toFixed(1) + 'px;width:' + r.w.toFixed(1) + 'px;height:' + r.h.toFixed(1) + 'px">' + inner + '</div>';
    }).join('');
    heatCells = cells.map(function(r, i){ var el = box.children[i]; return {c: r.it.c, el: el, p: el.querySelector('.hp'), v: el.querySelector('.hv'), last: ''}; });
  }
  function updateHeat(){
    heatCells.forEach(function(h){
      var r = R.market[h.c.id], v = chgOf(h.c, r && r.first), t = (v == null ? '' : pctTxt(v, 1)) + '|' + fmtPrice(price(h.c));
      if(t === h.last) return;
      h.last = t;
      h.el.style.backgroundColor = heatColor(v);
      if(h.p) h.p.textContent = v == null ? '' : pctTxt(v, 1);
      if(h.v) h.v.textContent = fmtPrice(price(h.c));
    });
  }
  var rzT = 0;
  addEventListener('resize', function(){ clearTimeout(rzT); rzT = setTimeout(function(){ if(tab === 'market' && mview === 'heat'){ heatKey = ''; buildHeat(); updateHeat(); } }, 200); });

  /* ---------- notes under the lists ---------- */
  function notes(){
    $('mMsg').textContent = coins.length ? '' : 'Loading the market…';
    if(tab === 'watch'){
      var n = watchList().length;
      $('wMsg').innerHTML = n ? '' : 'Your watchlist is empty. Tap <b style="color:var(--gold)">+</b> next to a coin in the <a href="/captastic" data-go="market">Market</a>, or <button type="button" class="link" data-act="search">search for one</button>.';
      if(!n && tiles){ $('wBox').hidden = false; $('wTiles').hidden = true; }
      var missing = 0; watch.forEach(function(id){ if(!byId[id]) missing++; });
      $('wNote').textContent = missing ? (more.length ? missing + (missing === 1 ? ' coin on your list is' : ' coins on your list are') + ' outside the top 500 right now and hidden.' : 'Looking up coins outside the top 100…') : '';
    }
    if(tab === 'port'){
      var have = 0, gone = 0;
      for(var id in P.hold){ if(byId[id]) have++; else gone++; }
      $('pMsgT').textContent = have ? '' : 'No holdings yet. Add a coin and an amount above.';
      $('pNote').textContent = !gone ? '' : !more.length ? 'Looking up ' + (gone === 1 ? 'a holding' : gone + ' holdings') + ' outside the top 100…'
        : gone + (gone === 1 ? ' holding is' : ' holdings are') + ' outside the top 500 right now, so hidden and not counted in the total.';
    }
    $('mNote').textContent = !coins.length ? '' : filter === 'all' ? 'Top 100 coins by market cap. Stablecoins, wrapped and staked tokens are not ranked.'
      : filter === 'privacy' ? (more.length ? 'Privacy coins in the top 500, by market cap. Prices are public; what you look at stays private.' : 'Looking for privacy coins beyond the top 100\u2026') : '';
  }

  /* ---------- live update loop ---------- */
  var raf = 0, staleT = '', lastMv = 0;
  function dirty(){ if(!raf) raf = requestAnimationFrame(function(){ raf = 0; update(); }); }
  // the Zcash card at the top of the market
  var zecT = {};
  function buildZec(){
    var z = byId.zcash, card = $('zecCard');
    if(!z){ card.hidden = true; return; }
    card.hidden = false;
    if(R.zec.zcash && R.zec.zcash.c === z) return;
    var old = R.zec.zcash;
    if(old){ old.c = z; return; }
    var r = {c: z, chart: $('zcChart'), wide: true, h: 96, first: null, need: true};
    R.zec = {zcash: r};
    r.chart._row = r; if(io) io.observe(r.chart); else loadChart(r);
  }
  // shrink a big hero number until it fits the screen width
  function fitBig(el){
    if(!el) return;
    el.style.fontSize = '';
    var room = el.parentElement.clientWidth - (parseFloat(getComputedStyle(el.parentElement).paddingLeft) || 0) * 2;
    if(el.scrollWidth > room && room > 0) el.style.fontSize = (parseFloat(getComputedStyle(el).fontSize) * room / el.scrollWidth * .97).toFixed(1) + 'px';
  }
  addEventListener('resize', function(){ fitBig($('zcPrice')); fitBig($('pTotal')); });
  function setT(id, html, isHtml){ if(zecT[id] === html) return; zecT[id] = html; var el = $(id); if(!el) return; if(isHtml) el.innerHTML = html; else el.textContent = html; }
  function updateZec(){
    var z = byId.zcash; if(!z) return;
    var r = R.zec.zcash, b = btcUsd(), u = usd(z);
    setT('gZec', fmtPrice(price(z))); setT('gZecChg', fmtPct(live24(z)), true);
    setT('gZecBtc', b && u ? (u / b).toFixed(5) : '\u2013');
    if(tab !== 'market') return;
    var zp = zecT.zcPrice; setT('zcPrice', bigNum(fmtPrice(price(z))), true); if(zecT.zcPrice !== zp) fitBig($('zcPrice')); setT('zcChg', fmtPct(chgOf(z, r && r.first)), true); setT('zcRg', rgLabel(range));
    setT('zcRank', z.market_cap_rank ? 'rank ' + z.market_cap_rank : '\u2013'); setT('zcBtc', b && u ? (u / b).toFixed(5) : '\u2013');
    setT('zcCap', fmtCap(cap(z))); setT('zcVol', fmtCap(toCur(volUsd(z))));
    var w = $('zcWatch'), on = watch.has('zcash');
    if(w.dataset.on !== String(on)){ w.dataset.on = String(on); w.className = 'wb' + (on ? ' on' : ''); w.textContent = on ? '\u25C8' : '+'; w.title = on ? 'Remove Zcash from watchlist' : 'Add Zcash to watchlist'; }
  }
  function update(){
    updateZec();
    var stale = coins.length > 0 && Date.now() - listAt > 10 * MIN;
    var st = stale ? 'No live prices since ' + new Date(listAt).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'}) + '. Dimmed prices are from the daily list until the exchanges answer again.' : '';
    if(st !== staleT){ $('stale').textContent = st; staleT = st; }
    if(tab === 'port'){ updatePort(stale); return; }
    if(tab === 'market' && mview === 'heat'){ updateHeat(); }
    else{
      var rows = R[tab];
      for(var id in rows){
        var r = rows[id], c = r.c, p = price(c), t = fmtPrice(p);
        var old = stale && !liveOf(c);
        if(old !== r.old){ r.price.classList.toggle('old', old); r.old = old; }
        if(t !== r.pt){ r.price.textContent = t; r.pt = t; }
        r.pv = p;
        t = fmtCap(cap(c)); if(t !== r.ct){ r.cap.textContent = t; r.ct = t; }
        if(r.vol){ t = fmtCap(toCur(volUsd(c))); if(t !== r.vt){ r.vol.textContent = t; r.vt = t; } }
        t = fmtPct(chgOf(c, r.first)); if(t !== r.gt){ r.chg.innerHTML = t; r.gt = t; }
      }
    }
    if(tab === 'market' && Date.now() - lastMv > 5000){ lastMv = Date.now(); drawMovers(false); }
  }

  /* =====================================================================
     PORTFOLIO
     ===================================================================== */
  var pOrder = [];
  function buildPort(){
    var view = portList();
    var key = (hide ? 'H:' : 'S:') + cur + ':' + view.map(function(c){ return c.id; }).sort().join(',');
    if(key === orderKey.port){ view.forEach(function(c){ if(R.port[c.id]) R.port[c.id].c = c; }); return; }
    orderKey.port = key;
    view.sort(function(a, b){ return (usd(b) || 0) * P.hold[b.id] - (usd(a) || 0) * P.hold[a.id]; });
    pOrder = view;
    var allIn = fresh, oneIn = freshId; fresh = false; freshId = null;
    var body = $('pRows');
    body.innerHTML = view.map(function(c, i){
      var cst = P.cost[c.id], sym = c.stock ? c.name : String(c.symbol || '').toUpperCase();
      return '<div class="pr' + (c.id === 'zcash' ? ' z' : '') + (calm ? '' : allIn || c.id === oneIn ? ' in' : '') + '" style="--i:' + Math.min(i, 12) + '" data-pid="' + esc(c.id) + '">' +
        '<button type="button" class="pr-main" aria-expanded="false"><span class="l"><span class="sy">' + esc(sym) + '</span><span class="nm"></span></span><span class="r"><span class="val"></span><span class="pl"></span></span></button>' +
        '<div class="pr-edit" hidden>' + (hide ? '<span class="muted">Show your amounts to edit.</span>' :
          '<label>Amount<input class="amt" data-a="' + esc(c.id) + '" value="' + fmtAmt(P.hold[c.id]) + '" inputmode="decimal"></label>' +
          '<label>Avg buy ' + cur.toUpperCase() + '<input class="cost" data-c="' + esc(c.id) + '" value="' + (cst ? esc(fmtPlain(toCur(cst))) : '') + '" placeholder="optional" inputmode="decimal"></label>' +
          (c.custom ? '' : '<button type="button" class="link" data-open="' + esc(c.id) + '">Chart</button>') +
          '<button type="button" class="link rm" data-rm="' + esc(c.id) + '">Remove</button>') + '</div></div>';
    }).join('');
    R.port = {};
    Array.prototype.forEach.call(body.children, function(el, i){
      var c = view[i];
      R.port[c.id] = {c: c, tr: el, nm: el.querySelector('.nm'), val: el.querySelector('.val'), pl: el.querySelector('.pl'), nt: '', lt: '', vt: ''};
    });
  }
  function fmtPlain(v){
    if(v == null || !isFinite(v)) return '';
    var d = v >= 1000 ? 2 : v >= 1 ? 4 : Math.min(12, 3 - Math.floor(Math.log10(v)) + 2);
    return String(+v.toFixed(d));
  }
  function updatePort(stale){
    var tot = 0;
    pOrder.forEach(function(c){ var q = price(c); if(q != null) tot += q * (P.hold[c.id] || 0); });
    pOrder.forEach(function(c){
      var r = R.port[c.id]; if(!r) return;
      var p = price(c), amt = P.hold[c.id] || 0, val = p == null ? null : p * amt;
      var nt = c.stock ? 'stock' : c.name;
      nt += ' \u00B7 ' + (hide ? DOTS : fmtAmt(amt) + ' \u00D7 ' + fmtPrice(p));
      if(nt !== r.nt){ r.nm.textContent = nt; r.nt = nt; }
      var sh = val != null && tot > 0 ? val / tot * 100 : 0;
      var vt = hide ? DOTS : fmtMoney(val);
      if(vt !== r.vt){ r.val.textContent = vt; r.vt = vt; r.tr.style.setProperty('--shr', sh.toFixed(1) + '%'); }
      var cst = P.cost[c.id], u = usd(c), pl;
      if(cst && u != null){
        var gain = (u - cst) * amt, gp = (u / cst - 1) * 100;
        pl = '<span class="' + (gain >= 0 ? 'up' : 'down') + '">' + pctTxt(gp, 1) + (hide ? '' : ' \u00B7 ' + (gain >= 0 ? '+' : '\u2212') + esc(fmtMoney(Math.abs(toCur(gain))))) + '</span>';
      }else{ var x = chgOf(c, null); pl = x == null ? '' : '<span class="' + (x >= 0 ? 'up' : 'down') + '">' + pctTxt(x, 1) + '</span> <span class="muted">' + rgLabel(range) + '</span>'; }
      if(pl !== r.lt){ r.pl.innerHTML = pl; r.lt = pl; }
    });
    totals();
  }

  // the total glides to a new value after a switch or an edit, not on every price tick
  var totT = '', totC = '', totB = '', totPL = '', totNum = null, tw = null;
  function setTotal(t, v){
    var el = $('pTotal'), from = totNum;
    totNum = v;
    if(tw){ if(v == null){ cancelAnimationFrame(tw.id); tw = null; el.innerHTML = bigNum(t); fitBig(el); } else{ tw.to = v; tw.text = t; } return; }
    if(!glide || calm || from == null || v == null || from === v){ el.innerHTML = bigNum(t); fitBig(el); return; }
    tw = {from: from, to: v, text: t, t0: performance.now(), id: 0};
    (function step(now){
      var k = Math.min(1, Math.max(0, (now - tw.t0) / 450)), e = 1 - Math.pow(1 - k, 3);
      el.innerHTML = bigNum(k < 1 ? fmtMoney(tw.from + (tw.to - tw.from) * e) : tw.text); fitBig(el);
      if(k < 1) tw.id = requestAnimationFrame(step); else tw = null;
    })(tw.t0);
  }
  var histSaved = 0, allocKey = '';
  function totals(){
    var tot = 0, prev = 0, n = 0, dollars = 0, cost = 0, worth = 0;
    pOrder.forEach(function(c){
      var p = price(c); if(p == null) return;
      var amt = P.hold[c.id] || 0, v = p * amt, x = chgOf(c, null);
      tot += v; n++; dollars += usd(c) * amt;
      prev += x == null || x <= -100 ? v : v / (1 + x / 100);
      if(P.cost[c.id]){ cost += P.cost[c.id] * amt; worth += usd(c) * amt; }
    });
    var t = !coins.length ? '–' : hide ? DOTS : fmtMoney(n ? tot : 0), h = '';
    if(n && prev > 0 && tot > 0){
      var d = tot - prev, pc = pctTxt((tot / prev - 1) * 100, 1);
      h = '<span class="' + (d >= 0 ? 'up' : 'down') + '">' + (hide ? pc : (d >= 0 ? '+' : '−') + esc(fmtMoney(Math.abs(d))) + ' (' + pc + ')') + '</span>';
    }
    if(t !== totT){ setTotal(t, !coins.length || hide ? null : n ? tot : 0); totT = t; }
    if(h !== totC){ $('pChg').innerHTML = h || '<span class="muted">–</span>'; totC = h; }
    var pl = '<span class="muted">Add buy prices to see it</span>';
    if(cost > 0){ var g = worth - cost; pl = '<span class="' + (g >= 0 ? 'up' : 'down') + '">' + (hide ? '' : (g >= 0 ? '+' : '−') + esc(fmtMoney(Math.abs(toCur(g)))) + ' ') + pctTxt((worth / cost - 1) * 100, 1) + '</span>'; }
    if(pl !== totPL){ $('pPl').innerHTML = pl; totPL = pl; }
    var q = btcUsd(), b = cur !== 'btc' && !hide && n && q && dollars > 0 ? fmtBtc(dollars / q) : '';
    if(b !== totB){ $('pBtc').textContent = b; totB = b; }
    glide = false;
    // value history: one point per day, kept only in this browser
    if(coins.length && n && Date.now() - histSaved > 5 * MIN && Date.now() - listAt < 15 * MIN){
      histSaved = Date.now();
      var hs = P.hist, now = Date.now(), last = hs[hs.length - 1];
      if(last && new Date(last[0]).toDateString() === new Date(now).toDateString()){ last[0] = now; last[1] = +dollars.toFixed(2); }
      else hs.push([now, +dollars.toFixed(2)]);
      if(hs.length > 400) hs.splice(0, hs.length - 400);
      savePorts(); drawHist();
    }
    var ak = (hide ? 'H' : '') + pOrder.map(function(c){ var p = price(c); return c.id + ':' + (p == null ? 0 : Math.round(p * (P.hold[c.id] || 0) / (tot || 1) * 200)); }).join(',');
    if(ak !== allocKey){ allocKey = ak; drawAlloc(tot); }
  }
  var COLORS = ['#F4B728', '#FFFFFF', '#A3A3A3', '#6B6B6B', '#454545', '#2E2E2E'];
  function drawAlloc(tot){
    var box = $('pAlloc');
    if(!pOrder.length || !(tot > 0) || hide){ box.innerHTML = ''; return; }
    var parts = pOrder.map(function(c){ var p = price(c); return {c: c, v: p == null ? 0 : p * (P.hold[c.id] || 0)}; }).filter(function(x){ return x.v > 0; });
    parts.sort(function(a, b){ return b.v - a.v; });
    if(parts.length > 6){ var rest = parts.slice(5).reduce(function(s2, x){ return s2 + x.v; }, 0); parts = parts.slice(0, 5).concat([{c: {name: 'Other', symbol: 'other'}, v: rest}]); }
    var zi = 1;
    var col = function(x){ return x.c.id === 'zcash' ? COLORS[0] : COLORS[Math.min(zi++, COLORS.length - 1)]; };
    var cs = parts.map(col);
    box.innerHTML = '<div class="a-bar">' + parts.map(function(x, i){ return '<i style="width:' + (x.v / tot * 100).toFixed(2) + '%;background:' + cs[i] + '"></i>'; }).join('') + '</div>' +
      '<div class="a-leg">' + parts.map(function(x, i){ var s3 = x.c.stock ? x.c.name : String(x.c.symbol || x.c.name).toUpperCase(); return '<span><i style="background:' + cs[i] + '"></i>' + esc(s3) + ' ' + (x.v / tot * 100).toFixed(x.v / tot >= .1 ? 0 : 1) + '%</span>'; }).join('') + '</div>';
  }
  function drawHist(){
    var box = $('pHist'), hs = P.hist;
    if(hide){ box.innerHTML = '<span class="muted">' + DOTS + '</span>'; return; }
    if(hs.length < 2){ box.innerHTML = '<span class="muted">Your value history starts today. It is kept only on this device.</span>'; return; }
    var q = quote() || 1, vals = hs.map(function(x){ return x[1] / q; });
    vals.ts = hs.map(function(x){ return x[0]; });
    box.innerHTML = spark(vals, true, 70).replace('<svg ', '<svg data-money="1" ');
  }

  /* ---------- portfolio tabs (up to three) ---------- */
  var naming = false, asking = false;
  function drawEdit(){
    var el = $('pEdit');
    if(naming) el.innerHTML = 'Enter to save · Esc to cancel';
    else if(asking) el.innerHTML = 'Delete “' + esc(P.name) + '” and its holdings? <button type="button" data-e="yes">Yes, delete</button> · <button type="button" data-e="no">Keep</button>';
    else el.innerHTML = '<button type="button" data-e="ren">Rename</button>' + (ports.list.length > 1 ? ' · <button type="button" data-e="del">Delete</button>' : '');
  }
  function drawTabs(){
    $('pTabs').innerHTML = ports.list.map(function(p, i){
      var on = i === ports.a;
      if(naming && on) return '<input class="p-name" id="pName" maxlength="' + NAME_MAX + '" value="' + esc(p.name) + '" aria-label="Name of this portfolio" autocomplete="off">';
      return '<button type="button" class="p-tab' + (on ? ' on' : '') + '" data-p="' + i + '" aria-pressed="' + on + '"' + (on ? ' title="Double-click to rename"' : '') + '>' + esc(p.name) + '</button>';
    }).join('') + (ports.list.length < MAXP ? '<button type="button" class="p-tab new" data-p="new" title="Add a portfolio (up to ' + MAXP + ')">+ New</button>' : '');
    drawEdit();
  }
  function showPort(i){
    ports.a = i; P = ports.list[i]; savePorts();
    asking = false; $('pMsg').textContent = '';
    orderKey.port = null; fresh = true; glide = true; allocKey = '';
    drawTabs(); drawHist();
    if(coins.length){ if(needMore()) loadMore(); rebuild(); }
  }
  function rename(){ naming = true; asking = false; drawTabs(); var el = $('pName'); el.focus(); el.select(); }
  function endName(keep){
    if(!naming) return;
    var el = $('pName'); naming = false;
    if(keep && el){ P.name = cleanName(el.value, ports.a); savePorts(); }
    drawTabs();
  }
  function freeName(){ for(var n = 1; n <= MAXP; n++){ var nm = 'Portfolio ' + n; if(!ports.list.some(function(p){ return p.name === nm; })) return nm; } return 'Portfolio'; }
  function pickPort(p){
    if(p === 'new'){ if(ports.list.length >= MAXP) return; ports.list.push({name: freeName(), hold: {}, cost: {}, hist: []}); showPort(ports.list.length - 1); rename(); }
    else if(+p !== ports.a) showPort(+p);
  }
  function dropPort(){
    if(ports.list.length < 2) return;
    ports.list.splice(ports.a, 1);
    var changed = false; for(var id in custom) if(!heldAny(id)){ delete custom[id]; changed = true; }
    if(changed){ saveCustom(); joinLists(); }
    showPort(Math.min(ports.a, ports.list.length - 1));
  }
  var skipClick = false;
  $('pTabs').addEventListener('pointerdown', function(e){
    var b = naming && e.target.closest ? e.target.closest('[data-p]') : null; if(!b) return;
    e.preventDefault(); var p = b.dataset.p; endName(true); pickPort(p);
    skipClick = true; setTimeout(function(){ skipClick = false; }, 400);
  });
  $('pTabs').addEventListener('click', function(e){ var b = e.target.closest ? e.target.closest('[data-p]') : null; if(b && !skipClick) pickPort(b.dataset.p); });
  $('pTabs').addEventListener('dblclick', function(e){ if(e.target.closest && e.target.closest('.p-tab.on')) rename(); });
  $('pTabs').addEventListener('keydown', function(e){ if(e.target.id !== 'pName') return; if(e.key === 'Enter'){ e.preventDefault(); endName(true); } else if(e.key === 'Escape') endName(false); });
  $('pTabs').addEventListener('focusout', function(e){ if(e.target.id === 'pName') endName(true); });
  $('pEdit').addEventListener('click', function(e){
    var k = e.target.dataset && e.target.dataset.e;
    if(k === 'ren') rename();
    else if(k === 'del'){ if(Object.keys(P.hold).length){ asking = true; drawEdit(); } else dropPort(); }
    else if(k === 'yes') dropPort();
    else if(k === 'no'){ asking = false; drawEdit(); }
  });

  /* ---------- hide amounts ---------- */
  function showHide(){ $('pTotal').setAttribute('aria-pressed', hide ? 'true' : 'false'); $('pHint').textContent = hide ? 'Show' : 'Hide'; }
  // hide or show your amounts with a short fade instead of a jump
  var hiding = false;
  function toggleHide(){
    if(hiding) return; hiding = true;
    var port = $('port'), hero = port.querySelector('.hero');
    port.classList.add('fade'); hero.classList.add('fade');
    setTimeout(function(){
      hide = !hide; set('cap_hide', hide ? '1' : '0'); showHide();
      if(tw){ cancelAnimationFrame(tw.id); tw = null; }
      totT = ''; totC = ''; totB = ''; totPL = ''; orderKey.port = null; allocKey = ''; drawHist(); rebuild(); update();
      requestAnimationFrame(function(){ port.classList.remove('fade'); hero.classList.remove('fade'); hiding = false; });
    }, 140);
  }
  $('pTotal').addEventListener('click', toggleHide);
  $('pHint').addEventListener('click', toggleHide);

  /* ---------- search (shared by the search window and the add box) ---------- */
  function searchCoins(q, n){
    q = String(q || '').trim().toLowerCase().replace(/^\$/, '');
    if(!q) return [];
    var out = [];
    every.forEach(function(c){
      if(c.stock) return;
      var nm = String(c.name).toLowerCase(), sy = String(c.symbol).toLowerCase(), s = 0;
      if(sy === q) s = 100; else if(nm === q) s = 95; else if(nm.indexOf(q) === 0) s = 80; else if(sy.indexOf(q) === 0) s = 70;
      else if(nm.indexOf(' ' + q) > 0) s = 55; else if(nm.indexOf(q) > 0) s = 40; else if(String(c.id).indexOf(q) >= 0) s = 30;
      if(s) out.push({c: c, s: s - (c.market_cap_rank || 900) / 1000});
    });
    out.sort(function(a, b){ return b.s - a.s; });
    return out.slice(0, n || 12).map(function(x){ return x.c; });
  }

  /* ---------- add a holding ---------- */
  var pCoin = $('pCoin'), pAmt = $('pAmt'), pCost = $('pCost'), pSugg = $('pSugg'), picked = null, sIdx = -1, sList = [];
  function bad(el){ el.classList.add('bad'); el.focus(); setTimeout(function(){ el.classList.remove('bad'); }, 1500); }
  function drawSugg(){
    var v = pCoin.value;
    if(isAddress(v.trim()) || /^\$/.test(v.trim())){ pSugg.hidden = true; return; }
    sList = searchCoins(v, 8);
    if(!sList.length || document.activeElement !== pCoin){ pSugg.hidden = true; return; }
    if(sIdx >= sList.length) sIdx = sList.length - 1;
    pSugg.innerHTML = sList.map(function(c, i){
      return '<button type="button" data-i="' + i + '" class="' + (i === sIdx ? 'on' : '') + '">' + coinIcon(c, 20) + '<span>' + esc(c.name) + ' <span class="muted">' + esc(String(c.symbol).toUpperCase()) + '</span></span><span class="r">' + (c.market_cap_rank ? '#' + c.market_cap_rank : '') + '</span></button>';
    }).join('');
    pSugg.hidden = false;
  }
  function choose(c){ picked = c; pCoin.value = c.name + ' (' + String(c.symbol).toUpperCase() + ')'; pSugg.hidden = true; sIdx = -1; pAmt.focus(); }
  pCoin.addEventListener('input', function(){ picked = null; sIdx = -1; drawSugg(); });
  pCoin.addEventListener('focus', function(){ if(coins.length) loadMore(); drawSugg(); });
  pCoin.addEventListener('blur', function(){ setTimeout(function(){ pSugg.hidden = true; }, 150); });
  pCoin.addEventListener('keydown', function(e){
    if(pSugg.hidden) return;
    if(e.key === 'ArrowDown'){ e.preventDefault(); sIdx = Math.min(sList.length - 1, sIdx + 1); drawSugg(); }
    else if(e.key === 'ArrowUp'){ e.preventDefault(); sIdx = Math.max(0, sIdx - 1); drawSugg(); }
    else if(e.key === 'Enter' && sIdx >= 0){ e.preventDefault(); choose(sList[sIdx]); }
    else if(e.key === 'Escape'){ pSugg.hidden = true; }
  });
  pSugg.addEventListener('pointerdown', function(e){ var b = e.target.closest('[data-i]'); if(b){ e.preventDefault(); choose(sList[+b.dataset.i]); } });
  function findCoin(v){
    v = v.trim().toLowerCase(); if(!v) return null;
    if(picked && v === (picked.name + ' (' + String(picked.symbol).toUpperCase() + ')').toLowerCase()) return picked;
    var hit = null;
    every.some(function(c){ var n = String(c.name).toLowerCase(), sy = String(c.symbol).toLowerCase(); if(v === n || v === sy || v === n + ' (' + sy + ')'){ hit = c; return true; } });
    if(!hit) every.some(function(c){ if(String(c.name).toLowerCase().indexOf(v) === 0){ hit = c; return true; } });
    return hit;
  }
  // a new buy moves the average buy price; without a price the average stays as it was
  function addHolding(id, amt, costUsd){
    var had = P.hold[id] || 0, oc = P.cost[id];
    if(costUsd){
      if(!had) P.cost[id] = costUsd;
      else if(oc) P.cost[id] = (had * oc + amt * costUsd) / (had + amt);
    }
    if(!(had > 0)) freshId = id;
    P.hold[id] = had + amt;
    savePorts();
    pCoin.value = ''; pAmt.value = ''; pCost.value = ''; picked = null;
    glide = true; orderKey.port = null;
    joinLists(); rebuild();
    if(costUsd && had && !oc) say('Added. Set the average buy price in the table to see profit and loss for ' + (byId[id] ? byId[id].name : 'it') + '.');
  }
  $('pForm').addEventListener('submit', function(e){
    e.preventDefault();
    $('pMsg').textContent = '';
    var typed = pCoin.value.trim(), amt = parseAmt(pAmt.value), cv = pCost.value.trim();
    var costUsd = cv ? parseAmt(cv) : null;
    if(cv && costUsd == null) return bad(pCost);
    if(costUsd){ var q = quote(); if(!q) return bad(pCost); costUsd *= q; }
    var sm = typed.match(/^\$([A-Za-z0-9.]{1,10})$/);
    if(sm){
      var tick = sm[1].toUpperCase(), sid = 's:' + tick;
      if(amt == null) return bad(pAmt);
      say('Looking up ' + tick + ' on Kraken…');
      krakenStocks().then(function(m){
        var x = m[tick];
        if(!x){ say('Kraken has no tokenized version of ' + tick + '. If you hold it as a token, add it by its contract address instead.'); return bad(pCoin); }
        stocks[tick] = {price: x.c, h24: x.o ? (x.c / x.o - 1) * 100 : null}; saveStocks(); customAt = Date.now();
        say(''); addHolding(sid, amt, costUsd);
      }).catch(function(){ say('Could not reach Kraken. Try again in a moment.'); bad(pCoin); });
      return;
    }
    if(isAddress(typed)){
      var tid = 'x:' + typed;
      if(amt == null) return bad(pAmt);
      if(custom[tid]) return addHolding(tid, amt, costUsd);
      say('Looking up that token…');
      fetchTokens([typed]).then(function(best){
        var b = best[typed], t = b && cleanToken({address: typed, name: b.name, symbol: b.symbol, price: b.price, h24: b.h24, cap: b.cap});
        if(!t){ say('No market found for that address.'); return bad(pCoin); }
        custom[tid] = t; customAt = Date.now(); saveCustom(); say(''); addHolding(tid, amt, costUsd);
      }).catch(function(){ say('Could not reach the token price service. Try again in a moment.'); bad(pCoin); });
      return;
    }
    var c = findCoin(typed);
    if(!c && typed && coins.length && !(moreAt && Date.now() - moreAt < MORE_FRESH)){
      say('Looking beyond the top 100…');
      var form = e.target;
      loadMore(true).then(function(){
        say('');
        if(findCoin(pCoin.value)) form.dispatchEvent(new Event('submit', {cancelable: true}));
        else{ say(more.length ? 'Not found in the top 500.' : 'Could not reach the ranking service. Try again in a moment.'); bad(pCoin); }
      });
      return;
    }
    if(!c){ if(more.length) say('Not found in the top 500.'); return bad(pCoin); }
    if(amt == null) return bad(pAmt);
    addHolding(c.id, amt, costUsd);
    pCoin.focus();
  });
  function say(t){ $('pMsg').textContent = t; }
  // edit an amount or a buy price in the table
  $('pRows').addEventListener('change', function(e){
    var t = e.target, id = t.dataset && (t.dataset.a || t.dataset.c);
    if(!id) return;
    if(t.dataset.a){ var n = parseAmt(t.value); if(n != null){ P.hold[id] = n; savePorts(); glide = true; } t.value = fmtAmt(P.hold[id]); }
    else{
      var v = t.value.trim(), q = quote();
      if(!v){ delete P.cost[id]; savePorts(); }
      else{ var x = parseAmt(v); if(x != null && q){ P.cost[id] = x * q; savePorts(); } }
      t.value = P.cost[id] ? fmtPlain(toCur(P.cost[id])) : '';
    }
    allocKey = ''; dirty();
  });
  $('pRows').addEventListener('keydown', function(e){ if(e.key === 'Enter' && e.target.dataset && (e.target.dataset.a || e.target.dataset.c)) e.target.blur(); });
  $('pRows').addEventListener('click', function(e){
    var mainB = e.target.closest('.pr-main');
    if(mainB){ var ed = mainB.nextElementSibling, open = ed.hidden; Array.prototype.forEach.call(document.querySelectorAll('.pr-edit'), function(x){ x.hidden = true; x.previousElementSibling.setAttribute('aria-expanded', 'false'); }); ed.hidden = !open; mainB.setAttribute('aria-expanded', String(open)); if(open){ var f = ed.querySelector('input'); if(f) f.focus(); } return; }
    var r = e.target.closest('[data-rm]');
    if(r){
      var gone = r.dataset.rm, tr = r.closest('.pr');
      var remove = function(){
        delete P.hold[gone]; delete P.cost[gone]; savePorts();
        if(custom[gone] && !heldAny(gone)){ delete custom[gone]; saveCustom(); joinLists(); }
        glide = true; orderKey.port = null; allocKey = ''; rebuild();
      };
      if(calm || !tr) remove(); else{ tr.classList.add('out'); setTimeout(remove, 170); }
      return;
    }
    var o = e.target.closest('[data-open]');
    if(o && o.dataset.open) openCoin(o.dataset.open, true);
  });

  /* ---------- backups: a file on your own device, optionally locked with a password ---------- */
  function b64(buf){ var s = '', a = new Uint8Array(buf); for(var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s); }
  function unb64(s){ var b = atob(s), a = new Uint8Array(b.length); for(var i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }
  function keyFrom(pass, salt){
    var enc = new TextEncoder();
    return crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']).then(function(k){
      return crypto.subtle.deriveKey({name: 'PBKDF2', salt: salt, iterations: 310000, hash: 'SHA-256'}, k, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
    });
  }
  function lock(text, pass){
    var salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    return keyFrom(pass, salt).then(function(k){ return crypto.subtle.encrypt({name: 'AES-GCM', iv: iv}, k, new TextEncoder().encode(text)); })
      .then(function(ct){ return JSON.stringify({app: 'captastic', locked: 1, kdf: 'PBKDF2-SHA256-310000', salt: b64(salt), iv: b64(iv), data: b64(ct)}); });
  }
  function unlock(o, pass){
    return keyFrom(pass, unb64(o.salt)).then(function(k){ return crypto.subtle.decrypt({name: 'AES-GCM', iv: unb64(o.iv)}, k, unb64(o.data)); })
      .then(function(pt){ return new TextDecoder().decode(pt); });
  }
  function download(text, name, type){
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], {type: type}));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function(){ URL.revokeObjectURL(a.href); }, 1000);
  }
  function backupText(){
    return JSON.stringify({app: 'captastic', version: 3, active: ports.a,
      portfolios: ports.list.map(function(p){ return {name: p.name, holdings: p.hold, cost: p.cost, hist: p.hist}; }),
      tokens: custom, stocks: stocks, watch: Array.from(watch)}, null, 2);
  }
  var pPass = $('pPass');
  $('pExp').addEventListener('click', function(){
    pPass.hidden = false;
    pPass.innerHTML = '<span class="muted">Lock the backup with a password (optional):</span><input class="field" id="bkPass" type="password" autocomplete="new-password" placeholder="Password" style="width:180px;padding:7px 10px">' +
      '<button type="button" class="btn" id="bkGo">Save file</button><button type="button" class="btn ghost" id="bkX">Cancel</button>';
    $('bkPass').focus();
    $('bkX').onclick = function(){ pPass.hidden = true; };
    var go = function(){
      var pass = $('bkPass').value, text = backupText();
      pPass.hidden = true;
      if(!pass){ download(text, 'captastic-backup.json', 'application/json'); say('Backup saved. Anyone with the file can read it.'); return; }
      if(!(window.crypto && crypto.subtle)){ say('This browser cannot lock files. Saved without a password.'); download(text, 'captastic-backup.json', 'application/json'); return; }
      lock(text, pass).then(function(t){ download(t, 'captastic-backup-locked.json', 'application/json'); say('Locked backup saved. Keep the password safe: without it the file cannot be opened.'); });
    };
    $('bkGo').onclick = go;
    $('bkPass').onkeydown = function(e){ if(e.key === 'Enter') go(); if(e.key === 'Escape') pPass.hidden = true; };
  });
  var fileMode = 'json';
  $('pImp').addEventListener('click', function(){ fileMode = 'json'; $('pFile').accept = 'application/json,.json'; $('pFile').click(); });
  $('pCsvIn').addEventListener('click', function(){ fileMode = 'csv'; $('pFile').accept = 'text/csv,.csv,text/plain'; $('pFile').click(); });
  $('pFile').addEventListener('change', function(){
    var f = this.files && this.files[0]; if(!f) return;
    var rd = new FileReader();
    rd.onload = function(){
      $('pFile').value = '';
      if(fileMode === 'csv') return importCsv(String(rd.result));
      var d = null; try{ d = JSON.parse(rd.result); }catch(e){}
      if(d && d.locked && d.data){
        pPass.hidden = false;
        pPass.innerHTML = '<span class="muted">This backup is locked. Password:</span><input class="field" id="bkIn" type="password" autocomplete="current-password" style="width:180px;padding:7px 10px"><button type="button" class="btn" id="bkOpen">Unlock</button><button type="button" class="btn ghost" id="bkX2">Cancel</button>';
        $('bkIn').focus();
        $('bkX2').onclick = function(){ pPass.hidden = true; };
        var go = function(){
          unlock(d, $('bkIn').value).then(function(t){ pPass.hidden = true; restore(JSON.parse(t)); }).catch(function(){ say('Wrong password, or the file is damaged.'); bad($('bkIn')); });
        };
        $('bkOpen').onclick = go; $('bkIn').onkeydown = function(e){ if(e.key === 'Enter') go(); };
        return;
      }
      restore(d);
    };
    rd.readAsText(f);
  });
  function restore(d){
    var list = [], one = null, n = 0, at = 0;
    var nextTok = d && d.tokens && typeof d.tokens === 'object' ? d.tokens : {};
    if(d && Array.isArray(d.portfolios)){
      d.portfolios.slice(0, MAXP).forEach(function(p, i){ var x = cleanPort(p, i); n += Object.keys(x.hold).length; list.push(x); });
      at = d.active | 0;
    }else if(d && d.holdings){ one = cleanNum(d.holdings); n = Object.keys(one).length; }
    if(!list.length && !n){ say('That file is not a Captastic backup.'); return; }
    var tok = nextTok;
    if(list.length) ports = {a: at >= 0 && at < list.length ? at : 0, list: list};
    else{ P.hold = one; tok = {}; var k; for(k in custom) tok[k] = custom[k]; for(k in nextTok) tok[k] = nextTok[k]; }
    P = ports.list[ports.a]; savePorts();
    if(d.stocks){ var ns = cleanStocks(d.stocks); for(var st in ns) stocks[st] = ns[st]; saveStocks(); }
    if(Array.isArray(d.watch)){ d.watch.forEach(function(id){ if(typeof id === 'string') watch.add(id); }); saveWatch(); }
    set('cap_custom', JSON.stringify(tok)); custom = readCustom(); joinLists();
    say('Restored ' + n + (n === 1 ? ' holding' : ' holdings') + (list.length ? ' in ' + list.length + (list.length === 1 ? ' portfolio.' : ' portfolios.') : ' into “' + P.name + '”.'));
    naming = false; asking = false; drawTabs(); drawHist();
    orderKey.port = null; fresh = true; glide = true; allocKey = '';
    if(coins.length){ if(needMore()) loadMore(); rebuild(); }
  }
  // CSV: one row per holding, readable in any spreadsheet
  function csvCell(v){ v = String(v == null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
  $('pCsvOut').addEventListener('click', function(){
    var lines = ['portfolio,coin_id,symbol,name,amount,avg_buy_usd'];
    ports.list.forEach(function(p){
      for(var id in p.hold){ var c = byId[id] || {}; lines.push([p.name, id, c.symbol || '', c.name || '', p.hold[id], p.cost[id] || ''].map(csvCell).join(',')); }
    });
    download(lines.join('\n') + '\n', 'captastic-holdings.csv', 'text/csv');
    say('CSV saved. It is not locked: keep it somewhere private.');
  });
  function parseCsv(t){
    var rows = [], row = [], f = '', q = false;
    for(var i = 0; i < t.length; i++){
      var ch = t[i];
      if(q){ if(ch === '"'){ if(t[i + 1] === '"'){ f += '"'; i++; } else q = false; } else f += ch; }
      else if(ch === '"') q = true;
      else if(ch === ',' || ch === ';' || ch === '\t'){ row.push(f); f = ''; }
      else if(ch === '\n' || ch === '\r'){ if(ch === '\r' && t[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
      else f += ch;
    }
    if(f || row.length){ row.push(f); rows.push(row); }
    return rows.filter(function(r){ return r.some(function(x){ return String(x).trim(); }); });
  }
  function importCsv(text){
    var rows = parseCsv(text);
    if(rows.length < 2){ say('That CSV file looks empty.'); return; }
    var head = rows[0].map(function(h){ return String(h).trim().toLowerCase(); });
    function col(names){ for(var i = 0; i < head.length; i++) if(names.indexOf(head[i]) >= 0) return i; return -1; }
    var cId = col(['coin_id', 'id']), cSym = col(['symbol', 'ticker', 'asset', 'coin', 'currency']), cName = col(['name']);
    var cAmt = col(['amount', 'quantity', 'qty', 'balance', 'holdings', 'total']), cCost = col(['avg_buy_usd', 'avg_buy', 'buy_price', 'price', 'cost']);
    if(cAmt < 0 || (cId < 0 && cSym < 0 && cName < 0)){ say('Could not find the columns. Use a header row with at least "symbol" and "amount".'); return; }
    say('Reading the file…');
    loadMore(true).then(function(){
      var ok = 0, miss = [];
      rows.slice(1).forEach(function(r){
        var amt = parseAmt(r[cAmt]); if(amt == null) return;
        var id = cId >= 0 ? String(r[cId]).trim() : '', c = id && byId[id];
        if(!c && cSym >= 0){ var s = String(r[cSym]).trim().toLowerCase(); c = every.filter(function(x){ return !x.custom && String(x.symbol).toLowerCase() === s; }).sort(function(a, b){ return (a.market_cap_rank || 1e9) - (b.market_cap_rank || 1e9); })[0]; }
        if(!c && cName >= 0) c = findCoin(String(r[cName]));
        if(!c && id && (id.indexOf('x:') === 0 || id.indexOf('s:') === 0)){ P.hold[id] = (P.hold[id] || 0) + amt; ok++; return; }
        if(!c){ miss.push(String(r[cSym >= 0 ? cSym : cName >= 0 ? cName : cId]).trim()); return; }
        var cost = cCost >= 0 ? parseAmt(r[cCost]) : null, had = P.hold[c.id] || 0;
        if(cost){ if(!had) P.cost[c.id] = cost; else if(P.cost[c.id]) P.cost[c.id] = (had * P.cost[c.id] + amt * cost) / (had + amt); }
        P.hold[c.id] = had + amt; ok++;
      });
      savePorts(); orderKey.port = null; fresh = true; glide = true; allocKey = ''; joinLists(); rebuild();
      say('Added ' + ok + (ok === 1 ? ' holding' : ' holdings') + ' to “' + P.name + '”.' + (miss.length ? ' Not found in the top 500: ' + miss.slice(0, 8).join(', ') + (miss.length > 8 ? '…' : '') + '.' : ''));
    });
  }

  /* ---------- install tip (portfolio) ---------- */
  (function(){
    var tip = $('tip'), text = $('tipText'), go = $('tipGo');
    var inApp = window.navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
    if(inApp || get('cap_tip', '1') === '0') return;
    $('tipX').addEventListener('click', function(){ tip.hidden = true; set('cap_tip', '0'); });
    var offer = null;
    addEventListener('beforeinstallprompt', function(e){ e.preventDefault(); offer = e; text.textContent = '◈ Put Captastic on your home screen as an app.'; go.hidden = false; tip.hidden = false; });
    go.addEventListener('click', function(){ if(!offer) return; offer.prompt(); offer = null; go.hidden = true; tip.hidden = true; });
    addEventListener('appinstalled', function(){ tip.hidden = true; });
    if(!(window.matchMedia && matchMedia('(pointer: coarse)').matches)) return;
    var apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    text.textContent = apple ? '◈ Put Captastic on your home screen: in Safari tap Share (the square with the arrow), then "Add to Home Screen".'
      : '◈ Put Captastic on your home screen: open the browser menu (three dots), then "Add to Home screen" or "Install app".';
    tip.hidden = false;
  })();

  /* =====================================================================
     OVERLAYS: search, coin page, privacy
     ===================================================================== */
  var ovRoot = $('ovRoot'), ovKind = null, ovBack = null;
  function openOv(kind, html, cls){
    closeOv(true);
    ovKind = kind; ovBack = document.activeElement;
    ovRoot.innerHTML = '<div class="ov ' + (cls || '') + '" id="ov" role="dialog" aria-modal="true">' + html + '</div>';
    document.body.style.overflow = 'hidden';
    $('ov').addEventListener('mousedown', function(e){ if(e.target.id === 'ov') closeTop(); });
  }
  function closeOv(quietly){
    if(!ovKind) return;
    if(ovKind === 'coin') stopCoin();
    ovKind = null; ovRoot.innerHTML = ''; document.body.style.overflow = '';
    if(!quietly && ovBack && ovBack.focus) try{ ovBack.focus(); }catch(e){}
  }
  var coinPushed = false;
  function closeTop(){
    if(ovKind === 'coin' && /[?&]coin=/.test(location.search)){
      if(coinPushed){ coinPushed = false; history.back(); return; }
      try{ history.replaceState(null, '', location.pathname); }catch(e){}
    }
    closeOv();
  }
  function toast(t){
    var el = document.createElement('div'); el.className = 'toast'; el.textContent = t; document.body.appendChild(el);
    setTimeout(function(){ el.remove(); }, 2200);
  }
  function toggleWatch(id){
    var c = byId[id];
    if(watch.has(id)){ watch.delete(id); toast('Removed from your watchlist'); } else{ watch.add(id); toast('◈ Added to your watchlist'); }
    saveWatch();
    Array.prototype.forEach.call(document.querySelectorAll('.wb[data-w="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]'), function(b){ if(c) b.outerHTML = wbHtml(c); });
    if(tab === 'watch'){ orderKey.watch = null; rebuild(); }
    else if(!topIds[id] && watch.has(id)) loadMore();
  }

  /* ---------- search window (⌘K, Ctrl+K or /) ---------- */
  var sq = '', sSel = 0, sRes = [];
  function openSearch(){
    openOv('search', '<div class="panel" style="width:min(640px,100%)">' +
      '<div class="s-top"><span style="color:var(--gold);font-size:18px">⌕</span><input id="sIn" placeholder="Search by name or ticker" autocomplete="off" spellcheck="false" aria-label="Search coins"><button type="button" class="s-close" id="sX">Close</button></div>' +
      '<div class="s-list" id="sList"></div>' +
      '<div class="s-foot"><span><span class="lock">◈</span> Searching happens on your device. Your searches are never sent anywhere.</span><span>↑↓ to move · Enter to open</span></div></div>');
    var inp = $('sIn'); inp.value = sq; inp.focus(); inp.select();
    $('sX').onclick = function(){ closeOv(); };
    if(coins.length) loadMore();
    drawSearch();
    inp.addEventListener('input', function(){ sq = inp.value; sSel = 0; drawSearch(); });
    inp.addEventListener('keydown', function(e){
      if(e.key === 'ArrowDown'){ e.preventDefault(); sSel = Math.min(sRes.length - 1, sSel + 1); paintSel(); }
      else if(e.key === 'ArrowUp'){ e.preventDefault(); sSel = Math.max(0, sSel - 1); paintSel(); }
      else if(e.key === 'Enter' && sRes[sSel]){ e.preventDefault(); var id = sRes[sSel].id; closeOv(true); openCoin(id, true); }
    });
    $('sList').addEventListener('click', function(e){
      var a = e.target.closest('[data-sw]'), p = e.target.closest('[data-sp]'), row = e.target.closest('[data-id]');
      if(a){ toggleWatch(a.dataset.sw); drawSearch(); return; }
      if(p){ closeOv(true); startAdd(p.dataset.sp); return; }
      if(row){ closeOv(true); openCoin(row.dataset.id, true); }
    });
  }
  function sRow(c, i){
    var p = price(c), ch = live24(c), on = watch.has(c.id);
    return '<div class="s-row' + (i === sSel ? ' on' : '') + (c.id === 'zcash' ? ' z' : '') + '" data-id="' + esc(c.id) + '" data-i="' + i + '"><span class="sy">' + esc(String(c.symbol).toUpperCase()) + '</span>' +
      '<div class="nm">' + esc(c.name) + '<span>' + esc(c.symbol) + (c.market_cap_rank ? ' · #' + c.market_cap_rank : '') + '</span></div>' +
      '<div class="px">' + esc(fmtPrice(p)) + '<small>' + fmtPct(ch) + '</small></div>' +
      '<div class="s-acts"><button type="button" data-sw="' + esc(c.id) + '" class="' + (on ? 'on' : '') + '" title="' + (on ? 'Remove from watchlist' : 'Add to watchlist') + '" aria-label="' + (on ? 'Remove from watchlist' : 'Add to watchlist') + '">' + (on ? 'Watching' : 'Watch') + '</button>' +
      '<button type="button" data-sp="' + esc(c.id) + '" title="Add to portfolio" aria-label="Add to portfolio">Add</button></div></div>';
  }
  function drawSearch(){
    var box = $('sList'); if(!box) return;
    if(!coins.length){ box.innerHTML = '<div class="s-empty">Loading the coin list…</div>'; return; }
    var h = '';
    if(!sq.trim()){
      var w = watchList().slice(0, 6), top = (byId.zcash ? [byId.zcash] : []).concat(coins.filter(function(c){ return c.id !== 'zcash'; }).slice(0, 5));
      sRes = w.concat(top.filter(function(c){ return !watch.has(c.id); }));
      if(w.length) h += '<div class="s-sec">Your watchlist</div>' + w.map(sRow).join('');
      h += '<div class="s-sec">Top by market cap</div>' + sRes.slice(w.length).map(function(c, i){ return sRow(c, i + w.length); }).join('');
    }else{
      sRes = searchCoins(sq, 14);
      h = sRes.length ? sRes.map(sRow).join('') : '<div class="s-empty">' + (more.length ? 'Nothing found in the top 500.' : 'Nothing in the top 100. Looking further…') + '</div>';
    }
    box.innerHTML = h;
  }
  function paintSel(){
    Array.prototype.forEach.call(document.querySelectorAll('#sList .s-row'), function(r){ var on = +r.dataset.i === sSel; r.classList.toggle('on', on); if(on) r.scrollIntoView({block: 'nearest'}); });
  }
  function wTxt(on){ return on ? 'Watching' : 'Watch'; }
  function startAdd(id){
    go('port', true);
    var c = byId[id]; if(!c) return;
    picked = c; pCoin.value = c.name + ' (' + String(c.symbol).toUpperCase() + ')';
    setTimeout(function(){ pAmt.focus(); pCoin.scrollIntoView({block: 'center', behavior: calm ? 'auto' : 'smooth'}); }, 60);
  }

  /* ---------- coin page ---------- */
  var CRANGE = {'24h': {iv: '15m', n: 96}, '7d': {iv: '1h', n: 168}, '30d': {iv: '4h', n: 180}, '1y': {iv: '1d', n: 365}, 'all': {iv: '1w', n: 1000}};
  var CP = null;   // the coin page on screen
  function fmtUsd(v){
    if(v == null || !isFinite(v)) return '–';
    if(v >= 1) return '$' + v.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
    return '$' + v.toFixed(Math.min(12, Math.max(2, 3 - Math.floor(Math.log10(v)))));
  }
  function openCoin(id, push){
    var c = byId[id];
    if(!c){ if(coins.length) loadMore(true).then(function(){ if(byId[id]) openCoin(id, push); else toast('That coin is not in the top 500.'); }); else pendingCoin = id; return; }
    if(push){ try{ if(/[?&]coin=/.test(location.search)) history.replaceState({coin: id}, '', location.pathname + '?coin=' + encodeURIComponent(id)); else{ history.pushState({coin: id}, '', location.pathname + '?coin=' + encodeURIComponent(id)); coinPushed = true; } }catch(e){} }
    var rg = CRANGE[get('cap_crange', '7d')] ? get('cap_crange', '7d') : '7d', on = watch.has(id);
    openOv('coin', '<div class="panel">' +
      '<div class="cp-head">' + coinIcon(c, 40) + '<div><div class="cp-name">' + esc(c.name) + '<span>' + esc(String(c.symbol).toUpperCase()) + '</span></div></div>' +
        (c.market_cap_rank ? '<span class="cp-rank">Rank #' + c.market_cap_rank + '</span>' : '') +
        '<div class="cp-acts"><button type="button" class="btn ghost" id="cpW" aria-label="Watch">' + wTxt(on) + '</button><button type="button" class="btn" id="cpP" aria-label="Add to portfolio">Add</button><button type="button" class="close-x" id="cpX" aria-label="Close">✕</button></div></div>' +
      '<div class="cp-body"><div style="min-width:0">' +
        '<div class="cp-price" id="cpPrice">' + esc(fmtPrice(price(c))) + '</div><div class="cp-chg" id="cpChg"></div>' +
        '<div class="cp-tools"><div class="seg" id="cpRange">' + Object.keys(CRANGE).map(function(k){ return '<button data-v="' + k + '" class="' + (k === rg ? 'on' : '') + '">' + (k === 'all' ? 'All' : k) + '</button>'; }).join('') + '</div><div class="ohlc" id="cpOhlc"></div></div>' +
        '<div class="cp-chart" id="cpChart"><canvas id="cpCanvas"></canvas><div class="cmsg" id="cpMsg">Loading the chart…</div></div>' +
        '<div class="cp-note" id="cpNote"></div>' +
        (c.id === 'zcash' ? '<div class="cp-zec">\u25C8 Zcash lets you pay privately with shielded transactions: amounts and addresses stay hidden. <a href="/learn">Learn how</a> \u00B7 <a href="/zecmap">Live ZEC map</a></div>'
          : PRIVACY.has(c.id) ? '<div class="cp-zec">\u25C8 A privacy coin. Compare it with Zcash on the <a href="/learn">Zectastic Learn page</a>.</div>' : '') +
      '</div><div class="cp-side">' +
        '<div class="hl"><div class="row"><span>24h low</span><span>24h high</span></div><div class="bar"><i id="cpHlI"></i></div><div class="row"><span id="cpLo">–</span><span id="cpHi">–</span></div></div>' +
        '<dl class="stats" id="cpStats"></dl>' +
        '<div class="tape" id="cpTape"><div class="tt"><span>Live trades</span><span>Binance</span></div><div id="cpTrades"></div></div>' +
        '<div class="cp-links">Supply from the daily Captastic list' + (supplyAt ? ', ' + new Date(supplyAt).toLocaleDateString('en-GB', {day: 'numeric', month: 'short'}) : '') + '.</div>' +
      '</div></div></div>', 'coinpage');
    CP = {c: c, rg: rg, data: null, line: false, ws: null, draw: 0, hover: -1, sym: pairs[c.id] || null, trades: [], closed: false};
    $('cpX').onclick = closeTop;
    $('cpW').onclick = function(){ toggleWatch(c.id); $('cpW').innerHTML = wTxt(watch.has(c.id)); };
    $('cpP').onclick = function(){ closeTop(); setTimeout(function(){ startAdd(c.id); }, 30); };
    $('cpRange').addEventListener('click', function(e){ var v = e.target.dataset.v; if(!v || v === CP.rg) return; CP.rg = v; set('cap_crange', v); Array.prototype.forEach.call(this.children, function(b){ b.classList.toggle('on', b.dataset.v === v); }); loadCoinChart(); });
    var cv = $('cpCanvas');
    cv.addEventListener('pointermove', function(e){ hoverAt(e); });
    cv.addEventListener('pointerdown', function(e){ hoverAt(e); });
    cv.addEventListener('pointerleave', function(){ CP.hover = -1; paint(); });
    drawCoinSide();
    loadCoinChart();
    setTimeout(function(){ var x = $('cpX'); if(x) x.focus(); }, 50);
  }
  function stopCoin(){
    if(!CP) return;
    CP.closed = true;
    if(CP.ws){ try{ CP.ws.onclose = null; CP.ws.close(); }catch(e){} }
    CP = null;
  }
  function drawCoinSide(){
    if(!CP) return;
    var c = CP.c, u = usd(c), q = quote();
    $('cpPrice').textContent = fmtPrice(price(c));
    var ch = live24(c);
    $('cpChg').innerHTML = fmtPct(ch) + ' <span class="muted">24h</span>' + (cur !== 'usd' ? ' <span class="muted">· ' + esc(fmtUsd(u)) + '</span>' : '');
    var hl = hl24(c), lo = hl.lo, hi = hl.hi;
    if(lo && hi && hi > lo){
      lo = Math.min(lo, u); hi = Math.max(hi, u);
      $('cpLo').textContent = fmtPrice(toCur(lo)); $('cpHi').textContent = fmtPrice(toCur(hi));
      $('cpHlI').style.left = 'calc(' + ((u - lo) / (hi - lo) * 100).toFixed(1) + '% - 1.5px)';
    }
    var sup = supplyOf(c), fdv = c.fully_diluted_valuation || (c.max_supply ? c.max_supply * u : c.total_supply ? c.total_supply * u : null);
    var athP = c.ath ? (u / c.ath - 1) * 100 : null;
    var items = [
      ['Market cap', fmtCap(cap(c))], ['Volume 24h', fmtCap(toCur(volUsd(c)))],
      ['Circulating', sup ? fmtNum(sup) + ' ' + String(c.symbol).toUpperCase() : '–'], ['Max supply', c.max_supply ? fmtNum(c.max_supply) : c.total_supply ? '∞' : '–'],
      ['Fully diluted', fmtCap(toCur(fdv))], ['Total supply', fmtNum(c.total_supply)],
      ['All-time high', c.ath ? fmtPrice(toCur(c.ath)) : '–'], ['From ATH', athP != null ? '<span class="' + (athP >= 0 ? 'up' : 'down') + '">' + pctTxt(athP, 1) + '</span>' : '–']
    ];
    $('cpStats').innerHTML = items.map(function(x){ return '<div><dt>' + x[0] + '</dt><dd>' + (x[1].charAt(0) === '<' ? x[1] : esc(x[1])) + '</dd></div>'; }).join('');
  }
  function loadCoinChart(){
    var my = CP; if(!my) return;
    if(my.ws){ try{ my.ws.onclose = null; my.ws.close(); }catch(e){} my.ws = null; }
    my.data = null; my.hover = -1;
    $('cpMsg').hidden = false; $('cpMsg').textContent = 'Loading the chart…';
    var R0 = CRANGE[my.rg], note = $('cpNote');
    $('cpTape').hidden = quiet || !my.sym;
    if(quiet){
      var s = fromSpark(my.c, my.rg === '24h' ? '24h' : '7d');
      note.innerHTML = '◈ Quiet mode is on: this chart uses the general list only (7 days), so no service learns which coin you opened. <button type="button" class="link" data-act="privacy">Change</button>';
      if(!s){ $('cpMsg').textContent = 'No chart in quiet mode for this coin.'; return; }
      my.line = true; my.data = s.map(function(x){ return {t: x[0], c: x[1]}; }); $('cpMsg').hidden = true; paint(); return;
    }
    if(my.sym){
      note.textContent = 'Candles in US dollars from the Binance ' + my.sym.replace('USDT', '/USDT') + ' market, live. Opening a chart tells Binance which coin you looked at.';
      bpool(function(){ return bget('/klines?symbol=' + my.sym + '&interval=' + R0.iv + '&limit=' + R0.n); }).then(function(d){
        if(my.closed || my !== CP) return;
        my.line = false;
        my.data = d.map(function(x){ return {t: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[7]}; });
        $('cpMsg').hidden = true; paint(); liveCoin(my, R0.iv);
      }).catch(function(){ if(my === CP) $('cpMsg').textContent = 'Could not load the chart. Try again in a moment.'; });
    }else if(krPair[my.c.id]){
      var kp = krPair[my.c.id], KIV = {'24h': 15, '7d': 60, '30d': 240, '1y': 1440, 'all': 10080}[my.rg];
      note.textContent = 'Candles in US dollars from the Kraken ' + String(my.c.symbol).toUpperCase() + '/USD market. Opening a chart tells Kraken which coin you looked at.';
      krakenSeries(kp, KIV, RANGES[my.rg].days === 'max' ? 0 : Date.now() - RANGES[my.rg].days * DAY).then(function(d){
        if(my.closed || my !== CP) return;
        my.line = false; my.data = d || [];
        $('cpMsg').hidden = my.data.length > 1; if(my.data.length < 2) $('cpMsg').textContent = 'No chart for this coin.';
        paint();
      }).catch(function(){ if(my === CP) $('cpMsg').textContent = 'Could not load the chart. Try again in a moment.'; });
    }else{
      var sp = fromSpark(my.c, '7d');
      note.textContent = 'This coin is not on Binance or Kraken. The line is the last 7 days from the daily list.';
      if(!sp){ $('cpMsg').textContent = 'No chart for this coin.'; return; }
      my.line = true; my.data = sp.map(function(x){ return {t: x[0], c: x[1]}; }); $('cpMsg').hidden = true; paint();
    }
  }
  function liveCoin(my, iv){
    var s = my.sym.toLowerCase(), i = 0;
    (function open(){
      if(my.closed || my !== CP) return;
      var ws; try{ ws = new WebSocket(WSB[i % WSB.length] + '/stream?streams=' + s + '@kline_' + iv + '/' + s + '@aggTrade'); }catch(e){ return; }
      my.ws = ws;
      ws.onmessage = function(e){
        var m; try{ m = JSON.parse(e.data); }catch(err){ return; }
        var d = m && m.data; if(!d || !my.data) return;
        if(d.e === 'kline'){
          var k = d.k, last = my.data[my.data.length - 1], bar = {t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.q};
          if(last && last.t === k.t) my.data[my.data.length - 1] = bar; else if(!last || k.t > last.t){ my.data.push(bar); if(my.data.length > 1000) my.data.shift(); }
          if(!my.draw) my.draw = requestAnimationFrame(function(){ my.draw = 0; paint(); });
        }else if(d.e === 'aggTrade'){
          my.trades.unshift({p: +d.p, q: +d.q, sell: !!d.m, t: d.T});
          if(my.trades.length > 12) my.trades.length = 12;
          if(!my.tt) my.tt = setTimeout(function(){ my.tt = 0; drawTrades(my); }, 250);
        }
      };
      ws.onclose = function(){ if(my.closed || my !== CP) return; i++; setTimeout(open, 3000); };
      ws.onerror = function(){ try{ ws.close(); }catch(e){} };
    })();
  }
  function drawTrades(my){
    var el = $('cpTrades'); if(!el || my !== CP) return;
    el.innerHTML = my.trades.map(function(t){
      return '<div class="tr"><span class="' + (t.sell ? 'down' : 'up') + '">' + (t.sell ? '▼' : '▲') + ' ' + esc(fmtUsd(t.p)) + '</span><span class="muted">' + esc(fmtNum(t.q)) + '</span><span class="muted">' + new Date(t.t).toLocaleTimeString('en-GB') + '</span></div>';
    }).join('');
  }
  function hoverAt(e){
    if(!CP || !CP.data) return;
    var cv = $('cpCanvas'), b = cv.getBoundingClientRect(), padR = CP.padR || 70, n = CP.data.length;
    var x = e.clientX - b.left, w = b.width - padR;
    CP.hover = Math.max(0, Math.min(n - 1, Math.floor(x / w * n)));
    CP.hy = e.clientY - b.top;
    paint();
  }
  function paint(){
    var my = CP; if(!my || !my.data || my.data.length < 2) return;
    var cv = $('cpCanvas'); if(!cv) return;
    var dpr = Math.min(devicePixelRatio || 1, 2), W = cv.clientWidth, H = cv.clientHeight;
    if(cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)){ cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    var g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    var d = my.data, n = d.length, padB = 22, top = 12, volH = my.line ? 0 : (H - padB) * .16, ph = H - padB - top - volH - 6;
    var lo = Infinity, hi = -Infinity, vmax = 0;
    d.forEach(function(b){ var l = my.line ? b.c : b.l, h = my.line ? b.c : b.h; if(l < lo) lo = l; if(h > hi) hi = h; if(b.v > vmax) vmax = b.v; });
    var m = (hi - lo) * .06 || hi * .01; lo -= m; hi += m;
    g.font = '10.5px "DM Mono", monospace';
    var padR = Math.ceil(Math.max(g.measureText(fmtUsd(hi)).width, g.measureText(fmtUsd(lo)).width)) + 16, cw = W - padR;
    my.padR = padR;
    var y = function(v){ return top + (hi - v) / (hi - lo) * ph; }, bw = cw / n;
    g.font = '10.5px "DM Mono", monospace'; g.textBaseline = 'middle';
    // grid and price labels
    for(var i = 0; i <= 4; i++){
      var v = lo + (hi - lo) * i / 4, yy = y(v);
      g.strokeStyle = 'rgba(255,255,255,.05)'; g.beginPath(); g.moveTo(0, yy); g.lineTo(cw, yy); g.stroke();
      g.fillStyle = '#6E7177'; g.fillText(fmtUsd(v), cw + 8, yy);
    }
    // time labels
    g.textAlign = 'center';
    var span = d[n - 1].t - d[0].t;
    for(var j = 1; j < 5; j++){
      var k = Math.round(j * (n - 1) / 5), dt = new Date(d[k].t);
      var lbl = span <= 2 * DAY ? dt.toLocaleTimeString('en-GB', {hour: '2-digit', minute: '2-digit'}) : span <= 400 * DAY ? dt.toLocaleDateString('en-US', {month: 'short', day: 'numeric'}) : dt.toLocaleDateString('en-US', {month: 'short', year: 'numeric'});
      g.fillStyle = '#6E7177'; g.fillText(lbl, (k + .5) * bw, H - padB / 2);
    }
    g.textAlign = 'left';
    var upC = '#3DDB8A', dnC = '#FF5A5A';
    if(my.line){
      var first = d[0].c, lastV = d[n - 1].c, col = lastV >= first ? upC : dnC;
      var grd = g.createLinearGradient(0, top, 0, top + ph); grd.addColorStop(0, lastV >= first ? 'rgba(61,220,151,.25)' : 'rgba(255,77,109,.25)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
      g.beginPath(); d.forEach(function(b, i2){ var xx = (i2 + .5) * bw; if(i2) g.lineTo(xx, y(b.c)); else g.moveTo(xx, y(b.c)); });
      g.strokeStyle = col; g.lineWidth = 1.8; g.stroke();
      g.lineTo((n - .5) * bw, top + ph); g.lineTo(.5 * bw, top + ph); g.closePath(); g.fillStyle = grd; g.fill();
    }else{
      var vy = H - padB;
      d.forEach(function(b, i2){
        var xx = i2 * bw, up = b.c >= b.o, col2 = up ? upC : dnC, body = Math.max(1, bw * .68);
        if(vmax && volH){ g.fillStyle = up ? 'rgba(61,220,151,.22)' : 'rgba(255,77,109,.22)'; var vh = b.v / vmax * volH; g.fillRect(xx + (bw - body) / 2, vy - vh, body, vh); }
        g.strokeStyle = col2; g.lineWidth = 1; g.beginPath(); g.moveTo(xx + bw / 2, y(b.h)); g.lineTo(xx + bw / 2, y(b.l)); g.stroke();
        var y1 = y(Math.max(b.o, b.c)), y2 = y(Math.min(b.o, b.c));
        g.fillStyle = col2; g.fillRect(xx + (bw - body) / 2, y1, body, Math.max(1, y2 - y1));
      });
    }
    // last price line
    var lp = d[n - 1].c, ly = y(lp), lup = my.line ? lp >= d[0].c : lp >= d[n - 1].o;
    g.setLineDash([3, 3]); g.strokeStyle = lup ? 'rgba(61,220,151,.7)' : 'rgba(255,77,109,.7)'; g.beginPath(); g.moveTo(0, ly); g.lineTo(cw, ly); g.stroke(); g.setLineDash([]);
    g.fillStyle = lup ? upC : dnC; g.fillRect(cw + 2, ly - 9, padR - 4, 18); g.fillStyle = '#050608'; g.fillText(fmtUsd(lp), cw + 7, ly);
    // crosshair and the read-out above the chart
    var hb = my.hover >= 0 ? d[my.hover] : d[n - 1], ohlc = $('cpOhlc');
    if(my.hover >= 0){
      var hx = (my.hover + .5) * bw;
      g.strokeStyle = 'rgba(242,242,239,.35)'; g.beginPath(); g.moveTo(hx, top); g.lineTo(hx, H - padB); g.stroke();
      if(my.hy != null && my.hy > top && my.hy < top + ph){
        g.beginPath(); g.moveTo(0, my.hy); g.lineTo(cw, my.hy); g.stroke();
        var pv = hi - (my.hy - top) / ph * (hi - lo);
        g.fillStyle = '#2A2C31'; g.fillRect(cw + 2, my.hy - 9, padR - 4, 18); g.fillStyle = '#F2F2EF'; g.fillText(fmtUsd(pv), cw + 7, my.hy);
      }
    }
    var tl = new Date(hb.t).toLocaleString('en-US', {month: 'short', day: 'numeric', year: span > 300 * DAY ? 'numeric' : undefined, hour: span <= 40 * DAY ? '2-digit' : undefined, minute: span <= 40 * DAY ? '2-digit' : undefined, hourCycle: 'h23'});
    var chg = my.line ? (hb.c / d[0].c - 1) * 100 : (hb.c / hb.o - 1) * 100;
    ohlc.innerHTML = esc(tl) + ' ' + (my.line ? 'Price<b>' + esc(fmtUsd(hb.c)) + '</b>' :
      'O<b>' + esc(fmtUsd(hb.o)) + '</b>H<b>' + esc(fmtUsd(hb.h)) + '</b>L<b>' + esc(fmtUsd(hb.l)) + '</b>C<b>' + esc(fmtUsd(hb.c)) + '</b>') + '<span class="' + (chg >= 0 ? 'up' : 'down') + '">' + pctTxt(chg, 2) + '</span>';
  }
  addEventListener('resize', function(){ if(CP) paint(); });

  /* ---------- privacy panel ---------- */
  var DONATE = 'u1r4t0sa46kv38nw6822qnjzc6xs6mspjwz0rr72wgtk6er20zv25uk04uvnheu6yapdv8k966mlc9x74auxevt2mk4yyuw9xk8mztdps0yhq3ykf69d234kqh0wdhqncm8ejklkptvx0umj8sdenzxkj6xgwlnlcmcjnumlcprudrg0v9';
  function openDonate(){
    openOv('donate', '<div class="panel"><div class="s-top" style="justify-content:space-between"><span class="eyebrow" style="margin:0">◈ Support Captastic</span><button type="button" class="close-x" id="dnX" aria-label="Close">✕</button></div>' +
      '<div class="pv-body dn"><h2>Donate shielded ZEC</h2><p class="muted">Captastic has no ads, no account and no tracking. It runs on donations in shielded Zcash, so we never see who sent what.</p>' +
      '<div class="dn-grid"><img class="dn-qr" src="/zec-donate.svg" width="200" height="200" alt="QR code of the donation address">' +
      '<div><div class="dn-k">Shielded ZEC address</div><div class="dn-addr" id="dnAddr">' + DONATE + '</div>' +
      '<div class="dn-acts"><button type="button" class="btn" id="dnCopy">Copy address</button><a class="btn ghost" href="zcash:' + DONATE + '">Open in wallet</a></div></div></div>' +
      '<ul><li><b>Scan or copy</b> in a shielded Zcash wallet. Any amount helps.</li><li><b>Private by design.</b> The amount, the sender and the memo stay hidden. No donor list, no names.</li><li>Donations keep Captastic and <a href="/">Zectastic</a> free, and pay for new tools.</li></ul>' +
      '</div></div>');
    $('dnX').onclick = closeTop;
    $('dnCopy').onclick = function(){
      var b = this;
      function done(){ b.textContent = 'Copied ✓'; setTimeout(function(){ b.textContent = 'Copy address'; }, 1800); }
      function fallback(){ var r = document.createRange(); r.selectNodeContents($('dnAddr')); var s = getSelection(); s.removeAllRanges(); s.addRange(r); try{ document.execCommand('copy'); done(); }catch(e){ b.textContent = 'Select and copy'; } }
      if(navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(DONATE).then(done, fallback); else fallback();
    };
  }
  function openPrivacy(){
    openOv('privacy', '<div class="panel"><div class="s-top" style="justify-content:space-between"><span class="eyebrow" style="margin:0">◈ Your privacy</span><button type="button" class="close-x" id="pvX" aria-label="Close">✕</button></div>' +
      '<div class="pv-body"><h2>How Captastic protects you</h2><p class="muted">No account. No cookies. No tracking. No ads. Nothing you save ever leaves this browser.</p><p class="muted" style="margin-top:8px">Prices are public. What you look at, and what you own, should not be. Captastic is part of Zectastic, built around Zcash, the coin that brings the same idea to payments.</p>' +
      '<h3>What stays on your device</h3><ul>' +
        '<li><b>Your watchlist, portfolios, buy prices and value history</b> are saved in this browser only. There is no server that stores them.</li>' +
        '<li><b>Searching</b> happens on your device, in a list it already has. What you type is never sent anywhere.</li>' +
        '<li><b>Backups</b> are files on your own device. You can lock them with a password (AES-256).</li></ul>' +
      '<h3>What the data services see</h3><ul>' +
        '<li><b>The coin list</b> (names and supply of the top 500) comes from zectastic.com itself, refreshed once a day. No ranking service is contacted from your device.</li>' +
        '<li><b>Market cap and rank</b> are calculated on your device: live exchange price \u00D7 supply.</li>' +
        '<li><b>Binance</b> streams live prices for the whole market, and <b>Kraken</b> answers one general price request a minute. Both send the same data to every visitor.</li>' +
        '<li><b>Charts and the coin page</b> ask Binance (or Kraken) for one coin’s history, so that exchange can see which coin you looked at (never how much you hold). Quiet mode turns this off.</li>' +
        '<li><b>Kraken</b> (stocks) and <b>DexScreener</b> (tokens added by address) are only asked when you hold those. They never see amounts.</li>' +
        '<li>Like every website, these services see your IP address. Use a VPN or Tor Browser if you want to hide it too.</li></ul>' +
      '<div class="pv-row"><div><b>Quiet mode</b><p>Only general lists are loaded. Small charts use 7-day data; no per-coin requests are made.</p></div><button type="button" class="chip' + (quiet ? ' on' : '') + '" id="pvQuiet"><span class="knob"></span> ' + (quiet ? 'On' : 'Off') + '</button></div>' +
      '<div class="pv-row"><div><b>Erase everything</b><p>Removes your watchlist, portfolios and settings from this browser. Save a backup first if you want to keep them.</p></div><button type="button" class="btn ghost" id="pvErase">Erase</button></div>' +
      '</div></div>');
    $('pvX').onclick = closeTop;
    $('pvQuiet').onclick = function(){
      quiet = !quiet; set('cap_quiet', quiet ? '1' : '0');
      this.classList.toggle('on', quiet); this.innerHTML = '<span class="knob"></span> ' + (quiet ? 'On' : 'Off');
      cache = {}; refreshCharts(true); toast(quiet ? '◈ Quiet mode on' : 'Quiet mode off');
    };
    $('pvErase').onclick = function(){
      if(this.dataset.sure !== '1'){ this.dataset.sure = '1'; this.textContent = 'Tap again to erase'; this.style.borderColor = 'var(--red)'; return; }
      var keys = []; try{ for(var i = 0; i < localStorage.length; i++){ var k = localStorage.key(i); if(k && k.indexOf('cap_') === 0) keys.push(k); } }catch(e){}
      keys.forEach(del);
      location.reload();
    };
  }

  /* =====================================================================
     NAVIGATION AND CONTROLS
     ===================================================================== */
  var TITLES = {
    market: ['Market', 'Track the market. Not you.', 'Captastic \u00B7 Private crypto market tracker'],
    watch: ['WATCHLIST', 'Your coins. Your business.', 'Captastic \u00B7 Private watchlist'],
    port: ['Portfolio', 'Your money. Your eyes only.', 'Captastic \u00B7 Private portfolio']
  };
  function go(t, push){
    if(!TABS[t]) return;
    var changed = t !== tab;
    tab = t; document.body.dataset.tab = t;
    set('cap_lasttab', t);
    if(push && changed){ try{ history.pushState({tab: t}, '', TABS[t]); }catch(e){} }
    ['market', 'watch', 'port'].forEach(function(s){ $(s).hidden = s !== t; });
    Array.prototype.forEach.call(document.querySelectorAll('[data-go]'), function(a){ if(a.classList.contains('logo')) return; if(a.dataset.go === t) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    $('eyebrow').textContent = TITLES[t][0]; $('title').textContent = TITLES[t][1]; document.title = TITLES[t][2];
    $('mview').hidden = t !== 'market'; $('layout').hidden = t !== 'watch'; $('filter').hidden = t !== 'market';
    document.querySelector('#range [data-v="all"]').hidden = t === 'port';
    if(t === 'port' && range === 'all'){ range = '1y'; mark('range', range); refreshCharts(false); }
    if(t === 'port'){ drawTabs(); drawHist(); showHide(); }
    // the switches sit under the big number: the Zcash price, the watchlist title or your total
    var bar = $('bar'), anchor = t === 'port' ? document.querySelector('#port .hero') : $('market');
    if(t === 'port') anchor.after(bar); else $('main').insertBefore(bar, anchor);
    orderKey[t] = null; fresh = true;
    if(changed) scrollTo(0, 0);
    if(coins.length){ if(needMore()) loadMore(); rebuild(); }
    else{ $('mRows').innerHTML = skRows(12); $('wRows').innerHTML = skRows(3); }
  }
  function mark(id, v){ Array.prototype.forEach.call(document.querySelectorAll('#' + id + ' button'), function(b){ b.classList.toggle('on', b.dataset.v === v); }); }
  function clearFlash(){ ['market', 'watch'].forEach(function(s){ for(var id in R[s]){ R[s][id].pt = ''; R[s][id].pv = null; } }); }

  document.addEventListener('click', function(e){
    var a = e.target.closest ? e.target.closest('[data-go]') : null;
    if(a && !e.metaKey && !e.ctrlKey && !e.shiftKey){ e.preventDefault(); closeOv(true); go(a.dataset.go, true); return; }
    var act = e.target.closest ? e.target.closest('[data-act]') : null;
    if(act){ e.stopPropagation(); if(act.dataset.act === 'search') openSearch(); else if(act.dataset.act === 'privacy') openPrivacy(); else if(act.dataset.act === 'zec') openCoin('zcash', true); return; }
  });
  $('cur').addEventListener('click', function(e){
    var v = e.target.dataset.v; if(!v || v === cur) return;
    cur = v; set('cap_cur', v); mark('cur', v);
    clearFlash(); orderKey.port = null; allocKey = ''; heatKey = ''; drawGlobal(); drawHist(); refreshCharts(true);
    if(tab === 'market' && mview === 'heat') buildHeat();
    rebuild();
  });
  $('range').addEventListener('click', function(e){
    var v = e.target.dataset.v; if(!v || v === range) return;
    range = v; set('cap_range', v); mark('range', v);
    refreshCharts(true); if(sortBy.k === 'chg') orderKey[tab] = null; rebuild(); drawMovers(true);
  });
  $('mview').addEventListener('click', function(e){
    var v = e.target.dataset.v; if(!v || v === mview) return;
    mview = v; set('cap_mview', v); mark('mview', v);
    $('mBox').hidden = v === 'heat'; $('heatBox').hidden = v !== 'heat'; heatKey = '';
    orderKey.market = null; rebuild();
  });
  $('layout').addEventListener('click', function(e){
    var v = e.target.dataset.v; if(!v || (v === 'tiles') === tiles) return;
    tiles = v === 'tiles'; set('cap_layout', v); mark('layout', v);
    orderKey.watch = null; rebuild();
  });
  $('filter').addEventListener('click', function(e){
    var v = e.target.closest('button') && e.target.closest('button').dataset.v; if(!v || v === filter) return;
    filter = v; set('cap_filter', v); mark('filter', v);
    if(v === 'privacy') loadMore(true);
    orderKey.market = null; heatKey = ''; fresh = true; rebuild();
  });
  Array.prototype.forEach.call(document.querySelectorAll('th[data-sort]'), function(th){
    th.tabIndex = 0;
    var act = function(){
      var k = th.dataset.sort;
      if(sortBy.k === k) sortBy.asc = !sortBy.asc; else sortBy = {k: k, asc: k === 'rank' || k === 'name'};
      set('cap_sort', JSON.stringify(sortBy)); orderKey.market = orderKey.watch = null; rebuild();
    };
    th.addEventListener('click', act);
    th.addEventListener('keydown', function(e){ if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); act(); } });
  });
  // rows, tiles, movers and heatmap cells open the coin page; the watch button toggles
  $('main').addEventListener('click', function(e){
    var w = e.target.closest('[data-w]');
    if(w){ e.stopPropagation(); toggleWatch(w.dataset.w); return; }
    if(e.target.closest('#port')) return;
    var row = e.target.closest('[data-id]');
    if(row && !e.target.closest('input,a,button')) openCoin(row.dataset.id, true);
  });
  $('openSearch').addEventListener('click', openSearch);
  $('openSearch2').addEventListener('click', openSearch);
  $('openPrivacy').addEventListener('click', openPrivacy);
  $('gPriv').addEventListener('click', openPrivacy);
  $('footPriv').addEventListener('click', openPrivacy);
  $('openDonate').addEventListener('click', openDonate);
  $('topDonate').addEventListener('click', function(e){ e.preventDefault(); openDonate(); });
  if(location.hash === '#donate') openDonate();
  document.addEventListener('keydown', function(e){
    if(e.key === 'Escape' && ovKind){ e.preventDefault(); closeTop(); return; }
    var typing = busy();
    if((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey)){ e.preventDefault(); if(ovKind === 'search') closeOv(); else openSearch(); return; }
    if(e.key === '/' && !typing && !ovKind){ e.preventDefault(); openSearch(); }
  });
  if(!/Mac|iPhone|iPad/.test(navigator.platform || '')){ var kb = document.querySelector('.tbtn kbd'); if(kb) kb.textContent = 'Ctrl K'; }
  addEventListener('popstate', function(){
    var t = Object.keys(TABS).filter(function(k){ return TABS[k] === location.pathname.replace(/\.html$/, ''); })[0] || tab;
    var m = location.search.match(/[?&]coin=([^&]+)/);
    if(m){ var id = decodeURIComponent(m[1]); if(!CP || CP.c.id !== id){ if(t !== tab) go(t, false); openCoin(id, false); } return; }
    if(ovKind === 'coin'){ coinPushed = false; closeOv(); }
    if(t !== tab) go(t, false);
  });
  // another tab changed the saved lists
  addEventListener('storage', function(e){
    if(['cap_watch', 'cap_ports', 'cap_custom'].indexOf(e.key) < 0) return;
    watch = readWatch();
    var mine = ports.a; ports = readPorts(); ports.a = Math.min(mine, ports.list.length - 1); P = ports.list[ports.a];
    custom = readCustom(); joinLists();
    if(!naming) drawTabs();
    orderKey.market = orderKey.watch = orderKey.port = null; rebuild();
  });

  /* =====================================================================
     START
     ===================================================================== */
  var pendingCoin = null;
  mark('cur', cur); mark('range', range); mark('mview', mview); mark('layout', tiles ? 'tiles' : 'list');
  mark('filter', filter); if(filter === 'privacy') wait(3000).then(function(){ loadMore(); });
  $('mBox').hidden = mview === 'heat'; $('heatBox').hidden = mview !== 'heat';
  markSort(); refreshCharts(false);
  var m0 = location.search.match(/[?&]coin=([^&]+)/);
  // opened from the home-screen icon: start on the page you chose (or the one you used last)
  var inApp = navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
  var startOn = get('cap_start', 'last');
  if(inApp && !m0){
    var want = startOn === 'last' ? get('cap_lasttab', '') : startOn;
    if(TABS[want] && want !== tab){ tab = want; try{ history.replaceState(null, '', TABS[want]); }catch(e){} }
  }
  mark('startOn', startOn);
  $('startOn').addEventListener('click', function(e){
    var v = e.target.dataset && e.target.dataset.v; if(!v) return;
    startOn = v; set('cap_start', v); mark('startOn', v); toast(v === 'last' ? 'The app opens where you left off' : 'The app opens on ' + {market: 'Market', watch: 'Watchlist', port: 'Portfolio'}[v]);
  });
  go(tab, false);
  if(m0) pendingCoin = decodeURIComponent(m0[1]);
  joinLists();
  var snap = Promise.race([loadSnapshot(), wait(6000).then(function(){ needMap = true; })]);
  // show the remembered lists at once, then fetch fresh ones
  var mc = readMore(); if(mc){ more = mc.d; moreAt = mc.t; }
  snap.then(function(){
    var c = readList();
    if(c && !coins.length) applyList(c.d, c.t, c.p);
    if(pendingCoin && byId[pendingCoin]){ var id = pendingCoin; pendingCoin = null; openCoin(id, false); }
  });
  cycle(snap);
  connect();
  loadGlobal(); setInterval(loadGlobal, MIN);
  // the second exchange: start once the coin list is in, then once a minute
  snap.then(function(){ return loadKrakenPairs(); }).then(function(){ var go = function(){ if(all.length) loadKraken(); else setTimeout(go, 2000); }; go(); });
  setInterval(function(){ if(all.length) loadKraken(); }, MIN);
  snap.then(refreshCustom); setInterval(refreshCustom, MIN);
  snap.then(refreshStocks); setInterval(refreshStocks, 2 * MIN);
  setInterval(function(){ dirty(); if(CP) drawCoinSide(); }, 15000);
  setInterval(function(){ if(CP) drawCoinSide(); }, 3000);
  setInterval(function(){ if(pendingCoin && byId[pendingCoin]){ var id = pendingCoin; pendingCoin = null; openCoin(id, false); } }, 1000);
  // works offline and opens instantly next time: the app files are kept by a small service worker
  if('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/captastic-sw.js').catch(function(){});
})();
