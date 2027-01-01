/**
 * Daily Drug Expiry Check & Notification
 * Runs via GitHub Actions every day at 09:00 AM Bangkok time (02:00 UTC)
 *
 * Required GitHub Secrets:
 *   FIREBASE_SERVICE_ACCOUNT   - Firebase Admin SDK JSON (already set)
 *   MOPH_NOTIFY_CLIENT_KEY     - client-key จาก CMS MOPH Notify (ส่งเข้ากลุ่ม LINE หมอพร้อม)
 *   MOPH_NOTIFY_SECRET_KEY     - secret-key จาก CMS MOPH Notify
 *   EMAIL_FROM                 - Gmail address (sender)
 *   EMAIL_PASS                 - Gmail App Password (16-char, not account password)
 *   EMAIL_TO                   - Recipient email (comma-separated for multiple)
 *   NOTIFY_DAYS_AHEAD          - (optional) days threshold, default 60
 */

'use strict';

const admin = require('firebase-admin');
const nodemailer = require('nodemailer');
const { sendLine, PLACE: PLACE_COLOR } = require('./line');
const { todo, buildDaily } = require('./daily-line');
const { lastMonth, monthData, buildMonth } = require('./month-line');

// ── Init Firebase Admin ────────────────────────────────────────
let serviceAccount;
try {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} catch (e) {
  console.error('❌ FIREBASE_SERVICE_ACCOUNT ไม่ถูกต้อง — ไม่ใช่ JSON ที่ valid:', e.message);
  process.exit(1);
}
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

// แจ้งเตือนยาที่หมดอายุภายใน NOTIFY_DAYS_AHEAD วัน (default 60 วัน) — this is
// only the fallback default for a fresh install; main() below overrides it
// with app_settings/notifications.thresholdDays when an admin has set one
// via the app's Notify screen, so the daily report and the live in-app
// dashboard count can no longer silently disagree about the alert window.
const _rawDays = parseInt(process.env.NOTIFY_DAYS_AHEAD || '60', 10);
// Same HAD drugs as DRUGS in index.html (check-syntax.js fails the deploy if they
// differ). Boxes saved before the list changed still carry the old flag.
const HAD_DRUGS = new Set([
  'Adrenaline inj. 1mg/ml', 'Adenosine inj. 6mg/2ml', 'Amiodarone inj. 150mg/3ml',
  '10% Ca gluconate inj. 10ml/amp', 'Dopamine inj. 250mg/10ml', '50% Glucose 50ml 25g/50ml',
  '7.5% Sodium Bicarb inj. 3.75g/50ml', 'Levophed inj. 4mg/4ml',
]);
let THRESHOLD_DAYS = isNaN(_rawDays) || _rawDays <= 0 ? 60 : Math.min(_rawDays, 365);
// Use Bangkok time (UTC+7) so expiry comparisons match Thai calendar day
// Use Intl.DateTimeFormat with en-CA (yields ISO YYYY-MM-DD) to avoid unreliable
// locale-string parsing which is implementation-defined in Node.js on Linux
const _todayISO = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
const TODAY = new Date(_todayISO + 'T00:00:00');
const TODAY_ISO = `${TODAY.getFullYear()}-${String(TODAY.getMonth()+1).padStart(2,'0')}-${String(TODAY.getDate()).padStart(2,'0')}`;
// workflow_dispatch = user pressed button → always send; schedule = cron → dedup.
// An EXTERNAL scheduler (cron-job.org etc.) also reaches this script as a
// workflow_dispatch — it passes SOURCE=scheduler so it is treated like the
// cron (smart mode + once-per-day guard), NOT like a manual button press.
// Why an external scheduler exists at all: GitHub's own `schedule:` trigger is
// best-effort and in practice started this job 6-10 hours late (09:00 → ~16:00
// -19:00 Thai time), so the "morning" LINE alert arrived in the evening.
const IS_SCHEDULER_DISPATCH = process.env.SOURCE === 'scheduler';
const IS_MANUAL = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && !IS_SCHEDULER_DISPATCH;

// Single read of app_settings/notifications — feeds both the dedup check
// (lastSentDate) and the THRESHOLD_DAYS override below, instead of two
// separate reads of the same doc.
async function loadNotifySettingsDoc() {
  try {
    const doc = await db.collection('app_settings').doc('notifications').get();
    return doc.exists ? doc.data() : {};
  } catch (err) {
    // without it a scheduled run can not tell whether today has been sent already, and
    // would send it all again; failing lets the backup run try later
    if (!IS_MANUAL) { console.error('❌ อ่านการตั้งค่าไม่สำเร็จ:', err.message); process.exit(1); }
    return {};
  }
}

// Once-per-day marker for SCHEDULED runs (cron and external scheduler). The
// external scheduler fires at 09:00; GitHub's own (late) cron stays as a backup
// and must not send the same day's alert + reminder a second time. Manual
// button presses neither read nor consume this marker, so an admin can always
// force a send.
async function markDailyRunDone() {
  if (IS_MANUAL) return;
  try {
    await db.collection('app_settings').doc('notifications').set({ lastDailyRunDate: TODAY_ISO }, { merge: true });
  } catch (err) { console.warn('⚠️  บันทึก lastDailyRunDate ล้มเหลว:', err.message); }
}

// LINE is the channel people act on. When only the email got through, the day is NOT
// finished: the backup run sends LINE again, and this keeps it from mailing twice.
async function markEmailSent() {
  try {
    await db.collection('app_settings').doc('notifications').set({ lastEmailDate: TODAY_ISO }, { merge: true });
  } catch (err) { console.warn('⚠️  บันทึก lastEmailDate ล้มเหลว:', err.message); }
}

async function markSentToday() {
  try {
    await db.collection('app_settings').doc('notifications').set({ lastSentDate: TODAY_ISO }, { merge: true });
  } catch (err) { console.warn('⚠️  บันทึก lastSentDate ล้มเหลว:', err.message); }
}

// ── Helpers ────────────────────────────────────────────────────
function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function isValidISODate(s) {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00');
  if (isNaN(d.getTime())) return false;
  // round-trip check: rolled-over dates (e.g. 2025-02-30) parse without error in V8
  // but the reconstructed ISO string differs from the input
  const y = d.getFullYear(), mo = String(d.getMonth()+1).padStart(2,'0'), dy = String(d.getDate()).padStart(2,'0');
  return `${y}-${mo}-${dy}` === s;
}

function daysUntil(isoDate) {
  const d = new Date(isoDate + 'T00:00:00');
  return Math.round((d - TODAY) / 86400000);
}

function thaiDate(isoDate) {
  const months = ['ม.ค.','ก.พ.','มี.ค.','เม.ย.','พ.ค.','มิ.ย.','ก.ค.','ส.ค.','ก.ย.','ต.ค.','พ.ย.','ธ.ค.'];
  const d = new Date(isoDate + 'T00:00:00');
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear() + 543}`;
}

function addDaysISO(isoDate, n) {
  const d = new Date(isoDate + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

function statusLabel(days) {
  if (days < 0)   return 'หมดอายุแล้ว';
  if (days === 0) return 'หมดอายุวันนี้';
  if (days <= 15) return 'วิกฤต — ต้องส่งคืนด่วน';
  if (days <= 30) return 'ใกล้กำหนดส่งคืน';
  return 'เตือนล่วงหน้า';
}

// ── Read Firestore ─────────────────────────────────────────────
// One damaged document (a field changed by hand in the console) used to stop the whole
// morning run: no LINE and no email about any box. Every read goes through these two, the
// same idea as cleanBox()/withHad() in index.html. What could not be read is kept in
// BROKEN and reported, because that drug's expiry is no longer being watched.
const BROKEN = new Set();
const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
const txt = x => typeof x === 'string' ? x : typeof x === 'number' ? String(x) : '';
const iso = x => typeof x === 'string' && isValidISODate(x) ? x : '';
async function readAll(name, clean) {
  const snap = await db.collection(name).get(), docs = [];
  snap.forEach(d => docs.push({ id: d.id, data: clean(d.id, isObj(d.data()) ? d.data() : {}) }));
  return { size: snap.size, forEach: f => docs.forEach(d => f({ id: d.id, data: () => d.data })) };
}
const readBoxes = () => readAll('boxes', (id, b) => {
  const o = { ...b };
  ['dept', 'receiver', 'registeredAt', 'preparedAt', 'rejectedAt', 'rejectedReason', 'openedTime', 'usedAt', 'cycle'].forEach(k => { o[k] = txt(o[k]); });
  ['dispense', 'openedAt', 'retDate'].forEach(k => { o[k] = iso(o[k]); });
  const c = o.check;
  o.check = isObj(c) && iso(c.date) ? { ...c, time: txt(c.time), by: txt(c.by), note: txt(c.note), why: (Array.isArray(c.why) ? c.why : []).map(txt).filter(Boolean) } : null;
  o.noUse = isObj(o.noUse) ? { ...o.noUse, k: txt(o.noUse.k) } : null;
  o.fix = (Array.isArray(o.fix) ? o.fix : []).filter(isObj).map(x => ({ ...x, drug: txt(x.drug), qty: Number(x.qty) || 0, why: txt(x.why), k: txt(x.k) }));
  return o;
});
const readDrugs = () => readAll('box_drugs', (id, d) => {
  const list = (v, ok) => { const a = Array.isArray(v) ? v.filter(ok) : []; if (v !== undefined && v !== null && !(Array.isArray(v) && a.length === v.length)) BROKEN.add(id); return a; };
  return { ...d, drugs: list(d.drugs, isObj).map(x => ({ ...x, name: txt(x.name), lots: list(x.lots, isObj).map(l => {
    if (l.expiry && !iso(l.expiry)) BROKEN.add(id);
    return { ...l, expiry: iso(l.expiry), qty: Number(l.qty) > 0 ? Number(l.qty) : 0, lot: txt(l.lot) };
  }) })) };
});

async function fetchExpiringDrugs() {
  const alerts = [];

  // Get all boxes
  const boxSnap = await readBoxes();
  const boxes = {};
  boxSnap.forEach(doc => { boxes[doc.id] = doc.data(); });
  console.log(`📦 boxes collection: ${boxSnap.size} documents`);

  // Get all box_drugs
  const bdSnap = await readDrugs();
  console.log(`💊 box_drugs collection: ${bdSnap.size} documents`);
  bdSnap.forEach(doc => {
    const data = doc.data();
    if (!data) return;
    const boxId = doc.id;
    if (boxes[boxId] && boxes[boxId].retired) return; // taken out of use
    if (!boxes[boxId]) console.warn(`[checkExpiry] box_drugs doc "${boxId}" has no matching box — dept will show as 'ห้องยา'`);
    const box = boxes[boxId] || {};
    const drugs = data.drugs || [];

    drugs.forEach(drug => {
      const lots = drug.lots || [];
      lots.forEach(lot => {
        if (!lot.expiry || typeof lot.expiry !== 'string' || !isValidISODate(lot.expiry)) return;
        if (lot.depleted && !(lot.qty > 0)) return; // used up via the QR page (same rule as notify.js)
        const days = daysUntil(lot.expiry);
        if (days <= THRESHOLD_DAYS) {
          const returnDeadline = addDaysISO(lot.expiry, -15);
          const isOut = !!(box.dispense && !box.receiver);
          alerts.push({
            boxId,
            location: isOut ? (box.dept || 'หน่วยงาน') : 'ห้องยา',
            isOut,
            drugName: drug.name || '—',
            isHAD: !!drug.had || HAD_DRUGS.has(drug.name),
            expiry: lot.expiry,
            expiryThai: thaiDate(lot.expiry),
            lot: lot.lot || '',
            qty: lot.qty || 0,
            returnDeadline,
            returnDeadlineThai: thaiDate(returnDeadline),
            daysLeft: days,
            // days remaining until the RETURN deadline (expiry - 15), matching
            // index.html's statusOf()/daysText() convention exactly — daysLeft
            // above (raw days until physical expiry) is kept for status-bucket
            // classification (the 0/15/30 thresholds below already line up with
            // this return-date basis), but is NOT what should be displayed as
            // "N วัน" to a reader, since that number would then disagree with
            // the in-app dashboard's countdown for the exact same lot.
            returnDaysLeft: daysUntil(returnDeadline),
            status: days <= 0 ? 'expired' : days <= 15 ? 'critical' : days <= 30 ? 'warning' : 'notice',
            statusLabel: statusLabel(days),
          });
        }
      });
    });
  });

  alerts.sort((a, b) => a.daysLeft - b.daysLeft);
  return alerts;
}

// ── KPI instrumentation (admin-only dashboard, KPI 1.1) ────────────────────
// Logs one 'expiry_incident' event per drug lot that is currently 'critical'
// (≤15 days from expiry) or 'expired' — the target for this KPI is 0, so
// only the two bad-outcome tiers count as an incident; 'warning'/'notice' are
// expected early-warning states, not failures. Runs on every check-expiry
// invocation regardless of whether a notification actually gets sent, so the
// KPI reflects real detections, not just successful sends. Chunked in
// batches of 400 (Firestore's per-batch cap is 500) matching the existing
// reset-firestore.js pattern, though in practice this list is always small.
async function logKpiIncidents(alerts) {
  const incidents = alerts.filter(a => a.status === 'expired' || a.status === 'critical');
  if (!incidents.length) return;
  for (let i = 0; i < incidents.length; i += 400) {
    const chunk = incidents.slice(i, i + 400);
    const batch = db.batch();
    chunk.forEach(a => {
      // fixed id: a manual run on the same day must not count the lot twice
      const ref = db.collection('kpi_events').doc(`incident_${TODAY_ISO}_${_expiryActionId(a.boxId, a.drugName, a.expiry)}`);
      batch.set(ref, {
        type: 'expiry_incident',
        date: TODAY_ISO,
        boxId: a.boxId,
        dept: a.location,
        drugName: a.drugName,
        isHAD: a.isHAD,
        status: a.status,
        daysLeft: a.daysLeft,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });
    await batch.commit().catch(err => console.error('❌ logKpiIncidents batch failed:', err.message));
  }
  console.log(`📈 KPI: logged ${incidents.length} expiry incident(s) (critical/expired) for ${TODAY_ISO}`);
}

// ── KPI instrumentation — emergency-box readiness (HA indicator 2) ─────────
// Logs one snapshot per run: how many boxes are 'verified' (สถานะ "พร้อมใช้
// งาน" ตามความหมายของ HA) vs the total box count, at the moment this daily
// check runs. A daily snapshot (piggy-backing on the existing once-a-day
// cron) gives a real historical trend without needing to reconstruct
// box-state history from audit_log events, which this app doesn't store in
// a form that supports it.
//
// Deliberately does NOT require `!s.isOut` (an earlier version did) — a box
// currently dispensed out to ER/Ward/LR is not "unready"; it's doing exactly
// what it's for, stocked and staffed at the point of care. `stage ===
// 'verified'` alone already carries the real readiness guarantee here: a
// box only reaches/keeps that stage after passing Stage 2 pharmacist
// sign-off, and dispensing a box does NOT clear registeredAt (only RETURN
// does, which is what correctly forces a re-verify before the box can be
// dispensed a second time — see the 2-stage registration invariants
// elsewhere in this repo). Counting only in-pharmacy boxes as "ready" would
// make this indicator read WORST exactly when the system is working as
// intended (boxes correctly deployed and in active use at a department),
// which is backwards for a metric meant to answer "would this hospital's
// emergency boxes work if needed right now" — confirmed with the admin
// directly after they flagged the mismatch.
async function logKpiReadiness(summaries) {
  const total = summaries.length;
  if (!total) return;
  const ready = summaries.filter(s => s.stage === 'verified').length;
  const readyPct = Math.round((ready / total) * 1000) / 10;
  // create(): one snapshot per day, the first one stands
  await db.collection('kpi_events').doc(`readiness_${TODAY_ISO}`).create({
    type: 'readiness_snapshot',
    date: TODAY_ISO,
    readyCount: ready,
    totalCount: total,
    readyPct,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  }).catch(err => { if (err.code !== 6) console.error('❌ logKpiReadiness failed:', err.message); }); // 6 = already logged today
  console.log(`📈 KPI: readiness snapshot ${ready}/${total} (${readyPct}%) for ${TODAY_ISO}`);
}

// ── Per-box status summary (used for the "all clear" report — no near-expiry
// drugs found, but the admin/pharmacist still wants to see each box's
// current state at a glance rather than just a bare count) ────────────────
async function fetchBoxSummaries() {
  const boxSnap = await readBoxes();
  const bdSnap = await readDrugs();
  const bd = {};
  bdSnap.forEach(doc => { bd[doc.id] = (doc.data() && doc.data().drugs) || []; });

  const summaries = [];
  boxSnap.forEach(doc => {
    const box = doc.data() || {};
    if (box.retired) return; // taken out of use: not part of any count
    const drugs = bd[doc.id] || [];
    let nearestExpiry = null;
    drugs.forEach(d => (d.lots || []).forEach(lot => {
      if (lot.expiry && typeof lot.expiry === 'string' && isValidISODate(lot.expiry) && !(lot.depleted && !(lot.qty > 0))) {
        if (!nearestExpiry || lot.expiry < nearestExpiry) nearestExpiry = lot.expiry;
      }
    }));
    const isOut = !!(box.dispense && !box.receiver);
    const stage = box.registeredAt ? 'verified' : box.preparedAt ? 'prepared' : 'none';
    summaries.push({
      boxId: doc.id,
      isOut,
      dept: box.dept || '',
      dispense: box.dispense || '',
      retDate: box.retDate || '',
      rejectedAt: box.rejectedAt || '',
      rejectedReason: box.rejectedReason || '',
      nearestExpiry,
      daysLeft: nearestExpiry ? daysUntil(nearestExpiry) : null,
      stage,
    });
  });

  summaries.sort((a, b) => {
    // same order as the app: EB-1 … EB-10 first, then other names
    const e = x => /^EB-\d+$/i.test(x.boxId) ? 0 : 1;
    return e(a) - e(b) || a.boxId.localeCompare(b.boxId, 'th', { numeric: true });
  });
  return summaries;
}

function stageIconLabel(stage) {
  if (stage === 'verified') return { icon: '🟢', label: 'ยืนยันแล้ว' };
  if (stage === 'prepared') return { icon: '🟡', label: 'รอตรวจสอบ' };
  return { icon: '⚪', label: 'ยังไม่จัดเตรียม' };
}

// ── Daily "still unresolved" reminder ──────────────────────────
// Direct request: an alert firing once is not enough on its own to prevent
// the underlying risk from being forgotten — this closes that gap by
// re-sending a reminder EVERY day this script runs (not just the day the
// alert first appeared) for any near-expiry lot or opened box that hasn't
// been marked 'resolved' yet in expiry_actions/box_open_actions (see those
// two collections' own documentation in CLAUDE.md). Deliberately
// independent of the near-expiry report's own Monday/urgent-only send
// gating and its lastSentDate dedup below — those exist to avoid spamming
// a NEW detection; this is the opposite concern (don't let an ALREADY-KNOWN
// risk go quiet), so it must not inherit either restriction.
//
// _cleanKey/_expiryActionId/_boxOpenActionId are exact copies of
// firebase-sync.js's own composite-doc-id derivation (same "no shared
// module" design as this file's other local copies, e.g. thaiDate) — they
// MUST stay byte-for-byte identical or a lookup here would silently miss
// the real Firestore doc the app itself would find.
function _cleanKey(s) { return String(s || '').replace(/[\/\s]+/g, '_'); }
function _expiryActionId(boxId, drugName, expiry) { return `${_cleanKey(boxId)}__${_cleanKey(drugName)}__${_cleanKey(expiry)}`; }
function _boxOpenActionId(boxId, openedAt) { return `${_cleanKey(boxId)}__${_cleanKey(openedAt)}`; }

// alerts: the full (unfiltered by severity) list from fetchExpiringDrugs() —
// every near-expiry/expired lot is a real risk worth reminding about, not
// just the 'critical'/'expired' tiers the main report's own urgent-only cron
// gating cares about.
//
// Also tracks (and, for expiry alerts, persists) how many days an item has
// been unresolved — found directly needed after the first round shipped
// with no way to tell "flagged today" apart from "flagged 5 days ago" or to
// prioritize the reminder's own row order. box-opened items get this for
// free from the box's own `openedAt` field (set once per dispense cycle,
// so it already IS the "since when" timestamp); near-expiry alerts have no
// equivalent field anywhere, so the first time this function sees an
// unresolved alert with no existing action doc (or a doc missing
// `firstSeenAt`, e.g. one only ever touched by the app's own ack/resolve
// writes before this field existed), it stamps `firstSeenAt: TODAY_ISO`
// into expiry_actions itself — a merge write, never touching any other
// field, so it can never clobber a concurrent ack/resolve from the app.
async function fetchUnresolvedReminders(alerts) {
  const [expActSnap, boxOpenActSnap, boxSnap] = await Promise.all([
    db.collection('expiry_actions').get(),
    db.collection('box_open_actions').get(),
    readBoxes(),
  ]);
  const expActions = {};
  expActSnap.forEach(d => { const a = d.data() || {}; expActions[d.id] = { ...a, status: txt(a.status) || 'none', firstSeenAt: iso(a.firstSeenAt), resolvedAt: txt(a.resolvedAt), resolvedBy: txt(a.resolvedBy), ackBy: txt(a.ackBy), action: txt(a.action), note: txt(a.note) }; });
  const boxOpenActions = {};
  boxOpenActSnap.forEach(d => { boxOpenActions[d.id] = d.data(); });

  const firstSeenWrites = [];
  const expiryUnresolved = alerts
    .map(a => {
      const id = _expiryActionId(a.boxId, a.drugName, a.expiry);
      const act = expActions[id];
      const actionStatus = act ? act.status : 'none';
      let firstSeenAt = act && act.firstSeenAt ? act.firstSeenAt : null;
      if (!firstSeenAt && actionStatus !== 'resolved') {
        firstSeenAt = TODAY_ISO;
        // Only stamp status:'none' when creating a BRAND NEW doc (no `act`
        // at all) — a doc that already exists but merely predates this
        // firstSeenAt field (e.g. already 'acknowledged') must keep its
        // real status untouched, or this write would silently downgrade an
        // already-acknowledged incident back to unacknowledged.
        firstSeenWrites.push({ id, firstSeenAt, isNewDoc: !act });
      }
      const daysUnresolved = firstSeenAt ? Math.max(0, -daysUntil(firstSeenAt)) : 0;
      // recorded as dealt with, but the lot is still in the box data on the day it
      // expires: reported again every day until the lot is gone (decided by the
      // pharmacist). index.html's _expAct() is the same rule, keep them in step.
      if (actionStatus === 'resolved' && a.daysLeft <= 0) return { ...a, actionStatus: 'again', doneAs: act.action || '', daysUnresolved };
      return { ...a, actionStatus, ackBy: act ? act.ackBy : '', daysUnresolved };
    })
    .filter(a => a.actionStatus !== 'resolved');

  if (firstSeenWrites.length) {
    // status:'none' must be explicit here, not left absent — index.html's
    // ack button is gated on a strict `actionStatus === 'none'` check, and
    // an absent field would read as undefined, not the string 'none',
    // silently hiding the "รับทราบ" button for every doc this creates.
    const batch = db.batch();
    firstSeenWrites.forEach(w => {
      const patch = w.isNewDoc ? { status: 'none', firstSeenAt: w.firstSeenAt } : { firstSeenAt: w.firstSeenAt };
      batch.set(db.collection('expiry_actions').doc(w.id), patch, { merge: true });
    });
    await batch.commit().catch(err => console.error('❌ fetchUnresolvedReminders: firstSeenAt batch failed:', err.message));
  }

  const boxOpenUnresolved = [];
  // a ward's reported problem stays until the ward records "ปกติ" or the box is returned
  const problems = [], fixes = [];
  boxSnap.forEach(doc => {
    const box = doc.data() || {};
    const ck = box.check;
    if (box.dispense && !box.receiver && ck && ck.ok === false && ck.date >= box.dispense) {
      problems.push({ boxId: doc.id, dept: box.dept || '—', text: [(ck.why || []).filter(x => x !== 'อื่นๆ' || !ck.note).join(', '), ck.note].filter(Boolean).join(' · ') || 'พบปัญหา', actionStatus: ck.ack ? 'acknowledged' : 'none', daysUnresolved: Math.max(0, -daysUntil(ck.date)) });
    }
    // entries the ward asked to have corrected (box.fix, see askFixTx)
    const ask = box.dispense && !box.receiver && box.openedAt && Array.isArray(box.fix) ? box.fix.filter(x => x && !x.ok && (x.k || '') === (box.cycle || '')) : [];
    if (ask.length) fixes.push({ boxId: doc.id, text: ask.map(x => `${x.drug} × ${x.qty} (${x.why})`).join(', ') });
    if (box.dispense && !box.receiver && box.openedAt) {
      let act = boxOpenActions[_boxOpenActionId(doc.id, box.openedAt)];
      // opened twice on one day: the record belongs to the earlier opening
      if (act && act.cycle && box.cycle && act.cycle !== box.cycle) act = null;
      const actionStatus = (act && act.status) || 'none';
      if (actionStatus !== 'resolved') {
        // openedAt IS the "since when" timestamp already — no extra write needed.
        const daysUnresolved = Math.max(0, -daysUntil(box.openedAt));
        boxOpenUnresolved.push({ boxId: doc.id, dept: box.dept || '—', openedAt: box.openedAt, actionStatus, ackBy: act ? act.ackBy : '', daysUnresolved, noUsage: !!box.openedTime && !box.usedAt && !(box.noUse && (box.noUse.k || '') === (box.cycle || '')) });
      }
    }
  });

  // Oldest-unresolved-first — the whole point of tracking daysUnresolved is
  // to stop the reminder reading as an undifferentiated wall of "still
  // pending" rows; the item that's been sitting longest is the one most at
  // risk of being forgotten, so it belongs at the top, not wherever it
  // happened to sort by box ID or expiry date.
  expiryUnresolved.sort((a, b) => b.daysUnresolved - a.daysUnresolved);
  boxOpenUnresolved.sort((a, b) => b.daysUnresolved - a.daysUnresolved);

  problems.sort((a, b) => b.daysUnresolved - a.daysUnresolved);

  return { expiryUnresolved, boxOpenUnresolved, problems, fixes };
}

// ── Build HTML Email ───────────────────────────────────────────
// Read on a phone as often as on a computer, so: one card per box, the most urgent
// box first, nothing wider than the screen, and a button that opens that box in the
// app. Built from tables with inline styles because mail programs drop the rest.
const APP_URL = 'https://emergencyboxnotyfykpnhos.web.app';
const MAIL_TONE = {
  expired:  { fg: '#A81E1E', bg: '#FBE6E6' }, critical: { fg: '#A81E1E', bg: '#FBE6E6' },
  warning:  { fg: '#7A4A00', bg: '#FCEFD6' }, notice:   { fg: '#165C88', bg: '#E4EFF7' },
  ok:       { fg: '#0B6B57', bg: '#DFF3EC' }, wait:     { fg: '#7A4A00', bg: '#FCEFD6' },
};
function _mailDate() {
  return new Date().toLocaleDateString('th-TH', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: 'Asia/Bangkok' });
}
function _returnText(a) {
  return a.returnDaysLeft < 0 ? `เกินกำหนดส่งคืน ${Math.abs(a.returnDaysLeft)} วัน` : a.returnDaysLeft === 0 ? 'ครบกำหนดส่งคืนวันนี้' : `ส่งคืนภายใน ${a.returnDaysLeft} วัน`;
}
function _againText(a) {
  return `บันทึกไว้ว่า${a.doneAs ? ` "${a.doneAs}"` : 'จัดการแล้ว'} แต่ในแอปยังมียานี้อยู่ในกล่อง กรุณาตรวจกล่อง ถ้าเอาออกแล้วให้แก้ล็อตในแอป`;
}
function _mailTag(text, tone) {
  return `<span style="display:inline-block;padding:3px 9px;border-radius:7px;background:${MAIL_TONE[tone].bg};color:${MAIL_TONE[tone].fg};font-size:13px;font-weight:700;white-space:nowrap">${escHtml(text)}</span>`;
}
function _mailPlace(name, isOut) {
  const c = isOut ? PLACE_COLOR[name] || '#3D4F5C' : '';
  return `<span style="display:inline-block;padding:3px 9px;border-radius:7px;background:${c || '#DCE6EC'};color:${c ? '#FFFFFF' : '#33485A'};font-size:13px;font-weight:700">${escHtml(name)}</span>`;
}
function _mailShell(title, lead, inner) {
  return `<!DOCTYPE html>
<html lang="th">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>EB Notify</title></head>
<body style="margin:0;padding:0;background:#EEF3F7;font-family:'IBM Plex Sans Thai','Sarabun','Noto Sans Thai',Tahoma,Arial,sans-serif;color:#22333F">
<div style="display:none;max-height:0;overflow:hidden">${escHtml(lead)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EEF3F7"><tr><td align="center" style="padding:16px 10px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;text-align:left">
    <tr><td style="padding:22px 20px;background:#14506E;border-radius:14px;color:#FFFFFF">
      <div style="font-size:13px;color:#CFE3EE">ห้องยา โรงพยาบาลกรงปินัง · ${_mailDate()}</div>
      <div style="margin-top:6px;font-size:22px;line-height:1.35;font-weight:700">${escHtml(title)}</div>
      <div style="margin-top:6px;font-size:15px;line-height:1.5;color:#E6F1F7">${escHtml(lead)}</div>
    </td></tr>
    ${inner}
    <tr><td align="center" style="padding:20px 10px 8px">
      <a href="${APP_URL}" style="display:inline-block;padding:13px 30px;border-radius:10px;background:#165C88;color:#FFFFFF;font-size:16px;font-weight:700;text-decoration:none">เปิดแอป</a>
    </td></tr>
    <tr><td align="center" style="padding:8px 10px 16px;font-size:12.5px;line-height:1.6;color:#5C6D7B">ส่งอัตโนมัติจากระบบ Emergency Box Notify<br>ไม่ต้องตอบกลับอีเมลนี้</td></tr>
  </table>
</td></tr></table>
</body>
</html>`;
}
function _mailCard(inner) {
  return `<tr><td style="padding-top:12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FFFFFF;border:1px solid #DCE6EC;border-radius:14px">${inner}</table></td></tr>`;
}
// Alerts arrive sorted by date, so the boxes come out most urgent first.
function _byBox(alerts) {
  const m = new Map();
  alerts.forEach(a => { if (!m.has(a.boxId)) m.set(a.boxId, []); m.get(a.boxId).push(a); });
  return [...m.values()];
}
// What to do with one box. In this hospital the ward brings the box to the pharmacy.
function _boxTodo(rows) {
  const a = rows[0], urgent = a.status === 'expired' || a.status === 'critical';
  if (a.isOut) return urgent ? `แจ้ง ${a.location} นำกล่องมาแลกที่ห้องยา` : `นัด ${a.location} นำกล่องมาแลกที่ห้องยาก่อน ${a.returnDeadlineThai}`;
  return urgent ? 'เปลี่ยนยาในกล่องก่อนจ่ายออก' : `เปลี่ยนยาในกล่องก่อน ${a.returnDeadlineThai}`;
}
function _mailLead(alerts) {
  const n = alerts.filter(a => a.status === 'expired' || a.status === 'critical').length;
  return n ? `ต้องจัดการด่วน ${n} รายการ ใน ${_byBox(alerts.filter(a => a.status === 'expired' || a.status === 'critical')).length} กล่อง` : `ยังไม่มีรายการด่วน มียาใกล้กำหนด ${alerts.length} รายการ`;
}
// Boxes that need nothing for their drugs, with the stage they are in.
function _mailRest(summaries, skip) {
  const rest = (summaries || []).filter(b => !skip.has(b.boxId));
  if (!rest.length) return '';
  return _mailCard(`<tr><td style="padding:14px 18px 4px;font-size:16px;font-weight:700">${skip.size ? 'กล่องอื่น ไม่มียาที่ต้องจัดการ' : 'สถานะทุกกล่อง'}</td></tr>` + rest.map(b => `<tr><td style="padding:9px 18px;border-top:1px solid #EDF2F5">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td style="font-size:15px;font-weight:700">${escHtml(b.boxId)}</td>
        <td align="right" style="font-size:13px;line-height:2">${_mailPlace(b.isOut ? b.dept || 'หน่วยงาน' : 'ห้องยา', b.isOut)} ${b.stage === 'verified' ? (b.isOut ? '' : _mailTag('พร้อมจ่าย', 'ok')) : _mailTag(stageIconLabel(b.stage).label, 'wait')}</td>
      </tr></table>
      ${b.nearestExpiry ? `<div style="font-size:13px;color:#5C6D7B">หมดอายุเร็วที่สุด ${thaiDate(b.nearestExpiry)}</div>` : ''}
    </td></tr>`).join(''));
}
// `all`: every alert, when only the urgent ones are sent. Their boxes are not "fine".
function buildHtmlEmail(alerts, summaries, all = alerts) {
  const count = st => alerts.filter(a => st.includes(a.status)).length;
  const tile = (n, label, tone) => `<td width="33%" style="padding:12px 6px;text-align:center"><div style="font-size:26px;line-height:1.2;font-weight:700;color:${n ? MAIL_TONE[tone].fg : '#7A8994'}">${n}</div><div style="font-size:13px;color:#4A5C6A">${label}</div></td>`;
  const boxes = _byBox(alerts).map(rows => {
    const a = rows[0];
    return _mailCard(`<tr><td style="padding:14px 18px 12px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
          <td style="font-size:20px;font-weight:700">${escHtml(a.boxId)} &nbsp;${_mailPlace(a.location, a.isOut)}</td>
          <td align="right"><a href="${APP_URL}/?goto=box&amp;boxId=${encodeURIComponent(a.boxId)}" style="display:inline-block;padding:8px 14px;border-radius:9px;border:1px solid #B9D2E2;color:#165C88;font-size:14px;font-weight:700;text-decoration:none;white-space:nowrap">เปิดกล่องนี้</a></td>
        </tr></table>
        <div style="margin-top:6px;font-size:14.5px;line-height:1.5;color:#33485A">${escHtml(_boxTodo(rows))}</div>
      </td></tr>` + rows.map(d => `<tr><td style="padding:11px 18px;border-top:1px solid #EDF2F5">
        <div style="font-size:15px;line-height:1.5;font-weight:600">${escHtml(d.drugName)}${d.isHAD ? ' <span style="padding:1px 6px;border-radius:5px;background:#FCEEE3;color:#A93A0A;font-size:12px;font-weight:700">HAD</span>' : ''}</div>
        <div style="margin-top:3px;font-size:13.5px;line-height:1.9;color:#4A5C6A">${_mailTag(_returnText(d), d.status)} &nbsp;หมดอายุ ${d.expiryThai} · <span style="white-space:nowrap">จำนวน ${Number(d.qty) || 0}</span></div>${d.actionStatus === 'again' ? `
        <div style="margin-top:3px;font-size:13.5px;line-height:1.6;color:#A81E1E">${escHtml(_againText(d))}</div>` : ''}
      </td></tr>`).join(''));
  }).join('');
  const more = all.length - alerts.length;
  return _mailShell(count(['expired', 'critical']) ? 'ยาในกล่องฉุกเฉินต้องเปลี่ยนด่วน' : 'ยาในกล่องฉุกเฉินใกล้หมดอายุ', _mailLead(alerts),
    _mailCard(`<tr>${tile(count(['expired', 'critical']), 'ต้องจัดการด่วน', 'critical')}${tile(all.filter(a => a.status === 'warning').length, 'ใกล้กำหนดส่งคืน', 'warning')}${tile(all.filter(a => a.status === 'notice').length, 'เตือนล่วงหน้า', 'notice')}</tr>`)
    + boxes
    + (more > 0 ? `<tr><td style="padding:14px 8px 0;font-size:13.5px;line-height:1.6;color:#4A5C6A">มียาที่ยังไม่ด่วนอีก ${more} รายการ ดูได้ในแอป หรือในรายงานวันจันทร์</td></tr>` : '')
    + _mailRest(summaries, new Set(all.map(a => a.boxId))));
}

// ── Build plain-text fallback ──────────────────────────────────
function buildPlainText(alerts, summaries, all = alerts) {
  const more = all.length - alerts.length, skip = new Set(all.map(a => a.boxId)), rest = (summaries || []).filter(b => !skip.has(b.boxId));
  return [
    'ยาใกล้หมดอายุในกล่องฉุกเฉิน รพ.กรงปินัง', _mailDate(), _mailLead(alerts), '',
    ..._byBox(alerts).flatMap(rows => [
      `${rows[0].boxId} (${rows[0].location}): ${_boxTodo(rows)}`,
      ...rows.map(d => `- ${d.drugName}${d.isHAD ? ' [HAD]' : ''} · ${_returnText(d)} · หมดอายุ ${d.expiryThai} · จำนวน ${Number(d.qty) || 0}${d.actionStatus === 'again' ? `\n  ${_againText(d)}` : ''}`), '']),
    ...(more > 0 ? [`มียาที่ยังไม่ด่วนอีก ${more} รายการ`, ''] : []),
    ...(rest.length ? [`ไม่มียาที่ต้องจัดการ: ${rest.map(b => b.boxId).join(', ')}`, ''] : []),
    APP_URL,
  ].join('\n');
}

// ── Send Email via Gmail SMTP ──────────────────────────────────
async function sendEmail(alerts, summaries, all) {
  const from = process.env.EMAIL_FROM;
  const pass = process.env.EMAIL_PASS;
  const to   = process.env.EMAIL_TO;
  if (!from || !pass || !to || !to.trim()) { console.log('⚠️  Email: ไม่ได้ตั้งค่า secrets (EMAIL_FROM / EMAIL_PASS / EMAIL_TO)'); return false; }

  console.log(`📧 Email: from=${from} to=${to}`);

  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: from, pass },
    connectionTimeout: 15000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });

  const expired  = alerts.filter(a => a.status === 'expired').length;
  const critical = alerts.filter(a => a.status === 'critical').length;
  let subject = `รายงานยาใกล้หมดอายุ Emergency Box ${alerts.length} รายการ รพ.กรงปินัง`;
  if (expired)        subject = `[ด่วน] ยาหมดอายุแล้ว ${expired} รายการ Emergency Box รพ.กรงปินัง`;
  else if (critical)  subject = `[ด่วน] ยาต้องส่งคืนด่วน ${critical} รายการ Emergency Box รพ.กรงปินัง`;

  const toList = to.split(',').map(e => e.trim()).filter(Boolean);
  const msgId  = `<eb-notify-${Date.now()}@emergencyboxnotyfykpnhos.web.app>`;

  try {
    await transporter.sendMail({
      from: `"EB Notify รพ.กรงปินัง" <${from}>`,
      to: toList,
      replyTo: from,
      subject,
      text: buildPlainText(alerts, summaries, all),
      html: buildHtmlEmail(alerts, summaries, all),
      headers: {
        'Message-ID': msgId,
        'X-Entity-Ref-ID': msgId,
      },
    });
    console.log(`✅ Email: ส่งถึง ${to} สำเร็จ`);
    return true;
  } catch (err) {
    console.error('❌ Email error:', err.message);
    return false;
  }
}

// ── All-clear email (Monday, no alerts) ───────────────────────
// "No drugs near expiry" must not read as "every box can be used": boxes that are
// not checked yet are named first, and every box is listed with its state.
function _clearLead(summaries) {
  const n = summaries.filter(s => s.stage !== 'verified').length;
  return n ? `พร้อมใช้งาน ${summaries.length - n} จาก ${summaries.length} กล่อง อีก ${n} กล่องยังไม่ผ่านการตรวจสอบ` : `พร้อมใช้งานครบทั้ง ${summaries.length} กล่อง`;
}
// `handled`: lots that are near expiry but already dealt with
function _clearTitle(handled) { return handled ? `ไม่มียาที่ต้องจัดการ (ยาใกล้หมดอายุ ${handled} รายการบันทึกการจัดการครบแล้ว)` : `ไม่มียาหมดอายุภายใน ${THRESHOLD_DAYS} วัน`; }
function buildAllClearHtml(summaries, handled) {
  return _mailShell(_clearTitle(handled), _clearLead(summaries), _mailRest([...summaries.filter(s => s.stage !== 'verified'), ...summaries.filter(s => s.stage === 'verified')], new Set()));
}
function buildAllClearPlainText(summaries, handled) {
  return ['รายงานประจำสัปดาห์ กล่องฉุกเฉิน รพ.กรงปินัง', _mailDate(), _clearTitle(handled), _clearLead(summaries), '',
    ...summaries.map(b => `- ${b.boxId} · ${b.isOut ? b.dept || 'หน่วยงาน' : 'ห้องยา'} · ${stageIconLabel(b.stage).label}${b.nearestExpiry ? ` · หมดอายุเร็วที่สุด ${thaiDate(b.nearestExpiry)}` : ''}`), '', APP_URL].join('\n');
}

async function sendAllClearEmail(summaries, handled) {
  const from = process.env.EMAIL_FROM;
  const pass = process.env.EMAIL_PASS;
  const to   = process.env.EMAIL_TO;
  if (!from || !pass || !to || !to.trim()) { console.log('⚠️  Email: ไม่ได้ตั้งค่า secrets'); return false; }

  const transporter = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: from, pass }, connectionTimeout: 15000, greetingTimeout: 10000, socketTimeout: 20000 });
  const msgId = `<eb-allclear-${Date.now()}@emergencyboxnotyfykpnhos.web.app>`;
  try {
    await transporter.sendMail({
      from: `"EB Notify รพ.กรงปินัง" <${from}>`,
      to: to.split(',').map(e => e.trim()).filter(Boolean),
      replyTo: from,
      subject: `รายงานประจำสัปดาห์ Emergency Box — ${handled ? 'ไม่มียาที่ต้องจัดการ' : 'ไม่พบยาใกล้หมดอายุ'}`,
      text: buildAllClearPlainText(summaries, handled),
      html: buildAllClearHtml(summaries, handled),
      headers: { 'Message-ID': msgId, 'X-Entity-Ref-ID': msgId },
    });
    console.log(`✅ Email all-clear: ส่งถึง ${to} สำเร็จ`);
    return true;
  } catch (err) {
    console.error('❌ Email all-clear error:', err.message);
    return false;
  }
}

// ── Main ───────────────────────────────────────────────────────
async function main() {
  const isMonday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'Asia/Bangkok' }).format(new Date()) === 'Mon';

  const _notifSettings = await loadNotifySettingsDoc();
  const _thresholdOverride = Number(_notifSettings.thresholdDays);
  if (!isNaN(_thresholdOverride) && _thresholdOverride > 0) {
    THRESHOLD_DAYS = Math.min(Math.round(_thresholdOverride), 365);
  }

  console.log(`\n🔍 ตรวจสอบยาใกล้หมดอายุ (ภายใน ${THRESHOLD_DAYS} วัน)...`);
  console.log(`📅 วันที่: ${TODAY.toLocaleDateString('th-TH', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}`);
  console.log(`📋 โหมด: ${IS_MANUAL ? 'ส่งทันที (กดปุ่มจากแอป)' : isMonday ? 'รายงานประจำสัปดาห์ (วันจันทร์)' : 'ตรวจเฉพาะยาวิกฤต (อังคาร–อาทิตย์)'}\n`);

  // dedup: cron เช็คว่าส่งวันนี้ไปแล้วหรือยัง — กดปุ่มเองข้ามการเช็ค
  if (!IS_MANUAL) {
    if ((_notifSettings.lastDailyRunDate || '') === TODAY_ISO) {
      console.log(`⏭  รอบประจำวันของวันนี้ (${TODAY_ISO}) ทำเสร็จแล้ว — ข้ามการรันซ้ำ`);
      process.exit(0);
    }
    const lastSent = _notifSettings.lastSentDate || '';
    if (lastSent === TODAY_ISO) {
      console.log(`⏭  ส่งแจ้งเตือนไปแล้วในวันนี้ (${TODAY_ISO}) — ข้ามการส่งซ้ำ`);
      // sent by hand before 09:00: that run did today's whole check, so record it
      // or the app reports the daily run as missing
      await markDailyRunDone();
      process.exit(0);
    }
  } else {
    console.log('📲 Manual trigger — ข้ามการเช็ค dedup ส่งทันที');
  }

  const mailed = !IS_MANUAL && _notifSettings.lastEmailDate === TODAY_ISO; // an earlier run today mailed it, but LINE failed

  let alerts, summaries;
  try {
    alerts = await fetchExpiringDrugs();
    summaries = await fetchBoxSummaries();
  } catch (err) {
    console.error('❌ Firestore error:', err.message);
    process.exit(1);
  }
  if (!summaries.length) { console.error('❌ ไม่พบข้อมูลกล่อง — ไม่ส่งรายงานที่อาจผิด'); process.exit(1); }
  await logKpiIncidents(alerts);
  await logKpiReadiness(summaries);

  // who has seen or closed what; without it every alert counts as open
  // (one more try first: the fallback below cannot name opened boxes or ward problems)
  const open = await fetchUnresolvedReminders(alerts).catch(() => new Promise(r => setTimeout(r, 5000)).then(() => fetchUnresolvedReminders(alerts))).catch(err => {
    console.error('❌ fetchUnresolvedReminders error:', err.message);
    return { expiryUnresolved: alerts.map(a => ({ ...a, actionStatus: 'none', daysUnresolved: 0 })), boxOpenUnresolved: [], problems: [] };
  });
  const rows = todo({ expiry: open.expiryUnresolved, opened: open.boxOpenUnresolved, problems: open.problems, fixes: open.fixes, broken: [...BROKEN].filter(id => summaries.some(s => s.boxId === id)), summaries, daysUntil });
  // a lot somebody has dealt with is not reported again, by LINE or email
  const left = [...open.expiryUnresolved].sort((a, b) => a.daysLeft - b.daysLeft);
  const urgentAlerts = left.filter(a => a.status === 'expired' || a.status === 'critical');
  const full = isMonday || IS_MANUAL;
  const wantLine = full || rows.some(r => r.items.some(x => x.push));
  const wantMail = full || urgentAlerts.length > 0;
  console.log(`📊 งานวันนี้ ${rows.length} กล่อง · ยาใกล้หมดอายุ ${alerts.length} รายการ (ด่วน ${urgentAlerts.length})`);
  rows.forEach(r => console.log(`   ${r.boxId} [${r.place}] ${r.items.map(x => x.title).join(' / ')}`));

  const day = buildDaily({ rows, summaries, full, dateText: TODAY.toLocaleDateString('th-TH', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) });
  // true = sent, false = failed, null = not wanted or not set up
  const line = wantLine ? await sendLine(day.alt, day.card, day.text).catch(err => { console.error('❌ LINE:', err.message); return false; }) : null;
  const mail = !wantMail ? null : mailed ? true : await (left.length ? sendEmail(full ? left : urgentAlerts, summaries, left) : sendAllClearEmail(summaries, alerts.length)).catch(err => { console.error('❌ Email:', err.message); return false; });

  const word = (v, want) => !want ? 'ไม่มีเรื่องต้องส่งวันนี้' : v ? '✅ สำเร็จ' : v === null ? 'ไม่ได้ตั้งค่า' : '❌ ไม่สำเร็จ';
  console.log(`LINE:  ${word(line, wantLine)}\nEmail: ${word(mail, wantMail)}`);

  if (line === false) {
    if (mail) await markEmailSent();
    console.error('❌ ส่ง LINE ไม่สำเร็จ — ไม่บันทึกว่าส่งแล้ว เพื่อให้รอบสำรองส่งใหม่');
    process.exit(1);
  }
  if (wantMail && mail === false && !line && process.env.EMAIL_FROM) process.exit(1); // nothing got out
  if (line || mail) await markSentToday();
  await markDailyRunDone();
  // never fails the morning run; a month that could not be sent is tried again tomorrow
  if (!IS_MANUAL) await sendMonth().catch(err => console.log(`::warning::สรุปรายเดือนยังไม่ได้ส่ง: ${err.message}`));
}

async function sendMonth() {
  const m = lastMonth(TODAY_ISO), ref = db.collection('app_settings').doc('notifications');
  // read again: when the first read failed the settings are empty, and an old month would go out twice
  const settings = (await ref.get()).data() || {};
  if ((settings.lineKinds || {}).month === false || settings.lastMonthSum === m.key) return;
  const read = (name, field) => db.collection(name).where(field, '>=', m.from).where(field, '<=', m.to).get().then(s => s.docs.map(d => d.data()));
  const [use, log, kpi] = await Promise.all([read('usage_log', 'recordedAt'), read('audit_log', 'date'), read('kpi_events', 'date')]);
  const data = monthData({ use, log, ready: kpi.filter(e => e.type === 'readiness_snapshot') });
  if (data.out.length || data.back || data.drugs.length) {
    const x = buildMonth({ label: m.label, ...data }), ok = await sendLine(x.alt, x.card, x.text);
    if (ok === null) return; // LINE is not set up
    if (!ok) throw new Error('ส่ง LINE ไม่สำเร็จ');
  }
  await ref.set({ lastMonthSum: m.key }, { merge: true });
  console.log(`📊 สรุปเดือน${m.label}: ✅`);
}

main().catch(err => { console.error(err); process.exit(1); });
