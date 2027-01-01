// Work on a box moved on. KIND: expiry / boxopen = a job was closed; verify = prepared,
// waiting for the pharmacist; reject = sent back to be corrected.
const L = require('./line');
const KIND = {
  expiry:  { color: '#0F6E4F', icon: '✅', title: 'จัดการยาใกล้หมดอายุแล้ว', who: 'บันทึกโดย', label: 'ดูกล่องนี้', goto: 'box' },
  boxopen: { color: '#0F6E4F', icon: '✅', title: 'จัดการกล่องที่เปิดใช้แล้ว', who: 'บันทึกโดย', label: 'ดูกล่องนี้', goto: 'box' },
  verify:  { color: '#95600C', icon: '📝', title: 'จัดเตรียมเสร็จ รอเภสัชกรตรวจสอบ', who: 'จัดเตรียมโดย', label: 'ตรวจสอบกล่องนี้', goto: 'register' },
  reject:  { color: '#B42121', icon: '↩️', title: 'เภสัชกรส่งกลับให้แก้ไข', who: 'ตรวจสอบโดย', label: 'แก้ไขกล่องนี้', goto: 'register' },
};
function build({ kind, boxId, detail, action, note, resolvedBy, date, time }) {
  const k = KIND[kind] || KIND.expiry, open = kind === 'boxopen', job = open || k === KIND.expiry;
  const many = boxId.split(', ').length; // "EB-1, EB-4" = prepared together
  const uri = many > 1 ? L.link() : L.link({ goto: k.goto, boxId });
  return {
    alt: `${k.icon} ${boxId} ${k.title}${action ? ` · ${action}` : ''}`,
    text: [`${k.icon} ${k.title}`, `กล่อง ${boxId}${detail ? ` · ${detail}` : ''}`, action, note && `หมายเหตุ: ${note}`, `${k.who} ${resolvedBy} · ${L.when(date, time)}`, uri].filter(Boolean).join('\n'),
    card: L.eventCard({
      color: k.color, title: k.title, boxId: many > 1 ? `${many} กล่อง` : boxId, dept: open ? detail : '', lead: many > 1 ? boxId : action, leadColor: job ? L.TONE.ok : k.color,
      rows: [!open && detail && L.row(job ? 'ยา' : 'รายละเอียด', detail), note && L.row('หมายเหตุ', note), L.row(k.who, resolvedBy), L.row('เวลา', L.when(date, time))],
      label: many > 1 ? 'เปิดแอป' : k.label, uri,
    }),
  };
}
if (require.main === module) L.run(env => build({
  kind: env('KIND') || 'expiry', boxId: env('BOX_ID') || '—', detail: env('DETAIL').replace(/^—$/, ''), action: env('ACTION'), note: env('NOTE'), resolvedBy: env('RESOLVED_BY') || '—', date: env('DATE'), time: env('TIME'),
}));
module.exports = { build };
