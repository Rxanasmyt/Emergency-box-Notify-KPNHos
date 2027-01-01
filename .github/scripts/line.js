/**
 * Everything the LINE messages share: sending, card parts, app links, and the list
 * of boxes that could be handed over right now. Node built-ins only, so the
 * real-time workflows start without installing anything.
 * Never put an HN or a patient's name in a message: the whole group reads it.
 */
const https = require('https');
const crypto = require('crypto');

const APP = 'https://emergencyboxnotyfykpnhos.web.app';
// one colour per place, the same as in the app; green/amber/red mean state only
const PLACE = { ER: '#0A74BF', WARD: '#5B2FA8', LR: '#C92A80' };
const TONE = { bad: '#B42121', warn: '#95600C', ok: '#0B7560', info: '#165C88', mute: '#5C6D7B' };

// openExternalBrowser: LINE otherwise opens links in its own small browser, where
// the saved login name and the camera for scanning are not available
const link = (params = {}) => `${APP}/?${Object.entries({ ...params, openExternalBrowser: 1 }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;

// ---- sending ---------------------------------------------------------------
function request({ host, path, method = 'GET', headers = {}, body = '', ms = 30000 }) {
  return new Promise(resolve => {
    let over = false;
    const end = (status, text) => { if (!over) { over = true; resolve({ status, text }); } };
    const req = https.request({ hostname: host, path, method, headers: { ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', c => { t += c; });
      res.on('end', () => end(res.statusCode, t));
      res.on('error', e => end(0, e.message));
    });
    // destroy() alone does not always raise 'error' before the socket is connected
    req.setTimeout(ms, () => { end(0, `no answer in ${ms / 1000} s`); req.destroy(); });
    req.on('error', e => end(0, e.message));
    if (body) req.write(body);
    req.end();
  });
}
async function post(keys, messages) {
  const r = await request({
    host: 'morpromt2f.moph.go.th', path: '/api/notify/send', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'client-key': keys.client, 'secret-key': keys.secret },
    body: JSON.stringify({ messages }),
  });
  let inner = 0;
  try { inner = Number(JSON.parse(r.text).status) || 0; } catch (_) {}
  const ok = r.status >= 200 && r.status < 300 && inner < 400; // some gateways answer 200 and put the error inside
  if (!ok) console.error(`❌ MOPH Notify: ${r.status} ${r.text.slice(0, 300)}`);
  return ok;
}
const wait = ms => new Promise(r => setTimeout(r, ms));
// A card gets two tries. If both fail the same facts go out as plain text, which
// also gets through when only the card itself is refused.
async function sendLine(altText, contents, text, { send = post, pause = 3000 } = {}) {
  const keys = { client: process.env.MOPH_NOTIFY_CLIENT_KEY, secret: process.env.MOPH_NOTIFY_SECRET_KEY };
  if (!keys.client || !keys.secret) { console.log('⚠️  MOPH Notify ยังไม่ได้ตั้งค่า ข้ามการส่ง LINE'); return null; }
  const card = [{ type: 'flex', altText: altText.slice(0, 390), contents }];
  for (const [i, m] of [card, card, [{ type: 'text', text: text.slice(0, 4900) }]].entries()) {
    if (i) await wait(pause);
    if (await send(keys, m)) { console.log(`✅ MOPH Notify: ส่งเข้ากลุ่ม LINE สำเร็จ${i === 2 ? ' (ข้อความธรรมดา)' : i ? ' (ครั้งที่ 2)' : ''}`); return true; }
  }
  console.error('❌ MOPH Notify: ส่งไม่สำเร็จทั้ง 3 ครั้ง');
  return false;
}

// ---- card parts ------------------------------------------------------------
const M = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
function thaiDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  return m && M[m[2] - 1] ? `${+m[3]} ${M[m[2] - 1]} ${+m[1] + 543}` : iso || '—';
}
const when = (date, time) => thaiDate(date) + (time && time !== '-' ? ` · ${time} น.` : '');
const text = (t, o = {}) => ({ type: 'text', text: String(t || '—'), wrap: true, size: 'sm', color: '#1A2B36', ...o });
function pill(t, bg, fg = '#FFFFFF', o = {}) {
  return { type: 'box', layout: 'vertical', flex: 0, backgroundColor: bg, cornerRadius: '8px', paddingTop: '3px', paddingBottom: '3px', paddingStart: '9px', paddingEnd: '9px', ...o,
    contents: [{ type: 'text', text: String(t), size: 'xs', weight: 'bold', color: fg }] };
}
const place = (name, o) => !name || name === 'ห้องยา' ? pill('ห้องยา', '#DCE6EC', '#33485A', o) : pill(name, PLACE[name] || '#3D4F5C', '#FFFFFF', o);
const button = (label, uri, color = '#165C88') => ({ type: 'button', style: 'primary', color, height: 'sm', action: { type: 'uri', label: label.slice(0, 20), uri } });
const row = (label, value) => ({ type: 'box', layout: 'horizontal', margin: 'md', spacing: 'sm', contents: [text(label, { flex: 2, color: '#5C6D7B' }), text(value, { flex: 5, weight: 'bold' })] });

// One event about one box: what happened, which box and where, then the details.
function eventCard({ color, title, boxId, dept, lead, leadColor, rows = [], note, noteColor = '#4A5C6A', label, uri }) {
  return {
    type: 'bubble', size: 'mega',
    header: { type: 'box', layout: 'vertical', backgroundColor: color, paddingAll: '16px', contents: [text(title, { color: '#FFFFFF', weight: 'bold', size: 'md' })] },
    body: { type: 'box', layout: 'vertical', paddingAll: '18px', contents: [
      { type: 'box', layout: 'horizontal', alignItems: 'center', spacing: 'md', contents: [text(boxId, { size: 'xxl', weight: 'bold', flex: 1 }), ...(dept ? [place(dept)] : [])] },
      ...(lead ? [text(lead, { size: 'md', weight: 'bold', color: leadColor || '#1A2B36', margin: 'md' })] : []),
      { type: 'separator', margin: 'lg', color: '#E3EAEF' },
      ...rows.filter(Boolean),
      ...(note ? [{ type: 'separator', margin: 'lg', color: '#E3EAEF' }, text(note, { margin: 'lg', color: noteColor })] : []),
    ] },
    footer: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: [button(label, uri)] },
  };
}

const ago = min => min < 60 ? `${min} นาที` : `${Math.floor(min / 60)} ชม.${min % 60 ? ` ${min % 60} นาที` : ''}`;

// ---- which boxes are ready -------------------------------------------------
const val = v => {
  if (!v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(val);
  if ('mapValue' in v) return doc(v.mapValue);
  if ('integerValue' in v) return Number(v.integerValue);
  return 'nullValue' in v ? null : Object.values(v)[0];
};
const doc = d => Object.fromEntries(Object.entries((d && d.fields) || {}).map(([k, v]) => [k, val(v)]));
async function readAll(names) {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT), b64 = x => Buffer.from(x).toString('base64url'), now = Math.floor(Date.now() / 1000);
  const claim = `${b64('{"alg":"RS256","typ":"JWT"}')}.${b64(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 300 }))}`;
  const jwt = `${claim}.${crypto.createSign('RSA-SHA256').update(claim).sign(sa.private_key, 'base64url')}`;
  const t = await request({ host: 'oauth2.googleapis.com', path: '/token', method: 'POST', ms: 5000, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${jwt}` });
  if (t.status !== 200) throw new Error(`token ${t.status}`);
  const auth = { Authorization: `Bearer ${JSON.parse(t.text).access_token}` };
  return Promise.all(names.map(async n => {
    const r = await request({ host: 'firestore.googleapis.com', path: `/v1/projects/${sa.project_id}/databases/(default)/documents/${n}?pageSize=300`, headers: auth, ms: 5000 });
    if (r.status !== 200) throw new Error(`${n} ${r.status}`);
    return Object.fromEntries((JSON.parse(r.text).documents || []).map(d => [decodeURIComponent(d.name.split('/').pop()), doc(d)]));
  }));
}
// Same rule as _bestBox(1, like) in index.html: in the pharmacy, verified, nothing
// missing, return deadline not reached, same standard list as the opened box.
function pickReady(boxes, drugs, like, today) {
  const arr = x => Array.isArray(x) ? x.filter(y => y && typeof y === 'object') : []; // a damaged box must not hide the others
  const list = id => arr(drugs[id] && drugs[id].drugs).map(d => ({ ...d, lots: arr(d.lots) }));
  const sig = id => list(id).map(d => `${d.name}|${d.par || 0}`).sort().join('\n');
  const soon = new Date(Date.parse(today + 'T00:00:00Z') + 15 * 864e5).toISOString().slice(0, 10);
  return Object.keys(boxes).filter(id => {
    const b = boxes[id];
    return id !== like && !b.retired && b.registeredAt && !(b.dispense && !b.receiver) && list(id).length && (!list(like).length || sig(id) === sig(like));
  }).map(id => {
    const lots = list(id).flatMap(d => (d.lots || []).filter(l => typeof l.expiry === 'string' && l.expiry && !(l.depleted && !(l.qty > 0))));
    const short = list(id).some(d => { const q = (d.lots || []).reduce((a, l) => a + (l && Number(l.qty) || 0), 0); return q <= 0 || q < (d.par || 0); });
    return { id, exp: lots.map(l => l.expiry).sort()[0] || '', short };
  }).filter(x => x.exp > soon && !x.short).sort((a, b) => a.exp < b.exp ? -1 : a.exp > b.exp ? 1 : a.id.localeCompare(b.id, 'th', { numeric: true }));
}
const bangkok = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
// null = could not find out: the message goes out without this line, never late
async function readyBoxes(like) {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return null;
  let t;
  try {
    return await Promise.race([
      readAll(['boxes', 'box_drugs']).then(([b, d]) => pickReady(b, d, like, bangkok())),
      new Promise((_, no) => { t = setTimeout(() => no(new Error('too slow')), 8000); }),
    ]);
  } catch (e) { console.warn('⚠️  อ่านกล่องที่พร้อมไม่ได้:', e.message); return null; } finally { clearTimeout(t); }
}
const readyText = list => list.slice(0, 3).map(x => x.id).join(', ') + (list.length > 3 ? ` และอีก ${list.length - 3} กล่อง` : '');

// each alert script: build {alt, card, text} from the environment, send, set the exit code
async function run(build) {
  const env = k => (process.env[k] || '').trim();
  try {
    const m = await build(env);
    if (await sendLine(m.alt, m.card, m.text) === false) process.exitCode = 1;
  } catch (e) { console.error('❌', e.message); process.exitCode = 1; }
}

module.exports = { ago, APP, PLACE, TONE, link, sendLine, thaiDate, when, text, pill, place, button, row, eventCard, pickReady, readyBoxes, readyText, bangkok, run };
