/**
 * Near-expiry alerts shown in the app, and the notification settings shared with
 * .github/scripts/check-expiry.js (which sends the daily LINE message and email).
 */

(function () {
  'use strict';

  const SETTINGS_KEY = 'eb_notify_settings';

  const DEFAULTS = {
    thresholdDays: 60,
  };

  // Kept fresh by a lightweight onSnapshot listener (started below) so
  // loadSettings() can stay synchronous everywhere it's already called (both
  // listenBoxes()/listenBoxDrugs() in firebase-sync.js call it from inside a
  // synchronous onSnapshot callback) while still reflecting the admin's
  // Notify-screen thresholdDays setting — previously the live dashboard's
  // near-expiry alert count only ever read the hardcoded 60-day DEFAULTS
  // (no UI ever wrote a different value anywhere reachable), so an admin
  // changing the threshold in the Notify screen updated the daily LINE/email
  // report but left the in-app dashboard silently using 60 forever. Defaults
  // to null (no override) until the first snapshot arrives, same as every
  // other listener-fed value in this app.
  let _fsSettingsCache = null;
  function _startFsSettingsListener() {
    if (!window.EB_Firebase || !window.EB_Firebase.db || !window.EB_Sync) return;
    // Wait for sign-in: on a device's first visit the rules reject a listener
    // opened before it, and a rejected listener never comes back, so that
    // device kept using 60 days whatever the admin had set.
    window.EB_Sync.whenAuthReady().then(() => window.EB_Firebase.db.collection('app_settings').doc('notifications')
      .onSnapshot(doc => { _fsSettingsCache = doc.exists ? doc.data() : null; window.dispatchEvent(new Event('eb-notify-settings')); }, () => setTimeout(_startFsSettingsListener, 15000))).catch(() => {});
  }
  _startFsSettingsListener();

  function loadSettings() {
    let s;
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      s = raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS };
    } catch { s = { ...DEFAULTS }; }
    if (_fsSettingsCache && _fsSettingsCache.thresholdDays != null) {
      const n = Number(_fsSettingsCache.thresholdDays);
      if (!isNaN(n) && n > 0) s.thresholdDays = Math.min(n, 365);
    }
    return s;
  }

  // when the daily script last ran / last sent, live from the settings doc
  function lastRuns() {
    const c = _fsSettingsCache || {}, r = {};
    if (c.lastDailyRunDate) r._fsLastDailyRun = c.lastDailyRunDate;
    if (c.lastBackupDate) r._fsLastBackup = c.lastBackupDate;
    if (c.lastSentDate) r._fsLastSentDate = c.lastSentDate;
    return r;
  }

  // Which LINE messages go out, set by the admin. Opened boxes and ward problems
  // always do. The two about preparing boxes are off until someone wants them.
  const LINE_KINDS = { ret: true, done: true, step: false, month: true, again: true };
  function lineOn(kind) {
    const v = ((_fsSettingsCache || {}).lineKinds || {})[kind];
    return v == null ? LINE_KINDS[kind] : !!v;
  }

  // The 09:00 run is started by an outside scheduler. When it has not happened ten
  // minutes later, whichever screen is open starts it. One device gets to, again
  // after 40 minutes if the run failed, 4 times a day at most; the script itself
  // sends once a day whatever happens here.
  function dailyDue(hhmm) {
    const c = _fsSettingsCache || {}, t = todayBangkok(), k = c.dailyKick || {};
    return !!c.lastDailyRunDate && !!c.githubPAT && hhmm >= '09:10' && hhmm < '20:00' && c.lastDailyRunDate < t && c.lastSentDate !== t
      && !(k.d === t && (k.n >= 4 || Math.abs(Date.now() - k.ms) < 40 * 60000));
  }
  function claimDaily() {
    const db = window.EB_Firebase.db, ref = db.collection('app_settings').doc('notifications'), t = todayBangkok(), id = Math.random().toString(36).slice(2);
    return db.runTransaction(async tx => {
      const c = (await tx.get(ref)).data() || {}, k = c.dailyKick || {}, same = k.d === t;
      if (k.id === id) return true; // our own claim, the answer to it got lost
      if (!c.lastDailyRunDate || c.lastDailyRunDate >= t || c.lastSentDate === t || (same && (k.n >= 4 || Math.abs(Date.now() - k.ms) < 40 * 60000))) return false;
      tx.set(ref, { dailyKick: { d: t, n: (same ? k.n : 0) + 1, ms: Date.now(), id } }, { merge: true });
      return true;
    }).catch(() => false);
  }

  function loadFromFirestore() {
    if (!window.EB_Firebase || !window.EB_Firebase.db) return Promise.resolve(null);
    return window.EB_Firebase.db.collection('app_settings').doc('notifications').get()
      .then(doc => doc.exists ? doc.data() : null)
      .catch(() => null);
  }

  function saveToFirestore(s) {
    if (!window.EB_Firebase || !window.EB_Firebase.db) return Promise.resolve(false);
    // a transaction: fails when there is no answer, set() would wait for ever
    const db = window.EB_Firebase.db, ref = db.collection('app_settings').doc('notifications');
    return db.runTransaction(async tx => { tx.set(ref, s, { merge: true }); }).then(() => true).catch(() => false);
  }

  function todayBangkok() {
    const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Bangkok' }));
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function findExpiringDrugs(component, thresholdDays = DEFAULTS.thresholdDays) {
    if (!component || !component.BOXES) return [];
    const bd = component.BOX_DRUGS || (component.state && component.state.boxDrugs) || {};
    const today = new Date(todayBangkok() + 'T00:00:00');
    const alerts = [];

    const pushAlertsFor = (boxId, dept, drugs) => {
      drugs.forEach(drug => {
        const lots = drug.lots || [];
        lots.forEach(lot => {
          // used up through the QR page: nothing left in the box to expire.
          // A plain qty 0 still alerts, it may just not have been filled in.
          if (!lot.expiry || (lot.depleted && !(lot.qty > 0))) return;
          const expDate = new Date(lot.expiry + 'T00:00:00');
          const daysLeft = Math.round((expDate - today) / 86400000);
          if (daysLeft <= thresholdDays) {
            alerts.push({
              boxId,
              dept,
              drugName: drug.name,
              expiry: lot.expiry,
              daysLeft: daysLeft,
              lot: lot.lot || '',
              qty: lot.qty || 0,
              isHAD: drug.had || false,
              status: daysLeft < 0 ? 'expired' : daysLeft === 0 ? 'expired_today' : daysLeft <= 15 ? 'critical' : daysLeft <= 30 ? 'warning' : 'notice',
            });
          }
        });
      });
    };

    // boxes taken out of use are not orphans, they are simply not checked
    const seenBoxIds = new Set((component.RETIRED || []).map(b => b.id));
    component.BOXES.forEach(box => {
      seenBoxIds.add(box.id);
      pushAlertsFor(box.id, box.dept || '—', bd[box.id] || []);
    });
    // a box_drugs doc with no matching boxes doc (e.g. the boxes doc was
    // deleted directly via Firebase Console/Admin SDK — the client app itself
    // can never cause this, firestore.rules blocks delete on boxes) would
    // otherwise be invisible here even though check-expiry.js's daily script
    // deliberately still reports it (dept shown as 'ห้องยา'). Without this,
    // the daily LINE/email alert and the in-app dashboard's alert count could
    // permanently disagree about a box neither shows anywhere to act on.
    Object.keys(bd).forEach(boxId => {
      if (!seenBoxIds.has(boxId)) pushAlertsFor(boxId, 'ห้องยา', bd[boxId] || []);
    });

    alerts.sort((a, b) => a.daysLeft - b.daysLeft);
    return alerts;
  }

  function loadGithubPAT() {
    return loadFromFirestore().then(fs => (fs && fs.githubPAT) || '').catch(() => '');
  }

  window.EB_Notify = {
    loadSettings,
    saveToFirestore,
    ready: () => !!_fsSettingsCache, // false until the admin's settings have been read
    lastRuns, lineOn, dailyDue, claimDaily,
    findExpiringDrugs,
    loadGithubPAT,
    DEFAULTS,
  };
})();
