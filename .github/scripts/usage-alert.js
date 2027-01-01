// "A ward opened its box": sent once per opening, from the public QR page (or by a
// pharmacy screen when the ward's phone lost the signal, see _lineBackup()).
// Says which box can be handed over, because the ward is on its way to the pharmacy.
const L = require('./line');

function build({ boxId, dept, drugName, qty, date, time, ready, again }) {
  const some = ready && ready.length, none = ready && !ready.length;
  const used = qty === '0' ? drugName : drugName.includes(' × ') ? drugName.split(', ').join('\n') : `${drugName} × ${qty}`;
  const next = some ? `กล่องพร้อมแลก: ${L.readyText(ready)}` : none ? 'ยังไม่มีกล่องพร้อมแลก ต้องจัดเตรียมและตรวจสอบด่วน' : 'เตรียมกล่องที่ตรวจสอบแล้วไว้ให้แลก';
  const late = again > 0 ? `ยังไม่มีใครรับทราบ ผ่านมาแล้ว ${L.ago(again)}` : '';
  return {
    alt: `🔔 ${late ? late + ' · ' : ''}${dept} เปิดใช้กล่อง ${boxId} · ${next}`,
    text: `🔔 ${late ? late + '\n' : ''}${dept} เปิดใช้กล่อง ${boxId}\n${L.when(date, time)}\nยาที่ใช้: ${used}\n${next}\nหน่วยงานจะนำกล่องมาแลกที่ห้องยา\n${L.link({ goto: 'boxopen', boxId, openedAt: date })}`,
    card: L.eventCard({
      color: late ? L.TONE.bad : '#B45309', title: late ? 'เตือนซ้ำ: หน่วยงานเปิดใช้กล่อง' : 'หน่วยงานเปิดใช้กล่องแล้ว', boxId, dept,
      lead: next, leadColor: some ? L.TONE.ok : none ? L.TONE.bad : L.TONE.warn,
      rows: [late && L.row('สถานะ', late), L.row('ยาที่ใช้', used), L.row('เวลา', L.when(date, time))],
      note: 'หน่วยงานจะนำกล่องมาแลกที่ห้องยา กดรับทราบในแอปเพื่อให้หน่วยงานเห็นว่าห้องยารู้แล้ว',
      label: 'รับทราบในแอป', uri: L.link({ goto: 'boxopen', boxId, openedAt: date }),
    }),
  };
}
if (require.main === module) L.run(async env => build({
  boxId: env('BOX_ID') || '—', dept: env('DEPT') || '—', drugName: env('DRUG_NAME') || '—', qty: env('QTY') || '0', date: env('DATE'), time: env('TIME'), again: +env('AGAIN') || 0, ready: await L.readyBoxes(env('BOX_ID')),
}));
module.exports = { build };
