/**
 * Runs in the deploy only, on the copy that is uploaded: takes the comments out of
 * index.html, about a quarter of what a phone has to download after every release.
 * Only whole-line // comments in the app's script (never inside a template string),
 * CSS and HTML comments outside the script. The result must parse, else nothing changes.
 */
const fs = require('fs'), vm = require('vm');
function slimJs(code) {
  let inTpl = false;
  return code.split('\n').filter(line => {
    if (!inTpl && /^\s*\/\//.test(line)) return false;
    // a template string stays open at the end of the line when its backticks are odd
    if ((line.replace(/\\./g, '').replace(/'[^'`]*'|"[^"`]*"/g, '').replace(/\/[^/`\s]*`[^/`\s]*\/[gi]*/g, '').match(/`/g) || []).length % 2) inTpl = !inTpl;
    return true;
  }).join('\n');
}
function slim(html) {
  const keep = [];
  const s = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, m => { keep.push(m.length > 20000 ? slimJs(m) : m); return `\u0000${keep.length - 1}\u0000`; });
  return s.replace(/<!--(?!\[if)[\s\S]*?-->/g, '').replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/g, (_, a, css, b) => a + css.replace(/\/\*[\s\S]*?\*\//g, '') + b)
    .replace(/\n\s*\n+/g, '\n').replace(/\u0000(\d+)\u0000/g, (_, i) => keep[i]);
}
module.exports = { slim };
if (require.main === module) {
  const f = process.argv[2] || 'index.html', a = fs.readFileSync(f, 'utf8');
  try {
    const b = slim(a);
    for (const m of b.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
    if (b.length < a.length * 0.6) throw new Error('took out too much');
    fs.writeFileSync(process.argv[3] || f, b);
    console.log(`✅ ${f}: ${Math.round(a.length / 1024)} -> ${Math.round(b.length / 1024)} KB`);
  } catch (e) { console.log(`::warning::${f} goes out unchanged: ${e.message}`); }
}
