/**
 * InnovaHycrossTaxi — Cloudflare Worker (adapted from the BRG CABS worker v5.7)
 *
 * Powers: places autocomplete, distance, WhatsApp OTP, Razorpay orders/verification, booking alerts.
 * Deploy as a NEW worker on InnovaHycrossTaxi's own Cloudflare account, then put its URL in
 * index.html → window.WORKER_URL. Until then the site runs in "direct mode" (Google key in the
 * browser + WhatsApp confirmation, no OTP / online payment).
 *
 * Secrets / vars to set (wrangler secret put …):
 *   ALLOWED_ORIGIN          https://innovahycrosstaxi.com,https://www.innovahycrosstaxi.com
 *   GOOGLE_MAPS_KEY         server key with Distance Matrix + Places API (New)
 *   WA_PHONE_NUMBER_ID, WA_ACCESS_TOKEN   WhatsApp Cloud API (Innova's own Meta app)
 *   WA_OTP_TEMPLATE_NAME, WA_ALERT_TEMPLATE_NAME, WA_TEMPLATE_LANG   approved template names
 *   ADMIN_PHONE             91XXXXXXXXXX that receives booking alerts
 *   RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET   Innova's Razorpay account
 *   GOOGLE_SCRIPT_URL       (optional) Apps Script web app for Sheet logging
 *   ADMIN_PASSWORD          password for admin.html (min 10 characters)
 *   KV binding  BOOKINGS
 */

function normalizePhone(raw) {
  let p = String(raw || '').replace(/\D/g, '');
  if (p.startsWith('0')) p = p.substring(1);
  if (!p.startsWith('91') && p.length === 10) p = '91' + p;
  if (!/^91\d{10}$/.test(p)) return null;
  return p;
}

async function generateOTP() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(1000 + (arr[0] % 9000));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // ── SECURITY FIX 1: Restrict CORS to allowed origin only ──
    // ALLOWED_ORIGIN may list several origins, comma-separated (e.g. with and without www)
    const allowedList = (env.ALLOWED_ORIGIN || 'https://innovahycrosstaxi.com,https://www.innovahycrosstaxi.com')
      .split(',').map(o => o.trim().toLowerCase()).filter(Boolean);
    const reqOrigin = (request.headers.get('Origin') || '').toLowerCase();
    const allowedOrigin = allowedList.includes(reqOrigin) ? reqOrigin : allowedList[0];
    const corsHeaders = {
      'Access-Control-Allow-Origin':  allowedOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Booking-Sig',
      'Access-Control-Max-Age':       '86400',
      'Vary':                         'Origin',
    };

    const secHeaders = {
      'X-Frame-Options':        'SAMEORIGIN',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy':        'strict-origin-when-cross-origin',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...corsHeaders, ...secHeaders } });
    }

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { ...corsHeaders, ...secHeaders, 'Content-Type': 'application/json' },
      });

    // ── SECURITY FIX 3: Verify HMAC signature on notify endpoints ──
    // Frontend computes HMAC(sessionToken, bookingId) and sends as X-Booking-Sig.
    // Worker looks up session token from KV using the phone, then re-verifies.
    const verifyBookingHmac = async (bookingId, phone, incomingSig) => {
      if (!env.BOOKINGS || !incomingSig) return false;
      const normalizedPhone = normalizePhone(phone);
      if (!normalizedPhone) return false;
      const storedToken = await env.BOOKINGS.get(`session:${normalizedPhone}`).catch(() => null);
      if (!storedToken) return false;
      const enc       = new TextEncoder();
      const key       = await crypto.subtle.importKey('raw', enc.encode(storedToken), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const sigBuf    = await crypto.subtle.sign('HMAC', key, enc.encode(String(bookingId)));
      const expected  = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
      return expected === incomingSig;
    };

    const sendTemplateWhatsApp = async (toPhone, templateName, langCode, components) => {
      const phoneId = env.WA_PHONE_NUMBER_ID;
      const token   = env.WA_ACCESS_TOKEN;
      if (!phoneId || !token) return null;

      const normalized = normalizePhone(toPhone);
      if (!normalized) return null;

      const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: '+' + normalized,
          type: 'template',
          template: {
            name: templateName,
            language: { code: langCode || 'en' },
            components: components || [],
          },
        })
      });
      return res.json();
    };

    // ── OPTION C FIX 1: Reusable IP-based rate limiter ──
    const rateLimit = async (key, maxHits, windowSecs) => {
      if (!env.BOOKINGS) return false; // skip in dev
      const rlKey = `rl:${key}`;
      const raw   = await env.BOOKINGS.get(rlKey).catch(() => null);
      const hits  = raw ? parseInt(raw, 10) : 0;
      if (hits >= maxHits) return true; // blocked
      await env.BOOKINGS.put(rlKey, String(hits + 1), { expirationTtl: windowSecs }).catch(err => console.error('Worker operation failed:', err));
      return false;
    };
    const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';

    try {
      const path = url.pathname;

      if (path === '/') {
        return json({ success: true, message: 'InnovaHycrossTaxi API Online.' });
      }

      // ══════════════════════════════════════════════════════════════════════
      // SITE SETTINGS + ADMIN PANEL
      //   GET  /api/config            public — rates, contact, banner, reviews
      //   POST /api/admin/login       { password } → { token }  (secret ADMIN_PASSWORD)
      //   POST /api/admin/logout
      //   POST /api/admin/config      Bearer token — save settings
      //   GET  /api/admin/bookings    Bearer token — latest bookings
      // ══════════════════════════════════════════════════════════════════════
      if (path === '/api/config' && request.method === 'GET') {
        const raw = env.BOOKINGS ? await env.BOOKINGS.get('site:config').catch(() => null) : null;
        let config = {};
        try { config = raw ? JSON.parse(raw) : {}; } catch (_) { config = {}; }
        return new Response(JSON.stringify({ success: true, config }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' }
        });
      }

      const adminAuth = async () => {
        const h = request.headers.get('Authorization') || '';
        const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
        if (!tok || tok.length < 40 || !env.BOOKINGS) return false;
        const ok = await env.BOOKINGS.get(`admin:${tok}`).catch(() => null);
        return ok ? tok : false;
      };
      const safeEqual = (a, b) => {
        a = String(a); b = String(b);
        let diff = a.length ^ b.length;
        for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
        return diff === 0;
      };

      if (path === '/api/admin/login' && request.method === 'POST') {
        if (!env.ADMIN_PASSWORD || String(env.ADMIN_PASSWORD).length < 10) return json({ success: false, message: 'Admin password not set on the worker (min 10 characters).' }, 500);
        if (await rateLimit(`admin-login:${clientIP}`, 5, 900)) return json({ success: false, message: 'Too many attempts. Try again in 15 minutes.' }, 429);
        const body = await request.json().catch(() => ({}));
        if (!safeEqual(body.password || '', env.ADMIN_PASSWORD)) return json({ success: false, message: 'Wrong password.' }, 401);
        const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
        const token = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        await env.BOOKINGS.put(`admin:${token}`, '1', { expirationTtl: 43200 });   // 12 hours
        return json({ success: true, token, expiresIn: 43200 });
      }

      if (path === '/api/admin/logout' && request.method === 'POST') {
        const tok = await adminAuth();
        if (tok) await env.BOOKINGS.delete(`admin:${tok}`).catch(() => {});
        return json({ success: true });
      }

      if (path === '/api/admin/config' && request.method === 'POST') {
        if (!(await adminAuth())) return json({ success: false, message: 'Please log in again.' }, 401);
        const text = await request.text();
        if (text.length > 60000) return json({ success: false, message: 'Settings too large.' }, 413);
        let body; try { body = JSON.parse(text); } catch (_) { return json({ success: false, message: 'Invalid data.' }, 400); }
        const cfg = sanitizeConfig(body && body.config);
        cfg.updatedAt = new Date().toISOString();
        await env.BOOKINGS.put('site:config', JSON.stringify(cfg));
        return json({ success: true, config: cfg });
      }

      if (path === '/api/admin/bookings' && request.method === 'GET') {
        if (!(await adminAuth())) return json({ success: false, message: 'Please log in again.' }, 401);
        let keys = [];
        try { keys = JSON.parse((await env.BOOKINGS.get('bookings:index')) || '[]'); } catch (_) { keys = []; }
        keys = keys.slice(0, 100);
        const rows = await Promise.all(keys.map(async k => {
          const [b, pay] = await Promise.all([
            env.BOOKINGS.get(k).catch(() => null),
            env.BOOKINGS.get('payment:' + k).catch(() => null)
          ]);
          try { const o = JSON.parse(b || '{}'); o.payment = pay ? JSON.parse(pay) : null; return o; } catch (_) { return null; }
        }));
        const bookings = rows.filter(Boolean).sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
        return json({ success: true, bookings });
      }

      // ══════════════════════════════════════════════════════════════════════
      // 1. SEND OTP (Authentication Layer — WhatsApp OTP template)
      // ══════════════════════════════════════════════════════════════════════
      if (path === '/api/otp/send' && request.method === 'POST') {
        const body  = await request.json();
        const phone = normalizePhone(body.phone);

        if (!phone) return json({ success: false, error: 'Invalid phone format' }, 400);

        if (env.BOOKINGS) {
          const rlKey = `ratelimit:otp:${phone}`;
          const rl    = await env.BOOKINGS.get(rlKey).catch(() => null);
          if (rl) return json({ success: false, error: 'Wait 60 seconds' }, 429);
          await env.BOOKINGS.put(rlKey, '1', { expirationTtl: 60 }).catch(err => console.error('Worker operation failed:', err));
        }

        const otp          = await generateOTP();
        const templateName = env.WA_OTP_TEMPLATE_NAME || 'innovahycross_otp';
        const langCode     = env.WA_TEMPLATE_LANG     || 'en';

        if (env.BOOKINGS) {
          await env.BOOKINGS.put(`otp:${phone}`, otp, { expirationTtl: 300 }).catch(err => console.error('Worker operation failed:', err));
        }

        const components = [
          { type: 'body', parameters: [{ type: 'text', text: String(otp) }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: String(otp) }] }
        ];

        const waResult = await sendTemplateWhatsApp(phone, templateName, langCode, components);
        if (waResult?.error) return json({ success: false, error: waResult.error.message }, 502);

        return json({ success: true, message: 'OTP sent' });
      }

      // ══════════════════════════════════════════════════════════════════════
      // 1b. VERIFY OTP
      // ══════════════════════════════════════════════════════════════════════
      if (path === '/api/otp/verify' && request.method === 'POST') {
        const body  = await request.json();
        const phone = normalizePhone(body.phone);
        const otp   = String(body.otp || '').trim();

        if (!phone || !otp) return json({ success: false, error: 'Missing parameters' }, 400);

        const stored = env.BOOKINGS ? await env.BOOKINGS.get(`otp:${phone}`).catch(() => null) : null;
        if (!stored) return json({ success: false, error: 'OTP expired' }, 400);
        if (stored !== otp) return json({ success: false, error: 'Invalid OTP' }, 400);

        await env.BOOKINGS.delete(`otp:${phone}`).catch(err => console.error('Worker operation failed:', err));
        // ── SECURITY FIX 2: Use cryptographically secure session token ──
        const sessionToken = crypto.randomUUID();
        await env.BOOKINGS.put(`session:${phone}`, sessionToken, { expirationTtl: 600 }).catch(err => console.error('Worker operation failed:', err));

        return json({ success: true, verified: true, sessionToken });
      }

      // ══════════════════════════════════════════════════════════════════════
      // 2. DISTANCE MATRIX
      // ══════════════════════════════════════════════════════════════════════
      if (path === '/api/distance' && request.method === 'GET') {
        if (await rateLimit(`dist:${clientIP}`, 30, 60)) return json({ success: false, error: 'Too many requests — try again in a minute' }, 429);
        const origin_place = url.searchParams.get('origin');
        const destination  = url.searchParams.get('destination');
        if (!origin_place || !destination) return json({ success: false, error: 'Missing parameters' }, 400);

        const mapsRes = await fetch(`https://maps.googleapis.com/maps/api/distancematrix/json?origins=${encodeURIComponent(origin_place)}&destinations=${encodeURIComponent(destination)}&mode=driving&units=metric&key=${env.GOOGLE_MAPS_KEY}`);
        const mapsData = await mapsRes.json();

        if (mapsData.status !== 'OK') return json({ success: false, error: mapsData.status }, 502);
        const element = mapsData.rows[0]?.elements[0];
        if (!element || element.status !== 'OK') return json({ success: false, error: 'Route not found' }, 404);

        return json({ success: true, distanceText: element.distance.text, distanceKm: Math.ceil(element.distance.value / 1000), durationText: element.duration.text, durationMins: Math.ceil(element.duration.value / 60) });
      }

      // ══════════════════════════════════════════════════════════════════════
      // 3. PLACES AUTOCOMPLETE
      // ══════════════════════════════════════════════════════════════════════
      if (path === '/api/places' && request.method === 'GET') {
        if (await rateLimit(`places:${clientIP}`, 30, 60)) return json({ success: false, error: 'Too many requests — try again in a minute' }, 429);
        const input = url.searchParams.get('input');
        if (!input || input.trim().length < 2) return json({ success: false, predictions: [] });

        const placesRes = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': env.GOOGLE_MAPS_KEY, 'X-Goog-FieldMask': 'suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat' },
          body: JSON.stringify({ input, includedRegionCodes: ['IN'], languageCode: 'en' }),
        });
        const placesData = await placesRes.json();

        const predictions = (placesData.suggestions || []).map(item => ({
          place_id:    item.placePrediction?.placeId || '',
          description: item.placePrediction?.text?.text || '',
          main_text:   item.placePrediction?.structuredFormat?.mainText?.text || item.placePrediction?.text?.text || '',
          secondary:   item.placePrediction?.structuredFormat?.secondaryText?.text || '',
        })).slice(0, 8);

        return json({ success: true, predictions });
      }

      // ══════════════════════════════════════════════════════════════════════
      // 4. CREATE RAZORPAY ORDER
      // ══════════════════════════════════════════════════════════════════════
      if (path === '/api/payment/order' && request.method === 'POST') {
        if (await rateLimit(`order:${clientIP}`, 5, 60)) return json({ success: false, error: 'Too many payment attempts — please wait a minute' }, 429);
        const { amount, bookingId, notes } = await request.json();
        if (!amount || amount < 100) return json({ success: false, error: 'Invalid amount' }, 400);

        // ── OPTION C FIX 2: Duplicate booking protection (idempotency) ──
        if (bookingId && env.BOOKINGS) {
          const existingOrder = await env.BOOKINGS.get(`pending_order:${bookingId}`).catch(() => null);
          if (existingOrder) {
            const parsed = JSON.parse(existingOrder);
            return json({ success: true, ...parsed, duplicate: true });
          }
        }

        const credentials = btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`);
        const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
          method:  'POST',
          headers: { 'Authorization': `Basic ${credentials}`, 'Content-Type': 'application/json' },
          body:    JSON.stringify({ amount: Math.round(amount * 100), currency: 'INR', receipt: bookingId || `IHT${Date.now()}`, notes: notes || {} }),
        });
        const rzpData = await rzpRes.json();
        if (rzpData.error) return json({ success: false, error: rzpData.error.description }, 502);

        // Store order for idempotency — expires in 10 minutes
        const orderPayload = { orderId: rzpData.id, amount: rzpData.amount, currency: rzpData.currency, key_id: env.RAZORPAY_KEY_ID };
        if (bookingId && env.BOOKINGS) {
          await env.BOOKINGS.put(`pending_order:${bookingId}`, JSON.stringify(orderPayload), { expirationTtl: 600 }).catch(err => console.error('KV store order failed:', err));
        }

        return json({ success: true, ...orderPayload });
      }

      // ══════════════════════════════════════════════════════════════════════
      // 5. VERIFY RAZORPAY PAYMENT
      // ══════════════════════════════════════════════════════════════════════
      if (path === '/api/payment/verify' && request.method === 'POST') {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = await request.json();
        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) return json({ success: false, error: 'Missing fields' }, 400);

        const encoder   = new TextEncoder();
        const keyData   = encoder.encode(env.RAZORPAY_KEY_SECRET);
        const msgData   = encoder.encode(`${razorpay_order_id}|${razorpay_payment_id}`);
        const cryptoKey = await crypto.subtle.importKey('raw', keyData, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        const sigBuf    = await crypto.subtle.sign('HMAC', cryptoKey, msgData);
        const expected  = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('');

        if (expected === razorpay_signature) return json({ success: true, verified: true, payment_id: razorpay_payment_id });
        return json({ success: false, error: 'Signature failure' }, 400);
      }

      // ══════════════════════════════════════════════════════════════════════
      // 6. BOOKING NOTIFICATION (Dynamic Route, Date, Time & Customer Phone)
      // ══════════════════════════════════════════════════════════════════════
      if (path === '/api/booking/notify' && request.method === 'POST') {
        const { booking } = await request.json();
        if (!booking || !booking.id) return json({ success: false, error: 'Invalid data' }, 400);

        // ── Auth: verify HMAC signature ──
        const incomingSig = request.headers.get('X-Booking-Sig') || '';
        const isValid = await verifyBookingHmac(booking.id, booking.phone, incomingSig);
        if (!isValid) return json({ success: false, error: 'Unauthorized' }, 401);

        const results = { stored: false, sheet: false, adminNotified: false, customerNotified: false };

        if (env.BOOKINGS) {
          await env.BOOKINGS.put(booking.id, JSON.stringify({ ...booking, timestamp: new Date().toISOString() }), { expirationTtl: 7776000 }).then(() => results.stored = true).catch(err => console.error('Worker operation failed:', err));
          // keep a newest-first list of the last 300 booking IDs for the admin panel
          try {
            const idx = JSON.parse((await env.BOOKINGS.get('bookings:index')) || '[]').filter(x => x !== booking.id);
            idx.unshift(booking.id);
            await env.BOOKINGS.put('bookings:index', JSON.stringify(idx.slice(0, 300)));
          } catch (e) { console.error('index update failed', e); }
        }

        if (env.GOOGLE_SCRIPT_URL) {
          await fetch(env.GOOGLE_SCRIPT_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'booking_notify', booking }) }).then(() => results.sheet = true).catch(err => console.error('Worker operation failed:', err));
        }

        const alertTemplate = env.WA_ALERT_TEMPLATE_NAME || 'innovahycross_alert';
        const langCode      = env.WA_TEMPLATE_LANG       || 'en';

        const formattedRoute = `${booking.pickup || booking.from} to ${booking.drop || booking.to}`;
        const formattedMetrics = `Fare: ₹${booking.totalFare || booking.fare || 0} | Date: ${booking.date || ''} ${booking.time || ''}`;
        const identityString = `${booking.name || 'Passenger'} (+91${String(booking.phone || '').replace(/^(91|\+91)/, '')})`;

        const components = [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: String(booking.id), parameter_name: 'booking_id' },
              { type: 'text', text: identityString, parameter_name: 'customer_name' },
              { type: 'text', text: formattedRoute, parameter_name: 'trip_route' },
              { type: 'text', text: formattedMetrics, parameter_name: 'fare_metrics' }
            ]
          }
        ];

        if (env.ADMIN_PHONE) {
          await sendTemplateWhatsApp(env.ADMIN_PHONE, alertTemplate, langCode, components).then(() => results.adminNotified = true).catch(err => console.error('Worker operation failed:', err));
        }
        if (booking.phone) {
          await sendTemplateWhatsApp(booking.phone, alertTemplate, langCode, components).then(() => results.customerNotified = true).catch(err => console.error('Worker operation failed:', err));
        }

        return json({ success: true, ...results });
      }

      // ══════════════════════════════════════════════════════════════════════
      // 7. PAYMENT NOTIFICATION (Dynamic Route, Date, Time & Customer Phone)
      // ══════════════════════════════════════════════════════════════════════
      if (path === '/api/payment/notify' && request.method === 'POST') {
        const body = await request.json();
        const { bookingId, paymentId, amount, totalFare, balance, name, phone, route, dateTime } = body;

        if (!bookingId || !paymentId) return json({ success: false, error: 'Missing relation keys' }, 400);

        // ── Auth: verify HMAC signature ──
        const incomingSig = request.headers.get('X-Booking-Sig') || '';
        const isPayValid = await verifyBookingHmac(bookingId, phone, incomingSig);
        if (!isPayValid) return json({ success: false, error: 'Unauthorized' }, 401);

        const results = { stored: false, adminNotified: false, customerNotified: false };

        if (env.BOOKINGS) {
          await env.BOOKINGS.put('payment:' + bookingId, JSON.stringify({ ...body, timestamp: new Date().toISOString() }), { expirationTtl: 7776000 }).catch(err => console.error('Worker operation failed:', err));
        }

        let bk = { pickup: '', drop: '', from: '', to: '', name: 'Passenger', phone: '', date: '', time: '' };
        if (env.BOOKINGS) {
          try {
            const cachedData = await env.BOOKINGS.get(bookingId);
            if (cachedData) bk = { ...bk, ...JSON.parse(cachedData) };
          } catch (err) {}
        }

        const alertTemplate = env.WA_ALERT_TEMPLATE_NAME || 'innovahycross_alert';
        const langCode      = env.WA_TEMPLATE_LANG       || 'en';

        const finalPhone = phone || bk.phone || '';
        const finalName = name || bk.name || 'Passenger';
        const identityString = `${finalName} (+91${String(finalPhone).replace(/^(91|\+91)/, '')})`;

        let finalRoute = route || '';
        if (!finalRoute) {
          const start = bk.pickup || bk.from || 'N/A';
          const end = bk.drop || bk.to || 'N/A';
          finalRoute = `${start} to ${end}`;
        }

        let finalTiming = dateTime || '';
        if (!finalTiming) {
          finalTiming = `${bk.date || ''} ${bk.time || ''}`.trim() || 'N/A';
        }

        const formattedMetrics = `Paid: ₹${amount} | Due: ₹${balance} | Trip Timing: ${finalTiming}`;

        const components = [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: String(bookingId), parameter_name: 'booking_id' },
              { type: 'text', text: identityString, parameter_name: 'customer_name' },
              { type: 'text', text: finalRoute, parameter_name: 'trip_route' },
              { type: 'text', text: formattedMetrics, parameter_name: 'fare_metrics' }
            ]
          }
        ];

        if (env.ADMIN_PHONE) {
          await sendTemplateWhatsApp(env.ADMIN_PHONE, alertTemplate, langCode, components).then(() => results.adminNotified = true).catch(err => console.error('Worker operation failed:', err));
        }
        const targetCustomerPhone = finalPhone;
        if (targetCustomerPhone) {
          await sendTemplateWhatsApp(targetCustomerPhone, alertTemplate, langCode, components).then(() => results.customerNotified = true).catch(err => console.error('Worker operation failed:', err));
        }

        return json({ success: true, ...results });
      }

      return json({ success: false, error: 'Not found' }, 404);
    } catch (err) {
      return json({ success: false, error: 'Server Operational Error' }, 500);
    }
  }
};

// ── Admin settings: keep only known fields, numbers in range, plain short text ──
function sanitizeConfig(c) {
  c = (c && typeof c === 'object') ? c : {};
  const num = (x, lo, hi) => { const n = Number(x); return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n * 100) / 100 : undefined; };
  const txt = (x, max) => (typeof x === 'string' ? x.replace(/[<>]/g, '').trim().slice(0, max) : undefined);
  const out = { v: {}, trip: {}, routes: {}, contact: {}, banner: {}, reviews: [] };
  const VK = ['sedan', 'ertiga', 'crysta', 'hycross', 'tempo'];
  const VF = { ow: [1, 500], rt: [1, 500], min: [0, 100000], air: [0, 100000], r2: [0, 100000], r4: [0, 100000], r6: [0, 100000], r8: [0, 100000], r10: [0, 100000], r12: [0, 100000], xkm: [0, 500], xhr: [0, 10000] };
  for (const k of VK) {
    const src = (c.v && c.v[k]) || {}; const o = {};
    for (const f in VF) { const n = num(src[f], VF[f][0], VF[f][1]); if (n !== undefined) o[f] = n; }
    if (Object.keys(o).length) out.v[k] = o;
  }
  if (c.trip) {
    const a = num(c.trip.minKmDay, 1, 1000), b = num(c.trip.allowance, 0, 10000);
    if (a !== undefined) out.trip.minKmDay = a; if (b !== undefined) out.trip.allowance = b;
    const sp = num(c.trip.stopPct, 0, 100); if (sp !== undefined) out.trip.stopPct = sp;
  }
  if (c.routes && typeof c.routes === 'object') {
    for (const place of Object.keys(c.routes).slice(0, 60)) {
      const p = txt(place, 40); if (!p) continue; const o = {};
      for (const k of VK) { const n = num(c.routes[place] && c.routes[place][k], 0, 1000000); if (n !== undefined) o[k] = n; }
      if (Object.keys(o).length) out.routes[p] = o;
    }
  }
  const ct = c.contact || {};
  for (const [f, max] of [['phone', 20], ['phone2', 20], ['landline', 20], ['wa', 15], ['email', 80], ['address', 200]]) {
    const t = txt(ct[f], max); if (t) out.contact[f] = f === 'wa' ? t.replace(/\D/g, '') : t;
  }
  out.banner = { on: !!(c.banner && c.banner.on), text: txt(c.banner && c.banner.text, 200) || '' };
  if (Array.isArray(c.reviews)) {
    out.reviews = c.reviews.slice(0, 30).map(r => ({
      n: txt(r && r.n, 40) || 'Customer', l: txt(r && r.l, 50) || '', r: Math.max(1, Math.min(5, parseInt(r && r.r, 10) || 5)), t: txt(r && r.t, 400) || ''
    })).filter(r => r.t);
  }
  return out;
}
