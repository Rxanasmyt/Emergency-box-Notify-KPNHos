// "A box is back in the pharmacy", sent after the return is saved. With SWAP_BOX it
// also says which box the ward took back, so one message covers the whole exchange.
const L = require('./line');

function build({ boxId, dept, receiver, retDate, usage, time, swapBox, ready }) {
  const used = usage ? usage.split(', ').join('\n') : 'ไม่ได้ใช้ยา', uri = L.link({ goto: 'register', boxId });
  const left = !ready ? '' : ready.length ? `${ready.length} กล่อง (${L.readyText(ready)})` : 'ไม่เหลือ';
  const head = swapBox ? `แลกกล่องกับ ${dept || 'หน่วยงาน'} แล้ว` : 'รับคืนกล่องเข้าห้องยาแล้ว';
  return {
    alt: `📥 ${head}: รับ ${boxId}${swapBox ? ` จ่าย ${swapBox}` : dept ? ` จาก ${dept}` : ''} · ${usage || 'ไม่ได้ใช้ยา'}`,
    text: `📥 ${head}\nรับ ${boxId}${dept ? ` จาก ${dept}` : ''}${swapBox ? ` · จ่าย ${swapBox} ไปแทน` : ''}\n${L.when(retDate, time)} · โดย ${receiver}\nยาที่ใช้: ${used}${left ? `\nกล่องพร้อมจ่าย: ${left}` : ''}\nต่อไป: เติมยา แล้วให้เภสัชกรตรวจสอบ\n${uri}`,
    card: L.eventCard({
      color: '#14506E', title: head, boxId, dept,
      lead: swapBox ? `จ่าย ${swapBox} ไปแทนแล้ว` : '', leadColor: L.TONE.ok,
      rows: [L.row('ยาที่ใช้', used), L.row('ผู้รับคืน', receiver), L.row('เวลา', L.when(retDate, time)), left && L.row('พร้อมจ่าย', left)],
      note: `ต่อไป: เติมยาใน ${boxId} แล้วให้เภสัชกรตรวจสอบ`, noteColor: L.TONE.warn, label: 'จัดเตรียมกล่องนี้', uri,
    }),
  };
}
if (require.main === module) L.run(async env => build({
  boxId: env('BOX_ID') || '—', dept: env('DEPT'), receiver: env('RECEIVER') || '—', retDate: env('RET_DATE'), usage: env('USAGE'), time: env('TIME'), swapBox: env('SWAP_BOX'), ready: await L.readyBoxes(''),
}));
module.exports = { build };
