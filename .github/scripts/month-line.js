/**
 * Once a month, with the first morning run: what left the pharmacy, what was used,
 * and how ready the boxes were last month. Numbers only, never an HN or a name.
 */
const L = require('./line');
const MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];

// the month before the one `today` (YYYY-MM-DD) is in
function lastMonth(today) {
  const y = +today.slice(0, 4), m = +today.slice(5, 7), p = new Date(Date.UTC(y, m - 2, 1)), iso = d => d.toISOString().slice(0, 10);
  return { key: iso(p).slice(0, 7), from: iso(p), to: iso(new Date(Date.UTC(y, m - 1, 0))), label: `${MONTHS[p.getUTCMonth()]} ${p.getUTCFullYear() + 543}` };
}
// Until 24 Dec 2026 the drugs entered on the return form were kept only as text in the
// box history (same rule as _usageFromLog in index.html).
function usageFromLog(log, use) {
  const has = new Set(use.filter(u => (u.voidSource || u.source) === 'return').map(u => `${u.boxId}|${u.recordedAt}`));
  return log.filter(r => r.cat === 'boxhist' && /^บันทึกยาที่ใช้: /.test(r.action || '') && !has.has(`${r.eb}|${r.date}`)).flatMap(r =>
    r.action.replace(/^[^:]*: /, '').split(', ').map(t => /^(.*) ใช้ (\d+)$/.exec(t)).filter(Boolean).map(m => ({ drugName: m[1], qty: +m[2] })));
}
function monthData({ use, log, ready }) {
  const by = {}, out = {};
  use.concat(usageFromLog(log, use)).forEach(u => { const q = Number(u.qty) || 0; if (q) by[u.drugName || '—'] = (by[u.drugName || '—'] || 0) + q; }); // a cancelled entry has a negative twin
  log.filter(r => r.cat === 'dispense').forEach(r => { const d = r.dept || '—'; out[d] = (out[d] || 0) + 1; });
  // entered for the wrong box or ward and put right later
  const undo = a => log.filter(r => r.cat === 'undo' && r.action === a), less = d => { if (out[d] && !--out[d]) delete out[d]; };
  undo('ยกเลิกการจ่าย').forEach(r => less(r.dept));
  undo('แก้หน่วยงานที่จ่าย').forEach(r => { if (out[r.from]) { less(r.from); out[r.dept] = (out[r.dept] || 0) + 1; } });
  const pct = ready.map(r => Number(r.readyPct)).filter(n => isFinite(n));
  return {
    drugs: Object.entries(by).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    out: Object.entries(out).sort((a, b) => b[1] - a[1]),
    back: Math.max(0, log.filter(r => r.cat === 'return').length - undo('ยกเลิกการรับคืน').length),
    bad: log.filter(r => r.cat === 'check' && r.action === 'ตรวจพบปัญหา (QR)').length,
    ready: pct.length ? Math.round(pct.reduce((a, b) => a + b, 0) / pct.length) : null,
  };
}
function buildMonth({ label, drugs, out, back, bad, ready }) {
  const n = a => a.reduce((t, x) => t + x[1], 0), top = drugs.slice(0, 8), rest = drugs.slice(8);
  const fact = (k, v, color) => ({ type: 'box', layout: 'horizontal', margin: 'md', contents: [L.text(k, { flex: 3, color: '#4A5C6A' }), L.text(v, { flex: 2, align: 'end', weight: 'bold', ...(color ? { color } : {}) })] });
  const line = { type: 'separator', color: '#E3EAEF', margin: 'lg' }, used = n(drugs), uri = L.link({ goto: 'usage' });
  return {
    alt: `📊 สรุปเดือน${label}: จ่าย ${n(out)} ครั้ง ใช้ยา ${used} หน่วย${ready === null ? '' : ` กล่องพร้อมใช้เฉลี่ย ${ready}%`}`,
    text: [`📊 สรุปเดือน${label}`, `จ่ายออก ${n(out)} ครั้ง${out.length ? ` (${out.map(([d, q]) => `${d} ${q}`).join(', ')})` : ''}`, `รับคืน ${back} ครั้ง`, ready === null ? '' : `กล่องพร้อมใช้เฉลี่ย ${ready}%`, bad ? `หน่วยงานแจ้งปัญหา ${bad} ครั้ง` : '', `ใช้ยา ${used} หน่วย`, ...drugs.map(([d, q]) => `• ${d}: ${q}`), uri].filter(Boolean).join('\n'),
    card: {
      type: 'bubble', size: 'mega',
      header: { type: 'box', layout: 'vertical', backgroundColor: '#14506E', paddingAll: '18px', contents: [L.text('สรุปกล่องยาฉุกเฉิน รพ.กรงปินัง', { size: 'xs', color: '#FFFFFF' }), L.text(`เดือน${label}`, { size: 'xl', weight: 'bold', color: '#FFFFFF', margin: 'xs' })] },
      body: { type: 'box', layout: 'vertical', paddingAll: '16px', paddingTop: '8px', contents: [
        fact('จ่ายออก', `${n(out)} ครั้ง`),
        ...(out.length ? [{ type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'sm', contents: [...out.slice(0, 4).map(([d, q]) => L.pill(`${d} ${q}`, L.PLACE[d] || '#3D4F5C')), { type: 'filler' }] }] : []),
        fact('รับคืน', `${back} ครั้ง`),
        ...(ready === null ? [] : [fact('กล่องพร้อมใช้เฉลี่ย', `${ready}%`, ready >= 90 ? L.TONE.ok : L.TONE.warn)]),
        ...(bad ? [fact('หน่วยงานแจ้งปัญหา', `${bad} ครั้ง`, L.TONE.bad)] : []),
        line,
        { type: 'box', layout: 'horizontal', margin: 'lg', contents: [L.text('ยาที่ใช้', { weight: 'bold', size: 'md' }), L.text(used ? `${used} หน่วย` : 'ไม่มีการใช้ยา', { align: 'end', weight: 'bold', flex: 0, color: used ? '#14506E' : '#5C6D7B' })] },
        ...top.map(([d, q]) => ({ type: 'box', layout: 'horizontal', margin: 'md', spacing: 'md', contents: [L.text(d, { flex: 1 }), L.text(String(q), { flex: 0, weight: 'bold', align: 'end' })] })),
        ...(rest.length ? [L.text(`และอีก ${rest.length} รายการ รวม ${n(rest)} หน่วย`, { size: 'xs', margin: 'md', color: '#4A5C6A' })] : []),
      ] },
      footer: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: [L.button('ดูแยกตามหน่วยงาน', uri)] },
    },
  };
}
module.exports = { lastMonth, usageFromLog, monthData, buildMonth };
