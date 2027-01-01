// "A box is back in the pharmacy", sent after the return is saved. With SWAP_BOX it
// also says which box the ward took back, so one message covers the whole exchange.
// BOX_ID "EB-1, EB-4" = several boxes returned together: USAGE then has one line per box.
const L = require('./line');

function build({ boxId, dept, receiver, retDate, usage, time, swapBox, ready, cancel }) {
  if (cancel) { // the return was entered for the wrong box
    const uri = L.link({ goto: 'box', boxId }), at = dept || 'หน่วยงาน';
    return {
      alt: `↩️ ยกเลิกการรับคืน ${boxId}: กล่องยังอยู่ที่ ${at}`,
      text: `↩️ ยกเลิกการรับคืน ${boxId}\nบันทึกผิด กล่องยังอยู่ที่ ${at}\nเหตุผล: ${cancel}\n${L.when(retDate, time)} · โดย ${receiver}\n${uri}`,
      card: L.eventCard({
        color: '#5C6D7B', title: 'ยกเลิกการรับคืน', boxId, dept, lead: `บันทึกผิด กล่องยังอยู่ที่ ${at}`,
        rows: [L.row('เหตุผล', cancel), L.row('ผู้แก้ไข', receiver), L.row('เวลา', L.when(retDate, time))],
        note: 'ข้อความรับคืนก่อนหน้านี้ของกล่องนี้ใช้ไม่ได้แล้ว', label: 'ดูกล่องนี้', uri,
      }),
    };
  }
  const used = usage ? usage.split(', ').join('\n') : 'ไม่ได้ใช้ยา', uri = L.link({ goto: 'register', boxId });
  const many = boxId.split(', ').length;
  const left = !ready ? '' : ready.length ? `${ready.length} กล่อง (${L.readyText(ready)})` : 'ไม่เหลือ';
  const head = swapBox ? `แลกกล่องกับ ${dept || 'หน่วยงาน'} แล้ว` : 'รับคืนกล่องเข้าห้องยาแล้ว';
  // nothing used: the box only has to be counted, not refilled
  const next = many > 1 ? `${usage.split('\n').some(l => l && !l.endsWith(': ไม่ได้ใช้ยา')) ? 'เติมยา' : 'ตรวจนับยา'}ทุกกล่อง` : usage ? `เติมยาใน ${boxId}` : `ตรวจนับยาใน ${boxId}`;
  if (many > 1) return {
    alt: `📥 รับคืน ${many} กล่องเข้าห้องยาแล้ว: ${boxId}`,
    text: `📥 รับคืน ${many} กล่องเข้าห้องยาแล้ว\n${usage}\n${L.when(retDate, time)} · โดย ${receiver}${left ? `\nกล่องพร้อมจ่าย: ${left}` : ''}\nต่อไป: ${next} แล้วให้เภสัชกรตรวจสอบ\n${L.link()}`,
    card: L.eventCard({
      color: '#14506E', title: 'รับคืนกล่องเข้าห้องยาแล้ว', boxId: `${many} กล่อง`, dept: dept && !dept.includes(',') ? dept : '', lead: boxId,
      rows: [...usage.split('\n').filter(Boolean).map(l => { const i = l.indexOf(': '); return L.row(l.slice(0, i), l.slice(i + 2).split(', ').join('\n')); }), L.row('ผู้รับคืน', receiver), L.row('เวลา', L.when(retDate, time)), left && L.row('พร้อมจ่าย', left)],
      note: `ต่อไป: ${next} แล้วให้เภสัชกรตรวจสอบ`, noteColor: L.TONE.warn, label: 'เปิดแอป', uri: L.link(),
    }),
  };
  return {
    alt: `📥 ${head}: รับ ${boxId}${swapBox ? ` จ่าย ${swapBox}` : dept ? ` จาก ${dept}` : ''} · ${usage || 'ไม่ได้ใช้ยา'}`,
    text: `📥 ${head}\nรับ ${boxId}${dept ? ` จาก ${dept}` : ''}${swapBox ? ` · จ่าย ${swapBox} ไปแทน` : ''}\n${L.when(retDate, time)} · โดย ${receiver}\nยาที่ใช้: ${used}${left ? `\nกล่องพร้อมจ่าย: ${left}` : ''}\nต่อไป: ${next} แล้วให้เภสัชกรตรวจสอบ\n${uri}`,
    card: L.eventCard({
      color: '#14506E', title: head, boxId, dept,
      lead: swapBox ? `จ่าย ${swapBox} ไปแทนแล้ว` : '', leadColor: L.TONE.ok,
      rows: [L.row('ยาที่ใช้', used), L.row('ผู้รับคืน', receiver), L.row('เวลา', L.when(retDate, time)), left && L.row('พร้อมจ่าย', left)],
      note: `ต่อไป: ${next} แล้วให้เภสัชกรตรวจสอบ`, noteColor: L.TONE.warn, label: 'จัดเตรียมกล่องนี้', uri,
    }),
  };
}
if (require.main === module) L.run(async env => build({
  boxId: env('BOX_ID') || '—', dept: env('DEPT'), receiver: env('RECEIVER') || '—', retDate: env('RET_DATE'), usage: env('USAGE'), time: env('TIME'), swapBox: env('SWAP_BOX'), cancel: env('CANCEL'), ready: env('CANCEL') ? null : await L.readyBoxes(''),
}));
module.exports = { build };
