/**
 * Runs before every deploy. Builds each LINE card from sample data and checks it
 * against LINE's own rules (a card that breaks one is refused as a whole), then reads
 * the list of ready boxes with the real account, as the alerts do. Sends nothing.
 */
const L = require('./line'), D = require('./daily-line');
const KEYS = {
  carousel: 'contents', bubble: 'size header hero body footer styles action direction',
  box: 'layout contents flex spacing margin width height backgroundColor borderColor borderWidth cornerRadius paddingAll paddingTop paddingBottom paddingStart paddingEnd alignItems justifyContent action position',
  text: 'text flex margin size align gravity wrap maxLines weight color action decoration lineSpacing contents',
  button: 'action flex margin height style color gravity', separator: 'margin color', filler: 'flex',
};
const SIZE = /^(xxs|xs|sm|md|lg|xl|xxl|3xl|4xl|5xl|\d+px)$/;
function problems(card) {
  const bad = [], say = (n, t) => bad.push(`${n.type}: ${t}`);
  const walk = n => {
    if (!n || !KEYS[n.type]) { bad.push(`unknown part ${JSON.stringify(n)}`); return; }
    const ok = ('type ' + KEYS[n.type]).split(' ');
    for (const k of Object.keys(n)) { if (!ok.includes(k)) say(n, `"${k}" is not allowed`); if (n[k] == null) say(n, `"${k}" is empty`); }
    if (n.type === 'text' && !n.text) say(n, 'no text');
    for (const k of ['size', 'margin', 'spacing']) if (n[k] && n.type !== 'bubble' && !(SIZE.test(n[k]) || n[k] === 'none')) say(n, `${k} ${n[k]}`);
    for (const k of ['color', 'backgroundColor', 'borderColor']) if (n[k] && !/^#[0-9A-F]{6}$/i.test(n[k])) say(n, `${k} ${n[k]}`);
    if (n.type === 'box' && !/^(vertical|horizontal|baseline)$/.test(n.layout)) say(n, 'layout');
    if ((n.type === 'box' || n.type === 'carousel') && !Array.isArray(n.contents)) say(n, 'no contents');
    if (n.type === 'carousel' && n.contents.length > 12) say(n, 'more than 12 pages');
    if (n.type === 'button' && (!n.action || !n.action.label || n.action.label.length > 20)) say(n, 'label');
    if (n.action && (!/^https:\/\//.test(n.action.uri) || n.action.uri.length > 1000)) say(n, 'link');
    ['header', 'hero', 'body', 'footer'].forEach(k => n[k] && walk(n[k]));
    (n.contents || []).forEach(walk);
  };
  walk(card);
  (card.type === 'carousel' ? card.contents : [card]).forEach(b => { if (Buffer.byteLength(JSON.stringify(b)) > 30000) bad.push('page over 30 KB'); });
  if (Buffer.byteLength(JSON.stringify(card)) > 50000) bad.push('card over 50 KB');
  return bad;
}

function samples() {
  const day = n => new Date(Date.now() + 7 * 36e5 + n * 864e5).toISOString().slice(0, 10), t = day(0), B = f => require(`./${f}.js`).build;
  const box = (boxId, o = {}) => ({ boxId, stage: 'verified', isOut: false, dept: '', nearestExpiry: day(200), ...o });
  const lot = (boxId, n, isOut) => ({ boxId, drugName: 'Adrenaline inj. 1mg/ml', expiry: day(n), expiryThai: L.thaiDate(day(n)), daysLeft: n, returnDaysLeft: n - 15, isOut, actionStatus: 'none', daysUnresolved: 3 });
  const all = [box('EB-1'), box('EB-2', { isOut: true, dept: 'ER', dispense: day(-40) }), box('EB-3', { stage: 'prepared' }), box('EB-4', { stage: 'none', retDate: day(-1) }), box('EB-5', { stage: 'none', rejectedAt: t, rejectedReason: '' }), box('รถพยาบาล 1', { isOut: true, dept: 'LR' })];
  const daily = (o, summaries, full) => D.buildDaily({ rows: D.todo({ expiry: [], opened: [], problems: [], summaries, daysUntil: i => Math.round((Date.parse(i) - Date.parse(t)) / 864e5), ...o }), summaries, full, dateText: L.thaiDate(t) });
  const lots = [-1, 0, 11, 15, 27].map((n, i) => lot(all[i].boxId, n, i % 2 > 0)), ready = [{ id: 'EB-1' }, { id: 'EB-7' }], who = { boxId: 'รถพยาบาล 1', dept: 'WARD', date: t, time: '09:05' };
  const out = {
    'daily, damaged data': daily({ broken: ['EB-2'] }, all, false),
    'daily, work': daily({ expiry: lots, opened: [{ boxId: 'EB-2', openedAt: t, actionStatus: 'none', daysUnresolved: 0, noUsage: true }], fixes: [{ boxId: 'EB-2', text: 'A inj. × 2 (จำนวนผิด)' }], problems: [{ boxId: 'รถพยาบาล 1', text: '', actionStatus: 'none', daysUnresolved: 2 }] }, all, true),
    'daily, expired after it was closed': daily({ expiry: [{ ...lots[0], actionStatus: 'again' }, { ...lots[0], drugName: 'B inj.' }, { ...lots[1], actionStatus: 'again' }] }, all, false),
    'daily, quiet': daily({}, [box('EB-1')], true),
    'daily, 60 boxes': daily({}, Array.from({ length: 60 }, (_, i) => box(`กล่องยาสำรอง ${i}`, { stage: 'none', retDate: t })), true),
  };
  const many = Array.from({ length: 24 }, (_, i) => box(`กล่องยาสำรอง ${i}`, { isOut: true, dept: 'WARD', dispense: day(-40) })), long = 'ซีลขาด ยาแตกเสียหาย จำนวนยาไม่ครบ '.repeat(6);
  out['daily, 24 boxes with everything'] = daily({ expiry: many.flatMap(b => [lot(b.boxId, -3, true), { ...lot(b.boxId, 3, true), drugName: 'Amiodarone hydrochloride 150mg/3ml', actionStatus: 'again' }]), opened: many.map(b => ({ boxId: b.boxId, openedAt: t, actionStatus: 'none', daysUnresolved: 1, noUsage: true })), problems: many.map(b => ({ boxId: b.boxId, text: long, actionStatus: 'none', daysUnresolved: 2 })) }, many, true);
  for (const r of [ready, [], null]) for (const qty of ['0', '3']) {
    out[`opened ${qty} ${r && r.length}`] = B('usage-alert')({ ...who, drugName: 'A inj. × 2, B inj. × 1', qty, ready: r });
    out[`problem ${qty} ${r && r.length}`] = B('problem-alert')({ ...who, problem: 'ซีลขาด', by: qty === '0' ? '' : 'ผู้ตรวจ', ready: r });
    out[`return ${qty} ${r && r.length}`] = B('return-alert')({ boxId: 'EB-1', dept: 'ER', receiver: 'ผู้รับ', retDate: t, usage: qty === '0' ? '' : 'A ใช้ 2, B ใช้ 1', time: '10:15', swapBox: qty === '0' ? '' : 'EB-5', ready: r });
  }
  out['opened, reminder'] = B('usage-alert')({ ...who, drugName: 'ยังไม่ได้บันทึก', qty: '0', ready, again: 95 });
  out['problem, reminder'] = B('problem-alert')({ ...who, problem: 'ซีลขาด', by: 'ผู้ตรวจ', ready: [], again: 30 });
  out['return, several'] = B('return-alert')({ boxId: 'EB-1, EB-4, รถพยาบาล 1', dept: 'ER, WARD', receiver: 'ผู้รับ', retDate: t, usage: 'EB-1 (ER): A ใช้ 2, B ใช้ 1\nEB-4 (ER): ไม่ได้ใช้ยา\nรถพยาบาล 1 (WARD): ไม่ได้ใช้ยา', time: '10:15', swapBox: '', ready });
  out['return taken back'] = B('return-alert')({ boxId: 'EB-1', dept: 'ER', receiver: 'ผู้แก้', retDate: t, usage: '', time: '10:45', swapBox: '', ready: null, cancel: 'เลือกกล่องผิด' });
  const M = require('./month-line'), month = d => M.buildMonth({ label: M.lastMonth(t).label, ...M.monthData(d) });
  out.month = month({ use: [{ drugName: 'A inj.', qty: 5, source: 'return', boxId: 'EB-1', recordedAt: t }, { drugName: 'A inj.', qty: -2 }], log: ['ER', 'WARD', 'LR', 'ER'].map(dept => ({ cat: 'dispense', dept })).concat({ cat: 'return' }, { cat: 'check', action: 'ตรวจพบปัญหา (QR)' }, { cat: 'boxhist', eb: 'EB-2', date: t, action: `บันทึกยาที่ใช้: ${Array.from({ length: 10 }, (_, i) => `ยา ${i} ใช้ ${i + 1}`).join(', ')}` }), ready: [{ readyPct: 90 }, { readyPct: 81 }] });
  out['month, nothing used'] = month({ use: [], log: [{ cat: 'dispense', dept: 'ER' }], ready: [] });
  out['verify หลายกล่อง'] = B('resolution-alert')({ kind: 'verify', boxId: 'EB-1, EB-4', detail: '', action: '', note: '', resolvedBy: 'ผู้ทำ', date: t, time: '10:40' });
  for (const kind of ['expiry', 'boxopen', 'verify', 'reject']) for (const x of ['', 'ข้อความ']) out[`${kind} ${x}`] = B('resolution-alert')({ kind, boxId: 'EB-1', detail: x, action: x, note: x, resolvedBy: 'ผู้ทำ', date: t, time: '10:40' });
  return out;
}

async function main() {
  const all = samples();
  let bad = 0;
  for (const [name, m] of Object.entries(all)) {
    const p = problems(m.card);
    if (!m.alt || !m.text || /undefined|NaN|\bnull\b/.test(JSON.stringify(m))) p.push('a value is missing in the text');
    if (p.length) { bad++; console.error(`❌ ${name}: ${[...new Set(p)].join(' | ')}`); }
  }
  if (bad) { console.error(`\n❌ ${bad} LINE cards would be refused: deploy stopped.`); process.exit(1); }
  console.log(`✅ ${Object.keys(all).length} LINE cards follow LINE's rules`);
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return;
  const t = Date.now(), r = await L.readyBoxes('');
  if (r) console.log(`✅ Ready boxes read in ${Date.now() - t} ms: ${L.readyText(r) || 'none'}`);
  else console.log('::warning::LINE messages can not name the ready boxes (see the line above); they still go out without them');
}
main();
