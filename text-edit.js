// Edits existing text in place, at the content-stream level:
//  - removes exactly the glyphs of an edited span (matched by position and character), so text that
//    overlaps it — a dotted leader the value was typed onto, a line with tight leading — stays intact;
//  - draws the replacement with the span's own embedded font, size, matrix, colour and render mode;
//    characters that font lacks are returned as "fallback runs" for the caller to draw with a
//    substitute font at the right position.
import * as mupdf from "mupdf";

// ---------- matrices ([a b c d e f], PDF convention: row vector × matrix) ----------

const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const translate = (x, y) => [1, 0, 0, 1, x, y];
const fmt = (v) => (Math.abs(v) < 1e-9 ? "0" : String(Math.round(v * 1e5) / 1e5));

// ---------- PDF object helpers (mupdf.js: get() on a missing key returns a doc-less Null) ----------

const isNull = (o) => !o || o.isNull();
const get = (o, ...keys) => {
  for (const k of keys) {
    if (isNull(o)) return null;
    o = o.get(k);
  }
  return isNull(o) ? null : o;
};
const num = (o, d = 0) => (o && o.isNumber() ? o.asNumber() : d);
const name = (o) => (o && o.isName() ? o.asName() : null);
const nums = (arr) => {
  const out = [];
  if (arr && arr.isArray()) for (let i = 0; i < arr.length; i++) out.push(num(arr.get(i)));
  return out;
};
const streamBytes = (o) => {
  try {
    return o.readStream().asUint8Array().slice();
  } catch {
    return null;
  }
};
const latin1 = (bytes) => Buffer.from(bytes).toString("latin1");

// ---------- content stream tokenizer (works on a latin1 string, keeps byte offsets) ----------

const WS = new Set(["\0", "\t", "\n", "\f", "\r", " "]);
const DELIM = new Set(["(", ")", "<", ">", "[", "]", "{", "}", "/", "%"]);

function tokenize(s) {
  const toks = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (WS.has(ch)) { i++; continue; }
    const start = i;
    if (ch === "%") {
      while (i < n && s[i] !== "\n" && s[i] !== "\r") i++;
      continue;
    }
    if (ch === "(") {
      let depth = 0;
      const bytes = [];
      i++;
      for (; i < n; i++) {
        const c = s[i];
        if (c === "\\") {
          const e = s[++i];
          if (e === undefined) break;
          const map = { n: 10, r: 13, t: 9, b: 8, f: 12 };
          if (e in map) bytes.push(map[e]);
          else if (e >= "0" && e <= "7") {
            let oct = e;
            while (oct.length < 3 && s[i + 1] >= "0" && s[i + 1] <= "7") oct += s[++i];
            bytes.push(parseInt(oct, 8) & 255);
          } else if (e === "\r") { if (s[i + 1] === "\n") i++; }
          else if (e === "\n") { /* line continuation */ }
          else bytes.push(e.charCodeAt(0));
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") { if (depth === 0) { i++; break; } depth--; }
        bytes.push(c.charCodeAt(0));
      }
      toks.push({ t: "str", v: bytes, start, end: i });
      continue;
    }
    if (ch === "<" && s[i + 1] === "<") { toks.push({ t: "<<", start, end: i + 2 }); i += 2; continue; }
    if (ch === ">" && s[i + 1] === ">") { toks.push({ t: ">>", start, end: i + 2 }); i += 2; continue; }
    if (ch === "<") {
      const close = s.indexOf(">", i);
      const hex = s.slice(i + 1, close < 0 ? n : close).replace(/[^0-9a-fA-F]/g, "");
      const padded = hex.length % 2 ? hex + "0" : hex;
      const bytes = [];
      for (let k = 0; k < padded.length; k += 2) bytes.push(parseInt(padded.slice(k, k + 2), 16));
      i = close < 0 ? n : close + 1;
      toks.push({ t: "str", v: bytes, start, end: i });
      continue;
    }
    if (ch === "[" || ch === "]" || ch === "{" || ch === "}") { toks.push({ t: ch, start, end: i + 1 }); i++; continue; }
    if (ch === ")" || ch === ">") { i++; continue; } // stray delimiter
    if (ch === "/") {
      i++;
      while (i < n && !WS.has(s[i]) && !DELIM.has(s[i])) i++;
      const raw = s.slice(start + 1, i).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      toks.push({ t: "name", v: raw, start, end: i });
      continue;
    }
    while (i < n && !WS.has(s[i]) && !DELIM.has(s[i])) i++;
    const word = s.slice(start, i);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) toks.push({ t: "num", v: Number(word), start, end: i });
    else if (word === "true" || word === "false" || word === "null") toks.push({ t: "lit", v: word, start, end: i });
    else {
      toks.push({ t: "op", v: word, start, end: i });
      if (word === "ID") {
        // Inline image data: skip to the EI that ends it.
        let j = i + 1;
        const re = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/g;
        re.lastIndex = j;
        const m = re.exec(s);
        i = m ? m.index + 3 : n;
        toks.push({ t: "op", v: "EI", start: m ? m.index + 1 : n, end: i });
      }
    }
  }
  return toks;
}

// Groups tokens into operations: { op, args (parsed values), start, end }.
function operations(toks) {
  const ops = [];
  let stack = [];
  let argStart = null;
  const parse = (list) => {
    // turn a flat token list into values (arrays nested); dicts are skipped as opaque.
    const out = [];
    const st = [out];
    for (const tk of list) {
      const top = st[st.length - 1];
      if (tk.t === "[") { const a = []; top.push(a); st.push(a); }
      else if (tk.t === "]") { if (st.length > 1) st.pop(); }
      else if (tk.t === "<<" || tk.t === ">>") top.push({ dict: true });
      else top.push(tk.t === "num" ? tk.v : tk.t === "name" ? { name: tk.v, tok: tk } : tk.t === "str" ? { str: tk.v } : tk.v);
    }
    return out;
  };
  for (const tk of toks) {
    if (tk.t === "op") {
      ops.push({ op: tk.v, args: parse(stack), start: argStart ?? tk.start, end: tk.end });
      stack = [];
      argStart = null;
    } else {
      if (argStart === null) argStart = tk.start;
      stack.push(tk);
    }
  }
  return ops;
}

// ---------- fonts ----------

const AGL = {
  space: " ", exclam: "!", quotedbl: '"', numbersign: "#", dollar: "$", percent: "%", ampersand: "&",
  quotesingle: "'", quoteright: "’", parenleft: "(", parenright: ")", asterisk: "*", plus: "+", comma: ",",
  hyphen: "-", period: ".", slash: "/", zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5",
  six: "6", seven: "7", eight: "8", nine: "9", colon: ":", semicolon: ";", less: "<", equal: "=",
  greater: ">", question: "?", at: "@", bracketleft: "[", backslash: "\\", bracketright: "]",
  asciicircum: "^", underscore: "_", grave: "`", quoteleft: "‘", braceleft: "{", bar: "|",
  braceright: "}", asciitilde: "~", bullet: "•", endash: "–", emdash: "—", ellipsis: "…",
  quotedblleft: "“", quotedblright: "”", periodcentered: "·", degree: "°", copyright: "©",
  registered: "®", trademark: "™", Euro: "€", nbspace: " ", sfthyphen: "­",
};
const glyphNameToUni = (g) => {
  if (!g) return null;
  if (AGL[g]) return AGL[g];
  if (/^[A-Za-z]$/.test(g)) return g;
  let m = /^uni([0-9A-Fa-f]{4})$/.exec(g) || /^u([0-9A-Fa-f]{4,6})$/.exec(g);
  if (m) return String.fromCodePoint(parseInt(m[1], 16));
  return null;
};
// WinAnsi: Latin-1 plus the 0x80–0x9F block.
const WIN_HIGH = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";
function baseEncoding(encName) {
  const table = new Array(256).fill(null);
  for (let c = 32; c < 127; c++) table[c] = String.fromCharCode(c);
  if (encName === "StandardEncoding") { table[39] = "’"; table[96] = "‘"; }
  if (encName !== "MacRomanEncoding" && encName !== "StandardEncoding") {
    for (let c = 0x80; c < 0xa0; c++) table[c] = WIN_HIGH[c - 0x80];
    for (let c = 0xa0; c < 256; c++) table[c] = String.fromCharCode(c);
  }
  return table;
}

function parseToUnicode(text, bytesPerCode) {
  const map = new Map(); // code -> string
  const hexToStr = (h) => {
    const units = [];
    for (let i = 0; i + 4 <= h.length; i += 4) units.push(parseInt(h.slice(i, i + 4), 16));
    if (h.length === 2) units.push(parseInt(h, 16));
    return String.fromCharCode(...units);
  };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) map.set(parseInt(m[1], 16), hexToStr(m[2]));
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g)) {
      const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16);
      if (hi - lo > 65535) continue;
      if (m[3].startsWith("[")) {
        const items = [...m[3].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => x[1]);
        items.forEach((h, k) => lo + k <= hi && map.set(lo + k, hexToStr(h)));
      } else {
        const h = m[3].slice(1, -1);
        const base = hexToStr(h);
        for (let c = lo; c <= hi; c++) {
          const last = base.charCodeAt(base.length - 1) + (c - lo);
          map.set(c, base.slice(0, -1) + String.fromCharCode(last));
        }
      }
    }
  }
  void bytesPerCode;
  return map;
}

const SUBSET = /^[A-Z]{6}\+/;

// Font description from a font dictionary, cached per document by object number.
function loadFontInfo(cache, fontRef) {
  const key = fontRef.isIndirect() ? fontRef.asIndirect() : null;
  if (key !== null && cache.has(key)) return cache.get(key);
  const f = fontRef.resolve();
  const subtype = name(get(f, "Subtype"));
  const baseFont = name(get(f, "BaseFont")) || "";
  const info = {
    ref: fontRef, subtype, baseFont, subset: SUBSET.test(baseFont),
    bpc: 1, ok: true, widths: new Map(), defaultWidth: 0, toUni: new Map(), uniToCode: new Map(), program: null, gidOfCode: null,
  };
  let descriptor = null;
  if (subtype === "Type0") {
    const enc = name(get(f, "Encoding"));
    const desc = get(f, "DescendantFonts");
    const cid = desc && desc.isArray() ? desc.get(0).resolve() : null;
    if (!cid || (enc !== "Identity-H")) info.ok = false; // vertical or non-identity CMaps: not handled
    info.bpc = 2;
    if (cid) {
      info.defaultWidth = num(get(cid, "DW"), 1000);
      const W = get(cid, "W");
      if (W && W.isArray()) {
        for (let i = 0; i < W.length; ) {
          const first = num(W.get(i));
          const next = W.get(i + 1);
          if (next && next.isArray()) {
            nums(next).forEach((w, k) => info.widths.set(first + k, w));
            i += 2;
          } else {
            const last = num(next), w = num(W.get(i + 2));
            for (let c = first; c <= last && c - first < 65536; c++) info.widths.set(c, w);
            i += 3;
          }
        }
      }
      descriptor = get(cid, "FontDescriptor");
      const c2g = get(cid, "CIDToGIDMap");
      if (c2g && c2g.isStream()) {
        const b = streamBytes(c2g);
        if (b) {
          const g = new Map();
          for (let c = 0; c * 2 + 1 < b.length; c++) g.set(c, (b[c * 2] << 8) | b[c * 2 + 1]);
          info.gidOfCode = (c) => g.get(c) ?? 0;
          info.codeOfGid = new Map([...g].filter(([, v]) => v).map(([c, v]) => [v, c]));
        }
      } else info.gidOfCode = (c) => c;
    }
  } else if (subtype === "Type3") {
    info.ok = false;
  } else {
    const first = num(get(f, "FirstChar"), 0);
    nums(get(f, "Widths")).forEach((w, k) => info.widths.set(first + k, w));
    descriptor = get(f, "FontDescriptor");
    info.defaultWidth = num(get(descriptor, "MissingWidth"), 0);
    // code -> unicode from the encoding
    const enc = get(f, "Encoding");
    let table = baseEncoding(name(enc) || name(get(enc, "BaseEncoding")) || "WinAnsiEncoding");
    const diffs = get(enc, "Differences");
    if (diffs && diffs.isArray()) {
      let code = 0;
      for (let i = 0; i < diffs.length; i++) {
        const v = diffs.get(i);
        if (v.isNumber()) code = v.asNumber();
        else if (v.isName()) table[code++] = glyphNameToUni(v.asName());
      }
    }
    if (/symbol|dingbat/i.test(baseFont) && !get(f, "ToUnicode")) table = new Array(256).fill(null);
    table.forEach((u, c) => u && info.toUni.set(c, u));
  }
  const tu = get(f, "ToUnicode");
  if (tu && tu.isStream()) {
    const b = streamBytes(tu);
    if (b) for (const [c, u] of parseToUnicode(latin1(b), info.bpc)) info.toUni.set(c, u);
  }
  info.listed = new Set(get(f, "ToUnicode") ? [...info.toUni.keys()] : []);
  // Simple font without ToUnicode: the code -> character table is only a guess from the encoding
  // (embedded fonts often remap codes, e.g. Vietnamese fonts on WinAnsi). Trusted only as far as
  // the document's own glyphs confirm it (see learnFromHits).
  info.guessed = subtype !== "Type0" && !get(f, "ToUnicode");
  for (const [c, u] of info.toUni) {
    const k = u.normalize("NFC");
    if ([...k].length === 1 && !info.uniToCode.has(k)) info.uniToCode.set(k, c);
  }
  // The embedded font program, to find glyphs for characters the document never used.
  for (const k of ["FontFile2", "FontFile3", "FontFile"]) {
    const ff = get(descriptor, k);
    if (!ff) continue;
    const bytes = streamBytes(ff);
    if (!bytes) break;
    try {
      info.program = new mupdf.Font(baseFont || "embedded", bytes);
    } catch { /* unreadable program */ }
    break;
  }
  // Simple fonts without /Widths (the standard 14): viewers use built-in metrics, so do we.
  info.builtinMetrics = subtype !== "Type0" && !get(f, "Widths");
  if (info.builtinMetrics && !info.program) {
    try {
      info.program = new mupdf.Font(baseFont.replace(SUBSET, "").replace(/,/g, "-"));
    } catch { /* no metrics: widths stay 0 and matching falls back to redaction */ }
  }
  // For CID fonts, trust the program's own cmap only if it agrees with the codes the document uses.
  info.programAgrees = false;
  if (info.program && info.bpc === 2 && info.gidOfCode) {
    let agree = 0, total = 0;
    for (const [c, u] of info.toUni) {
      if ([...u].length !== 1 || /\s/.test(u)) continue;
      total++;
      if (info.program.encodeCharacter(u.codePointAt(0)) === info.gidOfCode(c)) agree++;
    }
    info.programAgrees = total > 0 && agree / total >= 0.9;
  }
  if (key !== null) cache.set(key, info);
  return info;
}

function codeWidth(info, code) {
  if (info.widths.has(code)) return info.widths.get(code) / 1000;
  if (info.builtinMetrics && info.program) {
    const u = info.toUni.get(code);
    const gid = u ? info.program.encodeCharacter(u.codePointAt(0)) : 0;
    if (gid > 0) return info.program.advanceGlyph(gid);
  }
  return info.defaultWidth / 1000;
}
// Advance of the glyph itself: codes the document never used are often missing from /W.
function glyphWidth(info, code) {
  if (info.widths.has(code) || !info.program) return codeWidth(info, code);
  try {
    const gid = info.gidOfCode ? info.gidOfCode(code) : info.program.encodeCharacter(info.toUni.get(code)?.codePointAt(0) ?? 0);
    if (gid > 0) return info.program.advanceGlyph(gid);
  } catch { /* fall through */ }
  return codeWidth(info, code);
}

function splitCodes(info, bytes) {
  const codes = [];
  if (info.bpc === 2) for (let i = 0; i + 1 < bytes.length; i += 2) codes.push((bytes[i] << 8) | bytes[i + 1]);
  else codes.push(...bytes);
  return codes;
}

// What the removed glyphs teach about a font: the code each character really uses, and whether a
// guessed encoding contradicts MuPDF's reading of those glyphs.
function learnFromHits(hits) {
  for (const h of hits) {
    const info = h.info;
    (info.learnedMap ||= new Map());
    if ([...h.ch].length === 1 && !info.learnedMap.has(h.ch)) info.learnedMap.set(h.ch, h.code);
    (info.learned ||= new Set()).add(h.code);
    if (info.guessed && !/\s/.test(h.ch) && info.toUni.get(h.code) !== h.ch) info.distrust = true;
  }
}

// Code for a character in this font, or null when the font cannot show it.
function encodeChar(info, ch) {
  if (!info.ok) return null;
  if (info.learnedMap?.has(ch)) return info.learnedMap.get(ch);
  if (info.guessed) {
    // Non-embedded (standard) fonts follow their encoding; embedded ones only for plain ASCII,
    // and not at all once their real codes contradicted the encoding.
    if (info.distrust) return null;
    if (!info.builtinMetrics && !/^[ -~]$/.test(ch)) return null;
  }
  const known = info.uniToCode.get(ch);
  if (known !== undefined) {
    // A simple font's encoding names the character, but a subset may not contain its glyph.
    if (info.bpc === 2 || info.listed.has(known) || info.learned?.has(known)) return known;
    if (!info.subset && (info.widths.get(known) || !info.program)) return known;
    if (info.program && info.program.encodeCharacter(ch.codePointAt(0)) > 0 && !info.subset) return known;
    return null;
  }
  if (info.bpc === 2 && info.programAgrees && !info.subset) {
    const gid = info.program.encodeCharacter(ch.codePointAt(0));
    if (gid > 0) {
      const code = info.codeOfGid ? info.codeOfGid.get(gid) : gid;
      if (code !== undefined) return code;
    }
  }
  return null;
}

// ---------- content walk ----------

// Finds glyphs of the edit targets in a content stream (recursing into forms) and returns the
// stream's rewritten bytes, or null when nothing in it changed.
function walkStream(ctx, bytes, resources, ctm, depth) {
  const s = latin1(bytes);
  const ops = operations(tokenize(s));
  const patches = []; // { start, end, text }
  let gs = { ctm, lw: 1, Tc: 0, Tw: 0, Th: 1, TL: 0, font: null, Tfs: 0, Ts: 0, Tr: 0 };
  const stack = [];
  let Tm = [1, 0, 0, 1, 0, 0], Tlm = Tm;
  let lost = false; // text position unknown until the next positioning operator

  const fontFor = (nm) => {
    const ref = get(resources, "Font", nm);
    if (!ref) return null;
    try {
      return loadFontInfo(ctx.fontCache, ref);
    } catch {
      return null;
    }
  };
  const newLine = (tx, ty) => { Tlm = mul(translate(tx, ty), Tlm); Tm = Tlm; lost = false; };

  // Shows a string; returns TJ elements with removed glyphs replaced by spacing, or null if unchanged.
  const show = (bytes, out) => {
    const info = gs.font;
    if (!info || !info.ok || lost) {
      lost = true;
      out.push({ keep: bytes });
      return false;
    }
    let changed = false;
    let run = [];
    const flush = () => { if (run.length) out.push({ keep: run }); run = []; };
    const codes = splitCodes(info, bytes);
    for (const code of codes) {
      const w0 = codeWidth(info, code);
      const isSpace = info.bpc === 1 && code === 32;
      const trm = mul([gs.Tfs * gs.Th, 0, 0, gs.Tfs, 0, gs.Ts], mul(Tm, gs.ctm));
      const [px, py] = apply(ctx.pageCtm, trm[4], trm[5]);
      const uni = info.guessed ? undefined : info.toUni.get(code);
      const hit = ctx.match(px, py, uni, info.baseFont.replace(SUBSET, ""));
      const tx = (w0 * gs.Tfs + gs.Tc + (isSpace ? gs.Tw : 0)) * gs.Th;
      if (hit) {
        changed = true;
        flush();
        if (gs.Tfs) out.push({ adjust: -(w0 * 1000 + ((gs.Tc + (isSpace ? gs.Tw : 0)) * 1000) / gs.Tfs) });
        hit.record({
          info, code, uni,
          frame: mul([gs.Th, 0, 0, 1, 0, gs.Ts], mul(Tm, gs.ctm)),
          Tfs: gs.Tfs, Tc: gs.Tc, Tw: gs.Tw, Tr: gs.Tr,
          lw: gs.lw * Math.sqrt(Math.abs(gs.ctm[0] * gs.ctm[3] - gs.ctm[1] * gs.ctm[2])),
        });
      } else {
        for (let k = info.bpc - 1; k >= 0; k--) run.push((code >> (8 * k)) & 255);
      }
      Tm = mul(translate(tx, 0), Tm);
    }
    flush();
    return changed;
  };
  const tjText = (parts) =>
    "[" + parts.map((p) => (p.keep ? "<" + Buffer.from(p.keep).toString("hex") + ">" : fmt(p.adjust))).join(" ") + "] TJ";

  for (const o of ops) {
    const a = o.args;
    switch (o.op) {
      case "q": stack.push(gs); gs = { ...gs }; break;
      case "Q": if (stack.length) gs = stack.pop(); break;
      case "cm": if (a.length >= 6) gs.ctm = mul(a.slice(-6).map(Number), gs.ctm); break;
      case "w": if (typeof a[0] === "number") gs.lw = a[0]; break;
      case "BT": Tm = Tlm = [1, 0, 0, 1, 0, 0]; lost = false; break;
      case "Tc": gs.Tc = Number(a[0]) || 0; break;
      case "Tw": gs.Tw = Number(a[0]) || 0; break;
      case "Tz": gs.Th = (Number(a[0]) || 0) / 100; break;
      case "TL": gs.TL = Number(a[0]) || 0; break;
      case "Ts": gs.Ts = Number(a[0]) || 0; break;
      case "Tr": gs.Tr = Number(a[0]) || 0; break;
      case "Tf": gs.font = a[0]?.name ? fontFor(a[0].name) : null; gs.Tfs = Number(a[1]) || 0; break;
      case "Td": newLine(Number(a[0]) || 0, Number(a[1]) || 0); break;
      case "TD": gs.TL = -(Number(a[1]) || 0); newLine(Number(a[0]) || 0, Number(a[1]) || 0); break;
      case "Tm": if (a.length >= 6) { Tm = Tlm = a.slice(-6).map(Number); lost = false; } break;
      case "T*": newLine(0, -gs.TL); break;
      case "Tj":
      case "'":
      case '"': {
        let prefix = "";
        if (o.op === '"') {
          gs.Tw = Number(a[0]) || 0; gs.Tc = Number(a[1]) || 0;
          prefix = `${fmt(gs.Tw)} Tw ${fmt(gs.Tc)} Tc T* `;
        } else if (o.op === "'") prefix = "T* ";
        if (o.op !== "Tj") newLine(0, -gs.TL);
        const str = a[a.length - 1]?.str;
        if (!str) break;
        const parts = [];
        if (show(str, parts)) patches.push({ start: o.start, end: o.end, text: prefix + tjText(parts) });
        break;
      }
      case "TJ": {
        const arr = Array.isArray(a[0]) ? a[0] : [];
        const parts = [];
        let changed = false;
        for (const el of arr) {
          if (el && el.str) changed = show(el.str, parts) || changed;
          else if (typeof el === "number") {
            parts.push({ adjust: el });
            Tm = mul(translate((-el / 1000) * gs.Tfs * gs.Th, 0), Tm);
          }
        }
        if (changed) patches.push({ start: o.start, end: o.end, text: tjText(parts) });
        break;
      }
      case "Do": {
        const nm = a[0]?.name;
        if (!nm || depth > 8) break;
        const xo = get(resources, "XObject", nm);
        if (!xo || name(get(xo, "Subtype")) !== "Form") break;
        const key = xo.isIndirect() ? xo.asIndirect() : null;
        if (key !== null && ctx.visiting.has(key)) break;
        const inner = streamBytes(xo);
        if (!inner) break;
        const fm = nums(get(xo, "Matrix"));
        const formCtm = mul(fm.length === 6 ? fm : [1, 0, 0, 1, 0, 0], gs.ctm);
        if (key !== null) ctx.visiting.add(key);
        const rewritten = walkStream(ctx, inner, get(xo, "Resources") || resources, formCtm, depth + 1);
        if (key !== null) ctx.visiting.delete(key);
        if (rewritten) {
          // Copy-on-write: the form may be drawn elsewhere too.
          const dict = ctx.doc.newDictionary();
          xo.forEach((_, k) => { if (!["Length", "Filter", "DecodeParms"].includes(k)) dict.put(k, xo.get(k)); });
          const clone = ctx.doc.addStream(rewritten, dict);
          const newName = ctx.addResource(resources, "XObject", clone, "PSX");
          patches.push({ start: o.start, end: o.end, text: `/${newName} Do` });
        }
        break;
      }
      default: break;
    }
  }
  if (!patches.length) return null;
  patches.sort((x, y) => x.start - y.start);
  let out = "", pos = 0;
  for (const p of patches) {
    out += s.slice(pos, p.start) + p.text;
    pos = p.end;
  }
  out += s.slice(pos);
  return Buffer.from(out, "latin1");
}

// ---------- public API ----------

// Characters (with page-space origins) of every edited span, from MuPDF's text extraction.
function targetsFor(page, edits) {
  const chars = [];
  const stext = page.toStructuredText("preserve-whitespace");
  let dir = [1, 0];
  stext.walk({
    beginLine(bbox, wmode, d) {
      dir = d && Math.hypot(d[0], d[1]) > 0 ? [d[0] / Math.hypot(d[0], d[1]), d[1] / Math.hypot(d[0], d[1])] : [1, 0];
    },
    onChar(c, origin, font, size, quad) {
      const xs = [quad[0], quad[2], quad[4], quad[6]];
      const ys = [quad[1], quad[3], quad[5], quad[7]];
      chars.push({ c, x: origin[0], y: origin[1], dir, font: font.getName().replace(SUBSET, ""), box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] });
    },
  });
  stext.destroy?.();
  return edits.map((e) => {
    const [x0, y0, x1, y1] = e.bbox;
    // A span's characters lie inside its box, on its baseline: the line through the span's origin
    // along the text direction (horizontal for most text, but rotated text runs any way).
    const own = chars.filter((ch) => {
      const offLine = Math.abs((ch.x - e.origin[0]) * ch.dir[1] - (ch.y - e.origin[1]) * ch.dir[0]);
      return offLine < 0.5 && ch.box[0] >= x0 - 0.5 && ch.box[2] <= x1 + 0.5 && ch.box[1] >= y0 - 0.5 && ch.box[3] <= y1 + 0.5 &&
        (!e.fontName || ch.font === e.fontName);
    });
    return own.map((ch, i) => ({ ...ch, index: i, hits: [] }));
  });
}

/**
 * Applies span edits to one page of a MuPDF document.
 * edits: [{ bbox, origin, origSize, size, text, keepFont, fontName, bold, italic, family, underline, color: [r,g,b] }]
 * opts.fallback(text, edit) -> [{ text, width (at size 1), ...anything }]: splits text that the
 *   original font cannot show into runs of substitute fonts.
 * opts.band(edit) -> rect: redaction rectangle used when an edit's glyphs cannot be found exactly.
 * Returns { items }: in drawing order, { raw } content using font resources already added to the
 * page, or { run, x, y (user space), size, angle, color } for text in a substitute font.
 */
// Codes drawn for characters the document never used are added to the font's ToUnicode CMap,
// so the new text can be copied and searched. Call once after all pages are edited.
export function updateToUnicode(doc, fontCache) {
  const pdf = doc.asPDF();
  const utf16 = (str) => [...str].map((c) => {
    const cp = c.codePointAt(0);
    if (cp < 0x10000) return cp.toString(16).padStart(4, "0");
    const v = cp - 0x10000;
    return ((0xd800 + (v >> 10)).toString(16) + (0xdc00 + (v & 0x3ff)).toString(16)).padStart(8, "0");
  }).join("");
  for (const info of fontCache.values()) {
    if (!info.added?.size) continue;
    const font = info.ref.resolve();
    const entries = [...info.added].map(([c, u]) => `<${c.toString(16).padStart(info.bpc * 2, "0")}> <${utf16(u)}>`);
    let block = "";
    for (let i = 0; i < entries.length; i += 100) {
      const chunk = entries.slice(i, i + 100);
      block += `${chunk.length} beginbfchar\n${chunk.join("\n")}\nendbfchar\n`;
    }
    const tu = get(font, "ToUnicode");
    const old = tu && tu.isStream() ? latin1(streamBytes(tu) || []) : "";
    let text;
    if (old && old.includes("endcmap")) {
      const at = old.lastIndexOf("endcmap");
      text = old.slice(0, at) + block + old.slice(at);
    } else {
      const range = info.bpc === 2 ? "<0000> <FFFF>" : "<00> <FF>";
      text = "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n" +
        "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n" +
        `/CMapType 2 def\n1 begincodespacerange\n${range}\nendcodespacerange\n${block}endcmap\n` +
        "CMapName currentdict /CMap defineresource pop\nend\nend\n";
    }
    if (tu && tu.isStream()) tu.writeStream(Buffer.from(text, "latin1"));
    else font.put("ToUnicode", pdf.addStream(Buffer.from(text, "latin1"), {}));
    info.added.clear();
  }
}

export function applyTextEdits(doc, pageIndex, edits, opts) {
  const pdf = doc.asPDF();
  const page = doc.loadPage(pageIndex);
  const pageObj = page.getObject();
  const pageCtm = page.getTransform();
  const fontCache = opts.fontCache || new Map();
  const targets = targetsFor(page, edits);
  let resSeq = 0;
  const resourcesOf = (obj) => {
    let r = obj.getInheritable("Resources");
    if (isNull(r)) { r = pdf.newDictionary(); obj.put("Resources", r); }
    return r;
  };
  let pageRes = resourcesOf(pageObj);
  const addResource = (res, kind, ref, prefix) => {
    let sub = get(res, kind);
    if (!sub) { sub = pdf.newDictionary(); res.put(kind, sub); }
    let nm;
    do nm = `${prefix}${resSeq++}`; while (get(sub, nm));
    sub.put(nm, ref.isIndirect() ? ref : pdf.addObject(ref));
    return nm;
  };

  const ctx = {
    doc: pdf, fontCache, pageCtm, visiting: new Set(), addResource,
    // A glyph belongs to a span when it sits at one of the span's character origins, in the same
    // font, showing the same character (when the font says which character it shows).
    match(px, py, uni, fontName) {
      const sameFont = (f) => !fontName || !f || f === fontName || f.startsWith(fontName) || fontName.startsWith(f);
      for (const list of targets) {
        for (const t of list) {
          if (Math.abs(t.x - px) < 0.6 && Math.abs(t.y - py) < 0.6 && sameFont(t.font) &&
              (uni === undefined || uni.normalize("NFC") === t.c.normalize("NFC") || /\s/.test(t.c))) {
            return { record: (g) => t.hits.push({ ...g, ch: t.c.normalize("NFC") }) };
          }
        }
      }
      return null;
    },
  };

  // 1) Remove the edited glyphs from the page content (and forms it draws).
  const contents = pageObj.get("Contents");
  const parts = [];
  if (contents.isArray()) for (let i = 0; i < contents.length; i++) parts.push(streamBytes(contents.get(i)) || new Uint8Array());
  else if (!contents.isNull()) parts.push(streamBytes(contents) || new Uint8Array());
  const joined = Buffer.concat(parts.flatMap((p) => [Buffer.from(p), Buffer.from("\n")]));
  const rewritten = walkStream(ctx, joined, pageRes, [1, 0, 0, 1, 0, 0], 0);
  let body = rewritten || joined;

  // Edits whose glyphs were not all found (e.g. unsupported font encodings) fall back to a redaction band.
  const bands = [];
  edits.forEach((e, i) => {
    const visible = targets[i].filter((t) => !/\s/.test(t.c));
    if (!visible.length || visible.some((t) => !t.hits.length)) bands.push(opts.band(e));
  });

  // Write the rewritten content back, then apply fallback redactions. Done before any resource is
  // added for the new text: applying redactions rewrites the page's resource dictionary.
  if (rewritten) pageObj.put("Contents", pdf.addStream(body, {}));
  if (bands.length) {
    const p2 = doc.loadPage(pageIndex);
    for (const r of bands) p2.createAnnotation("Redact").setRect(r);
    p2.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
    pageRes = resourcesOf(pdf.findPage(pageIndex));
  }
  edits.forEach((e, i) => learnFromHits(targets[i].flatMap((t) => t.hits)));

  // 2) Lay out the replacements as ordered draw items (one content stream keeps text extraction
  //    in reading order): { raw } content in the original font, or { run, x, y, size, angle, color }.
  const mapper = mupdf.Matrix.invert(pageCtm);
  const items = [];
  edits.forEach((e, i) => {
    const text = String(e.text || "").normalize("NFC");
    const hits = targets[i].flatMap((t) => t.hits.map((h) => ({ ...h, index: t.index })));
    hits.sort((p, q) => p.index - q.index);
    const g = hits[0];
    const scale = e.size / (e.origSize || e.size);
    let frame, Tfs, info = null;
    if (g && g.Tfs) {
      frame = g.frame;
      Tfs = g.Tfs * scale;
      if (e.keepFont && g.info.ok) info = g.info;
    } else {
      // Unknown original: start at the span's origin, upright on the displayed page.
      const [ux, uy] = apply(mapper, e.origin[0], e.origin[1]);
      const rot = (Math.atan2(-pageCtm[1], pageCtm[0]) * 180) / Math.PI;
      const t = (rot * Math.PI) / 180;
      frame = [Math.cos(t), Math.sin(t), -Math.sin(t), Math.cos(t), ux, uy];
      Tfs = e.size;
    }
    if (!text) return;
    const sx = Math.hypot(frame[0], frame[1]), sy = Math.hypot(frame[2], frame[3]);
    const angle = (Math.atan2(frame[1], frame[0]) * 180) / Math.PI;
    const [r, gr, b] = e.color;
    const color = `${fmt(r)} ${fmt(gr)} ${fmt(b)}`;
    const Tr = g && ![3, 7].includes(g.Tr) ? g.Tr : 0;
    const Tc = info ? g.Tc * scale : 0, Tw = info ? g.Tw * scale : 0;

    // Split into runs drawable with the original font, and the rest.
    const pieces = [];
    for (const ch of text) {
      const code = info ? encodeChar(info, ch) : null;
      const kind = code !== null ? "orig" : /\s/.test(ch) && pieces.length ? pieces[pieces.length - 1].kind : "fb";
      const last = pieces[pieces.length - 1];
      if (last && last.kind === kind) { last.text += ch; if (code !== null) last.codes.push(code); }
      else pieces.push({ kind, text: ch, codes: code !== null ? [code] : [] });
    }
    // Measure every piece first, so that the line can be aligned before it is drawn.
    for (const p of pieces) {
      if (p.kind === "orig") {
        // Whitespace merged into an original run without its own code: encode or drop it.
        // TJ: glyphs whose /W entry differs from their real advance get a spacing correction.
        p.tj = [];
        p.width = 0;
        for (const ch of p.text) {
          const code = encodeChar(info, ch);
          if (code === null) {
            p.tj.push(fmt((-0.25 * Tfs * 1000) / Tfs));
            p.width += 0.25 * Tfs;
            continue;
          }
          if (info.toUni.get(code) !== ch && (info.bpc === 2 || get(info.ref.resolve(), "ToUnicode"))) {
            info.toUni.set(code, ch);
            (info.added ||= new Map()).set(code, ch);
          }
          const declared = codeWidth(info, code), real = glyphWidth(info, code);
          p.tj.push("<" + code.toString(16).padStart(info.bpc * 2, "0") + ">");
          if (Math.abs(declared - real) > 1e-4) p.tj.push(fmt((declared - real) * 1000));
          p.width += real * Tfs + Tc + (info.bpc === 1 && code === 32 ? Tw : 0);
        }
      } else {
        p.runs = opts.fallback(p.text, e);
        p.width = p.runs.reduce((w, run) => w + (run.width * Tfs * sy) / sx, 0);
      }
    }
    const total = pieces.reduce((w, p) => w + p.width, 0);
    // align right/center: keep the original span's right edge/centre (e.g. an amount right before
    // "đồng"), measured along the text direction in the frame's units.
    let x = 0;
    if (e.align === "right" || e.align === "center") {
      const [dx, dy] = [frame[0] * pageCtm[0] + frame[1] * pageCtm[2], frame[0] * pageCtm[1] + frame[1] * pageCtm[3]];
      const unit = Math.hypot(dx, dy); // page-space length of one frame unit along the line
      // The span box gives the original width only for text running horizontally on the page.
      if (unit > 0 && Math.abs(dy) < 1e-3 * unit && dx > 0) {
        const origWidth = (e.bbox[2] - e.bbox[0]) / unit;
        x = (origWidth - total) * (e.align === "right" ? 1 : 0.5);
      }
    }
    const x0 = x;
    for (const p of pieces) {
      if (p.kind === "orig") {
        const at = mul(translate(x, 0), frame);
        const fontName = addResource(pageRes, "Font", info.ref, "PSF");
        items.push({ raw:
          `BT /${fontName} ${fmt(Tfs)} Tf ${fmt(Tc)} Tc ${fmt(Tw)} Tw 100 Tz 0 Ts ${Tr} Tr ` +
          `${color} rg ${color} RG ${g ? fmt(g.lw * scale) : 1} w ` +
          `${at.map(fmt).join(" ")} Tm [${p.tj.join(" ")}] TJ ET` });
        x += p.width;
      } else {
        for (const run of p.runs) {
          const ra = mul(translate(x, 0), frame);
          items.push({ run, x: ra[4], y: ra[5], size: Tfs * sy, angle, color: e.color });
          x += (run.width * Tfs * sy) / sx;
        }
      }
    }
    if (e.underline && x > x0) {
      const y = -0.12 * Tfs;
      items.push({ raw: `q ${frame.map(fmt).join(" ")} cm ${color} RG ${fmt(Math.max(0.5, Tfs * 0.06))} w ${fmt(x0)} ${fmt(y)} m ${fmt(x)} ${fmt(y)} l S Q` });
    }
  });

  return { items };
}
