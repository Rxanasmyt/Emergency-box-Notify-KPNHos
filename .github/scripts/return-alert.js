/**
 * "Box returned" LINE card — fired from the authenticated app right after a
 * return is confirmed in Firestore (index.html submit(), return + swap-return).
 * Tells the pharmacy which box came back, from where, who received it and
 * which drugs were used, so they can restock. No HN/patient data is sent.
 * Copy of resolution-alert.js's sender helpers (no shared module by design).
 */
const https = require('https');

// sendMOPHNotifyOnce/sendMOPHNotify: identical copy of usage-alert.js's
// retry-safe MOPH Notify sender — kept as its own copy rather than a shared
// module, matching this project's existing no-shared-module design for
// these small standalone Action scripts (see usage-alert.js's own note on
// why, and check-expiry.js's local thaiDate() for the same pattern).
function sendMOPHNotifyOnce(clientKey, secretKey, messages) {
  return new Promise((resolve) => {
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

async function sendMOPHNotify(clientKey, secretKey, messages) {
  const first = await sendMOPHNotifyOnce(clientKey, secretKey, messages);
  if (first) { console.log('✅ MOPH Notify: ส่งเข้ากลุ่ม LINE สำเร็จ'); return true; }
  console.warn('⚠️  MOPH Notify: ครั้งแรกไม่สำเร็จ กำลังลองอีกครั้ง...');
  await new Promise(r => setTimeout(r, 3000));
  const second = await sendMOPHNotifyOnce(clientKey, secretKey, messages);
  if (second) { console.log('✅ MOPH Notify: ส่งเข้ากลุ่ม LINE สำเร็จ (ลองครั้งที่ 2)'); return true; }
  console.error('❌ MOPH Notify: ล้มเหลวทั้ง 2 ครั้ง');
  return false;
}

function row(label, value) {
  return {
    type: 'box', layout: 'horizontal', margin: 'md',
    contents: [
      { type: 'text', text: label, size: 'sm', color: '#78909C', flex: 2 },
      { type: 'text', text: value, size: 'sm', weight: 'bold', color: '#1A1A2E', flex: 3, wrap: true },
    ],
  };
}

// Same short Thai-date format (Buddhist calendar) as check-expiry.js's/
// usage-alert.js's own copies — see usage-alert.js's header comment on why
// this stays a local copy rather than a shared import at this file size.
function thaiDate(isoDate) {
  const months = ['ม.ค.','ก.พ.','มี.ค.','เม.ย.','พ.ค.','มิ.ย.','ก.ค.','ส.ค.','ก.ย.','ต.ค.','พ.ย.','ธ.ค.'];
  const d = new Date(isoDate + 'T00:00:00');
  if (isNaN(d.getTime())) return isoDate || '—';
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear() + 543}`;
}

function buildReturnFlex({ boxId, dept, receiver, retDate, usage, time }) {
  const used = (usage || '').trim();
  return {
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box', layout: 'horizontal', backgroundColor: '#14506E', paddingAll: '16px', alignItems: 'center',
      contents: [
        { type: 'text', text: '📥', size: 'xxl', flex: 0 },
        { type: 'box', layout: 'vertical', margin: 'md', flex: 1, contents: [
          { type: 'text', text: 'รับคืนกล่องเข้าห้องยา', color: '#FFFFFF', weight: 'bold', size: 'lg' },
          { type: 'text', text: boxId, color: '#BFE0F2', size: 'sm', margin: 'xs', weight: 'bold' },
        ] },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', paddingAll: '18px', spacing: 'sm',
      contents: [
        dept ? row('🏥  คืนจาก', dept) : null,
        row('👤  ผู้รับคืน', receiver || '—'),
        row('📅  วันเวลา', `${thaiDate(retDate)} · ${time} น.`),
        row('💊  ยาที่ใช้', used || 'ไม่มีการใช้ยา'),
        { type: 'text', text: used ? '⚠️ กล่องต้องจัดเตรียมใหม่และตรวจสอบก่อนจ่ายอีกครั้ง' : 'ℹ️ กล่องต้องจัดเตรียมใหม่และตรวจสอบก่อนจ่ายอีกครั้ง', size: 'xs', color: '#B5740F', wrap: true, margin: 'lg' },
      ].filter(Boolean),
    },
    footer: {
      type: 'box', layout: 'vertical', paddingAll: '12px',
      contents: [{
        type: 'button', style: 'primary', color: '#14506E', height: 'sm',
        action: { type: 'uri', label: '📋  ดูสถานะกล่องล่าสุด', uri: `https://emergencyboxnotyfykpnhos.web.app/?view=box&id=${encodeURIComponent(boxId)}` },
      }],
    },
  };
}

async function main() {
  const clientKey = process.env.MOPH_NOTIFY_CLIENT_KEY;
  const secretKey = process.env.MOPH_NOTIFY_SECRET_KEY;
  if (!clientKey || !secretKey) {
    console.log('⚠️  ไม่ได้ตั้งค่า MOPH_NOTIFY_CLIENT_KEY / MOPH_NOTIFY_SECRET_KEY — ข้ามการแจ้งเตือน');
    return;
  }
  const boxId = process.env.BOX_ID || '—';
  const flex = buildReturnFlex({
    boxId, dept: process.env.DEPT || '', receiver: process.env.RECEIVER || '—',
    retDate: process.env.RET_DATE || '', usage: process.env.USAGE || '', time: process.env.TIME || '—',
  });
  const ok = await sendMOPHNotify(clientKey, secretKey, [
    { type: 'flex', altText: `📥 รับคืน ${boxId} เข้าห้องยา${process.env.USAGE ? ' · ' + process.env.USAGE : ''}`.slice(0, 390), contents: flex },
  ]);
  if (!ok) process.exitCode = 1;
}

main().catch(err => { console.error('❌ return-alert.js error:', err.message); process.exitCode = 1; });
