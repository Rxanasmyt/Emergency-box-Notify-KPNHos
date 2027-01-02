/**
 * The 09:00 LINE message. ONE message whose first page can be read without swiping:
 * which boxes need something today, what, and how many boxes are ready. Each row
 * opens that job in the app. Mondays and the "send now" button add every box.
 */
const L = require('./line');
const days = n => n <= 0 ? '' : `ค้าง ${n} วัน`;
const join = (...x) => x.filter(Boolean).join(' · ');
const seen = s => s === 'acknowledged' ? 'รับทราบแล้ว' : 'ยังไม่มีใครรับทราบ';
const returnText = (n, out) => n < 0 ? `เกินกำหนดส่งคืน ${-n} วัน` : n === 0 ? 'ครบกำหนดส่งคืนวันนี้' : out ? `ครบกำหนดส่งคืนใน ${n} วัน` : `ภายใน ${n} วัน`;

// One entry per box, the most urgent first; a box can have several things to do.
// push = worth a message on an ordinary day. A box that has simply been standing
// empty for a while, or out for over a month, waits for Monday's report.
function todo({ expiry, opened, problems, fixes = [], broken = [], summaries, daysUntil }) {
  const m = new Map(), info = new Map(summaries.map(s => [s.boxId, s]));
  const add = (boxId, rank, tone, title, detail, params, push = true) => {
    const s = info.get(boxId) || {};
    if (!m.has(boxId)) m.set(boxId, { boxId, place: s.isOut ? s.dept || 'หน่วยงาน' : 'ห้องยา', items: [] });
    m.get(boxId).items.push({ rank, tone, title, detail, uri: L.link({ ...params, boxId }), push });
  };
  problems.forEach(p => add(p.boxId, 0, 'bad', 'หน่วยงานแจ้งปัญหา', join(p.text, seen(p.actionStatus), days(p.daysUnresolved)), { goto: 'problem' }));
  opened.forEach(o => add(o.boxId, 1, o.actionStatus === 'none' ? 'bad' : 'warn', 'เปิดใช้แล้ว รอแลกกล่อง', join(`เปิดเมื่อ ${L.thaiDate(o.openedAt)}`, seen(o.actionStatus), days(o.daysUnresolved)) + (o.noUsage ? '\nหน่วยงานยังไม่บันทึกยาที่ใช้' : ''), { goto: 'boxopen', openedAt: o.openedAt }));
  fixes.forEach(f => add(f.boxId, 1.5, 'warn', 'หน่วยงานขอแก้รายการใช้ยา', f.text, { goto: 'box' }));
  broken.forEach(id => add(id, 0.5, 'bad', 'ข้อมูลยาในระบบผิดปกติ', 'อ่านรายการยาบางส่วนไม่ได้ จึงเตือนวันหมดอายุได้ไม่ครบ ตรวจกล่องแล้วแก้รายการยาในแอป', { goto: 'box' }));
  const by = new Map();
  expiry.forEach(a => by.set(a.boxId, [...(by.get(a.boxId) || []), a]));
  by.forEach((list, id) => {
    const a = [...list].sort((x, y) => x.daysLeft - y.daysLeft)[0], late = a.returnDaysLeft <= 0, names = [...new Set(list.map(x => x.drugName))], again = list.filter(x => x.actionStatus === 'again'); // recorded as dealt with, yet still there
    add(id, a.daysLeft <= 0 ? 2 : late ? 3 : 6, late ? 'bad' : 'warn', a.daysLeft < 0 ? 'มียาหมดอายุแล้ว' : a.daysLeft === 0 ? 'มียาหมดอายุวันนี้' : `${a.isOut || late ? 'ยา' : 'เปลี่ยนยา '}${returnText(a.returnDaysLeft, a.isOut)}`,
      [names.slice(0, 2).join('\n') + (names.length > 2 ? `\nและอีก ${names.length - 2} ตัว` : ''), join(`หมดอายุ ${a.expiryThai}`, list.every(x => x.actionStatus === 'acknowledged') && 'รับทราบแล้ว'), a.isOut && late && 'ให้หน่วยงานนำกล่องมาแลก',
        again.length && `บันทึกว่าจัดการแล้ว แต่ในแอปยังมี${again.length < list.length ? ` ${[...new Set(again.map(x => x.drugName))].join(', ')} ` : 'ยานี้'}อยู่ในกล่อง ตรวจกล่องแล้วแก้ล็อตในแอป`].filter(Boolean).join('\n'),
      { goto: 'expiry', drugName: a.drugName, expiry: a.expiry });
  });
  // no ready box left in the pharmacy: an emergency box could not be exchanged, so
  // boxes that only need preparing or checking are urgent, however long they have stood
  const empty = !summaries.some(s => !s.isOut && s.stage === 'verified'), none = 'ห้องยาไม่มีกล่องพร้อมแลก';
  summaries.forEach(s => {
    if (!s.isOut && s.stage === 'none' && s.rejectedAt) add(s.boxId, 4, 'bad', 'ถูกส่งกลับให้แก้ไข', s.rejectedReason || 'ไม่ได้ระบุเหตุผล', { goto: 'register' });
    else if (!s.isOut && s.stage === 'prepared') add(s.boxId, 5, empty ? 'bad' : 'warn', 'รอเภสัชกรตรวจสอบ', empty ? none : 'จัดเตรียมแล้ว ยังจ่ายไม่ได้', { goto: 'register' });
    else if (!s.isOut && s.stage === 'none') add(s.boxId, empty ? 5.5 : 7, empty ? 'bad' : 'warn', 'รอจัดเตรียม', join(s.retDate ? `คืนเข้าห้องยา ${L.thaiDate(s.retDate)}` : 'ยังไม่มียาที่ตรวจสอบแล้ว', empty && none), { goto: 'register' }, empty || !!s.retDate && daysUntil(s.retDate) >= -7);
    const out = s.isOut && s.dispense ? -daysUntil(s.dispense) : 0;
    if (out > 30) add(s.boxId, 8, 'warn', `อยู่ที่หน่วยงานมา ${out} วัน`, 'ควรรับคืนมาตรวจสอบ', { goto: 'box' }, false);
  });
  const rows = [...m.values()];
  rows.forEach(r => r.items.sort((a, b) => a.rank - b.rank));
  return rows.sort((a, b) => a.items[0].rank - b.items[0].rank || a.boxId.localeCompare(b.boxId, 'th', { numeric: true }));
}

const ROWS = 9;
function todoRow(r) {
  const t = r.items[0];
  return {
    type: 'box', layout: 'horizontal', spacing: 'md', paddingTop: '12px', paddingBottom: '12px', action: { type: 'uri', uri: t.uri },
    contents: [
      { type: 'box', layout: 'vertical', width: '74px', flex: 0, contents: [L.text(r.boxId, { weight: 'bold', size: r.boxId.length > 7 ? 'sm' : 'md' }), { type: 'box', layout: 'horizontal', margin: 'xs', contents: [L.place(r.place), { type: 'filler' }] }] },
      { type: 'box', layout: 'vertical', flex: 1, contents: r.items.slice(0, 3).flatMap((x, j) => [
        L.text(x.title, { weight: 'bold', color: L.TONE[x.tone], ...(j ? { margin: 'md' } : {}) }),
        ...(x.detail ? [L.text(x.detail, { size: 'xs', color: '#4A5C6A', margin: 'xs' })] : []),
      ]) },
      L.text('›', { flex: 0, size: 'lg', color: '#8A9AA5', gravity: 'center' }),
    ],
  };
}
const line = { type: 'separator', color: '#E3EAEF' };
function bar(n, all, color) {
  const pct = all ? Math.round(n / all * 100) : 0;
  return { type: 'box', layout: 'vertical', height: '8px', cornerRadius: '4px', backgroundColor: '#E3EAEF', margin: 'sm',
    contents: [pct ? { type: 'box', layout: 'vertical', width: `${pct}%`, height: '8px', cornerRadius: '4px', backgroundColor: color, contents: [{ type: 'filler' }] } : { type: 'filler' }] };
}
function boxRow(s) {
  const st = s.stage === 'verified' ? (s.isOut ? ['ใช้งานอยู่', 'info'] : ['พร้อมจ่าย', 'ok']) : s.stage === 'prepared' ? ['รอตรวจสอบ', 'warn'] : s.rejectedAt ? ['ส่งกลับแก้ไข', 'bad'] : ['รอจัดเตรียม', 'mute'];
  return { type: 'box', layout: 'vertical', paddingTop: '9px', paddingBottom: '9px', contents: [
    { type: 'box', layout: 'horizontal', alignItems: 'center', spacing: 'md', contents: [L.text(s.boxId, { weight: 'bold', flex: 3 }), L.place(s.isOut ? s.dept || 'หน่วยงาน' : 'ห้องยา'), L.text(st[0], { flex: 4, align: 'end', weight: 'bold', color: L.TONE[st[1]] })] },
    ...(s.nearestExpiry ? [L.text(`หมดอายุเร็วที่สุด ${L.thaiDate(s.nearestExpiry)}`, { size: 'xs', color: '#5C6D7B', margin: 'xs' })] : []),
  ] };
}
const chunk = (a, n) => a.length ? [a.slice(0, n), ...chunk(a.slice(n), n)] : [];

const bytes = x => Buffer.byteLength(JSON.stringify(x)); // LINE counts bytes: a Thai letter is 3
function buildDaily(d, max = ROWS) {
  const { rows, summaries, full, dateText } = d;
  const ready = summaries.filter(s => s.stage === 'verified').length, all = summaries.length, stock = summaries.filter(s => s.stage === 'verified' && !s.isOut).length;
  const urgent = rows.filter(r => r.items[0].tone === 'bad').length;
  const title = rows.length ? `งานวันนี้ ${rows.length} กล่อง` : 'วันนี้ไม่มีงานค้าง';
  const lead = rows.length ? (urgent ? `ด่วน ${urgent} กล่อง แตะรายการเพื่อเปิดในแอป` : 'ไม่มีงานด่วน แตะรายการเพื่อเปิดในแอป') : 'ทุกกล่องตรวจสอบแล้ว ไม่มียาที่ต้องเปลี่ยน';
  const shown = rows.length > max + 1 || max < ROWS ? rows.slice(0, max) : rows, more = rows.slice(shown.length);
  const where = {};
  summaries.forEach(s => { const p = s.isOut ? s.dept || 'หน่วยงาน' : 'ห้องยา'; where[p] = (where[p] || 0) + 1; });
  const places = Object.keys(where).sort((a, b) => (a === 'ห้องยา' ? 0 : 1) - (b === 'ห้องยา' ? 0 : 1) || a.localeCompare(b, 'th'));
  const color = ready === all ? L.TONE.ok : '#D9810F';
  const first = {
    type: 'bubble', size: 'mega',
    header: { type: 'box', layout: 'vertical', backgroundColor: urgent ? '#8E1818' : '#14506E', paddingAll: '18px', contents: [
      L.text(`ห้องยา รพ.กรงปินัง · ${dateText}`, { size: 'xs', color: '#FFFFFF' }), L.text(title, { size: 'xl', weight: 'bold', color: '#FFFFFF', margin: 'xs' }), L.text(lead, { color: '#FFFFFF', margin: 'xs' })] },
    body: { type: 'box', layout: 'vertical', paddingAll: '16px', paddingTop: '6px', contents: [
      ...shown.flatMap((r, i) => [...(i ? [line] : []), todoRow(r)]),
      ...(more.length ? [line, L.text(`และอีก ${more.length} กล่อง: ${more.map(r => r.boxId).join(', ')}`, { size: 'xs', color: '#4A5C6A', margin: 'md' })] : []),
      ...(rows.length ? [{ ...line, margin: 'sm' }] : []),
      { type: 'box', layout: 'horizontal', margin: 'lg', contents: [L.text('กล่องพร้อมใช้งาน', { weight: 'bold' }), L.text(`${ready} จาก ${all}`, { align: 'end', weight: 'bold', flex: 0, color: ready === all ? L.TONE.ok : L.TONE.warn })] },
      bar(ready, all, color),
      { type: 'box', layout: 'vertical', margin: 'md', spacing: 'xs', contents: chunk(places, 4).map(c => ({ type: 'box', layout: 'horizontal', spacing: 'sm', contents: [...c.map(p => p === 'ห้องยา' ? L.pill(`ห้องยา ${where[p]}`, '#DCE6EC', '#33485A') : L.pill(`${p} ${where[p]}`, L.PLACE[p] || '#3D4F5C')), { type: 'filler' }] })) },
      L.text(stock ? `อยู่ห้องยาพร้อมจ่าย ${stock} กล่อง` : 'ไม่มีกล่องพร้อมจ่ายที่ห้องยา', { size: 'xs', margin: 'md', color: stock ? '#4A5C6A' : L.TONE.bad, weight: stock ? 'regular' : 'bold' }),
    ] },
    footer: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: [L.button('เปิดแอป', L.link())] },
  };
  if (max > 2 && bytes(first) > 29000) return buildDaily(d, max - 1); // one page may have 30 KB
  const pages = full ? chunk(summaries, 10) : [];
  const bubbles = [first, ...pages.slice(0, 9).map((p, i) => ({
    type: 'bubble', size: 'mega',
    header: { type: 'box', layout: 'vertical', backgroundColor: '#14506E', paddingAll: '18px', contents: [L.text(`สถานะทุกกล่อง${pages.length > 1 ? ` (${i + 1}/${pages.length})` : ''}`, { size: 'lg', weight: 'bold', color: '#FFFFFF' })] },
    body: { type: 'box', layout: 'vertical', paddingAll: '16px', paddingTop: '6px', contents: p.flatMap((s, j) => [...(j ? [line] : []), boxRow(s)]) },
  }))];
  while (bubbles.length > 1 && bytes(bubbles) > 48000) bubbles.pop(); // LINE refuses a card over 50 KB
  const plain = [`${title} (${dateText})`, ...rows.map(r => `• ${r.boxId} (${r.place}): ${r.items.map(x => x.title + (x.detail ? ` (${x.detail.replace(/\n/g, ', ')})` : '')).join(' / ')}`), `กล่องพร้อมใช้งาน ${ready} จาก ${all}`, L.link()].join('\n');
  return {
    // what the phone shows before the chat is opened
    alt: rows.length ? `${urgent ? '🔴' : '🟡'} ${title}: ${rows.slice(0, 4).map(r => `${r.boxId} ${r.items[0].title}`).join(' · ')}${rows.length > 4 ? ` และอีก ${rows.length - 4}` : ''} | พร้อมใช้ ${ready}/${all}` : `🟢 ${title} | กล่องพร้อมใช้ ${ready}/${all}`,
    card: bubbles.length > 1 ? { type: 'carousel', contents: bubbles } : first,
    text: plain,
  };
}
module.exports = { todo, buildDaily };
