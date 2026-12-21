/* ══════════════════════════════════════════════════════════════════
   InnovaHycrossTaxi — live site settings
   ──────────────────────────────────────────────────────────────────
   1. Put your Cloudflare Worker address below (the ONLY place it is set).
   2. Rates, contact details, offer banner and reviews are then edited in
      admin.html and load on every page from the worker.
   3. DEFAULTS are used until the worker is live, or if it can't be reached.
   ══════════════════════════════════════════════════════════════════ */
window.IHT_WORKER_URL = 'https://YOUR-SUBDOMAIN.workers.dev';

window.IHT_DEFAULTS = {
  // ow = one-way ₹/km · rt = round-trip ₹/km · min = minimum one-way fare · air = airport fare from
  // r2 … r12 = local rental packages (2/4/6/8/10/12 hours, 10 km per hour included) · xkm / xhr = rental extra km / extra hour
  v: {
    sedan:   { ow: 18, rt: 12, min: 1500, air: 800,  r2: 1250, r4: 1600, r6: 1950, r8: 2299, r10: 2650, r12: 2999, xkm: 12, xhr: 150 },
    ertiga:  { ow: 22, rt: 15, min: 1700, air: 1100, r2: 2000, r4: 2500, r6: 3000, r8: 3500, r10: 4000, r12: 4500, xkm: 15, xhr: 200 },
    crysta:  { ow: 30, rt: 20, min: 2000, air: 1400, r2: 3000, r4: 3600, r6: 4200, r8: 4800, r10: 5400, r12: 6000, xkm: 20, xhr: 300 },
    hycross: { ow: 35, rt: 25, min: 2500, air: 1700, r2: 3700, r4: 4400, r6: 5100, r8: 5800, r10: 6500, r12: 7200, xkm: 25, xhr: 350 },
    tempo:   { ow: 35, rt: 35, min: 3500, air: 2200 }
  },
  trip: { minKmDay: 250, allowance: 300, stopPct: 15 },   // stopPct = extra % per stop on one-way trips
  // starting one-way fares shown on the route pages
  routes: {
    "Jaipur": {"sedan": 3900, "ertiga": 5400, "crysta": 6700, "hycross": 8100, "tempo": 9800},
    "Agra": {"sedan": 3200, "ertiga": 4500, "crysta": 5600, "hycross": 6800, "tempo": 8200},
    "Shimla": {"sedan": 5000, "ertiga": 7000, "crysta": 8800, "hycross": 10600, "tempo": 12800},
    "Manali": {"sedan": 7500, "ertiga": 10500, "crysta": 13000, "hycross": 15600, "tempo": 19000},
    "Haridwar": {"sedan": 3100, "ertiga": 4300, "crysta": 5400, "hycross": 6500, "tempo": 7900},
    "Rishikesh": {"sedan": 3400, "ertiga": 4700, "crysta": 5900, "hycross": 7100, "tempo": 8500},
    "Dehradun": {"sedan": 4200, "ertiga": 5900, "crysta": 7300, "hycross": 8800, "tempo": 10700},
    "Nainital": {"sedan": 4200, "ertiga": 5900, "crysta": 7300, "hycross": 8800, "tempo": 10700},
    "Chandigarh": {"sedan": 3500, "ertiga": 4900, "crysta": 6100, "hycross": 7400, "tempo": 8900},
    "Amritsar": {"sedan": 6300, "ertiga": 8900, "crysta": 11000, "hycross": 13200, "tempo": 16000},
    "Vaishno Devi": {"crysta": 14000, "hycross": 16800, "tempo": 20000}
  },
  contact: {
    phone: '+91 96506 94549',
    phone2: '+91 83687 10399',
    landline: '011-4505 4201',
    wa: '919650694549',
    email: 'info@InnovaHycrossTaxi.com',
    address: 'RZA-A-1/108 Vijay Enclave, Near Nav Gyan Deep Public School, New Delhi – 110045'
  },
  banner: { on: false, text: '' },
  reviews: [
    { n: 'Rohit S.', l: 'Delhi → Jaipur', r: 5, t: 'Booked an Innova Hycross for our Jaipur trip — spotless car, and the driver was punctual and careful on the highway. Fare matched exactly what we were quoted.' },
    { n: 'Meera K.', l: 'Airport Transfer', r: 5, t: 'Needed an early 4 AM airport drop and the cab was outside on time. Clean car, GPS tracking gave my family peace of mind.' },
    { n: 'Arjun P.', l: 'Corporate Cab', r: 5, t: "We use them for our office's monthly corporate cab needs — reliable billing, same driver every week, never a delay." },
    { n: 'Simran K.', l: 'Chardham Yatra', r: 5, t: 'Travelled with elderly parents for Haridwar — driver was patient, took breaks when needed, and the Innova Hycross was very comfortable for the hills.' }
  ]
};

(function () {
  var D = window.IHT_DEFAULTS;
  var LIVE = !!(window.IHT_WORKER_URL && window.IHT_WORKER_URL.indexOf('YOUR-SUBDOMAIN') === -1);
  var CACHE_KEY = 'iht_cfg_v1';

  function isObj(x) { return x && typeof x === 'object' && !Array.isArray(x); }
  function merge(base, over) {            // deep merge; arrays are replaced
    if (!isObj(over)) return base;
    var out = {};
    Object.keys(base).forEach(function (k) { out[k] = base[k]; });
    Object.keys(over).forEach(function (k) {
      out[k] = (isObj(base[k]) && isObj(over[k])) ? merge(base[k], over[k]) : over[k];
    });
    return out;
  }
  function get(obj, path) {
    return path.split('.').reduce(function (o, k) { return o == null ? undefined : o[k]; }, obj);
  }
  function inr(n) { return '₹' + Number(n).toLocaleString('en-IN'); }
  function digits(s) { return String(s || '').replace(/[^\d+]/g, ''); }

  // Format a value for a data-cfg element: data-fmt = inr (default for numbers) | num | text
  function fmt(val, how) {
    if (val === undefined || val === null || val === '') return null;
    if (how === 'num') return Number(val).toLocaleString('en-IN');
    if (how === 'text' || typeof val !== 'number') return String(val);
    return inr(val);
  }

  // Swap any default contact text/link on the page for the configured value
  function applyContact(c) {
    var d = D.contact;
    var pairs = [['phone', d.phone, c.phone], ['phone2', d.phone2, c.phone2], ['landline', d.landline, c.landline], ['email', d.email, c.email]];
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var node, nodes = [];
    while ((node = walker.nextNode())) nodes.push(node);
    nodes.forEach(function (t) {
      var v = t.nodeValue, o = v;
      pairs.forEach(function (p) { if (p[2] && p[1] !== p[2] && v.indexOf(p[1]) !== -1) v = v.split(p[1]).join(p[2]); });
      if (v !== o) t.nodeValue = v;
    });
    document.querySelectorAll('a[href]').forEach(function (a) {
      var h = a.getAttribute('href'), o = h;
      pairs.forEach(function (p) {
        if (!p[2] || p[1] === p[2]) return;
        if (p[0] === 'email') { h = h.split('mailto:' + d.email).join('mailto:' + c.email); }
        else { h = h.split('tel:' + digits(p[1])).join('tel:' + digits(p[2])); }
      });
      if (c.wa && c.wa !== d.wa) h = h.split('wa.me/' + d.wa).join('wa.me/' + digits(c.wa).replace('+', ''));
      if (h !== o) a.setAttribute('href', h);
    });
  }

  function applyBanner(b) {
    var el = document.getElementById('iht-banner');
    if (!b || !b.on || !b.text) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement('div');
      el.id = 'iht-banner';
      el.setAttribute('role', 'status');
      el.style.cssText = 'background:linear-gradient(120deg,#3B7BE0,#8DBBFF 50%,#3B7BE0);color:#070B14;font:700 14px/1.4 "DM Sans",system-ui,sans-serif;text-align:center;padding:9px 16px;position:relative;z-index:1001';
      document.body.insertBefore(el, document.body.firstChild);
    }
    el.textContent = b.text;               // plain text only — never HTML
  }

  function apply(cfg) {
    window.IHT_CFG = cfg;
    document.querySelectorAll('[data-cfg]').forEach(function (el) {
      var out = fmt(get(cfg, el.getAttribute('data-cfg')), el.getAttribute('data-fmt'));
      if (out !== null) el.textContent = out;
    });
    applyContact(cfg.contact || {});
    applyBanner(cfg.banner);
    if (typeof window.IHT_onConfig === 'function') { try { window.IHT_onConfig(cfg); } catch (e) { console.error(e); } }
    document.dispatchEvent(new CustomEvent('iht:config', { detail: cfg }));
  }
  window.IHT_applyConfig = apply;
  window.IHT_fmtTokens = function (str) {   // "{{v.sedan.r8}}" → "₹2,299"
    return String(str).replace(/\{\{([\w. ]+)\}\}/g, function (m, p) { var o = fmt(get(window.IHT_CFG || D, p)); return o === null ? m : o; });
  };

  var cfg = D, cached = null;
  try { cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) {}
  if (cached) cfg = merge(D, cached);
  window.IHT_CFG = cfg;

  function start() {
    apply(window.IHT_CFG);
    if (!LIVE) return;
    fetch(window.IHT_WORKER_URL + '/api/config', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.success) return;
        var fresh = merge(D, d.config || {});
        try { localStorage.setItem(CACHE_KEY, JSON.stringify(d.config || {})); } catch (e) {}
        apply(fresh);
      })
      .catch(function () {});
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
