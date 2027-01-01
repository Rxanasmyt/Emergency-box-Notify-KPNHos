// "A ward found a problem with its box", from the box check on the public QR page.
// The same problem reported again does not send again (logBoxCheckTx `repeat`).
const L = require('./line');

function build({ boxId, dept, problem, by, date, time, ready }) {
  const uri = L.link({ goto: 'problem', boxId });
  const swap = ready && ready.length ? L.readyText(ready) : ready ? 'ยังไม่มี' : '';
  return {
    alt: `🔧 ${dept} พบปัญหาที่กล่อง ${boxId}: ${problem}`,
    text: `🔧 ${dept} พบปัญหาที่กล่อง ${boxId}\n${problem}\nผู้แจ้ง ${by} · ${L.when(date, time)}${swap ? `\nกล่องพร้อมแลก: ${swap}` : ''}\n${uri}`,
    card: L.eventCard({
      color: L.TONE.bad, title: 'หน่วยงานพบปัญหาที่กล่อง', boxId, dept, lead: problem, leadColor: '#8E1818',
      rows: [L.row('ผู้แจ้ง', by), L.row('เวลา', L.when(date, time)), swap && L.row('พร้อมแลก', swap)],
      note: 'กดรับทราบในแอป หน่วยงานจะเห็นว่าห้องยารู้แล้ว', label: 'รับทราบในแอป', uri,
    }),
  };
}
if (require.main === module) L.run(async env => build({
  boxId: env('BOX_ID') || '—', dept: env('DEPT') || '—', problem: env('PROBLEM') || '—', by: env('REPORTED_BY') || '—', date: env('DATE'), time: env('TIME'), ready: await L.readyBoxes(env('BOX_ID')),
}));
module.exports = { build };
