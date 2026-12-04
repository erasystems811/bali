// Bali reservations app: WhatsApp webhook + reservation form + enquiry chat + staff dashboard. One process, one database.
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('path');
const { Pool } = require('pg');
const { loadSettings, makeTime, normalizePhone, naira } = require('./lib/core');
const { createWa } = require('./lib/wa');
const { createPayments } = require('./lib/payments');
const { createResv } = require('./lib/resv');
const { createEnquiry } = require('./lib/enquiry');
const { createReminders } = require('./lib/reminders');
const pages = require('./views/pages');
const flow = require('./lib/flow');
const { createFlowEndpoint } = require('./lib/flowendpoint');
const { decryptRequest, encryptResponse } = require('./lib/flowcrypto');

async function http(method, url, { headers, body, timeoutMs } = {}) {
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs || 25000) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  if (!res.ok) { const err = new Error(`HTTP ${res.status} ${url}`); err.body = json || text; throw err; }
  return json;
}

function buildApp(ctx) {
  const { pool, env } = ctx;
  const wa = createWa(ctx);
  const ps = createPayments(ctx); // Monnify when its keys are set, otherwise Paystack
  const resv = createResv(ctx, wa, ps);
  const enquiry = createEnquiry(ctx, resv);
  const flowEndpoint = createFlowEndpoint(ctx, resv);
  const reminders = createReminders(ctx, wa, resv);
  const base = () => (env.APP_BASE_URL || '').replace(/\/$/, '');

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '200kb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(session({
    secret: env.SESSION_SECRET || 'dev-secret', resave: false, saveUninitialized: false,
    cookie: { httpOnly: true, secure: env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 1000 * 60 * 60 * 12 },
  }));
  app.use('/assets', express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

  // tiny in-memory rate limiter for public POSTs
  const hits = new Map();
  const limited = (key, max, windowMs) => {
    if (ctx.noRateLimit) return false;
    const now = Date.now(); const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    arr.push(now); hits.set(key, arr); return arr.length > max;
  };
  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { console.error(e); if (!res.headersSent) res.status(500).json({ error: 'Something went wrong' }); });

  app.get('/health', (req, res) => res.json({ ok: true }));
  app.get('/', (req, res) => res.redirect('/dashboard/'));

  // ===================== WhatsApp webhook =====================
  app.get('/webhook/whatsapp', (req, res) => {
    if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === env.META_WEBHOOK_VERIFY_TOKEN) return res.status(200).send(String(req.query['hub.challenge']));
    res.sendStatus(403);
  });

  async function sendForm(S, phone, token, { intro, nameInit, short, noImage } = {}) {
    const askUrl = `${base()}/c/${await resv.sessionShort(phone)}`;
    return wa.sendFlow(phone, {
      // short = the guest tapped "Reserve a table" on the web chat and is about to land in WhatsApp: a compact message with the button right there
      image: (short || noImage) ? null : (S.welcome_image_url || `${base()}/assets/welcome-flow.jpg`),
      body: short ? 'Your reservation form is ready. Tap TAP HERE TO RESERVE below to open it.' : `${intro ? intro + '\n\n' : ''}${S.welcome_text}\n\nQuestions? Chat with us:\n${askUrl}`,
      cta: 'TAP HERE TO RESERVE', flowId: S.flow_id, token: `bali-${token}`,
      data: flow.flowData(S, { intro: intro || '', nameInit, phoneInit: `+${phone}` }),
    });
  }

  async function welcomeCard(S, phone) {
    const token = await resv.sessionToken(phone);
    if (S.flow_id) {
      const { rows: w } = await pool.query('select welcomed_at from web_sessions where token=$1', [token]);
      await pool.query('update web_sessions set welcomed_at = now(), last_seen = now() where token=$1', [token]);
      if (w[0]?.welcomed_at && Date.now() - new Date(w[0].welcomed_at).getTime() < 90000) return; // ignore rapid repeat texts
      const { rows: c } = await pool.query('select name from contacts where phone_number=$1', [phone]);
      let formErr = null;
      for (const noImage of [false, false, true]) { // Meta sometimes cannot fetch the picture in time: try again, then send the same form message without the picture
        try { return await sendForm(S, phone, token, { nameInit: c[0]?.name || '', noImage }); } catch (e) {
          formErr = e; console.error('form message failed' + (noImage ? ' (no picture)' : '') + ':', JSON.stringify((e && e.body) || e.message));
          await new Promise((r) => setTimeout(r, ctx.retryDelayMs === undefined ? 900 : ctx.retryDelayMs));
        }
      }
      {
        const e = formErr; // The WhatsApp form message could not be delivered at all: never leave the guest without a reply
        console.error('sending links instead:', JSON.stringify((e && e.body) || e.message));
        const askShort = `${base()}/c/${await resv.sessionShort(phone)}`;
        return wa.send(phone, `${S.welcome_text}\n\nReserve your table here:\n${base()}/reserve/${token}\n\nQuestions? Chat with us:\n${askShort}`, 'your reservation links', { reply: true });
      }
    }
    const formUrl = `${base()}/reserve/${token}`;
    const askUrl = `${base()}/c/${await resv.sessionShort(phone)}`;
    const { rows } = await pool.query('select welcomed_at from web_sessions where token=$1', [token]);
    const recent = rows[0]?.welcomed_at && Date.now() - new Date(rows[0].welcomed_at).getTime() < 12 * 3600000;
    await pool.query('update web_sessions set welcomed_at = now(), last_seen = now() where token=$1', [token]);
    if (recent) {
      await wa.send(phone, `Table reservation: ${formUrl}\nEnquiries: ${askUrl}`, 'your reservation links', { reply: true });
      return;
    }
    await wa.sendCta(phone, {
      image: S.welcome_image_url || `${base()}/assets/welcome-flow.jpg`,
      body: `${S.welcome_text}\n\nQuestions? Chat with us:\n${askUrl}`,
      button: 'TAP HERE TO RESERVE',
      url: formUrl,
    });
  }

  app.post('/webhook/whatsapp', (req, res) => {
    if (!env.BALI_FORWARD_SECRET || req.query.k !== env.BALI_FORWARD_SECRET) return res.sendStatus(200); // ignore strangers, never reveal
    res.sendStatus(200); // Meta needs a fast 200; process after
    (async () => {
      const S = await loadSettings(ctx);
      const handovers = resv.handoverNumbers(S);
      for (const entry of req.body?.entry || []) for (const ch of entry.changes || []) for (const m of ch.value?.messages || []) {
        const ins = await pool.query('insert into wa_inbound (msg_id) values ($1) on conflict do nothing returning msg_id', [m.id]);
        if (!ins.rows[0]) continue; // duplicate delivery
        const from = m.from;
        await wa.log(from, 'inbound', m.text?.body || `[${m.type}]`);
        await wa.flushQueue(from);
        if (handovers.includes(from)) continue; // the venue's own numbers never get the guest welcome
        if (m.type === 'interactive' && m.interactive?.type === 'nfm_reply') { await handleFormSubmission(S, from, m.interactive.nfm_reply); continue; }
        // "cancel" / "change" / "reschedule" texted to the bot: one tap-to-manage button, not the whole welcome
        if (m.text?.body && /\b(cancel|change|reschedule|re-schedule|move|modify|amend)\b/i.test(m.text.body) && (await resv.forGuest(from)).length) {
          await wa.sendCta(from, { body: 'You can see, change or cancel your reservation using the button below.', button: 'TAP TO MANAGE', url: `${base()}/m/${await resv.sessionShort(from)}` });
          continue;
        }
        await welcomeCard(S, from);
      }
    })().catch((e) => console.error('webhook error', e));
  });

  // A guest finished the native form inside WhatsApp.
  async function handleFormSubmission(S, from, nfm) {
    let r = {}; try { r = JSON.parse(nfm.response_json || '{}'); } catch (e) {}
    if (r.ref) { await resv.sendPendingConfirmation(String(r.ref), from); return; } // tapped Done: the guest's response bubble is already in the chat, so our confirmation lands right after it
    await wa.log(from, 'inbound', `[form] ${r.name || ''} ${r.date || ''} ${r.time || ''} ${r.guests || ''}`);
    const token = await resv.sessionToken(from);
    const T = makeTime(S);
    const out = await resv.createFromForm({ name: r.name, phone: r.phone, date: flow.normalizeDate(r.date, S), time: flow.normalizeTime(r.time), guests: r.guests }, from);
    if (!out.ok) {
      const msg = Object.values(out.errors || {})[0] || 'Something went wrong with that booking.';
      await sendForm(S, from, token, { intro: `Sorry: ${msg}`, nameInit: r.name });
      return;
    }
    if (out.status === 'pending_payment') {
      const { rows } = await pool.query('select * from reservations where ref=$1', [out.ref]);
      const rr = rows[0];
      await wa.sendCta(from, {
        body: `Almost done ${rr.guest_name.split(' ')[0]}. Here is your reservation:\n\n${resv.describe(rr, T)}\nRef: ${rr.ref}\n\nPay ${naira(out.amountKobo)} to confirm it. ${naira(S.reservation_fee_kobo)} of it is credited to your food and drinks order on the day.`,
        button: `PAY ${naira(out.amountKobo)}`.slice(0, 20), url: out.payUrl,
      });
    } // free reservations were confirmed (and the guest messaged) inside createFromForm
  }

  // The WhatsApp form talks to this (encrypted). Wrong key / garbage = 421 so Meta refreshes the key.
  let flowKey = null;
  const privateKey = () => { if (!flowKey) flowKey = env.FLOW_PRIVATE_KEY || (env.FLOW_PRIVATE_KEY_FILE ? require('fs').readFileSync(env.FLOW_PRIVATE_KEY_FILE, 'utf8') : null); return flowKey; };
  app.post('/flow/endpoint', async (req, res) => {
    let dec;
    try { dec = decryptRequest(req.body, privateKey()); } catch (e) { console.log(`[flow] 421 cannot decrypt (${e.message}); body keys: ${Object.keys(req.body || {}).join(',')}`); return res.sendStatus(421); }
    const d = dec.decrypted || {};
    console.log(`[flow] action=${d.action} screen=${d.screen || '-'} step=${(d.data && d.data.action) || '-'} version=${d.version || '-'} keys=${Object.keys(d.data || {}).join(',')}`);
    let out; const started = Date.now();
    try {
      // WhatsApp gives up on the form after about 10 seconds and leaves the guest on a spinner. Always answer before that.
      const slow = new Promise((resolve) => setTimeout(() => resolve({ __slow: true }), ctx.flowTimeoutMs || 8000));
      out = await Promise.race([flowEndpoint.handle(dec.decrypted), slow]);
      if (out && out.__slow) {
        console.error(`[flow] SLOW (> ${ctx.flowTimeoutMs || 8000}ms) step=${(d.data && (d.data.step || d.data.action)) || '-'}`);
        out = { screen: d.screen || 'RESERVE', data: { error_message: 'That took too long. Please try again.' } }; // stay where they are, nothing cleared
      }
      console.log(`[flow] -> ${out.screen || 'data'} in ${Date.now() - started}ms${out.data && out.data.error && out.data.error.trim() ? ' error: ' + out.data.error : ''}`);
    } catch (e) {
      console.error('flow endpoint error', e);
      out = { screen: 'RESERVE', data: { ...flow.flowData(await loadSettings(ctx), {}), has_error: true, error: 'Something went wrong on our side. Please try again.' } };
    }
    res.type('text/plain').send(encryptResponse(out, dec.aesKey, dec.iv));
  });

  // Monnify tells us a payment succeeded. The body is never trusted: we re-verify the payment with Monnify before confirming anything.
  app.post('/webhook/monnify', (req, res) => {
    res.sendStatus(200);
    const d = req.body && req.body.eventData;
    const ref = d && d.paymentReference;
    if (!ref || !/SUCCESS|COMPLETED|PAID/i.test(String((req.body && req.body.eventType) || '') + String(d.paymentStatus || ''))) return;
    (async () => {
      const { rows } = await pool.query('select * from reservations where paystack_ref=$1', [String(ref)]);
      if (rows[0]) await resv.confirmPayment(rows[0], { fromWebhook: true });
    })().catch((e) => console.error('monnify webhook error', e));
  });

  app.post('/webhook/paystack', (req, res) => {
    res.sendStatus(200);
    const ref = req.body?.event === 'charge.success' && req.body?.data?.reference;
    if (!ref) return;
    (async () => {
      const { rows } = await pool.query('select * from reservations where paystack_ref=$1', [ref]);
      if (rows[0]) await resv.confirmPayment(rows[0], { fromWebhook: true }); // re-verified with the provider, the webhook body is never trusted
    })().catch((e) => console.error('paystack webhook error', e));
  });

  // "Reserve a table" from anywhere on the web (enquiry chat, manage page): open the native WhatsApp form.
  // If the guest's 24h window is open we push the form into their WhatsApp chat first, then send them there.
  // If not, WhatsApp opens with "Table reservation" pre-typed; sending it makes the bot reply with the form.
  const waDigits = () => String(env.WHATSAPP_NUMBER || '2348140490247').replace(/\D/g, '');
  app.get('/go/:token/reserve', wrap(async (req, res) => {
    const s = await sessionFor(req.params.token);
    if (!s) return res.status(404).send(pages.notFound(env.WHATSAPP_NUMBER));
    const S = await loadSettings(ctx);
    if (!S.flow_id) return res.redirect(`/reserve/${req.params.token}`);
    const chat = `https://wa.me/${waDigits()}`;
    try {
      if (await wa.withinWindow(s.phone_number, false)) {
        // they already have the form button in the chat from the last 3 hours: don't add another message, just open the chat
        const recentForm = s.welcomed_at && Date.now() - new Date(s.welcomed_at).getTime() < 3 * 3600000;
        if (!recentForm) {
          const { rows: c } = await pool.query('select name from contacts where phone_number=$1', [s.phone_number]);
          await pool.query('update web_sessions set welcomed_at = now() where token=$1', [req.params.token]);
          await sendForm(S, s.phone_number, req.params.token, { nameInit: c[0]?.name || '', short: true });
        }
        return res.redirect(chat);
      }
    } catch (e) { console.error('go/reserve push failed', e.message); }
    res.redirect(`${chat}?text=${encodeURIComponent('Table reservation')}`);
  }));

  // short chat link used in WhatsApp messages
  app.get('/c/:code', wrap(async (req, res) => {
    const { rows } = await pool.query('select token from web_sessions where short_code=$1', [String(req.params.code).slice(0, 20)]);
    if (!rows[0]) return res.status(404).send(pages.notFound(env.WHATSAPP_NUMBER));
    res.redirect(`/ask/${rows[0].token}`);
  }));

  // ===================== guest pages =====================
  async function sessionFor(token) {
    const { rows } = await pool.query('select * from web_sessions where token=$1', [token]);
    return rows[0] || null;
  }
  app.get('/reserve/:token', wrap(async (req, res) => {
    const s = await sessionFor(req.params.token);
    if (!s) return res.status(404).send(pages.notFound(env.WHATSAPP_NUMBER));
    const S = await loadSettings(ctx); const T = makeTime(S);
    res.send(pages.form({ S, T, token: req.params.token, phone: s.phone_number, askUrl: `${base()}/ask/${req.params.token}`, waNumber: env.WHATSAPP_NUMBER || '2348140490247' }));
  }));
  app.post('/api/reserve/:token', wrap(async (req, res) => {
    if (limited(`res:${req.ip}`, 12, 60000)) return res.status(429).json({ errors: { _: 'Too many attempts, please wait a minute.' } });
    const s = await sessionFor(req.params.token);
    if (!s) return res.status(404).json({ errors: { _: 'This link is not valid.' } });
    const out = await resv.createFromForm(req.body || {}, s.phone_number);
    res.status(out.ok ? 200 : 422).json(out);
  }));
  app.get('/reserve/:token/done', wrap(async (req, res) => {
    const s = await sessionFor(req.params.token);
    if (!s) return res.status(404).send(pages.notFound(env.WHATSAPP_NUMBER));
    const S = await loadSettings(ctx); const T = makeTime(S);
    // The payment page sends the guest back here and tacks its own details onto our link (for example "?ref=R-005?paymentReference=BALI-..."),
    // which used to scramble the reference. Find the reservation from whatever arrives: our R-number, or the provider's payment reference.
    const rawRef = String(req.query.ref || '');
    const tail = rawRef.includes('?') ? new URLSearchParams(rawRef.slice(rawRef.indexOf('?') + 1)) : new URLSearchParams('');
    const myRef = (rawRef.match(/R-\d+/i) || [])[0] || null;
    const payRefs = [req.query.paymentReference, req.query.reference, req.query.trxref, tail.get('paymentReference'), tail.get('reference'), tail.get('trxref')].filter(Boolean).map(String);
    const { rows } = await pool.query(
      'select * from reservations where phone_number=$1 and (ref = $2 or paystack_ref = any($3::text[])) order by created_at desc limit 1',
      [s.phone_number, myRef ? myRef.toUpperCase() : '', payRefs]);
    let r = rows[0];
    if (!r) return res.status(404).send(pages.notFound(env.WHATSAPP_NUMBER));
    let state = r.status;
    if (r.status === 'pending_payment') { const c = await resv.confirmPayment(r); state = c.status; r = (await pool.query('select * from reservations where ref=$1', [r.ref])).rows[0]; }
    if (r.status === 'confirmed' && r.source === 'flow') { try { await resv.sendPendingConfirmation(r.ref, s.phone_number); } catch (e) { console.error('confirmation on return failed', e.message); } } // idempotent: sent once
    res.send(pages.done({ S, T, r, state, token: req.params.token, describe: resv.describe(r, T), waNumber: env.WHATSAPP_NUMBER || '2348140490247' }));
  }));

  app.get('/my/:token', wrap(async (req, res) => {
    const s = await sessionFor(req.params.token);
    if (!s) return res.status(404).send(pages.notFound(env.WHATSAPP_NUMBER));
    const S = await loadSettings(ctx); const T = makeTime(S);
    const list = await resv.forGuest(s.phone_number);
    res.send(pages.manage({ S, T, token: req.params.token, list: list.map((r) => { const lp = T.utcToLocalParts(r.starts_at); return { ...r, text: resv.describe(r, T), ldate: lp.date, ltime: lp.time, hoursAway: (new Date(r.starts_at).getTime() - Date.now()) / 3600000 }; }), formUrl: `${base()}/go/${req.params.token}/reserve` }));
  }));
  // Guest changes date / time / guests on their own reservation
  app.post('/api/my/:token/change', wrap(async (req, res) => {
    if (limited(`chg:${req.ip}`, 20, 60000)) return res.status(429).json({ ok: false, errors: { _: 'Too many attempts, please wait a minute.' } });
    const s = await sessionFor(req.params.token);
    if (!s) return res.status(404).json({ ok: false, errors: { _: 'This link is not valid.' } });
    const out = await resv.change(req.body?.ref, s.phone_number, req.body || {});
    res.status(out.ok ? 200 : 422).json(out);
  }));
  // short manage link used in the confirmation message
  app.get('/m/:code', wrap(async (req, res) => {
    const { rows } = await pool.query('select token from web_sessions where short_code=$1', [String(req.params.code).slice(0, 20)]);
    if (!rows[0]) return res.status(404).send(pages.notFound(env.WHATSAPP_NUMBER));
    res.redirect(`/my/${rows[0].token}`);
  }));
  app.post('/api/my/:token/cancel', wrap(async (req, res) => {
    const s = await sessionFor(req.params.token);
    if (!s) return res.status(404).json({ error: 'invalid link' });
    const { rows } = await pool.query('select phone_number from reservations where ref=$1', [String(req.body?.ref || '')]);
    if (!rows[0] || rows[0].phone_number !== s.phone_number) return res.status(404).json({ error: 'not found' });
    res.json(await resv.cancel(req.body.ref, 'guest', 'auto'));
  }));

  app.get('/ask/:token', wrap(async (req, res) => {
    const s = await sessionFor(req.params.token);
    if (!s) return res.status(404).send(pages.notFound(env.WHATSAPP_NUMBER));
    const S = await loadSettings(ctx);
    res.send(pages.ask({ S, token: req.params.token, formUrl: `${base()}/go/${req.params.token}/reserve`, chips: await enquiry.chips(), waNumber: env.WHATSAPP_NUMBER || '2348140490247' }));
  }));
  app.get('/api/ask/:token/history', wrap(async (req, res) => {
    const s = await sessionFor(req.params.token);
    if (!s) return res.status(404).json({ error: 'invalid link' });
    const { rows } = await pool.query('select id, direction, body, interactive, created_at from web_messages where phone_number=$1 order by id asc limit 200', [s.phone_number]);
    res.json({ messages: rows });
  }));
  app.post('/api/ask/:token', wrap(async (req, res) => {
    if (limited(`ask:${req.ip}`, 40, 60000)) return res.status(429).json({ error: 'slow down' });
    const s = await sessionFor(req.params.token);
    if (!s) return res.status(404).json({ error: 'invalid link' });
    const text = String(req.body?.text || '').trim().slice(0, 500);
    if (!text) return res.status(400).json({ error: 'empty' });
    await pool.query("insert into web_messages (phone_number, direction, body) values ($1,'in',$2)", [s.phone_number, text]);
    const out = await enquiry.reply(s.phone_number, text);
    const interactive = out.action ? { type: 'cta_url', label: out.action.label, url: out.action.url } : null;
    await pool.query("insert into web_messages (phone_number, direction, body, interactive) values ($1,'out',$2,$3)", [s.phone_number, out.text, interactive]);
    res.json({ reply: out.text, action: out.action || null });
  }));

  // ===================== staff dashboard =====================
  const requireAuth = (req, res, next) => (req.session.userId ? next() : (req.originalUrl.startsWith('/api/') ? res.status(401).json({ error: 'login required' }) : res.redirect('/dashboard/login')));
  app.get('/dashboard/login', (req, res) => res.send(pages.login(req.query.e ? 'Wrong username or password.' : '')));
  app.post('/dashboard/login', wrap(async (req, res) => {
    if (limited(`login:${req.ip}`, 10, 5 * 60000)) return res.redirect('/dashboard/login?e=1');
    const { rows } = await pool.query('select id, password_hash from dashboard_users where username=$1', [String(req.body.username || '')]);
    if (rows[0] && (await bcrypt.compare(String(req.body.password || ''), rows[0].password_hash))) { req.session.userId = rows[0].id; return res.redirect('/dashboard/'); }
    res.redirect('/dashboard/login?e=1');
  }));
  app.post('/dashboard/logout', (req, res) => req.session.destroy(() => res.redirect('/dashboard/login')));
  app.get(['/dashboard', '/dashboard/'], requireAuth, (req, res) => res.send(pages.dashboard()));

  const api = express.Router();
  api.use(requireAuth);

  const reservationRow = (r, T) => { const pt = T.utcToLocalParts(r.starts_at); return { ...r, local_date: pt.date, local_time: pt.time, date_label: T.fmtDateFull(pt.date), time_label: T.fmtTime(pt.time) }; };

  api.get('/overview', wrap(async (req, res) => {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 7), 365);
    const S = await loadSettings(ctx); const T = makeTime(S);
    const off = S.tz_offset_minutes;
    const today = T.todayStr();
    const loc = `(starts_at at time zone 'UTC' + make_interval(mins => ${off}))`;
    const live = "status in ('confirmed','completed','no_show')";
    const q = (sql, p) => pool.query(sql, p).then((r) => r.rows);
    const [todayRow] = await q(`select count(*)::int as tables, coalesce(sum(guests),0)::int as guests from reservations where status='confirmed' and ${loc}::date = $1::date`, [today]);
    const [upRow] = await q("select count(*)::int as n, coalesce(sum(guests),0)::int as guests from reservations where status='confirmed' and starts_at >= now()");
    const [rev] = await q("select coalesce(sum(paid_amount_kobo),0)::bigint as paid, coalesce(sum(refund_amount_kobo),0)::bigint as refunded from reservations where paid_at >= now() - ($1 || ' days')::interval", [days]);
    const [cr] = await q("select count(*) filter (where status='cancelled')::int as cancelled, count(*) filter (where status in ('confirmed','completed','no_show','cancelled'))::int as total, coalesce(avg(guests) filter (where status in ('confirmed','completed','no_show')),0)::float as avg_party from reservations where created_at >= now() - ($1 || ' days')::interval", [days]);
    const byWeekday = await q(`select extract(dow from ${loc})::int as dow, count(*)::int as bookings, coalesce(sum(guests),0)::int as guests from reservations where ${live} and starts_at >= now() - ($1 || ' days')::interval group by 1`, [days]);
    const byHour = await q(`select extract(hour from ${loc})::int as hour, count(*)::int as bookings from reservations where ${live} and starts_at >= now() - ($1 || ' days')::interval group by 1 order by 1`, [days]);
    const upcomingDaily = await q(`select to_char(${loc}::date,'YYYY-MM-DD') as day, count(*)::int as bookings, coalesce(sum(guests),0)::int as guests from reservations where status='confirmed' and ${loc}::date >= $1::date and ${loc}::date < ($1::date + 30) group by 1 order by 1`, [today]);
    const topDays = await q(`select to_char(${loc}::date,'YYYY-MM-DD') as day, count(*)::int as bookings, coalesce(sum(guests),0)::int as guests from reservations where ${live} and starts_at >= now() - ($1 || ' days')::interval group by 1 order by guests desc, bookings desc limit 5`, [days]);
    const status = await q("select status, count(*)::int as n from reservations where created_at >= now() - ($1 || ' days')::interval group by 1", [days]);
    const created = await q(`select to_char((created_at at time zone 'UTC' + make_interval(mins => ${off}))::date,'YYYY-MM-DD') as day, count(*)::int as n from reservations where created_at >= now() - ($1 || ' days')::interval group by 1 order by 1`, [days]);
    res.json({
      today, days,
      kpis: { todayTables: todayRow.tables, todayGuests: todayRow.guests, upcoming: upRow.n, upcomingGuests: upRow.guests,
        revenueKobo: Number(rev.paid) - Number(rev.refunded), paidKobo: Number(rev.paid), refundedKobo: Number(rev.refunded),
        cancelRate: cr.total ? cr.cancelled / cr.total : 0, avgParty: cr.avg_party },
      byWeekday, byHour, upcomingDaily, topDays, status, created,
    });
  }));

  // today's bookings (venue date), earliest arrival first. Cancelled and unpaid/expired attempts are not people coming, so they are left out.
  api.get('/today', wrap(async (req, res) => {
    const S = await loadSettings(ctx); const T = makeTime(S, ctx.now);
    const today = T.todayStr();
    const { rows } = await pool.query("select * from reservations where status in ('confirmed','completed','no_show') and starts_at >= $1 and starts_at < $2 order by starts_at asc, created_at asc",
      [T.localToUtcISO(today, '00:00'), T.localToUtcISO(T.addDaysISO(today, 1), '00:00')]);
    res.json({ today, today_label: T.fmtDateFull(today), guests: rows.reduce((n, r) => n + r.guests, 0), rows: rows.map((r) => reservationRow(r, T)) });
  }));

  api.get('/reservations', wrap(async (req, res) => {
    const S = await loadSettings(ctx); const T = makeTime(S);
    const where = []; const p = [];
    if (req.query.status) { p.push(String(req.query.status)); where.push(`status = $${p.length}`); }
    if (req.query.from) { p.push(T.localToUtcISO(String(req.query.from), '00:00')); where.push(`starts_at >= $${p.length}`); }
    if (req.query.to) { p.push(T.localToUtcISO(T.addDaysISO(String(req.query.to), 1), '00:00')); where.push(`starts_at < $${p.length}`); }
    if (req.query.q) { p.push(`%${String(req.query.q).toLowerCase()}%`); where.push(`(lower(guest_name) like $${p.length} or contact_phone like $${p.length} or phone_number like $${p.length} or lower(ref) like $${p.length})`); }
    const { rows } = await pool.query(`select * from reservations ${where.length ? 'where ' + where.join(' and ') : ''} order by starts_at desc limit 500`, p);
    res.json({ rows: rows.map((r) => reservationRow(r, T)) });
  }));
  api.post('/reservations/:ref/cancel', wrap(async (req, res) => {
    const mode = ['auto', 'full', 'none'].includes(req.body?.refund) ? req.body.refund : 'auto';
    const out = await resv.cancel(req.params.ref, 'staff', mode);
    res.status(out.ok ? 200 : 400).json(out);
  }));
  api.post('/reservations/:ref/status', wrap(async (req, res) => {
    const st = req.body?.status;
    if (!['completed', 'no_show', 'confirmed'].includes(st)) return res.status(400).json({ error: 'bad status' });
    await pool.query("update reservations set status=$2, updated_at=now() where ref=$1 and status in ('confirmed','completed','no_show')", [req.params.ref, st]);
    res.json({ ok: true });
  }));

  api.get('/chats', wrap(async (req, res) => {
    const { rows } = await pool.query(`
      with msgs as (
        select phone_number, 'whatsapp' as channel, direction, message_text as body, created_at from reservation_log
        union all
        select phone_number, 'web', case when direction='in' then 'inbound' else 'outbound' end, body, created_at from web_messages
      ), last as (
        select distinct on (phone_number) phone_number, body as last_body, created_at as last_at, direction as last_dir from msgs order by phone_number, created_at desc
      ), counts as (select phone_number, count(*)::int as n, count(*) filter (where channel='web')::int as web_n from msgs group by 1)
      select l.phone_number, l.last_body, l.last_at, l.last_dir, c.n, c.web_n,
        (select guest_name from reservations r where r.phone_number = l.phone_number order by created_at desc limit 1) as name
      from last l join counts c using (phone_number) order by l.last_at desc limit 300`);
    res.json({ rows });
  }));
  api.get('/chats/:phone', wrap(async (req, res) => {
    const { rows } = await pool.query(`
      select * from (
        select 'whatsapp' as channel, direction, message_text as body, null::jsonb as interactive, created_at from reservation_log where phone_number=$1
        union all
        select 'web', case when direction='in' then 'inbound' else 'outbound' end, body, interactive, created_at from web_messages where phone_number=$1
      ) m order by created_at asc limit 600`, [req.params.phone]);
    const reservations = (await pool.query('select ref, status, guests, starts_at from reservations where phone_number=$1 order by created_at desc limit 5', [req.params.phone])).rows;
    res.json({ messages: rows, reservations });
  }));

  api.get('/kb', wrap(async (req, res) => {
    const { rows } = await pool.query('select id, question, answer, keywords, sort_order, last_updated from knowledge_base order by sort_order, last_updated');
    const un = await pool.query("select id, phone_number, question, created_at from kb_unanswered where resolved=false order by created_at desc limit 100");
    res.json({ rows, unanswered: un.rows });
  }));
  const kbBody = (b) => ({ question: String(b?.question || '').trim().slice(0, 300), answer: String(b?.answer || '').trim().slice(0, 2000), keywords: String(b?.keywords || '').trim().slice(0, 300) });
  api.post('/kb', wrap(async (req, res) => {
    const k = kbBody(req.body); if (!k.question || !k.answer) return res.status(400).json({ error: 'Question and answer are both required.' });
    const { rows } = await pool.query('insert into knowledge_base (question, answer, keywords, sort_order) values ($1,$2,$3,(select coalesce(max(sort_order),0)+1 from knowledge_base)) returning *', [k.question, k.answer, k.keywords]);
    res.json(rows[0]);
  }));
  api.put('/kb/:id', wrap(async (req, res) => {
    const k = kbBody(req.body); if (!k.question || !k.answer) return res.status(400).json({ error: 'Question and answer are both required.' });
    const { rows } = await pool.query('update knowledge_base set question=$2, answer=$3, keywords=$4, last_updated=now() where id=$1 returning *', [req.params.id, k.question, k.answer, k.keywords]);
    res.json(rows[0] || {});
  }));
  api.delete('/kb/:id', wrap(async (req, res) => { await pool.query('delete from knowledge_base where id=$1', [req.params.id]); res.json({ ok: true }); }));
  api.post('/kb/unanswered/:id/answer', wrap(async (req, res) => {
    const k = kbBody(req.body); if (!k.question || !k.answer) return res.status(400).json({ error: 'Question and answer are both required.' });
    await pool.query('insert into knowledge_base (question, answer, keywords, sort_order) values ($1,$2,$3,(select coalesce(max(sort_order),0)+1 from knowledge_base))', [k.question, k.answer, k.keywords]);
    await pool.query('update kb_unanswered set resolved=true where id=$1', [req.params.id]);
    res.json({ ok: true });
  }));
  api.delete('/kb/unanswered/:id', wrap(async (req, res) => { await pool.query('update kb_unanswered set resolved=true where id=$1', [req.params.id]); res.json({ ok: true }); }));

  const SETTING_FIELDS = {
    venue_name: 'text', open_time: 'time', close_time: 'time', slot_minutes: 'int', max_guests_per_slot: 'int', max_guests_per_booking: 'int',
    min_notice_minutes: 'int', max_days_ahead: 'int', closed_weekdays: 'intarr', reservation_fee_kobo: 'int', service_fee_kobo: 'int',
    hold_minutes: 'int', refund_hours: 'int', order_link: 'text', welcome_image_url: 'text', welcome_text: 'text', handover_number: 'phone', handover_number_2: 'phone',
    payments_enabled: 'bool', open_24_7: 'bool', confirm_via_webhook: 'bool', reminder_hours: 'int', change_cutoff_hours: 'int', notify_changes: 'bool', enquiry_intro: 'text', venue_notes: 'text', flow_id: 'text',
  };
  api.get('/settings', wrap(async (req, res) => { const S = await loadSettings(ctx); res.json({ settings: S, paymentsConfigured: ps.configured, paymentProvider: ps.name, webhookUrl: `${base()}/webhook/${ps.name.toLowerCase()}`, whatsappConfigured: !!env.META_ACCESS_TOKEN }); }));
  api.put('/settings', wrap(async (req, res) => {
    const sets = []; const vals = []; const errors = {};
    for (const [k, type] of Object.entries(SETTING_FIELDS)) {
      if (!(k in (req.body || {}))) continue;
      let v = req.body[k];
      if (type === 'int') { v = Number(v); if (!Number.isInteger(v) || v < 0) { errors[k] = 'Enter a whole number.'; continue; } }
      else if (type === 'time') { if (!/^\d{2}:\d{2}$/.test(String(v))) { errors[k] = 'Use HH:MM.'; continue; } }
      else if (type === 'bool') v = !!v;
      else if (type === 'intarr') { v = (Array.isArray(v) ? v : []).map(Number).filter((n) => n >= 0 && n <= 6); }
      else if (type === 'phone') { if (v === '' || v === null) v = null; else { v = normalizePhone(v); if (!v) { errors[k] = 'Enter a valid phone number.'; continue; } } }
      else v = v === null ? null : String(v).slice(0, 1000);
      vals.push(v); sets.push(`${k} = $${vals.length}`);
    }
    if (Object.keys(errors).length) return res.status(400).json({ errors });
    if (sets.length) await pool.query(`update reservation_settings set ${sets.join(', ')} where id = 1`, vals);
    res.json({ ok: true, settings: await loadSettings(ctx) });
  }));
  api.post('/settings/test-handover', wrap(async (req, res) => {
    const S = await loadSettings(ctx);
    const ok = await resv.notifyHandover(S, `Test from the ${S.venue_name} reservations dashboard. If you can read this, new reservations will arrive on this number.`, 'a test message');
    res.json({ ok, note: ok ? 'Sent to every handover number. If it does not show up, reply "okay" to the bot number once from that number so WhatsApp releases it.' : 'No valid handover number saved yet.' });
  }));
  app.use('/api', api);

  app.reminders = reminders;
  app.confirmations = { sendDue: resv.sendDueConfirmations };
  return app;
}

module.exports = { buildApp, http };

if (require.main === module) {
  const env = process.env;
  const pool = new Pool({ host: env.DB_HOST || 'postgres', port: Number(env.DB_PORT || 5432), user: env.DB_USER || 'n8n', password: env.DB_PASSWORD, database: env.DB_NAME || 'bali' });
  // Upload a picture to Meta once and reuse its id, so Meta never has to download it from us at send time (that download failed and slowed replies)
  const fsm = require('fs'); const pathm = require('path');
  async function uploadMedia(link) {
    const name = pathm.basename(new URL(link).pathname);
    const file = pathm.join(__dirname, 'public', name);
    const buf = fsm.readFileSync(file);
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', name.endsWith('.png') ? 'image/png' : 'image/jpeg');
    form.append('file', new Blob([buf], { type: name.endsWith('.png') ? 'image/png' : 'image/jpeg' }), name);
    const res = await fetch(`https://graph.facebook.com/v20.0/${env.META_PHONE_NUMBER_ID}/media`, { method: 'POST', headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}` }, body: form, signal: AbortSignal.timeout(15000) });
    const j = await res.json(); if (!res.ok || !j.id) throw new Error('media upload failed ' + JSON.stringify(j));
    return j.id;
  }
  const app = buildApp({ pool, env, http, uploadMedia });
  const port = Number(env.PORT || 3000);
  // unpaid holds past their time are marked expired so the dashboard never shows stale "pending" rows
  setInterval(() => app.confirmations.sendDue().catch((e) => console.error('confirmation tick', e.message)), 20000);
  setInterval(() => app.reminders.tick().catch((e) => console.error('reminder tick', e.message)), 60000);
  setInterval(() => pool.query("update reservations set status='expired', updated_at=now() where status='pending_payment' and hold_expires_at < now()").catch(() => {}), 60000);
  app.listen(port, () => console.log(`Bali app listening on ${port}`));
}
