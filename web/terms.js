// Finds the words worth explaining in a text, for both Wingman pages:
// splitTerms(text, terms) -> [{ text, term: bool }]. `terms` come from Claude;
// acronyms, numbered standards and names like MetaMask are spotted here, so
// they work the moment they show up.
const LOOKS_LIKE = /(?<![\p{L}\p{N}])(?:(?:EIP|ERC|BIP|RFC|CVE|ISO|CAIP|RIP)s?[-\s]?\d[\d-]*\d|\p{Lu}[\p{Lu}\d]*\p{Lu}[\p{Lu}\d]*(?:-\d+)?|\p{L}*\p{Ll}\p{Lu}[\p{L}\d]*)(?=s?(?![\p{L}\p{N}]))/gu;
const EVERYDAY = new Set("OK TV PC US USA UK EU AM PM CEO CTO CFO FAQ PDF URL TLDR ID DM DMS FYI ASAP PS NO YES USD QA HR IT AI".split(" "));

let termsFor = null;
let termsRe = null;
function splitTerms(text, terms = []) {
  if (termsFor !== terms) {
    termsFor = terms;
    const list = [...terms].sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    termsRe = list.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${list.join("|")})(?![\\p{L}\\p{N}])`, "giu") : null;
  }
  const cut = (s, re, skip) => {
    const out = [];
    let at = 0;
    for (const m of re ? s.matchAll(re) : []) {
      if (skip && skip.has(m[0])) continue;
      if (m.index > at) out.push({ text: s.slice(at, m.index), term: false });
      out.push({ text: m[0], term: true });
      at = m.index + m[0].length;
    }
    if (at < s.length) out.push({ text: s.slice(at), term: false });
    return out;
  };
  return cut(String(text), termsRe).flatMap((p) => (p.term ? [p] : cut(p.text, LOOKS_LIKE, EVERYDAY)));
}
if (typeof module !== "undefined") module.exports = { splitTerms };
