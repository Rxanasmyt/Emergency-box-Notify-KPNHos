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
const https = require('https');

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
  } catch { return {}; }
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
async function fetchExpiringDrugs() {
  const alerts = [];

  // Get all boxes
  const boxSnap = await db.collection('boxes').get();
  const boxes = {};
  boxSnap.forEach(doc => { boxes[doc.id] = doc.data(); });
  console.log(`📦 boxes collection: ${boxSnap.size} documents`);

  // Get all box_drugs
  const bdSnap = await db.collection('box_drugs').get();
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
  const boxSnap = await db.collection('boxes').get();
  const bdSnap = await db.collection('box_drugs').get();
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
      drugCount: drugs.length,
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
    db.collection('boxes').get(),
  ]);
  const expActions = {};
  expActSnap.forEach(d => { expActions[d.id] = d.data(); });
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
  const problems = [];
  boxSnap.forEach(doc => {
    const box = doc.data() || {};
    const ck = box.check;
    if (box.dispense && !box.receiver && ck && ck.ok === false && ck.date >= box.dispense) {
      problems.push({ boxId: doc.id, dept: box.dept || '—', text: [(ck.why || []).filter(x => x !== 'อื่นๆ' || !ck.note).join(', '), ck.note].filter(Boolean).join(' · ') || 'พบปัญหา', actionStatus: ck.ack ? 'acknowledged' : 'none', daysUnresolved: Math.max(0, -daysUntil(ck.date)) });
    }
    if (box.dispense && !box.receiver && box.openedAt) {
      let act = boxOpenActions[_boxOpenActionId(doc.id, box.openedAt)];
      // opened twice on one day: the record belongs to the earlier opening
      if (act && act.cycle && box.cycle && act.cycle !== box.cycle) act = null;
      const actionStatus = (act && act.status) || 'none';
      if (actionStatus !== 'resolved') {
        // openedAt IS the "since when" timestamp already — no extra write needed.
        const daysUnresolved = Math.max(0, -daysUntil(box.openedAt));
        boxOpenUnresolved.push({ boxId: doc.id, dept: box.dept || '—', openedAt: box.openedAt, actionStatus, ackBy: act ? act.ackBy : '', daysUnresolved });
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

  return { expiryUnresolved, boxOpenUnresolved, problems };
}

function _daysUnresolvedText(days) {
  return days <= 0 ? 'พบวันนี้' : `ค้างมา ${days} วัน`;
}

// Compact row: box id + description on the left, a small status pill on the
// right — this reminder is meant to be scanned in a few seconds each
// morning, not read line by line like the main alert cards. `uri` makes the
// WHOLE row tappable (a Flex box's own `action` property, same mechanism
// drugCard()'s deep-link row already uses) so a reader can jump straight
// into acting on THIS specific item instead of only a generic "open the
// app" button on the summary bubble — the same landing+highlight flow the
// original alert's own deep link already uses (see index.html's
// _armHighlightAlert).
function _reminderRow(boxId, desc, actionStatus, daysUnresolved, uri) {
  const pillColor = actionStatus === 'acknowledged' ? '#B5740F' : '#B42121';
  const pillLabel = actionStatus === 'acknowledged' ? '🟡 รับทราบแล้ว' : '🔴 ยังไม่รับทราบ';
  return {
    type: 'box', layout: 'vertical', margin: 'md', paddingAll: '10px',
    backgroundColor: '#FFFFFF', cornerRadius: '10px',
    action: { type: 'uri', uri },
    contents: [
      { type: 'box', layout: 'horizontal', alignItems: 'center', contents: [
        { type: 'text', text: boxId.toUpperCase(), size: 'sm', weight: 'bold', color: '#1A1A2E', flex: 0 },
        { type: 'text', text: desc, size: 'xs', color: '#455A64', flex: 1, margin: 'sm', wrap: true },
      ] },
      { type: 'box', layout: 'horizontal', margin: 'sm', alignItems: 'center', contents: [
        { type: 'text', text: _daysUnresolvedText(daysUnresolved), size: 'xs', color: daysUnresolved >= 3 ? '#B42121' : '#9AAAB8', weight: daysUnresolved >= 3 ? 'bold' : 'regular', flex: 1 },
        {
          type: 'box', layout: 'vertical', flex: 0, backgroundColor: pillColor === '#B5740F' ? '#FBF1E0' : '#FCEDED',
          cornerRadius: '20px', paddingTop: '4px', paddingBottom: '4px', paddingStart: '10px', paddingEnd: '10px',
          contents: [{ type: 'text', text: pillLabel, color: pillColor, size: 'xs', weight: 'bold' }],
        },
      ] },
    ],
  };
}

function _expiryDeepLink(a) {
  return `https://emergencyboxnotyfykpnhos.web.app/?goto=expiry&boxId=${encodeURIComponent(a.boxId)}&drugName=${encodeURIComponent(a.drugName)}&expiry=${encodeURIComponent(a.expiry)}`;
}
function _boxOpenDeepLink(b) {
  return `https://emergencyboxnotyfykpnhos.web.app/?goto=boxopen&boxId=${encodeURIComponent(b.boxId)}&openedAt=${encodeURIComponent(b.openedAt)}`;
}

// statBox: same 2-column stat-tile look buildFlexMessages()'s own summary
// bubble already established for this app's LINE cards — reused here
// (rather than the plain text-only summary the first round of this
// reminder shipped with) so a reader gets the same at-a-glance "how much"
// read every other daily alert already gives them, not a visually flatter
// message for what's arguably the more urgent one (a REPEATED, unresolved
// risk).
function _reminderStatBox(emoji, count, label, bg) {
  return {
    type: 'box', layout: 'vertical', flex: 1, margin: 'sm',
    backgroundColor: bg, cornerRadius: '14px', paddingAll: '14px',
    contents: [
      { type: 'text', text: String(count), size: '3xl', weight: 'bold', color: '#FFFFFF', align: 'center' },
      { type: 'text', text: emoji, size: 'lg', align: 'center', margin: 'xs' },
      { type: 'text', text: label, size: 'xs', color: '#FFFFFF', align: 'center', wrap: true, margin: 'xs' },
    ],
  };
}

function buildUnresolvedReminderFlex(expiryUnresolved, boxOpenUnresolved, problems = []) {
  const bubbles = [];
  const maxDaysUnresolved = Math.max(0, ...expiryUnresolved.map(a => a.daysUnresolved), ...boxOpenUnresolved.map(b => b.daysUnresolved), ...problems.map(b => b.daysUnresolved));

  // Summary bubble — same header-image + dark-body + stat-tile family as
  // buildFlexMessages()'s own summary bubble, instead of a flatter, plainer
  // treatment for what is arguably the message that most needs to visually
  // stand out (a risk that's already been flagged once and still isn't
  // closed).
  bubbles.push({
    type: 'bubble', size: 'mega',
    header: {
      type: 'box', layout: 'vertical', paddingAll: '0px',
      contents: [{ type: 'image', url: 'https://cdns.yellow-idea.com/moph/20250602/moph-flex-header-1.png', size: 'full', aspectRatio: '3120:885', aspectMode: 'cover' }],
    },
    body: {
      type: 'box', layout: 'vertical', backgroundColor: '#4A2C0A', paddingAll: '20px', spacing: 'none',
      contents: [
        { type: 'text', text: '⏰  แจ้งเตือนค้าง', weight: 'bold', size: 'xl', color: '#FFFFFF' },
        { type: 'text', text: 'ยังไม่รับทราบ/ดำเนินการ — เตือนซ้ำทุกวันจนกว่าจะบันทึกเสร็จ', size: 'xs', color: '#FDE9C8', margin: 'xs', wrap: true },
        { type: 'separator', margin: 'lg', color: '#6B4423' },
        { type: 'box', layout: 'horizontal', margin: 'lg', contents: [
          _reminderStatBox('💊', expiryUnresolved.length, 'ยาใกล้หมดอายุ', '#B71C1C'),
          _reminderStatBox('🔔', boxOpenUnresolved.length, 'กล่องเปิดใช้งาน', '#1A6FA3'),
          ...(problems.length ? [_reminderStatBox('🔧', problems.length, 'พบปัญหา', '#8E1818')] : []),
        ] },
        maxDaysUnresolved >= 3 ? {
          type: 'box', layout: 'horizontal', margin: 'lg', backgroundColor: '#6B2E00',
          cornerRadius: '10px', paddingAll: '10px', alignItems: 'center',
          contents: [{
            type: 'text', wrap: true, size: 'xs', color: '#FFE7C2',
            text: `⚠️  รายการที่ค้างนานที่สุดค้างมาแล้ว ${maxDaysUnresolved} วัน — ควรดำเนินการโดยเร็ว`,
          }],
        } : null,
      ].filter(Boolean),
    },
    footer: {
      type: 'box', layout: 'vertical', backgroundColor: '#3A2208', paddingAll: '14px',
      contents: [{
        type: 'button', style: 'primary', color: '#B45F06', height: 'sm',
        action: { type: 'uri', label: '🔗  เปิดแอป EB Notify', uri: 'https://emergencyboxnotyfykpnhos.web.app' },
      }],
    },
  });

  // Chunked 6 rows/bubble (each row is now taller — two lines plus a status
  // pill — so 6 fits as comfortably as the plain 8-row layout the first
  // round used), same "no silent cap" discipline as this file's other
  // carousels — this app's fixed ~10-box catalog makes hitting the
  // 12-bubble LINE carousel limit practically impossible, but the pattern
  // is kept consistent rather than assumed safe by scale alone.
  for (let i = 0; i < expiryUnresolved.length && bubbles.length < 11; i += 6) {
    const chunk = expiryUnresolved.slice(i, i + 6);
    bubbles.push({
      type: 'bubble', size: 'mega',
      header: { type: 'box', layout: 'vertical', backgroundColor: '#B71C1C', paddingAll: '14px', contents: [
        { type: 'text', text: '💊 ยาใกล้หมดอายุ — ยังไม่ดำเนินการ', color: '#FFFFFF', weight: 'bold', size: 'sm', wrap: true },
      ] },
      body: {
        type: 'box', layout: 'vertical', backgroundColor: '#FFF5F5', paddingAll: '12px', spacing: 'none',
        contents: chunk.map(a => _reminderRow(a.boxId, `${a.drugName} · ${a.statusLabel}`, a.actionStatus, a.daysUnresolved, _expiryDeepLink(a))),
      },
    });
  }

  for (let i = 0; i < boxOpenUnresolved.length && bubbles.length < 12; i += 6) {
    const chunk = boxOpenUnresolved.slice(i, i + 6);
    bubbles.push({
      type: 'bubble', size: 'mega',
      header: { type: 'box', layout: 'vertical', backgroundColor: '#1A6FA3', paddingAll: '14px', contents: [
        { type: 'text', text: '🔔 กล่องเปิดใช้งาน — ยังไม่ได้แลกกล่องใหม่', color: '#FFFFFF', weight: 'bold', size: 'sm', wrap: true },
      ] },
      body: {
        type: 'box', layout: 'vertical', backgroundColor: '#F0F8FF', paddingAll: '12px', spacing: 'none',
        contents: chunk.map(b => _reminderRow(b.boxId, `หน่วยงาน ${b.dept} · เปิดใช้งานเมื่อ ${thaiDate(b.openedAt)}`, b.actionStatus, b.daysUnresolved, _boxOpenDeepLink(b))),
      },
    });
  }

  // problems go right after the summary, and the carousel limit still holds
  if (problems.length) {
    bubbles.splice(1, 0, {
      type: 'bubble', size: 'mega',
      header: { type: 'box', layout: 'vertical', backgroundColor: '#8E1818', paddingAll: '14px', contents: [
        { type: 'text', text: '🔧 หน่วยงานพบปัญหาที่กล่อง — รอรับคืน/แก้ไข', color: '#FFFFFF', weight: 'bold', size: 'sm', wrap: true },
      ] },
      body: {
        type: 'box', layout: 'vertical', backgroundColor: '#FFF5F5', paddingAll: '12px', spacing: 'none',
        contents: problems.slice(0, 10).map(b => _reminderRow(b.boxId, `${b.dept} · ${b.text}`, b.actionStatus, b.daysUnresolved, `https://emergencyboxnotyfykpnhos.web.app/?goto=problem&boxId=${encodeURIComponent(b.boxId)}`)),
      },
    });
    bubbles.length = Math.min(bubbles.length, 12);
  }

  return [{
    type: 'flex',
    altText: `⏰ แจ้งเตือนค้าง — ยาใกล้หมดอายุ ${expiryUnresolved.length} รายการ, กล่องเปิดใช้งาน ${boxOpenUnresolved.length} กล่อง${problems.length ? `, พบปัญหา ${problems.length} กล่อง` : ''} ยังไม่ดำเนินการ`,
    contents: { type: 'carousel', contents: bubbles },
  }];
}

// ── Build the all-clear LINE message as a Flex carousel — mirrors
// buildFlexMessages' premium card style (stat tiles + colored box cards)
// instead of a wall of plain text, so the per-box breakdown is scannable
// at a glance rather than requiring the reader to parse line-by-line.
function buildAllClearFlexMessages(summaries) {
  const dateStr = TODAY.toLocaleDateString('th-TH', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: 'Asia/Bangkok',
  });
  const verifiedCount = summaries.filter(s => s.stage === 'verified').length;
  const outCount = summaries.filter(s => s.isOut).length;
  const needsAttnCount = summaries.filter(s => s.stage !== 'verified').length;

  function statBox(emoji, count, label, bg) {
    return {
      type: 'box', layout: 'vertical', flex: 1, margin: 'sm',
      backgroundColor: bg, cornerRadius: '14px', paddingAll: '14px',
      contents: [
        { type: 'text', text: String(count), size: '3xl', weight: 'bold', color: '#FFFFFF', align: 'center' },
        { type: 'text', text: emoji, size: 'lg', align: 'center', margin: 'xs' },
        { type: 'text', text: label, size: 'xs', color: '#FFFFFF', align: 'center', wrap: true, margin: 'xs' },
      ],
    };
  }

  function pill(text, bg, fg = '#FFFFFF') {
    return {
      type: 'box', layout: 'vertical', flex: 0,
      backgroundColor: bg, cornerRadius: '20px',
      paddingTop: '4px', paddingBottom: '4px', paddingStart: '10px', paddingEnd: '10px',
      contents: [{ type: 'text', text, color: fg, size: 'xs', weight: 'bold' }],
    };
  }

  function boxCard(s, borderColor, itemBg) {
    const { label: stageLabel } = stageIconLabel(s.stage);
    const locText = s.isOut ? `🏥  จ่ายออก → ${s.dept || 'หน่วยงาน'}` : '💊  อยู่ห้องยา';
    const expText = s.nearestExpiry ? `เหลือ ${s.daysLeft} วัน (${thaiDate(s.nearestExpiry)})` : 'ไม่มีข้อมูล';
    return {
      type: 'box', layout: 'vertical', margin: 'md',
      backgroundColor: borderColor, cornerRadius: '14px', paddingAll: '2px',
      contents: [{
        type: 'box', layout: 'vertical',
        backgroundColor: itemBg, cornerRadius: '12px', paddingAll: '14px',
        contents: [
          { type: 'box', layout: 'horizontal', alignItems: 'center', contents: [
            pill(s.boxId.toUpperCase(), borderColor),
            { type: 'text', text: stageLabel, size: 'sm', weight: 'bold', color: '#1A1A2E', flex: 1, margin: 'sm', wrap: true },
          ] },
          { type: 'box', layout: 'horizontal', margin: 'sm', alignItems: 'center',
            backgroundColor: '#EEF2F7', cornerRadius: '20px',
            paddingTop: '6px', paddingBottom: '6px', paddingStart: '12px', paddingEnd: '12px',
            contents: [{ type: 'text', text: locText, size: 'xs', color: '#455A64' }] },
          // drug count and nearest-expiry each get their own full-width row —
          // squeezing them side-by-side into two flex:1 halves (like the
          // near-expiry alert's short day-badge pill) clips the much longer
          // "หมดอายุสุด: เหลือ N วัน (วันที่)" sentence used here.
          { type: 'text', text: `💊 ${s.drugCount} รายการ`, size: 'xs', color: '#78909C', margin: 'sm' },
          { type: 'text', text: `📅 หมดอายุสุด: ${expText}`, size: 'xs', color: '#78909C', margin: 'xs', wrap: true },
        ],
      }],
    };
  }

  const bubbles = [];

  // ── Summary bubble (green, mirrors the alert carousel's dark-navy one) ──
  bubbles.push({
    type: 'bubble', size: 'mega',
    body: {
      type: 'box', layout: 'vertical', backgroundColor: '#0F6E4F', paddingAll: '20px', spacing: 'none',
      contents: [
        { type: 'text', text: '✅  EB Notify', weight: 'bold', size: 'xl', color: '#FFFFFF' },
        { type: 'text', text: 'โรงพยาบาลกรงปินัง · ห้องยา', size: 'xs', color: '#B9E4D0', margin: 'xs' },
        { type: 'text', text: `📅  ${dateStr}`, size: 'xs', color: '#CFEFDF', margin: 'sm', wrap: true },
        { type: 'separator', margin: 'lg', color: '#1E8F68' },
        { type: 'text', text: `ไม่พบยาใกล้หมดอายุภายใน ${THRESHOLD_DAYS} วัน`, size: 'sm', color: '#FFFFFF', weight: 'bold', margin: 'lg', wrap: true },
        { type: 'box', layout: 'horizontal', margin: 'lg', contents: [
          statBox('📦', summaries.length, 'กล่องทั้งหมด', '#169C7F'),
          statBox('🟢', verifiedCount, 'พร้อมจ่าย', '#169C7F'),
        ] },
        { type: 'box', layout: 'horizontal', margin: 'sm', contents: [
          statBox('📤', outCount, 'จ่ายออกอยู่', '#1A6FA3'),
          statBox('⏳', needsAttnCount, 'รอดำเนินการ', needsAttnCount > 0 ? '#D97706' : '#2C3E50'),
        ] },
        // "all clear" here only means no near-expiry drugs — it must not read
        // as "everything's fine" when most boxes still haven't been through
        // Stage 1/2 (จพ. prepare + เภสัชกร verify), since an unverified box
        // can't be dispensed at all regardless of its drugs' expiry dates.
        needsAttnCount > 0 ? {
          type: 'box', layout: 'horizontal', margin: 'lg', backgroundColor: '#0A4A36',
          cornerRadius: '10px', paddingAll: '10px', alignItems: 'center',
          contents: [{
            type: 'text', wrap: true, size: 'xs', color: '#FFE7C2',
            text: `⚠️  ${needsAttnCount} กล่องยังไม่ผ่านการตรวจสอบ (จัดเตรียม/ยืนยัน) — ยังจ่ายออกไม่ได้จนกว่าจะดำเนินการให้ครบ`,
          }],
        } : null,
      ].filter(Boolean),
    },
    footer: {
      type: 'box', layout: 'vertical', backgroundColor: '#0A4A36', paddingAll: '14px',
      contents: [{
        type: 'button', style: 'primary', color: '#169C7F', height: 'sm',
        action: { type: 'uri', label: '🔗  เปิดแอป EB Notify', uri: 'https://emergencyboxnotyfykpnhos.web.app' },
      }],
    },
  });

  // ── Per-box detail bubbles, chunked 6/bubble — carousel limit 12 total ──
  for (let i = 0; i < summaries.length && bubbles.length < 12; i += 6) {
    const chunk = summaries.slice(i, i + 6);
    const titleSuffix = summaries.length > 6 ? ` (${Math.floor(i / 6) + 1}/${Math.ceil(summaries.length / 6)})` : '';
    bubbles.push({
      type: 'bubble', size: 'mega',
      header: {
        type: 'box', layout: 'horizontal', backgroundColor: '#169C7F', paddingAll: '16px', alignItems: 'center',
        contents: [
          { type: 'text', text: '📦', size: 'xxl', flex: 0 },
          { type: 'box', layout: 'vertical', margin: 'md', flex: 1, contents: [
            { type: 'text', text: `สถานะกล่อง${titleSuffix}`, color: '#FFFFFF', weight: 'bold', size: 'lg' },
            { type: 'text', text: `${chunk.length} กล่อง`, color: '#D2F0E4', size: 'xs', margin: 'xs' },
          ] },
        ],
      },
      body: {
        type: 'box', layout: 'vertical', backgroundColor: '#F5FBF8', paddingAll: '12px', spacing: 'none',
        contents: chunk.map(s => boxCard(s, s.stage === 'verified' ? '#169C7F' : s.stage === 'prepared' ? '#D97706' : '#90A4AE', '#FFFFFF')),
      },
    });
  }

  return [{
    type: 'flex',
    altText: `✅ EB Notify — ไม่พบยาใกล้หมดอายุ · พร้อมใช้งาน ${verifiedCount} จาก ${summaries.length} กล่อง`,
    contents: { type: 'carousel', contents: bubbles },
  }];
}

// ── Build Flex Messages (premium carousel) ─────────────────────
// ── Compact "other boxes" bubble — appended to the near-expiry alert
// carousel so a reader isn't left guessing whether a box missing from the
// alert list is genuinely fine or simply wasn't checked. Deliberately a
// single dense list (icon + location + registration stage per row), NOT
// the full boxCard() detail used in the all-clear message — this is
// supplementary context alongside real alerts, not the main content, so it
// must stay short. Registration stage (via the same stageIconLabel() the
// all-clear message uses) is shown alongside location because "no
// near-expiry drug" and "not yet verified/dispensable" are independent
// facts this app's own all-clear message already takes care never to
// conflate — the same caution applies here.
// nearDays: boxId → days left, for boxes whose drug is inside the alert window
// but not urgent. On non-Monday runs only urgent lots get a card, and these
// boxes used to be listed here under "no near-expiry drugs", which was untrue.
function buildOtherBoxesBubble(list, nearDays = {}) {
  const rows = list.map(s => {
    const { icon, label } = stageIconLabel(s.stage);
    const locText = s.isOut ? `📤 จ่ายออก → ${s.dept || 'หน่วยงาน'}` : '💊 อยู่ห้องยา';
    return {
      type: 'box', layout: 'horizontal', margin: 'md', alignItems: 'center',
      contents: [
        { type: 'text', text: s.boxId.toUpperCase(), size: 'sm', weight: 'bold', color: '#1A1A2E', flex: 2 },
        { type: 'text', text: s.boxId in nearDays ? `${locText}\nยาหมดอายุใน ${nearDays[s.boxId]} วัน` : locText, size: 'xs', color: s.boxId in nearDays ? '#B45F06' : '#607D8B', flex: 3, wrap: true },
        { type: 'text', text: `${icon} ${label}`, size: 'xs', color: '#455A64', flex: 3, align: 'end', wrap: true },
      ],
    };
  });
  return {
    type: 'bubble', size: 'mega',
    header: {
      type: 'box', layout: 'horizontal', backgroundColor: '#37474F', paddingAll: '16px', alignItems: 'center',
      contents: [
        { type: 'text', text: '📦', size: 'xxl', flex: 0 },
        { type: 'box', layout: 'vertical', margin: 'md', flex: 1, contents: [
          { type: 'text', text: Object.keys(nearDays).length ? 'กล่องอื่นๆ (ไม่มีรายการด่วน)' : 'กล่องอื่นๆ (ไม่มียาใกล้หมดอายุ)', color: '#FFFFFF', weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: `${list.length} กล่อง`, color: '#CFD8DC', size: 'xs', margin: 'xs' },
        ] },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', backgroundColor: '#FAFAFA', paddingAll: '14px', spacing: 'none',
      contents: rows,
    },
    footer: {
      type: 'box', layout: 'vertical', paddingAll: '12px',
      contents: [{
        type: 'button', style: 'secondary', height: 'sm',
        action: { type: 'uri', label: '🔗  เปิดแอป EB Notify', uri: 'https://emergencyboxnotyfykpnhos.web.app' },
      }],
    },
  };
}

// boxSummaries (from fetchBoxSummaries(), same source the all-clear message
// uses) is optional — main() already fetches it unconditionally every run
// (for the HA-2 readiness snapshot), so it costs nothing extra to pass in
// here too. Falls back to omitting the "other boxes" bubble if not given,
// rather than throwing, so this function still works if ever called
// without it.
function buildFlexMessages(alerts, boxSummaries, all = alerts) {
  const expired  = alerts.filter(a => a.status === 'expired');
  const critical = alerts.filter(a => a.status === 'critical');
  const warning  = alerts.filter(a => a.status === 'warning');
  const notice   = alerts.filter(a => a.status === 'notice');

  const todayStr = TODAY.toLocaleDateString('th-TH', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: 'Asia/Bangkok',
  });

  // ── Helper: stat box (2×2 grid in summary) ──
  function statBox(emoji, count, label, activeBg) {
    const bg = count > 0 ? activeBg : '#2C3E50';
    const fg = count > 0 ? '#FFFFFF' : '#607D8B';
    return {
      type: 'box', layout: 'vertical', flex: 1, margin: 'sm',
      backgroundColor: bg, cornerRadius: '14px', paddingAll: '14px',
      contents: [
        { type: 'text', text: String(count), size: '3xl', weight: 'bold', color: '#FFFFFF', align: 'center' },
        { type: 'text', text: emoji, size: 'lg', align: 'center', margin: 'xs' },
        { type: 'text', text: label, size: 'xs', color: fg, align: 'center', wrap: true, margin: 'xs' },
      ],
    };
  }

  // ── Helper: pill badge ──
  function pill(text, bg, fg = '#FFFFFF') {
    return {
      type: 'box', layout: 'vertical', flex: 0,
      backgroundColor: bg, cornerRadius: '20px',
      paddingTop: '4px', paddingBottom: '4px', paddingStart: '10px', paddingEnd: '10px',
      contents: [{ type: 'text', text, color: fg, size: 'xs', weight: 'bold' }],
    };
  }

  // ── Helper: drug card (colored-border style) ──
  function drugCard(a, borderColor, itemBg) {
    const locText = a.isOut ? `🏥  เบิกออก → ${a.location}` : '💊  ห้องยา';
    const dayText = a.returnDaysLeft < 0
      ? `เกินกำหนดส่งคืน ${Math.abs(a.returnDaysLeft)} วัน`
      : a.returnDaysLeft === 0 ? 'ครบกำหนดส่งคืนวันนี้' : `เหลืออีก ${a.returnDaysLeft} วันถึงกำหนดส่งคืน`;
    const dayBadgeColor = a.returnDaysLeft < 0 ? '#B71C1C' : a.returnDaysLeft <= 7 ? '#C62828' : a.returnDaysLeft <= 15 ? '#E64A19' : '#1565C0';

    const nameRow = [
      pill(a.boxId.toUpperCase(), borderColor),
      { type: 'text', text: a.drugName, size: 'sm', weight: 'bold', color: '#1A1A2E', flex: 1, margin: 'sm', wrap: true },
    ];
    if (a.isHAD) nameRow.push(pill('⚠ HAD', '#B71C1C'));

    return {
      // Outer colored border (2px padding trick)
      type: 'box', layout: 'vertical', margin: 'md',
      backgroundColor: borderColor, cornerRadius: '14px', paddingAll: '2px',
      contents: [{
        type: 'box', layout: 'vertical',
        backgroundColor: itemBg, cornerRadius: '12px', paddingAll: '14px',
        contents: [
          { type: 'box', layout: 'horizontal', alignItems: 'center', contents: nameRow },
          {
            type: 'box', layout: 'horizontal', margin: 'sm', alignItems: 'center',
            backgroundColor: '#EEF2F7', cornerRadius: '20px',
            paddingTop: '6px', paddingBottom: '6px', paddingStart: '12px', paddingEnd: '12px',
            contents: [{ type: 'text', text: locText, size: 'xs', color: '#455A64' }],
          },
          {
            type: 'box', layout: 'horizontal', margin: 'sm', alignItems: 'center',
            contents: [
              { type: 'text', text: `หมดอายุ  ${a.expiryThai}`, size: 'xs', color: '#78909C', flex: 1 },
              pill(dayText, dayBadgeColor),
            ],
          },
          {
            // Deep-links into the AUTHENTICATED app (not the public no-login
            // QR page) straight to this alert's dashboard card — acknowledging
            // /resolving still requires a real login, but the reader lands
            // exactly on the right card highlighted, instead of having to
            // hunt for it after logging in. See index.html's _armHighlightAlert.
            type: 'box', layout: 'vertical', margin: 'sm',
            action: { type: 'uri', uri: `https://emergencyboxnotyfykpnhos.web.app/?goto=expiry&boxId=${encodeURIComponent(a.boxId)}&drugName=${encodeURIComponent(a.drugName)}&expiry=${encodeURIComponent(a.expiry)}` },
            contents: [{ type: 'text', text: `📦  ดูกล่อง/ดำเนินการ ${a.boxId.toUpperCase()} →`, size: 'xs', color: '#1565C0', weight: 'bold', align: 'end' }],
          },
        ],
      }],
    };
  }

  const bubbles = [];

  // ── Summary bubble (dark navy) ──
  bubbles.push({
    type: 'bubble', size: 'mega',
    header: {
      type: 'box', layout: 'vertical', paddingAll: '0px',
      contents: [{ type: 'image', url: 'https://cdns.yellow-idea.com/moph/20250602/moph-flex-header-1.png', size: 'full', aspectRatio: '3120:885', aspectMode: 'cover' }],
    },
    body: {
      type: 'box', layout: 'vertical', backgroundColor: '#1B2A4A', paddingAll: '20px', spacing: 'none',
      contents: [
        { type: 'text', text: '🏥  EB Notify', weight: 'bold', size: 'xl', color: '#FFFFFF' },
        { type: 'text', text: 'โรงพยาบาลกรงปินัง · ห้องยา', size: 'xs', color: '#90CAF9', margin: 'xs' },
        { type: 'text', text: `📅  ${todayStr}`, size: 'xs', color: '#B0BEC5', margin: 'sm', wrap: true },
        { type: 'separator', margin: 'lg', color: '#2E4272' },
        { type: 'box', layout: 'horizontal', margin: 'lg',
          contents: [
            statBox('🔴', all.filter(a => a.status === 'expired').length,  'หมดอายุ',     '#C62828'),
            statBox('🟠', all.filter(a => a.status === 'critical').length, 'วิกฤต',       '#E64A19'),
          ],
        },
        { type: 'box', layout: 'horizontal', margin: 'sm',
          contents: [
            statBox('🟡', all.filter(a => a.status === 'warning').length,  'ใกล้กำหนด',   '#E65100'),
            statBox('🔵', all.filter(a => a.status === 'notice').length,   'เตือนล่วงหน้า','#1565C0'),
          ],
        },
        { type: 'separator', margin: 'lg', color: '#2E4272' },
        { type: 'text', text: all.length > alerts.length ? `วันนี้แสดงเฉพาะรายการด่วน ${alerts.length} จากทั้งหมด ${all.length} รายการ` : `รวม ${alerts.length} รายการที่ต้องดำเนินการ`, size: 'xs', color: '#B0BEC5', align: 'center', wrap: true, margin: 'md' },
      ],
    },
    footer: {
      type: 'box', layout: 'vertical', backgroundColor: '#0D1B2E', paddingAll: '14px',
      contents: [{
        type: 'button', style: 'primary', color: '#1E88E5', height: 'sm',
        action: { type: 'uri', label: '🔗  เปิดแอป EB Notify', uri: 'https://emergencyboxnotyfykpnhos.web.app' },
      }],
    },
  });

  // ── Per-severity bubbles ──
  const severities = [
    { list: expired,  label: 'หมดอายุแล้ว',        emoji: '🔴', hBg: '#B71C1C', hFg: '#FFFFFF', bodyBg: '#FFF5F5', borderColor: '#C62828', itemBg: '#FFFFFF' },
    { list: critical, label: 'วิกฤต ≤ 15 วัน',     emoji: '🟠', hBg: '#BF360C', hFg: '#FFFFFF', bodyBg: '#FFF8F5', borderColor: '#E64A19', itemBg: '#FFFFFF' },
    { list: warning,  label: 'ใกล้กำหนด ≤ 30 วัน', emoji: '🟡', hBg: '#E65100', hFg: '#FFFFFF', bodyBg: '#FFFBF0', borderColor: '#F57F17', itemBg: '#FFFFFF' },
    { list: notice,   label: 'เตือนล่วงหน้า',      emoji: '🔵', hBg: '#0D47A1', hFg: '#FFFFFF', bodyBg: '#F0F8FF', borderColor: '#1565C0', itemBg: '#FFFFFF' },
  ];

  // LINE carousel limit = 12 bubbles; 1 reserved for the summary bubble above.
  // Build every severity bubble first (uncapped), THEN cap — a silent `break`
  // mid-loop used to drop the remaining severities' drugs from the carousel
  // entirely with no indication anything was cut off, even though the summary
  // bubble's stat tiles report the TRUE, un-truncated counts — a reader could
  // see "40 เตือนล่วงหน้า" in the stats while the carousel itself only shows
  // however many fit in the remaining slots. Matches the "no silent caps"
  // pattern this file's email/plain-text builders already use for their own
  // truncation (an explicit "...และอีก N รายการ" note).
  const severityBubbles = [];
  let shownCount = 0;
  severities.forEach(({ list, label, emoji, hBg, hFg, bodyBg, borderColor, itemBg }) => {
    if (!list.length) return;
    for (let i = 0; i < list.length; i += 6) {
      const chunk = list.slice(i, i + 6);
      const titleSuffix = list.length > 6 ? ` (${Math.floor(i/6)+1}/${Math.ceil(list.length/6)})` : '';
      severityBubbles.push({
        type: 'bubble', size: 'mega',
        header: {
          type: 'box', layout: 'horizontal', backgroundColor: hBg, paddingAll: '16px', alignItems: 'center',
          contents: [
            { type: 'text', text: emoji, size: 'xxl', flex: 0 },
            {
              type: 'box', layout: 'vertical', margin: 'md', flex: 1,
              contents: [
                { type: 'text', text: `${label}${titleSuffix}`, color: hFg, weight: 'bold', size: 'lg' },
                { type: 'text', text: `${chunk.length} รายการ`, color: hFg, size: 'xs', margin: 'xs' },
              ],
            },
          ],
        },
        body: {
          type: 'box', layout: 'vertical', backgroundColor: bodyBg, paddingAll: '12px', spacing: 'none',
          contents: chunk.map(a => drugCard(a, borderColor, itemBg)),
        },
      });
      shownCount += chunk.length;
    }
  });

  // "Other boxes" bubble (see buildOtherBoxesBubble's own comment) is built
  // BEFORE deciding the severity cap so its slot is always reserved when
  // there's something to show in it — never silently squeezed out by a
  // large severity list, matching this file's "no silent caps" rule.
  const alertedBoxIds = new Set(alerts.map(a => a.boxId));
  const otherBoxSummaries = (boxSummaries || []).filter(s => !alertedBoxIds.has(s.boxId));
  const nearDays = {};
  all.forEach(a => { if (!alertedBoxIds.has(a.boxId) && !(nearDays[a.boxId] <= a.daysLeft)) nearDays[a.boxId] = a.daysLeft; });
  const otherBoxesBubble = otherBoxSummaries.length ? buildOtherBoxesBubble(otherBoxSummaries, nearDays) : null;

  const MAX_SEVERITY_BUBBLES = otherBoxesBubble ? 10 : 11;
  if (severityBubbles.length > MAX_SEVERITY_BUBBLES) {
    const kept = severityBubbles.slice(0, MAX_SEVERITY_BUBBLES - 1);
    const keptDrugCount = kept.reduce((n, b) => n + b.body.contents.length, 0);
    const remaining = alerts.length - keptDrugCount;
    bubbles.push(...kept);
    bubbles.push({
      type: 'bubble', size: 'mega',
      body: {
        type: 'box', layout: 'vertical', backgroundColor: '#F0F4F8', paddingAll: '20px', justifyContent: 'center',
        contents: [
          { type: 'text', text: '➕', size: 'xxl', align: 'center' },
          { type: 'text', text: `และอีก ${remaining} รายการ`, weight: 'bold', size: 'md', align: 'center', margin: 'md', wrap: true },
          { type: 'text', text: 'เปิดแอปเพื่อดูรายการทั้งหมด', size: 'xs', color: '#78909C', align: 'center', margin: 'sm', wrap: true },
        ],
      },
      footer: {
        type: 'box', layout: 'vertical', paddingAll: '14px',
        contents: [{
          type: 'button', style: 'primary', color: '#1E88E5', height: 'sm',
          action: { type: 'uri', label: '🔗  เปิดแอป EB Notify', uri: 'https://emergencyboxnotyfykpnhos.web.app' },
        }],
      },
    });
  } else {
    bubbles.push(...severityBubbles);
  }
  if (otherBoxesBubble) bubbles.push(otherBoxesBubble);

  return [{
    type: 'flex',
    altText: `🏥 EB Notify — พบยาที่ต้องดำเนินการ ${alerts.length} รายการ`,
    contents: { type: 'carousel', contents: bubbles },
  }];
}

// ── Send MOPH Notify ──────────────────────────────────────────
// ส่งข้อความเข้ากลุ่ม LINE ที่บอท หมอพร้อม อยู่ในกลุ่ม
// Endpoint: POST https://morpromt2f.moph.go.th/api/notify/send
// messages = array of LINE message objects (text, flex, etc.)
async function sendMOPHNotify(clientKey, secretKey, messages) {
  if (await sendMOPHNotifyOnce(clientKey, secretKey, messages)) return true;
  // one retry, same as the other alert scripts: a single network blip must not
  // cost the group its daily report
  await new Promise(r => setTimeout(r, 3000));
  console.log('🔁 MOPH Notify: ลองส่งอีกครั้ง');
  return sendMOPHNotifyOnce(clientKey, secretKey, messages);
}
function sendMOPHNotifyOnce(clientKey, secretKey, messages) {
  return new Promise((resolve) => {
    // settled guards against a double-resolve AND is the real fix for the
    // timeout path below — req.destroy() with no error argument does not
    // reliably emit an 'error' event when the socket hasn't finished
    // connecting yet (DNS stall, dropped SYN, unreachable network), so a
    // version of this function that only ever resolved from req.on('error')
    // could hang the whole process forever on exactly the transient network
    // blip this timeout exists to guard against. Resolving directly from the
    // timeout callback (not relying on destroy() to trigger 'error') closes
    // that gap; destroy() is still called to actually free the socket.
    let settled = false;
    const finish = (val) => { if (settled) return; settled = true; resolve(val); };
    const payload = JSON.stringify({ messages });

    const req = https.request({
      hostname: 'morpromt2f.moph.go.th',
      path: '/api/notify/send',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'client-key': clientKey,
        'secret-key': secretKey,
        'Content-Length': Buffer.byteLength(payload),
      },
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          console.log('✅ MOPH Notify: ส่งเข้ากลุ่ม LINE สำเร็จ');
          finish(true);
        } else {
          console.error(`❌ MOPH Notify: ${res.statusCode} — ${data}`);
          finish(false);
        }
      });
    });
    req.setTimeout(30000, () => { console.error('❌ MOPH Notify timeout (30s)'); req.destroy(); finish(false); });
    req.on('error', err => { if (err.code !== 'ERR_SOCKET_DESTROYED') console.error('❌ MOPH Notify error:', err.message); finish(false); });
    req.write(payload);
    req.end();
  });
}

// ── Build HTML Email ───────────────────────────────────────────
function buildHtmlEmail(alerts) {
  const expired  = alerts.filter(a => a.status === 'expired');
  const critical = alerts.filter(a => a.status === 'critical');
  const warning  = alerts.filter(a => a.status === 'warning');
  const notice   = alerts.filter(a => a.status === 'notice');
  const hadAlerts = alerts.filter(a => a.isHAD);

  // ── HAD Section ──
  const hadSection = hadAlerts.length ? `
    <div style="background:#FFF0F0;border:2px solid #E03E3E;border-radius:12px;padding:18px 22px;margin-bottom:20px">
      <div style="font-size:15px;font-weight:700;color:#B42121;margin-bottom:12px">
        ⚠️ ยากลุ่มเฝ้าระวังพิเศษ (High Alert Drug) — ${hadAlerts.length} รายการ
      </div>
      <div style="font-size:12px;color:#7B2020;margin-bottom:10px;line-height:1.6">
        ยากลุ่มนี้มีความเสี่ยงสูง ต้องดำเนินการตามโปรโตคอล HAD ของโรงพยาบาลอย่างเคร่งครัด
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead>
          <tr style="background:#FCEDED">
            <th style="padding:8px 10px;text-align:left;color:#7B2020;font-weight:600;border-bottom:1px solid #F5C6C6">กล่อง</th>
            <th style="padding:8px 10px;text-align:left;color:#7B2020;font-weight:600;border-bottom:1px solid #F5C6C6">สถานะกล่อง</th>
            <th style="padding:8px 10px;text-align:left;color:#7B2020;font-weight:600;border-bottom:1px solid #F5C6C6">ชื่อยา HAD</th>
            <th style="padding:8px 10px;text-align:left;color:#7B2020;font-weight:600;border-bottom:1px solid #F5C6C6">จำนวน</th>
            <th style="padding:8px 10px;text-align:left;color:#7B2020;font-weight:600;border-bottom:1px solid #F5C6C6">ต้องส่งคืนภายใน</th>
            <th style="padding:8px 10px;text-align:left;color:#7B2020;font-weight:600;border-bottom:1px solid #F5C6C6">วันหมดอายุ</th>
            <th style="padding:8px 10px;text-align:left;color:#7B2020;font-weight:600;border-bottom:1px solid #F5C6C6">สถานะ</th>
          </tr>
        </thead>
        <tbody>
          ${hadAlerts.map(a => {
            const color = a.status === 'expired' ? '#B42121' : a.status === 'critical' ? '#9A5000' : '#7B4F00';
            const boxStatusLabel = a.isOut ? `<span style="color:#D9810F;font-weight:700">จ่ายออก</span><br><span style="font-size:11px;color:#7B6030">${escHtml(a.location)}</span>` : `<span style="color:#169C7F;font-weight:700">อยู่ที่คลัง</span>`;
            const days = a.returnDaysLeft < 0 ? `เกินกำหนดส่งคืน ${Math.abs(a.returnDaysLeft)} วัน` : a.returnDaysLeft === 0 ? 'ครบกำหนดส่งคืนวันนี้' : `เหลืออีก ${a.returnDaysLeft} วันถึงกำหนดส่งคืน`;
            return `<tr style="background:#FFF8F8">
              <td style="padding:8px 10px;border-bottom:1px solid #F5C6C6;font-weight:700;color:#B42121">${escHtml(a.boxId)}</td>
              <td style="padding:8px 10px;border-bottom:1px solid #F5C6C6">${boxStatusLabel}</td>
              <td style="padding:8px 10px;border-bottom:1px solid #F5C6C6;font-weight:600">${escHtml(a.drugName)} <span style="background:#E03E3E;color:#fff;font-size:10px;font-weight:700;padding:2px 5px;border-radius:4px">HAD</span></td>
              <td style="padding:8px 10px;border-bottom:1px solid #F5C6C6;text-align:center">${Number(a.qty) || 0}</td>
              <td style="padding:8px 10px;border-bottom:1px solid #F5C6C6;color:#B42121;font-weight:600">${a.returnDeadlineThai}</td>
              <td style="padding:8px 10px;border-bottom:1px solid #F5C6C6">${a.expiryThai}</td>
              <td style="padding:8px 10px;border-bottom:1px solid #F5C6C6;color:${color};font-weight:600">${a.statusLabel}<br><span style="font-size:11px">${days}</span></td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>` : '';

  // ── Action Section ──
  const actions = [];
  if (expired.length)  actions.push(`แจ้งฝ่ายเภสัชกรรมและหน่วยงานที่เกี่ยวข้องเพื่อเรียกคืน <strong>ยาหมดอายุแล้ว ${expired.length} รายการ</strong> โดยเร่งด่วน`);
  if (critical.length) actions.push(`ประสานหน่วยงานที่ถือกล่อง EB ให้ส่งคืน <strong>ยาที่ถึงกำหนดส่งคืน ${critical.length} รายการ</strong> ภายใน 24–48 ชั่วโมง`);
  if (hadAlerts.filter(a => a.status === 'expired' || a.status === 'critical').length)
    actions.push(`ดำเนินการตาม<strong>โปรโตคอล HAD</strong> สำหรับยาเฝ้าระวังพิเศษ — บันทึกในระบบและรายงานผู้รับผิดชอบ`);
  if (warning.length)  actions.push(`วางแผนนัดหมายส่งคืน <strong>ยาที่ใกล้กำหนด ${warning.length} รายการ</strong> ภายใน 7–15 วัน`);
  if (notice.length)   actions.push(`ติดตามสถานะ <strong>ยาเตือนล่วงหน้า ${notice.length} รายการ</strong> เพื่อวางแผนล่วงหน้า`);
  actions.push('ตรวจสอบและอัปเดตข้อมูลในระบบ EB Notify ให้เป็นปัจจุบัน');

  const actionSection = `
    <div style="background:#EEF5FF;border:1.5px solid #B3CCE8;border-radius:12px;padding:18px 22px;margin-bottom:20px">
      <div style="font-size:15px;font-weight:700;color:#1A4F7A;margin-bottom:12px">📋 สิ่งที่ต้องดำเนินการ</div>
      <ol style="margin:0;padding-left:20px;font-size:13px;color:#2C4A63;line-height:2">
        ${actions.map(a => `<li>${a}</li>`).join('')}
      </ol>
    </div>`;

  // ── Main Table ──
  const rows = alerts.slice(0, 50).map((a, i) => {
    const color = a.status === 'expired' ? '#B42121' : a.status === 'critical' ? '#9A5000' : a.status === 'warning' ? '#7B4F00' : '#1A6FA3';
    const rowBg = i % 2 === 0 ? '#FFFFFF' : '#F9FBFC';
    const days = a.returnDaysLeft < 0 ? `เกินกำหนดส่งคืน ${Math.abs(a.returnDaysLeft)} วัน` : a.returnDaysLeft === 0 ? 'ครบกำหนดส่งคืนวันนี้' : `เหลืออีก ${a.returnDaysLeft} วันถึงกำหนดส่งคืน`;
    const boxStatusLabel = a.isOut
      ? `<span style="color:#D9810F;font-weight:700">จ่ายออก</span><br><span style="font-size:11px;color:#7B6030">${escHtml(a.location)}</span>`
      : `<span style="color:#169C7F;font-weight:700">อยู่ที่คลัง</span>`;
    return `
      <tr style="background:${rowBg}">
        <td style="padding:9px 12px;border-bottom:1px solid #F0F4F8;font-weight:600">${escHtml(a.boxId)}</td>
        <td style="padding:9px 12px;border-bottom:1px solid #F0F4F8">${boxStatusLabel}</td>
        <td style="padding:9px 12px;border-bottom:1px solid #F0F4F8">${escHtml(a.drugName)}${a.isHAD ? ' <span style="background:#E03E3E;color:#fff;font-size:10px;font-weight:700;padding:2px 5px;border-radius:4px">HAD</span>' : ''}</td>
        <td style="padding:9px 12px;border-bottom:1px solid #F0F4F8;text-align:center">${Number(a.qty) || 0}</td>
        <td style="padding:9px 12px;border-bottom:1px solid #F0F4F8;color:${color};font-weight:600;white-space:nowrap">${a.returnDeadlineThai}</td>
        <td style="padding:9px 12px;border-bottom:1px solid #F0F4F8;white-space:nowrap">${a.expiryThai}</td>
        <td style="padding:9px 12px;border-bottom:1px solid #F0F4F8;color:${color};font-weight:600">${a.statusLabel}<br><span style="font-size:11px;font-weight:400">${days}</span></td>
      </tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="th">
<head><meta charset="utf-8"><title>EB Notify</title></head>
<body style="margin:0;padding:20px;background:#F0F4F8;font-family:'Sarabun',Arial,sans-serif">
  <div style="max-width:780px;margin:0 auto">
    <div style="background:linear-gradient(135deg,#1A6FA3 0%,#168C84 100%);padding:28px 32px;border-radius:16px 16px 0 0;color:#fff">
      <div style="font-size:13px;opacity:.8;margin-bottom:4px">ฝ่ายเภสัชกรรม · โรงพยาบาลกรงปินัง</div>
      <h1 style="margin:0;font-size:22px;font-weight:700">🏥 แจ้งเตือนยาใกล้หมดอายุ — Emergency Box</h1>
      <div style="margin-top:8px;font-size:14px;opacity:.85">
        ${new Date().toLocaleDateString('th-TH', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: 'Asia/Bangkok' })}
      </div>
    </div>
    <div style="background:#fff;padding:24px 32px;border:1px solid #E2E8F0;border-top:0">
      <div style="display:flex;gap:12px;margin-bottom:20px;flex-wrap:wrap">
        ${expired.length ? `<span style="background:#FCEDED;color:#B42121;border-radius:8px;padding:8px 16px;font-weight:700;font-size:14px">🔴 หมดอายุแล้ว ${expired.length} รายการ</span>` : ''}
        ${critical.length ? `<span style="background:#FBF1E0;color:#9A5000;border-radius:8px;padding:8px 16px;font-weight:700;font-size:14px">🟠 วิกฤต ${critical.length} รายการ</span>` : ''}
        ${warning.length ? `<span style="background:#FEF8EC;color:#7B4F00;border-radius:8px;padding:8px 16px;font-weight:700;font-size:14px">🟡 ใกล้กำหนด ${warning.length} รายการ</span>` : ''}
        ${hadAlerts.length ? `<span style="background:#FCEDED;color:#B42121;border:1.5px solid #E03E3E;border-radius:8px;padding:8px 16px;font-weight:700;font-size:14px">⚠️ HAD ${hadAlerts.length} รายการ</span>` : ''}
        <span style="background:#E8F0F6;color:#1A6FA3;border-radius:8px;padding:8px 16px;font-weight:700;font-size:14px">รวมทั้งหมด ${alerts.length} รายการ</span>
      </div>

      ${hadAlerts.length ? hadSection : ''}
      ${actionSection}

      <div style="font-size:14px;font-weight:700;color:#334155;margin-bottom:10px">รายละเอียดยาทั้งหมด</div>
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead>
          <tr style="background:#F5F7FA">
            <th style="padding:10px 12px;text-align:left;color:#5A6B79;font-weight:600;border-bottom:2px solid #E2E8F0">กล่อง</th>
            <th style="padding:10px 12px;text-align:left;color:#5A6B79;font-weight:600;border-bottom:2px solid #E2E8F0">สถานะกล่อง</th>
            <th style="padding:10px 12px;text-align:left;color:#5A6B79;font-weight:600;border-bottom:2px solid #E2E8F0">ชื่อยา</th>
            <th style="padding:10px 12px;text-align:center;color:#5A6B79;font-weight:600;border-bottom:2px solid #E2E8F0">จำนวน</th>
            <th style="padding:10px 12px;text-align:left;color:#5A6B79;font-weight:600;border-bottom:2px solid #E2E8F0">ต้องส่งคืนภายใน</th>
            <th style="padding:10px 12px;text-align:left;color:#5A6B79;font-weight:600;border-bottom:2px solid #E2E8F0">วันหมดอายุ</th>
            <th style="padding:10px 12px;text-align:left;color:#5A6B79;font-weight:600;border-bottom:2px solid #E2E8F0">สถานะ</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
      ${alerts.length > 50 ? `<p style="color:#7B8D9C;font-size:12px;margin-top:12px">... และอีก ${alerts.length - 50} รายการ — ดูทั้งหมดในระบบ</p>` : ''}
      <div style="margin-top:24px;padding-top:20px;border-top:1px solid #F0F4F8">
        <a href="https://emergencyboxnotyfykpnhos.web.app" style="display:inline-block;background:#1A6FA3;color:#fff;padding:12px 28px;border-radius:10px;text-decoration:none;font-weight:700;font-size:14px">เปิดระบบ EB Notify →</a>
      </div>
    </div>
    <div style="background:#F5F7FA;padding:14px 32px;border:1px solid #E2E8F0;border-top:0;border-radius:0 0 16px 16px;font-size:11px;color:#9AAAB8;text-align:center">
      ส่งอัตโนมัติทุกวัน 09:00 น. โดยระบบ EB Notify — ฝ่ายเภสัชกรรม รพ.กรงปินัง · <a href="https://emergencyboxnotyfykpnhos.web.app" style="color:#1A6FA3;text-decoration:none">emergencyboxnotyfykpnhos.web.app</a>
    </div>
  </div>
</body>
</html>`;
}

// ── Build plain-text fallback ──────────────────────────────────
function buildPlainText(alerts) {
  const expired   = alerts.filter(a => a.status === 'expired');
  const critical  = alerts.filter(a => a.status === 'critical');
  const warning   = alerts.filter(a => a.status === 'warning');
  const notice    = alerts.filter(a => a.status === 'notice');
  const hadAlerts = alerts.filter(a => a.isHAD);
  const dateStr   = new Date().toLocaleDateString('th-TH', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: 'Asia/Bangkok' });

  const line = (a) => {
    const boxInfo = a.isOut ? `จ่ายออก → ${a.location}` : 'อยู่ที่คลัง';
    // day-count is attached to the RETURN deadline (matching index.html's
    // statusOf()/daysText() convention), not the expiry date directly below it —
    // see returnDaysLeft's definition in fetchExpiringDrugs() for why.
    const days = a.returnDaysLeft < 0 ? `เกินกำหนดส่งคืน ${Math.abs(a.returnDaysLeft)} วัน` : a.returnDaysLeft === 0 ? 'ครบกำหนดส่งคืนวันนี้' : `เหลืออีก ${a.returnDaysLeft} วันถึงกำหนดส่งคืน`;
    return `  - ${a.boxId} [${boxInfo}]  ${a.drugName}${a.isHAD ? ' [HAD]' : ''}  จำนวน ${Number(a.qty) || 0}  ส่งคืนภายใน: ${a.returnDeadlineThai} (${days})  หมดอายุ: ${a.expiryThai}`;
  };

  let t = `แจ้งเตือนยาใกล้หมดอายุ — Emergency Box รพ.กรงปินัง\n`;
  t += `วันที่: ${dateStr}\n`;
  t += `พบยาที่ต้องดำเนินการ ${alerts.length} รายการ`;
  if (hadAlerts.length) t += `  |  HAD: ${hadAlerts.length} รายการ`;
  t += `\n${'─'.repeat(60)}\n\n`;

  // สิ่งที่ต้องดำเนินการ
  t += `สิ่งที่ต้องดำเนินการ\n`;
  let n = 1;
  if (expired.length)  t += `${n++}. เรียกคืนยาหมดอายุแล้ว ${expired.length} รายการ โดยเร่งด่วน\n`;
  if (critical.length) t += `${n++}. ประสานหน่วยงานส่งคืนยาที่ถึงกำหนด ${critical.length} รายการ ภายใน 24–48 ชั่วโมง\n`;
  if (hadAlerts.filter(a => a.status === 'expired' || a.status === 'critical').length)
    t += `${n++}. ดำเนินการตามโปรโตคอล HAD สำหรับยาเฝ้าระวังพิเศษ\n`;
  if (warning.length)  t += `${n++}. วางแผนส่งคืนยาใกล้กำหนด ${warning.length} รายการ ภายใน 7–15 วัน\n`;
  if (notice.length)   t += `${n++}. ติดตามสถานะยาเตือนล่วงหน้า ${notice.length} รายการ\n`;
  t += `${n++}. ตรวจสอบและอัปเดตข้อมูลในระบบ EB Notify ให้เป็นปัจจุบัน\n`;
  t += '\n';

  if (hadAlerts.length) {
    t += `${'═'.repeat(60)}\n`;
    t += `⚠️  ยากลุ่มเฝ้าระวังพิเศษ (High Alert Drug) — ${hadAlerts.length} รายการ\n`;
    t += `${'═'.repeat(60)}\n`;
    hadAlerts.forEach(a => { t += line(a) + '\n'; });
    t += '\n';
  }

  if (expired.length) {
    t += `หมดอายุแล้ว (${expired.length} รายการ)\n${'─'.repeat(40)}\n`;
    expired.forEach(a => { t += line(a) + '\n'; });
    t += '\n';
  }
  if (critical.length) {
    t += `วิกฤต — ถึงหรือเกินวันส่งคืน (${critical.length} รายการ)\n${'─'.repeat(40)}\n`;
    critical.forEach(a => { t += line(a) + '\n'; });
    t += '\n';
  }
  if (warning.length) {
    t += `ใกล้กำหนดส่งคืน (${warning.length} รายการ)\n${'─'.repeat(40)}\n`;
    warning.forEach(a => { t += line(a) + '\n'; });
    t += '\n';
  }
  if (notice.length) {
    t += `เตือนล่วงหน้า (${notice.length} รายการ)\n${'─'.repeat(40)}\n`;
    notice.slice(0, 15).forEach(a => { t += line(a) + '\n'; });
    if (notice.length > 15) t += `  ... และอีก ${notice.length - 15} รายการ\n`;
    t += '\n';
  }
  t += `ตรวจสอบเพิ่มเติม: https://emergencyboxnotyfykpnhos.web.app\n`;
  t += `\nอีเมลนี้ส่งอัตโนมัติทุกวัน 09:00 น. โดยระบบ EB Notify ฝ่ายเภสัชกรรม รพ.กรงปินัง`;
  return t;
}

// ── Send Email via Gmail SMTP ──────────────────────────────────
async function sendEmail(alerts) {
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
      text: buildPlainText(alerts),
      html: buildHtmlEmail(alerts),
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
// needsAttnCount mirrors buildAllClearFlexMessages' own amber call-out — "no
// near-expiry drugs" must not read as "everything's fine" when boxes still
// haven't passed Stage 1/2 verification and therefore can't be dispensed at
// all. The LINE message already carries this warning; the email previously
// didn't, so a reader who only checks email (not LINE) saw an unqualified
// "all boxes safe" claim with no such caveat.
function buildAllClearHtml(boxCount, needsAttnCount) {
  const dateStr = new Date().toLocaleDateString('th-TH', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: 'Asia/Bangkok' });
  const attnBlock = needsAttnCount > 0 ? `
      <div style="background:#FFF7ED;border:1.5px solid #FCD9A8;border-radius:12px;padding:14px 20px;margin-top:14px;text-align:left">
        <div style="font-size:13px;color:#B45309;font-weight:700">⚠️ ${needsAttnCount} กล่องยังไม่ผ่านการตรวจสอบ (จัดเตรียม/ยืนยัน) — ยังจ่ายออกไม่ได้จนกว่าจะดำเนินการให้ครบ</div>
      </div>` : '';
  return `<!DOCTYPE html>
<html lang="th">
<head><meta charset="utf-8"><title>EB Notify — ปลอดภัย</title></head>
<body style="margin:0;padding:20px;background:#F0F4F8;font-family:'Sarabun',Arial,sans-serif">
  <div style="max-width:640px;margin:0 auto">
    <div style="background:linear-gradient(135deg,#169C7F 0%,#1A6FA3 100%);padding:28px 32px;border-radius:16px 16px 0 0;color:#fff">
      <div style="font-size:13px;opacity:.8;margin-bottom:4px">ฝ่ายเภสัชกรรม · โรงพยาบาลกรงปินัง</div>
      <h1 style="margin:0;font-size:22px;font-weight:700">รายงานประจำสัปดาห์ — Emergency Box</h1>
      <div style="margin-top:8px;font-size:14px;opacity:.85">${dateStr}</div>
    </div>
    <div style="background:#fff;padding:32px;border:1px solid #E2E8F0;border-top:0;text-align:center">
      <div style="width:72px;height:72px;border-radius:50%;background:#E4F4EF;margin:0 auto 18px;display:flex;align-items:center;justify-content:center;font-size:36px">✅</div>
      <h2 style="margin:0 0 10px;font-size:20px;color:#169C7F;font-weight:700">ไม่พบยาใกล้หมดอายุ</h2>
      <p style="margin:0 0 6px;font-size:15px;color:#4A5C6A">ไม่พบยาที่ใกล้หมดอายุภายใน <strong>${THRESHOLD_DAYS} วัน</strong></p>
      <p style="margin:0 0 24px;font-size:13px;color:#9AAAB8">ตรวจสอบ ${boxCount} กล่อง · ระบบอัตโนมัติ</p>
      <div style="background:#F0FAF6;border:1.5px solid #B2DED4;border-radius:12px;padding:16px 24px;display:inline-block;text-align:left">
        <div style="font-size:13px;color:#169C7F;font-weight:700;margin-bottom:8px">สรุปสถานะ</div>
        <div style="font-size:13px;color:#4A5C6A;line-height:2">
          ✅ &nbsp;ยาทุกรายการมีอายุการใช้งานเหลืออีกกว่า ${THRESHOLD_DAYS} วัน<br>
          ✅ &nbsp;ไม่มียากลุ่มวิกฤตหรือยาที่หมดอายุแล้ว<br>
          ${needsAttnCount > 0 ? `⚠️ &nbsp;พร้อมใช้งาน ${boxCount - needsAttnCount} จาก ${boxCount} กล่อง` : '✅ &nbsp;Emergency Box พร้อมใช้งานทุกกล่อง'}
        </div>
      </div>${attnBlock}
    </div>
    <div style="background:#F5F7FA;padding:16px 32px;border:1px solid #E2E8F0;border-top:0;border-radius:0 0 16px 16px;text-align:center">
      <a href="https://emergencyboxnotyfykpnhos.web.app" style="color:#1A6FA3;font-size:13px;font-weight:600;text-decoration:none">emergencyboxnotyfykpnhos.web.app</a>
      <div style="font-size:11px;color:#9AAAB8;margin-top:4px">รายงานอัตโนมัติประจำสัปดาห์ · ฝ่ายเภสัชกรรม รพ.กรงปินัง</div>
    </div>
  </div>
</body>
</html>`;
}

function buildAllClearPlainText(boxCount, needsAttnCount) {
  const dateStr = new Date().toLocaleDateString('th-TH', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: 'Asia/Bangkok' });
  const lines = [
    'รายงานประจำสัปดาห์ — Emergency Box รพ.กรงปินัง',
    `วันที่: ${dateStr}`,
    '',
    '✅ ไม่พบยาใกล้หมดอายุ',
    `ไม่พบยาที่ใกล้หมดอายุภายใน ${THRESHOLD_DAYS} วัน`,
    `ตรวจสอบ ${boxCount} กล่อง`,
    '',
    'สรุปสถานะ:',
    `- ยาทุกรายการมีอายุเหลืออีกกว่า ${THRESHOLD_DAYS} วัน`,
    '- ไม่มียากลุ่มวิกฤตหรือยาหมดอายุ',
    needsAttnCount > 0 ? `- พร้อมใช้งาน ${boxCount - needsAttnCount} จาก ${boxCount} กล่อง` : '- Emergency Box พร้อมใช้งานทุกกล่อง',
  ];
  if (needsAttnCount > 0) lines.push('', `⚠️ ${needsAttnCount} กล่องยังไม่ผ่านการตรวจสอบ (จัดเตรียม/ยืนยัน) — ยังจ่ายออกไม่ได้จนกว่าจะดำเนินการให้ครบ`);
  lines.push('', 'emergencyboxnotyfykpnhos.web.app', 'รายงานอัตโนมัติ · ฝ่ายเภสัชกรรม รพ.กรงปินัง');
  return lines.join('\n');
}

async function sendAllClearEmail(boxCount, needsAttnCount) {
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
      subject: 'รายงานประจำสัปดาห์ Emergency Box — ไม่พบยาใกล้หมดอายุ',
      text: buildAllClearPlainText(boxCount, needsAttnCount),
      html: buildAllClearHtml(boxCount, needsAttnCount),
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

  let alerts;
  let kpiSummaries = [];
  try {
    alerts = await fetchExpiringDrugs();
    await logKpiIncidents(alerts);
    // fetched once here (regardless of alert branch below) so the readiness
    // snapshot (HA indicator 2) is logged every day this script runs, not
    // only on the all-clear path, which used to be the only caller of
    // fetchBoxSummaries()
    kpiSummaries = await fetchBoxSummaries().catch(err => { console.error('❌ fetchBoxSummaries error:', err.message); return []; });
    await logKpiReadiness(kpiSummaries);
  } catch (err) {
    console.error('❌ Firestore error:', err.message);
    process.exit(1);
  }

  // Daily "still unresolved" reminder — independent of every gate below
  // (Monday/urgent-only send logic, the all-clear branch, the lastSentDate
  // dedup above already having exited for a same-day duplicate manual run).
  // Runs once per real invocation of this script (once/day via cron in
  // normal operation) so a flagged risk that's sitting un-acknowledged/
  // un-resolved gets re-surfaced every single day, not just the day it was
  // first detected.
  try {
    const { expiryUnresolved, boxOpenUnresolved, problems } = await fetchUnresolvedReminders(alerts);
    if (expiryUnresolved.length || boxOpenUnresolved.length || problems.length) {
      console.log(`\n⏰ แจ้งเตือนค้าง: ยาใกล้หมดอายุ ${expiryUnresolved.length} รายการยังไม่ดำเนินการ, กล่องเปิดใช้งาน ${boxOpenUnresolved.length} กล่องยังไม่เรียกคืน, พบปัญหา ${problems.length} กล่อง`);
      if (process.env.MOPH_NOTIFY_CLIENT_KEY && process.env.MOPH_NOTIFY_SECRET_KEY) {
        const reminderSent = await sendMOPHNotify(process.env.MOPH_NOTIFY_CLIENT_KEY, process.env.MOPH_NOTIFY_SECRET_KEY, buildUnresolvedReminderFlex(expiryUnresolved, boxOpenUnresolved, problems))
          .catch(err => { console.error('❌ MOPH Notify reminder error:', err.message); return false; });
        console.log(reminderSent ? '✅ ส่งแจ้งเตือนค้างเข้ากลุ่ม LINE สำเร็จ' : '❌ ส่งแจ้งเตือนค้างไม่สำเร็จ');
      } else {
        console.log('⚠️  MOPH Notify: ไม่ได้ตั้งค่า client/secret key — ข้ามการส่งแจ้งเตือนค้าง');
      }
    } else {
      console.log('\n✅ ไม่มีแจ้งเตือนค้าง — ทุกรายการรับทราบ/ดำเนินการแล้ว');
    }
  } catch (err) {
    console.error('❌ fetchUnresolvedReminders error:', err.message);
  }

  if (!alerts.length) {
    console.log(`\n✅ ไม่พบยาใกล้หมดอายุภายใน ${THRESHOLD_DAYS} วัน`);
    console.log('💡 หมายเหตุ: ถ้าในแอปมียาแต่ที่นี่บอกว่าไม่พบ → ข้อมูลใน Firestore อาจยังไม่ถูก sync');
    if (isMonday || IS_MANUAL) {
      console.log('\n📬 ส่งรายงานสรุป (All Clear)');
      const summaries = kpiSummaries;
      const boxCount = summaries.length;
      if (!boxCount) { console.warn('⚠ boxes collection empty — skipping all-clear to avoid false report'); return; }
      const needsAttnCount = summaries.filter(s => s.stage !== 'verified').length;
      const emailSent = await sendAllClearEmail(boxCount, needsAttnCount);
      let lineSentAC = false;
      if (process.env.MOPH_NOTIFY_CLIENT_KEY && process.env.MOPH_NOTIFY_SECRET_KEY) {
        // Flex carousel with a per-box breakdown (location/registration stage/
        // nearest expiry) instead of a bare count or a wall of plain text — so
        // the reader can scan each box's real status at a glance, matching the
        // same premium card style as the near-expiry alert carousel.
        lineSentAC = await sendMOPHNotify(process.env.MOPH_NOTIFY_CLIENT_KEY, process.env.MOPH_NOTIFY_SECRET_KEY, buildAllClearFlexMessages(summaries)).catch(err => { console.error('❌ MOPH Notify all-clear error:', err.message); return false; });
      }
      if (emailSent || lineSentAC) await markSentToday();
      else if (process.env.MOPH_NOTIFY_CLIENT_KEY || process.env.EMAIL_FROM) {
        console.error('\n❌ ส่งรายงานสรุปไม่สำเร็จทุกช่องทาง');
        process.exit(1); // not recorded as done, so the backup run tries again
      }
    } else {
      console.log('⏭  ไม่ใช่วันจันทร์ — ไม่ส่งแจ้งเตือน');
    }
    await markDailyRunDone();
    process.exit(0);
  }

  const expired  = alerts.filter(a => a.status === 'expired').length;
  const critical = alerts.filter(a => a.status === 'critical').length;
  const warning  = alerts.filter(a => a.status === 'warning').length;
  const notice   = alerts.filter(a => a.status === 'notice').length;

  console.log(`📊 สรุป: หมดอายุแล้ว ${expired} | วิกฤต ${critical} | ใกล้กำหนด ${warning} | เตือนล่วงหน้า ${notice}`);

  // ── Smart mode logic ──
  // วันจันทร์ → ส่งรายงานเต็มทุกรายการ
  // วันอื่น   → ส่งเฉพาะมียาหมดอายุแล้วหรือวิกฤต (≤15 วัน)
  const urgentAlerts = alerts.filter(a => a.status === 'expired' || a.status === 'critical');
  const shouldSend = IS_MANUAL || isMonday || urgentAlerts.length > 0;

  if (!shouldSend) {
    console.log('\n⏭  ไม่มียาวิกฤต และไม่ใช่วันจันทร์ — ข้ามการส่งแจ้งเตือนวันนี้');
    await markDailyRunDone();
    process.exit(0);
  }

  // จันทร์/กดปุ่มเอง → ส่งทุกรายการ / วันอื่น cron → ส่งเฉพาะวิกฤต
  const alertsToSend = (isMonday || IS_MANUAL) ? alerts : urgentAlerts;
  if (!isMonday && !IS_MANUAL) {
    console.log(`\n🚨 พบยาวิกฤต ${urgentAlerts.length} รายการ — ส่งแจ้งเตือนด่วน`);
  } else {
    console.log(`\n📬 ${IS_MANUAL ? 'กดปุ่มเอง' : 'วันจันทร์'} — ส่งรายงานทั้งหมด (${alertsToSend.length} รายการ)`);
  }

  const lineResult = (process.env.MOPH_NOTIFY_CLIENT_KEY && process.env.MOPH_NOTIFY_SECRET_KEY)
    ? await sendMOPHNotify(process.env.MOPH_NOTIFY_CLIENT_KEY, process.env.MOPH_NOTIFY_SECRET_KEY, buildFlexMessages(alertsToSend, kpiSummaries, alerts)).catch(err => { console.error('❌ MOPH Notify exception:', err.message); return false; })
    : (console.log('⚠️  MOPH Notify: ไม่ได้ตั้งค่า MOPH_NOTIFY_CLIENT_KEY / MOPH_NOTIFY_SECRET_KEY'), false);

  const emailResult = await sendEmail(alertsToSend).catch(err => { console.error('❌ Email exception:', err.message); return false; });

  console.log('\n── สรุปผลการแจ้งเตือน ──');
  console.log(`LINE:  ${lineResult ? '✅ สำเร็จ' : '❌ ล้มเหลว / ไม่ได้ตั้งค่า'}`);
  console.log(`Email: ${emailResult ? '✅ สำเร็จ' : '❌ ล้มเหลว / ไม่ได้ตั้งค่า'}`);

  // ต้องส่งได้อย่างน้อย 1 ช่องทาง — ถ้าไม่ได้เลย exit 1 ให้ GitHub Actions แสดงสีแดง
  const atLeastOneConfigured = (process.env.MOPH_NOTIFY_CLIENT_KEY && process.env.MOPH_NOTIFY_SECRET_KEY) || (process.env.EMAIL_FROM && process.env.EMAIL_PASS && process.env.EMAIL_TO);
  if (atLeastOneConfigured && !lineResult && !emailResult) {
    console.error('\n❌ การแจ้งเตือนล้มเหลวทุกช่องทาง');
    process.exit(1);
  }

  if (lineResult || emailResult) {
    await markSentToday();
    await markDailyRunDone();
    console.log(`\n✅ แจ้งเตือนสำเร็จ — บันทึก lastSentDate: ${TODAY_ISO}`);
  } else {
    console.log('\n⚠️  ไม่ได้ตั้งค่า secrets — ข้ามการแจ้งเตือน');
  }
}

main().catch(err => { console.error(err); process.exit(1); });
