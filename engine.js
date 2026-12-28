/**
 * engine.js — Saebyok suggestion engine (no DOM, runs in the browser and in Node)
 *
 * How a query becomes suggestions:
 *   1. fold()       squeezes a romanization to a coarse "sound key" (g/k/kh/kk → k, ŏ/eo → o …).
 *                   The dictionary is a text file sorted by that key, so a lookup is one binary
 *                   search and nothing has to be parsed when the app starts.
 *   2. matchCost()  lines the typed letters up with each word and scores how well they fit.
 *                   This is what tells 대동 from 대통 when both share a key.
 *   3. inflect()    builds verb and adjective forms (먹었습니다, 갔습니다 …) that no list contains.
 *   4. segment()    splits longer input into words and particles (조선민주주의…, 학교에서는).
 *   5. spell()      a beam search over syllables for anything the dictionary does not know.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Saebyok = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ── Chosongul arithmetic ─────────────────────────────────────────────
  const BASE = 0xac00;
  const isSyl = ch => ch >= '가' && ch <= '힣';
  const parts = ch => {
    const n = ch.charCodeAt(0) - BASE;
    return [Math.floor(n / 588), Math.floor((n % 588) / 28), n % 28];
  };
  const join = (c, v, k) => String.fromCharCode(BASE + c * 588 + v * 28 + k);
  const lastOf = w => parts(w[w.length - 1]);
  const withCoda = (w, k) => { const [c, v] = lastOf(w); return w.slice(0, -1) + join(c, v, k); };
  const withVowel = (w, v, k = 0) => { const [c] = lastOf(w); return w.slice(0, -1) + join(c, v, k); };

  // ── Spelling tables ────────────────────────────────────────────────
  // Capitals are sounds whose letters depend on the output style:
  // K T P C = aspirated ㅋㅌㅍㅊ, J = unvoiced ㅈ, Z = ㅉ.
  const VOWEL = ['a','ae','ya','yae','ŏ','e','yŏ','ye','o','wa','wae','oe','yo','u','wŏ','we','wi','yu','ŭ','ŭi','i'];
  const VOWEL_ALT = VOWEL.map(v => {
    const out = new Map([[v, 0]]);
    const add = (s, c) => { if (!out.has(s)) out.set(s, c); };
    if (v.includes('ŏ')) { add(v.replace('ŏ', 'o'), 0.05); add(v.replace('ŏ', 'eo'), 0.05); }
    if (v.includes('ŭ')) { add(v.replace('ŭ', 'u'), 0.1); add(v.replace('ŭ', 'eu'), 0.05); }
    if (v === 'oe') add('oi', 0.2);
    if (v === 'wi') add('ui', 0.2);
    return [...out];
  });
  VOWEL_ALT[7].push(['e', 0.6]);

  const FIRST = ['k','kk','n','t','tt','r','m','p','pp','s','ss','','J','Z','C','K','T','P','h'];
  const VOICED = { 0: 'g', 3: 'd', 7: 'b', 12: 'j' };

  // What people type for each initial. `first` = start of word, `mid` = inside one.
  const near = 1.3;
  const kSet = { g: near, k: near, kk: near, kh: near }, tSet = { d: near, t: near, tt: near, th: near };
  const pSet = { b: near, p: near, pp: near, ph: near }, cSet = { j: near, ch: near, jj: near, tch: near, chh: near };
  const ONSET = [
    { first: { ...kSet, k: 0, g: 0.05 }, mid: { ...kSet, g: 0, k: 0.3 } },
    { all: { ...kSet, kk: 0, gg: 0.2 } },
    { all: { n: 0 } },
    { first: { ...tSet, t: 0, d: 0.05 }, mid: { ...tSet, d: 0, t: 0.3 } },
    { all: { ...tSet, tt: 0, dd: 0.2 } },
    { all: { r: 0, l: 0.15 } },
    { all: { m: 0 } },
    { first: { ...pSet, p: 0, b: 0.05 }, mid: { ...pSet, b: 0, p: 0.3 } },
    { all: { ...pSet, pp: 0, bb: 0.2 } },
    { all: { s: 0, sh: 0.3, ss: near } },
    { all: { ss: 0, s: 0.8 } },
    { all: { '': 0 } },
    { first: { ...cSet, j: 0, ch: 0.05, z: 0.5 }, mid: { ...cSet, j: 0, ch: 0.4, z: 0.5 } },
    { all: { ...cSet, jj: 0, tch: 0, cch: 0.1 } },
    { all: { ...cSet, ch: 0.1, chh: 0 } },
    { all: { ...kSet, kh: 0, k: 0.6 } },
    { all: { ...tSet, th: 0, t: 0.6 } },
    { all: { ...pSet, ph: 0, p: 0.6, f: 0.4 } },
    { all: { h: 0 } },
  ];
  const onset = (o, where) => ONSET[o].all || ONSET[o][where];

  const CODA = [
    { '': 0 }, { k: 0, g: 0.1 }, { k: 0, kk: 0.05, g: 0.2 }, { k: 0, ks: 0.05, gs: 0.1 }, { n: 0 },
    { n: 0, nj: 0.05 }, { n: 0, nh: 0.05 }, { t: 0, d: 0.1 }, { l: 0, r: 0.1 }, { k: 0, lk: 0.05, lg: 0.05, l: 0.3 },
    { m: 0, lm: 0.05 }, { l: 0, lp: 0.05, lb: 0.05, p: 0.2 }, { l: 0, ls: 0.05 }, { l: 0, lth: 0.05, lt: 0.1 },
    { p: 0, lph: 0.05, lp: 0.05 }, { l: 0, lh: 0.05 }, { m: 0 }, { p: 0, b: 0.1 }, { p: 0, ps: 0.05, bs: 0.1 },
    { t: 0.05, s: 0 }, { t: 0, ss: 0.05, s: 0.2 }, { ng: 0 }, { t: 0, j: 0.05 }, { t: 0, ch: 0.05 },
    { k: 0, kh: 0.05 }, { t: 0, th: 0.05 }, { p: 0, ph: 0.05 }, { t: 0, h: 0.05, '': 0.3 },
  ];
  // The sound a final consonant reduces to
  const REP = ['','k','k','k','n','n','n','t','l','k','m','l','l','l','p','l','m','p','p','t','t','ng','t','t','k','t','p','t'];
  // …and what it becomes when a vowel follows
  const LINK = ['','g','kk','ks','n','nj','n','d','r','lg','lm','lb','ls','lT','lP','r','m','b','ps','s','ss','ng','j','C','K','T','P',''];

  /** How a final + next initial actually sound. The first entry is the standard romanization. */
  function junction(k, o, beforeI) {
    if (o === 11) {
      if (beforeI && k === 7) return ['j'];
      if (beforeI && k === 25) return ['C'];
      if (beforeI && k === 13) return ['lC'];
      return [LINK[k]];
    }
    if (k === 0) return [VOICED[o] || FIRST[o]];
    const r = REP[k];
    if (o === 18) {
      if (k === 9) return ['lK'];
      if (k === 5) return ['nC'];
      if (k === 22 || (k === 7 && beforeI)) return ['C'];
      if (r === 'k') return ['K'];
      if (r === 't') return ['T'];
      if (r === 'p') return ['P'];
      return [(r === 'l' ? 'r' : r) + 'h'];
    }
    if (k === 27 || k === 6 || k === 15) {
      const pre = k === 27 ? '' : k === 6 ? 'n' : 'l';
      if (o === 0) return [pre + 'K'];
      if (o === 3) return [pre + 'T'];
      if (o === 12) return [pre + 'C'];
      if (o === 9) return [pre + 'ss', pre + 's'];
      if (o === 2) return [k === 15 ? 'll' : 'nn'];
    }
    if (o === 2 || o === 6) {
      if (r === 'l' && o === 2) return ['ll', 'ln'];
      return [({ k: 'ng', t: 'n', p: 'm' }[r] || r) + FIRST[o]];
    }
    if (o === 5) {
      return { k: ['ngn', 'ngr', 'ngl'], t: ['nn'], p: ['mn', 'mr'], n: ['ll', 'nn'], l: ['ll', 'lr', 'l'],
               m: ['mr', 'mn', 'ml'], ng: ['ngr', 'ngn', 'ngl'] }[r];
    }
    const stop = r === 'k' || r === 't' || r === 'p';
    if (!stop) return [r + (VOICED[o] || FIRST[o])];
    if (r === 't') {
      if (o === 9 || o === 10) return ['ss', 'ts', 'tss'];
      if (o === 0 || o === 1) return ['tk', 'kk', 'tkk'];
      if (o === 3 || o === 4) return ['tt'];
      if (o === 7 || o === 8) return ['tp', 'pp', 'tpp'];
      if (o === 12 || o === 13) return ['Z', 'tj', 'tch', 'jj'];
    }
    return [r + FIRST[o]];
  }

  const STYLES = {
    kp: { K: 'kh', T: 'th', P: 'ph', C: 'ch', J: 'j', Z: 'jj' },
    mr: { K: "k'", T: "t'", P: "p'", C: "ch'", J: 'ch', Z: 'tch' },
  };
  const letters = (s, style = 'kp') => s.replace(/[KTPCJZ]/g, m => STYLES[style][m]);

  // Every accepted spelling of a final + initial pair, with its cost
  const pairCache = [];
  function pairSpellings(k, o, beforeI) {
    const id = (k * 19 + o) * 2 + (beforeI ? 1 : 0);
    if (pairCache[id]) return pairCache[id];
    const out = new Map();
    const add = (s, c) => { if (!(out.get(s) <= c)) out.set(s, c); };
    if (k === 0) for (const s in onset(o, 'mid')) add(s, onset(o, 'mid')[s]);
    else {
      junction(k, o, beforeI).forEach((s, i) => {
        add(letters(s), i ? 0.1 : 0);
        if (s.includes('C')) add(s.replace('C', 'chh'), 0);
      });
      const table = onset(o, 'mid');
      for (const a in CODA[k]) for (const b in table) add(a + b, 0.12 + CODA[k][a] + table[b]);
      // "hakyo" for 학교, "hayosumnida" for 하였습니다
      const r = REP[k][0];
      for (const s of ['k', 't', 'p', 's', 'n', 'm', 'l']) if (out.has(s + s)) add(s, 0.45 + (r === 's' ? 0 : 0.05));
    }
    return (pairCache[id] = [...out]);
  }

  // ── Normalising what was typed ─────────────────────────────────────
  /** Lower-case, unify the accents, and read k' t' p' ch' as aspirates. */
  function clean(s) {
    return s.toLowerCase().normalize('NFC')
      .replace(/[ǒōö]/g, 'ŏ').replace(/[ǔūü]/g, 'ŭ')
      .replace(/ch['’‘ʼ`]/g, 'chh').replace(/([ktp])['’‘ʼ`]/g, '$1h')
      .replace(/[^a-zŏŭ]/g, '');
  }

  /** Collapse a romanization to its sound key. Surface and letter-by-letter spellings meet here. */
  function fold(s, whole = true) {
    let t = s.replace(/ŏ/g, 'o').replace(/ŭ/g, 'u')
      .replace(/tch|cch|chh|ch|jj|j|z/g, 'c').replace(/sh/g, 's')
      .replace(/ph|f/g, 'p').replace(/v/g, 'p').replace(/th/g, 't').replace(/kh|q/g, 'k').replace(/x/g, 'ks')
      .replace(/g/g, 'k').replace(/d/g, 't').replace(/b/g, 'p').replace(/r/g, 'l')
      .replace(/eo/g, 'o').replace(/eu/g, 'u').replace(/oi/g, 'oe').replace(/wi/g, 'ui')
      .replace(/([klmnptsc])h/g, '$1').replace(/h([ktpcsn])/g, '$1')
      .replace(/(.)\1+/g, (m, c) => ('aeiouwy'.includes(c) ? m : c))
      .replace(/ps([ktpcnm])/g, 'p$1').replace(/s([ktpcnm])/g, 't$1').replace(/c([ktpnm])/g, 't$1')
      .replace(/t([kpcs])/g, '$1')
      .replace(/lk([tcpsnm])/g, 'k$1').replace(/lp([ktcnm])/g, 'l$1').replace(/lm([ktc])/g, 'm$1')
      .replace(/l[ts]([ktcpnm])/g, 'l$1')
      .replace(/(.)\1+/g, (m, c) => ('aeiouwy'.includes(c) ? m : c))
      .replace(/nk/g, 'q').replace(/k([nml])/g, 'q$1').replace(/p([nml])/g, 'm$1').replace(/t([nml])/g, 'n$1')
      .replace(/([qm])l/g, '$1n').replace(/n?l+n?/g, 'l').replace(/(.)\1+/g, (m, c) => ('aeiouwy'.includes(c) ? m : c));
    if (whole) t = t.replace(/ks$/, 'k').replace(/[sc]$/, 't').replace(/h$/, 't').replace(/lk$/, 'k').replace(/lm$/, 'm').replace(/lp$/, 'l');
    return t;
  }

  /** Standard romanization of a run of Chosongul. */
  function romanizeRun(w, style = 'kp') {
    let out = '';
    for (let i = 0; i < w.length; i++) {
      const [c, v, k] = parts(w[i]);
      if (i === 0) out += FIRST[c];
      out += VOWEL[v];
      if (i + 1 < w.length) {
        const [c2, v2] = parts(w[i + 1]);
        out += junction(k, c2, v2 === 20)[0];
      } else out += REP[k];
    }
    return letters(out, style);
  }
  // The leaders' names keep their official spelling as three words: 김정은동지의 → Kim Jong Un tongjiŭi, 김일성은 → Kim Il Sung-ŭn
  const NAMES = { 김일성: 'Kim Il Sung', 김정일: 'Kim Jong Il', 김정은: 'Kim Jong Un', 김정숙: 'Kim Jong Suk' };
  const isParticle = s => /^이[시신]/.test(s) || Object.keys(PARTICLES).some(p => s === p || (s.startsWith(p) && s.slice(p.length) in PARTICLES));
  function romanizeNamed(w, style) {
    let out = '';
    w.split(/(김일성|김정일|김정은|김정숙)/).forEach((s, i, all) => {
      if (!s) return;
      const gap = out && ' ';
      if (i % 2) out += gap + NAMES[s];
      else if (i && isParticle(s)) {
        // The particle sounds as it does after the name, but the name itself stays whole
        const k = parts(all[i - 1][2])[2], [c, v] = parts(s[0]), j = junction(k, c, v === 20)[0];
        const first = c === 11 ? '' : j.startsWith(REP[k]) ? j.slice(REP[k].length) : FIRST[c];
        out += '-' + letters(first, style) + romanizeRun(s, style).slice(letters(FIRST[c], style).length);
      } else out += gap + romanizeRun(s, style);
    });
    return out;
  }
  // What stands before a lone 의 that belongs to the word in front of it: 《로동신문》의, KPA의, but not 《의》
  const ATTACHED = /[^\s《〈「『(\["'“‘][》〉」』)\]"'”’]*$/u;
  /** `names` writes the leaders' names in their official spelling; `said` writes 의 at the back of a word as it is said, "e" (DPRK style only). */
  function romanize(text, { style = 'kp', marks = true, names = false, said = false } = {}) {
    const out = text.replace(/[가-힣]+/g, (w, at) => {
      if (said && style === 'kp' && w.endsWith('의') && (w.length > 1 || ATTACHED.test(text.slice(Math.max(0, at - 4), at)))) w = w.slice(0, -1) + '에';
      return (names ? romanizeNamed : romanizeRun)(w, style);
    });
    return marks ? out : out.replace(/ŏ/g, 'o').replace(/ŭ/g, 'u');
  }
  const keyOf = w => fold(romanizeRun(w));

  /** Cost of reading `q` as the word `w`; Infinity when it cannot be. */
  function matchCost(w, q, prefix = false) {
    let at = new Map([[0, 0]]);
    const step = list => {
      const next = new Map();
      for (const [p, c] of at) {
        for (let i = 0; i < list.length; i++) {
          const s = list[i][0];
          if (q.startsWith(s, p)) {
            const e = p + s.length, n = c + list[i][1];
            if (!(next.get(e) <= n)) next.set(e, n);
          } else if (prefix && s.length > q.length - p && s.startsWith(q.slice(p))) {
            if (!(done <= c + list[i][1])) done = c + list[i][1];
          }
        }
      }
      if (prefix && next.has(q.length)) done = Math.min(done, next.get(q.length));
      at = next;
      return at.size > 0;
    };
    let done = Infinity;
    const N = w.length;
    let [c, v, k] = parts(w[0]);
    if (!step(firstList(c))) return done;
    for (let i = 0; ; i++) {
      if (!step(VOWEL_ALT[v])) return done;
      if (i + 1 === N) break;
      const nx = parts(w[i + 1]);
      if (!step(pairSpellings(k, nx[0], nx[1] === 20))) return done;
      [c, v, k] = nx;
    }
    if (!step(codaList(k))) return done;
    const full = at.get(q.length);
    return Math.min(done, full === undefined ? Infinity : full);
  }
  const firstLists = ONSET.map((_, o) => Object.entries(onset(o, 'first')));
  const codaLists = CODA.map(t => Object.entries(t));
  const firstList = o => firstLists[o];
  const codaList = k => codaLists[k];

  // ── Conjugation ────────────────────────────────────────────────────
  const REG_B = /(입|잡|접|집|씹|뽑|업|꼽|좁|굽|수줍|헤집|꼬집|비집|붙잡|사로잡|손꼽|뒤집|갈아입|차려입|힘입|둘러업)$/;
  const IRR_D = /(듣|걷|묻|깨닫|싣|긷|일컫|붇|눋|치닫|내닫)$/;
  const KEEP_D = /(걷|묻)$/;
  const IRR_S = /(짓|잇|낫|붓|긋|젓|잣)$/;
  const REG_REU = /(따르|치르|들르|다다르|우러르|잠그|담그)$/;
  const REO = /^(푸르|이르|누르)$/;

  /** All stem shapes of a verb/adjective: plain, before 으-endings, and the 아/어/여 form. */
  function stemShapes(stem, adj) {
    const [, v, k] = lastOf(stem);
    const cut = s => s.slice(0, -1);
    const prev = stem.length > 1 ? parts(stem[stem.length - 2])[1] : -1;
    const bright = x => x === 0 || x === 2 || x === 8;
    const plain = { stem, soft: [], inf: [] };
    if (k === 0) {
      plain.soft.push(stem);
      if (stem.endsWith('하')) plain.inf.push(stem + '여', cut(stem) + '해');
      else if (stem.endsWith('르') && !REG_REU.test(stem) && stem.length > 1) {
        if (REO.test(stem)) plain.inf.push(stem + '러');
        const p = stem.slice(0, -1);
        if (lastOf(p)[2] === 0) plain.inf.push(withCoda(p, 8) + (bright(prev) ? '라' : '러'));
      } else if (v === 18) plain.inf.push(withVowel(stem, stem.length > 1 && bright(prev) ? 0 : 4));
      else if (v === 0 || v === 4 || v === 6) plain.inf.push(stem);
      else if (v === 8) { plain.inf.push(withVowel(stem, 9)); if (stem !== '오') plain.inf.push(stem + '아'); }
      else if (v === 13) { plain.inf.push(withVowel(stem, 14), stem + '어'); if (stem === '푸') plain.inf.push('퍼'); }
      else if (v === 20) plain.inf.push(withVowel(stem, 6), stem + '여');
      else if ([1, 5, 11, 16, 19].includes(v)) plain.inf.push(stem + '여');
      else plain.inf.push(stem + '어');
    } else {
      const open = withCoda(stem, 0);
      const vowel = bright(v) ? '아' : '어';
      if (k === 8) { plain.soft.push(stem); plain.loose = open; plain.inf.push(stem + vowel); }
      else if (k === 17 && !REG_B.test(stem)) {
        plain.soft.push(open + '우'); plain.inf.push(open + (bright(v) ? '와' : '워'));
      } else if (k === 7 && IRR_D.test(stem)) {
        const l = withCoda(stem, 8);
        plain.soft.push(l + '으'); plain.inf.push(l + vowel);
        if (KEEP_D.test(stem)) { plain.soft.push(stem + '으'); plain.inf.push(stem + vowel); }
      } else if (k === 19 && IRR_S.test(stem)) { plain.soft.push(open + '으'); plain.inf.push(open + vowel); }
      else if (k === 27 && adj && !stem.endsWith('좋')) { plain.soft.push(open); plain.inf.push(withVowel(stem, 1)); }
      else { plain.soft.push(stem + '으'); plain.inf.push(stem + vowel); }
    }
    return plain;
  }

  /** Every sound key a stem can show up as, before any ending is added. */
  function stemKeys(stem, adj) {
    const sh = stemShapes(stem, adj);
    const keys = new Set([stem, withCoda(stem, 0), ...sh.soft, ...sh.inf, ...(sh.loose ? [sh.loose] : [])].map(keyOf));
    if (lastOf(stem)[2]) keys.add(fold(romanizeRun(stem + '나')).replace(/n?a$/, '')); // 먹는 → "mong"
    return keys;
  }

  // [ending, weight]. Weight says how common it is.
  const E_STEM = { 고: 2, 지: 1.6, 지만: 1.2, 게: 1.5, 는: 2, 는데: 1.4, 는가: 0.8, 는것: 0.8, 던: 1, 더니: 0.6, 거나: 1, 도록: 1.1,
    기: 1.4, 기에: 0.4, 네: 0.3, 자: 1, 고있다: 1.2, 고있습니다: 1.2, 고있는: 1.2, 겠다: 0.8, 겠습니다: 1.2, 겠습니까: 0.6, 지요: 0.5, 자고: 0.4, 다가: 0.5, 는다: 1.4, 습니다: 2, 습니까: 1.2, 소: 0.2 };
  const HARD_ONLY = new Set(['는다', '습니다', '습니까', '소']);
  const E_SOFT = { 면: 1.6, 며: 1.6, 니: 0.9, 니까: 0.7, 려고: 0.8, 러: 0.6, 므로: 1, 라: 0.5, 시다: 0.8, 시는: 0.8, 시고: 0.7, 시며: 0.6,
    십시오: 1, 십니다: 1, 십니까: 0.8, 시였다: 0.8, 시였습니다: 1, 신: 0.7, 실: 0.3 };
  // Endings that close the last open syllable with ㄴ ㄹ ㅂ
  const E_CLOSE = [[4, '', 1.7], [4, '것', 0.7], [4, '데', 0.5], [8, '', 1.6], [8, '것이다', 0.6], [8, '것', 0.6], [8, '수록', 0.4], [8, '가', 0.4], [8, '때', 0.3]];
  const E_CLOSE_OPEN = [[17, '니다', 2], [17, '니까', 1.3], [17, '시다', 0.9], [4, '다', 1.5]];
  const E_INF = { '': 1.6, 서: 1.3, 도: 0.8, 야: 0.9, 요: 0.7, 라: 0.3, 지다: 0.4 };
  const E_PAST = { 다: 2, 습니다: 2, 습니까: 1.2, 고: 1, 는데: 1, 지만: 0.9, 으며: 1.1, 으면: 0.8, 던: 1, 을: 0.7, 기: 0.5, 소: 0.2, 으나: 0.8, 다고: 0.6, 어요: 0.4 };

  /** Every form of one verb as [form, weight, typed-length hint]. */
  function forms(stem, adj) {
    const sh = stemShapes(stem, adj), out = [];
    const hard = lastOf(stem)[2] !== 0 && lastOf(stem)[2] !== 8;
    for (const e in E_STEM) {
      if (HARD_ONLY.has(e) && !hard) continue;
      const drop = sh.loose && (e[0] === '는' || e[0] === '네' || e[0] === '소');
      out.push([(drop ? sh.loose : stem) + e, E_STEM[e]]);
    }
    for (const s of sh.soft) {
      for (const e in E_SOFT) {
        const drop = sh.loose && (e[0] === '니' || e[0] === '시' || e[0] === '십' || e[0] === '신' || e[0] === '실');
        out.push([(drop ? sh.loose : s) + e, E_SOFT[e]]);
      }
      const b = sh.loose || s;
      for (const [k, e, w] of E_CLOSE) out.push([withCoda(b, k) + e, w]);
      if (sh.loose || !hard) for (const [k, e, w] of E_CLOSE_OPEN) out.push([withCoda(b, k) + e, w]);
      else out.push([withCoda(s, 17) + '시다', 0.6]);
    }
    for (const s of sh.inf) {
      for (const e in E_INF) out.push([s + e, E_INF[e]]);
      if (lastOf(s)[2] === 0) for (const e in E_PAST) out.push([withCoda(s, 20) + e, E_PAST[e]]);
    }
    return out;
  }

  // ── Particles ──────────────────────────────────────────────────────
  // when: 0 = after anything, 1 = after a consonant, 2 = after a vowel
  const PARTICLES = { 은: [1, 1], 는: [2, 1], 이: [1, 1], 가: [2, 1], 을: [1, 1.2], 를: [2, 1.2], 의: [0, 1.2], 에: [0, 1.2], 에서: [0, 1.2], 에게: [0, 0.7],
    로: [2, 1], 으로: [1, 1], 와: [2, 1], 과: [1, 1], 도: [0, 0.8], 만: [0, 0.6], 부터: [0, 0.6], 까지: [0, 0.6], 들: [0, 0.8], 들이: [0, 0.7], 들은: [0, 0.6], 들을: [0, 0.7], 들의: [0, 0.8], 들에게: [0, 0.5],
    에는: [0, 0.5], 에서는: [0, 0.6], 에도: [0, 0.3], 이다: [0, 0.8], 입니다: [0, 1.2], 입니까: [0, 0.8], 이며: [0, 0.6], 이고: [0, 0.5], 인: [0, 0.6], 이였다: [0, 0.6], 이였습니다: [0, 0.7], 였다: [2, 0.4],
    께서: [0, 0.6], 께서는: [0, 0.6], 으로서: [1, 0.4], 로서: [2, 0.4], 으로써: [1, 0.3], 로써: [2, 0.3], 처럼: [0, 0.5], 보다: [0, 0.4], 마다: [0, 0.3], 라고: [2, 0.2], 이라고: [1, 0.3] };
  const particleKeys = new Map();
  for (const p in PARTICLES) {
    const k = fold(romanizeRun(p));
    particleKeys.set(k, [...(particleKeys.get(k) || []), p]);
  }
  /** Whether a particle can follow a word: 은 after a consonant, 는 after a vowel … */
  function follows(p, word) {
    const [when] = PARTICLES[p], k = lastOf(word)[2];
    return !((when === 1 && !k) || (when === 2 && k) || (p[0] === '으' && k === 8));
  }
  // The particle 의 is said "e", so it overlaps with 에: "chosone" is 조선의 or 조선에.
  // SAID_E is how far 의 starts behind, as 에 is the one actually spelled "e".
  const SAID_E = 1;
  const asUi = q => q.slice(0, -1) + 'ui';
  /** Particles a spelling can stand for, with how badly each one fits. */
  function particlesFor(raw, key = fold(raw)) {
    const out = (particleKeys.get(key) || []).map(p => [p, matchCost(p, raw)]);
    if (raw.endsWith('e')) for (const p of particleKeys.get(fold(asUi(raw))) || []) if (p.endsWith('의')) out.push([p, matchCost(p, asUi(raw)) + 0.2]);
    return out;
  }

  // ── Loanwords ──────────────────────────────────────────────────────
  const FL_ON = { b: 7, d: 3, g: 0, h: 18, j: 12, c: 14, k: 15, l: 5, r: 5, m: 6, n: 2, p: 17, f: 17, s: 9, S: 9, t: 16, v: 7, z: 12, N: 11, '': 11 };
  const FL_V = { a: 0, e: 5, i: 20, o: 8, u: 13, A: 1, E: 18, ya: 2, ye: 7, yo: 12, yu: 17, yi: 20, wa: 9, we: 15, wi: 16, wo: 14, wu: 13 };
  /** Spell a foreign word by loanword habits. Returns a few plausible readings. */
  function loanword(raw) {
    let s = raw.toLowerCase().replace(/[^a-z]/g, '');
    if (!s) return [];
    s = s.replace(/tion$/, 'syon').replace(/sch/g, 'S').replace(/tch|ch/g, 'c1').replace(/sh/g, 'S').replace(/ph/g, 'p').replace(/th/g, 't')
      .replace(/zz/g, 'j').replace(/ck/g, 'k').replace(/qu/g, 'kw').replace(/q/g, 'k').replace(/x/g, 'ks').replace(/c(?=[eiy])/g, 's').replace(/c(?!1)/g, 'k').replace(/c1/g, 'c')
      .replace(/([bdfgjklmnprstvz])\1+/g, '$1').replace(/ee|ea/g, 'i').replace(/oo|ou/g, 'u').replace(/ae/g, 'A').replace(/y(?![aeiou])/g, 'i')
      .replace(/ng(?![aeiou])/g, 'N').replace(/ia/g, 'iya').replace(/ew/g, 'yu').replace(/h(?![aeiouy])/g, '');
    const build = (dropR, silentE) => {
      let t = silentE ? s.replace(/([^aeiou])e$/, '$1') : s;
      if (dropR) t = t.replace(/r(?![aeiouyw])/g, '');
      const tok = t.match(/[yw][aeiou]|[a-zA-Z]/g) || [];
      const V = x => x !== undefined && x in FL_V;
      const syl = [];
      const close = k => { const last = syl[syl.length - 1]; if (last && last[2] === 0 && last[1] !== 18) { last[2] = k; return true; } return false; };
      for (let i = 0; i < tok.length; i++) {
        const a = tok[i], b = tok[i + 1];
        if (V(a)) { syl.push([11, FL_V[a], 0]); continue; }
        if (V(b)) {
          if (a === 'l' && syl.length) close(8);
          const v = a === 'S' && !/^[yi]/.test(b) ? { a: 2, e: 7, o: 12, u: 17 }[b] ?? FL_V[b] : FL_V[b];
          syl.push([FL_ON[a] ?? 11, v, 0]); i++; continue;
        }
        if (a === 'n' && close(4)) continue;
        if (a === 'm' && close(16)) continue;
        if (a === 'N' && close(21)) continue;
        if (a === 'l' && b === 'm' && !V(tok[i + 2]) && close(8)) { syl.push([5, 18, 16]); i++; continue; }
        if (a === 'l' && close(8)) continue;
        if (a === 'r' && b === 'l') { syl.push([5, 18, 8]); continue; }
        if (a === 'k' && b === 's' && close(1)) continue;
        if (a === 'w' || a === 'y') { syl.push([11, a === 'w' ? 13 : 20, 0]); continue; }
        if (b === undefined && 'ptk'.includes(a) && /^[aeiou]$/.test(tok[i - 1] || '') && syl.length === 1 && close({ p: 17, t: 19, k: 1 }[a])) continue;
        syl.push([FL_ON[a] ?? 11, a === 'c' || a === 'j' || a === 'S' ? 20 : 18, 0]);
      }
      return syl.map(x => join(...x)).join('');
    };
    return [...new Set([build(false, false), build(true, false), build(false, true), build(true, true)])].filter(Boolean);
  }

  // ── Names that are always offered first ────────────────────────────
  const TITLES = {
    kimilsong: '김일성', kimilsung: '김일성', kimjongil: '김정일', kimjongun: '김정은', kimjungeun: '김정은', kimjongsuk: '김정숙',
    wonsunim: '원수님', janggunim: '장군님', janggunnim: '장군님', changgunnim: '장군님', suryongnim: '수령님', suryeongnim: '수령님', suryungnim: '수령님',
  };

  // ── The engine ─────────────────────────────────────────────────────
  const LEVEL = 65; // 'A'
  const plain = s => s.replace(/ŏ/g, 'o').replace(/ŭ/g, 'u');
  const LEADERS = [...new Set(Object.values(TITLES))];
  const weightOf = ch => (ch.charCodeAt(0) - LEVEL) / 2.6;
  const levelOf = f => {
    const g = f > 1500 ? 1500 + Math.log(f / 1500) * 400 : f; // subject labels would otherwise swamp real text
    return String.fromCharCode(LEVEL + Math.min(30, Math.round(Math.log(g + 1) * 2.6)));
  };
  const EXACT = 1.7; // how much one unit of spelling mismatch costs

  class Engine {
    constructor(text) {
      const syl = text.slice(0, text.indexOf('\n'));
      this.body = text.slice(syl.length); // starts with '\n'
      if (!this.body.endsWith('\n')) this.body += '\n';
      this.syl = new Map();
      for (const m of syl.matchAll(/([A-_])([가-힣]+)/g)) for (const c of m[2]) this.syl.set(c, weightOf(m[1]));
      this.formCache = new Map();
      this.memory = { picks: {}, pairs: {} };
      this.own = new Map();
      this.cache = new Map();
    }

    // Binary search for the first line whose key is >= `key`; returns its offset
    seek(key) {
      const b = this.body;
      let lo = 0, hi = b.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const start = b.lastIndexOf('\n', mid - 1 < 0 ? 0 : mid - 1) + 1;
        const end = b.indexOf('\n', start);
        if (start >= b.length) { hi = mid; continue; }
        if (this.lineKey(start, end) < key) lo = end + 1 > lo ? end + 1 : lo + 1;
        else hi = start > lo ? start - 1 : lo;
        if (start <= 1 && lo <= 1) break;
      }
      let s = b.lastIndexOf('\n', Math.max(0, Math.min(lo, b.length - 1) - 1)) + 1;
      while (s > 1 && this.lineKey(s, b.indexOf('\n', s)) >= key) s = b.lastIndexOf('\n', s - 2) + 1;
      while (s < b.length && this.lineKey(s, b.indexOf('\n', s)) < key) s = b.indexOf('\n', s) + 1;
      return s;
    }
    lineKey(start, end) {
      let e = start;
      while (e < end && this.body.charCodeAt(e) >= 97) e++;
      return this.body.slice(start, e);
    }
    /** Dictionary words for a sound key: [[word, weight], …] */
    lookup(key) {
      if (!key) return [];
      const hit = this.cache.get(key);
      if (hit) return hit;
      const s = this.seek(key), e = this.body.indexOf('\n', s);
      const out = [];
      if (s < this.body.length && this.lineKey(s, e) === key)
        for (const m of this.body.slice(s + key.length, e).matchAll(/([A-_])(!?)([가-힣]+)/g)) out.push([m[3], weightOf(m[1]), !!m[2]]);
      const own = this.own.get(key);
      if (own) for (const w of own) out.push([w, 6]);
      if (this.cache.size > 6000) this.cache.clear();
      this.cache.set(key, out);
      return out;
    }
    has(word) { return this.lookup(keyOf(word)).find(x => x[0] === word) || null; }

    // Words that begin with what has been typed so far
    complete(q, limit) {
      const key = fold(q, false);
      if (key.length < 3) return [];
      const out = [];
      let s = this.seek(key), lines = 0;
      while (s < this.body.length && lines++ < 2500) {
        const e = this.body.indexOf('\n', s);
        if (!this.body.startsWith(key, s)) break;
        const k = this.lineKey(s, e);
        if (k !== key) for (const m of this.body.slice(s + k.length, e).matchAll(/([A-_])([가-힣]+)/g)) {
          const w = weightOf(m[1]);
          if (w >= 2.2) out.push([m[2], w - (k.length - key.length) * 0.3]);
        }
        s = e + 1;
      }
      out.sort((a, b) => b[1] - a[1]);
      const good = [];
      for (const [w, sc] of out.slice(0, 60)) {
        const c = matchCost(w, q, true);
        if (c < 1.2) good.push([w, sc - c * EXACT]);
        if (good.length >= limit * 2) break;
      }
      return good.sort((a, b) => b[1] - a[1]).slice(0, limit);
    }

    inflect(q) {
      const best = new Map(), seen = new Set(), target = fold(q);
      for (let i = q.length; i >= 1; i--) {
        for (const [stem, w0, adj] of this.lookup('{' + fold(q.slice(0, i)))) {
          const v = { stem, w: w0, adj };
          if (seen.has(stem)) continue;
          seen.add(stem);
          let f = this.formCache.get(stem);
          if (!f) {
            f = forms(v.stem, v.adj).map(([w, x]) => [w, x, keyOf(w)]);
            if (this.formCache.size > 1500) this.formCache.clear();
            this.formCache.set(stem, f);
          }
          for (const [w, x, k] of f) {
            if (k !== target) continue;
            const c = matchCost(w, q);
            if (c === Infinity) continue;
            const sc = v.w * 0.55 + x - 0.4 - c * EXACT;
            if (!(best.get(w)?.score >= sc)) best.set(w, { word: w, score: sc, kind: 'form', base: v.stem + '다' });
          }
        }
      }
      return [...best.values()];
    }

    /** How much likelier 의 is than 에 after a word, going by real texts: 조선의 but 새벽에. */
    leansUi(word) {
      if (LEADERS.some(name => word.endsWith(name))) return 1;
      for (let i = 0; i < word.length && (i === 0 || word.length - i >= 2); i++) {
        const ui = this.has(word.slice(i) + '의'), e = this.has(word.slice(i) + '에');
        if (ui || e) return Math.max(-1.5, Math.min(1.5, (ui ? ui[1] : 0) - (e ? e[1] : 0) - SAID_E));
      }
      return -0.5;
    }

    /** Split longer input into dictionary words, verb forms and particles. */
    segment(q, keep = 4) {
      const n = q.length;
      const at = Array.from({ length: n + 1 }, () => []);
      at[0] = [{ word: '', score: 0, parts: 0, tail: '' }];
      const push = (p, x) => {
        const a = at[p], same = a.findIndex(y => y.word === x.word);
        if (same >= 0) { if (a[same].score < x.score) a[same] = x; } else a.push(x);
        a.sort((m, l) => l.score - m.score);
        if (a.length > keep) a.length = keep;
      };
      for (let i = 0; i < n; i++) {
        if (!at[i].length) continue;
        for (let j = Math.min(n, i + 18); j > i; j--) {
          if (i === 0 && j === n) continue;
          const raw = q.slice(i, j), title = TITLES[plain(raw)];
          // The leaders' names come first here too: 김일성동지, never 기밀성동지
          if (title) for (const p of at[i]) push(j, { word: p.word + title, score: p.score + 6, parts: p.parts + 1, tail: title });
          const tries = [raw];
          if (/^[nmrl]/.test(q.slice(j))) {
            if (raw.endsWith('ng')) tries.push(raw.slice(0, -2) + 'k');
            else if (raw.endsWith('m')) tries.push(raw.slice(0, -1) + 'p');
            else if (raw.endsWith('n')) tries.push(raw.slice(0, -1) + 't');
          }
          for (const r of tries) {
            const key = fold(r), bend = r === raw ? 0 : 0.2;
            const words = this.lookup(key);
            let taken = 0;
            for (const [w, f] of words) {
              if (w.length === 1 && raw.length < 3 && n - raw.length > 0) continue;
              const c = matchCost(w, r);
              if (c > 1.2) continue;
              if (++taken > 8) break;
              const own = Math.min(f, 5.5) * 0.7 - (w.length === 1 ? 2.2 : 0) - (c + bend) * EXACT;
              for (const p of at[i]) push(j, { word: p.word + w, score: p.score + own - (p.parts ? 3 : 0), parts: p.parts + 1, tail: w });
            }
            if (i > 0) for (const [pt, c] of particlesFor(r, key)) {
              if (c > 1.2) continue;
              const [when, wt] = PARTICLES[pt];
              for (const p of at[i]) {
                if (!p.tail || p.tail === '+') continue;
                const closed = lastOf(p.word)[2] !== 0;
                if ((when === 1 && !closed) || (when === 2 && closed)) continue;
                if (pt[0] === '으' && lastOf(p.word)[2] === 8) continue;
                push(j, { word: p.word + pt, score: p.score + wt - 1 - (c + bend) * EXACT, parts: p.parts + 0.5, tail: '+' });
              }
            }
          }
          if (i > 0 && j === n && n - i >= 4) for (const f of this.inflect(raw).sort((a, b) => b.score - a.score).slice(0, 3))
            for (const p of at[i]) push(j, { word: p.word + f.word, score: p.score + f.score * 0.8 - 2.8, parts: p.parts + 1, tail: '+' });
        }
      }
      return at[n].map(x => ({ word: x.word, score: x.score, parts: x.parts, kind: 'compound' }));
    }

    /** Beam search over syllables, for words nobody has listed. */
    spell(q, limit = 12) {
      if (!Engine.pairIndex) {
        const ix = (Engine.pairIndex = new Map());
        for (let k = 0; k < 28; k++) for (let o = 0; o < 19; o++) for (const [s, c] of pairSpellings(k, o, false)) {
          if (c > 0.9) continue;
          const a = ix.get(s); if (a) a.push([k, o, c]); else ix.set(s, [[k, o, c]]);
        }
        Engine.vowIndex = new Map();
        VOWEL_ALT.forEach((l, v) => l.forEach(([s, c]) => { const a = Engine.vowIndex.get(s); if (a) a.push([v, c]); else Engine.vowIndex.set(s, [[v, c]]); }));
      }
      const n = q.length, width = 26;
      const beams = Array.from({ length: n + 1 }, () => []);
      const lp = (c, v, k) => this.syl.get(join(c, v, k));
      const vowels = (p, text, score, c) => {
        for (let l = 1; l <= 3; l++) for (const [v, cost] of Engine.vowIndex.get(q.slice(p, p + l)) || []) {
          if (p + l > n) continue;
          beams[p + l].push([text, score - cost * EXACT, c, v]);
        }
      };
      for (let o = 0; o < 19; o++) for (const [s, c] of firstList(o)) if (c < 0.9 && q.startsWith(s)) vowels(s.length, '', -c * EXACT, o);
      const done = [];
      for (let p = 1; p <= n; p++) {
        const b = beams[p].sort((a, z) => z[1] - a[1]).slice(0, width);
        for (const [text, score, c, v] of b) {
          for (let k = 0; k < 28; k++) for (const [s, cost] of codaList(k)) if (p + s.length === n && q.endsWith(s)) {
            const w = lp(c, v, k);
            if (w !== undefined) done.push([text + join(c, v, k), score + (w - 6) * 0.8 - cost * EXACT - (REP[k] && ![1, 4, 8, 16, 17, 19, 21].includes(k) ? 0.6 : 0)]);
          }
          for (let l = 0; l <= 6 && p + l < n; l++) for (const [k, o, cost] of Engine.pairIndex.get(q.slice(p, p + l)) || []) {
            const w = lp(c, v, k);
            if (w !== undefined) vowels(p + l, text + join(c, v, k), score + (w - 6) * 0.8 - cost * EXACT - (k === 0 ? 0 : 0.3), o);
          }
        }
      }
      const best = new Map();
      for (const [w, s] of done) if (!(best.get(w) >= s)) best.set(w, s);
      return [...best].sort((a, z) => z[1] - a[1]).slice(0, limit).map(([word, score]) => ({ word, score: score - 20, kind: 'guess' }));
    }

    /** Main entry. `prev` is the word before the cursor; `loans` maps English to Chosongul. */
    suggest(typed, { limit = 30, prev = '', attached = false, foreign = false, loans = null } = {}) {
      const q = clean(typed);
      if (!q) return [];
      const all = new Map();
      const add = x => { const y = all.get(x.word); if (!y || y.score < x.score) all.set(x.word, { ...x, kind: y && y.kind === 'word' ? 'word' : x.kind, base: x.base || (y && y.base) }); };

      const direct = (raw, fine) => {
        const key = fold(raw);
        for (const [w, f] of this.lookup(key)) {
          const c = matchCost(w, raw);
          if (c !== Infinity) add({ word: w, score: f - (c + fine) * EXACT, kind: this.isOwn(key, w) ? 'own' : 'word' });
        }
      };
      direct(q, 0);
      if (q.endsWith('e') && !foreign) for (const [w, f] of this.lookup(fold(asUi(q)))) {
        const c = w.length > 1 && w.endsWith('의') ? matchCost(w, asUi(q)) : Infinity;
        if (c !== Infinity) add({ word: w, score: f - SAID_E - c * EXACT, kind: 'word' });
      }
      // 좋아 typed letter by letter, 같이 typed "kathi", and old English "u" for ŏ (Chosun)
      if (/[aeiouŏŭ]h[aeiouŏŭ]/.test(q)) direct(q.replace(/([aeiouŏŭ])h([aeiouŏŭ])/, '$1$2'), 0.5);
      if (/[^k]th?i|di/.test(q)) direct(q.replace(/thi|ti/g, 'chi').replace(/di/g, 'ji'), 0.4);
      for (let i = q.indexOf('u'), t = 0; i >= 0 && t < 4 && !foreign; i = q.indexOf('u', i + 1), t++)
        if (!'eoy'.includes(q[i - 1] || ' ') && !'i'.includes(q[i + 1] || ' ')) direct(q.slice(0, i) + 'ŏ' + q.slice(i + 1), 0.95);

      if (!foreign) for (const f of this.inflect(q)) add(f);
      if (q.length >= 5 && !foreign) {
        // A real word or verb form beats a string of short ones that happens to sound alike
        const solid = [...all.values()].some(x => x.score > 1);
        for (const s of this.segment(q)) add(solid && s.parts >= 2 ? { ...s, score: s.score - (s.parts - 1) * 2.5 } : s);
      }

      // Every 에 that is offered brings its 의 along, next to it
      if (q.endsWith('e') && !foreign) for (const x of [...all.values()]) if (x.word.length > 1 && x.word.endsWith('에')) {
        const stem = x.word.slice(0, -1), y = all.get(stem + '의');
        all.set(stem + '의', { ...x, ...y, word: stem + '의', score: x.score + this.leansUi(stem) });
      }

      // Typed straight after a word: 조선 + "un" is most likely the particle 은
      if (attached && prev && !foreign) for (const [p, c] of particlesFor(q)) {
        if (c === Infinity || !follows(p, prev)) continue;
        add({ word: p, score: 7.5 - c * EXACT, kind: 'word' });
      }
      if (q === 'e' && !foreign && all.has('에')) { all.delete('의'); add({ word: '의', score: all.get('에').score + (prev ? this.leansUi(prev) : -SAID_E), kind: 'word' }); }

      const known = all.size;
      if (!foreign) for (const [w, s] of this.complete(q, 4)) if (!all.has(w)) add({ word: w, score: s - 1.6, kind: 'more' });

      for (const x of all.values()) {
        // 의 or 에 depends on the word before, so a habit counts only after that same word (below)
        const mine = !(q === 'e' && /^[의에]$/.test(x.word)) && this.memory.picks[fold(q)]?.[x.word];
        if (mine) { x.score += 2.2 + Math.log2(mine + 1) * 0.7; if (x.kind === 'more') { x.kind = 'form'; x.score += 3; } }
        const pair = prev && this.memory.pairs[prev]?.[x.word];
        if (pair) x.score += 1.2 + Math.log2(pair + 1) * 0.6;
      }
      let out = [...all.values()].sort((a, b) => b.score - a.score);
      // Completions never push aside something that already matches in full
      if (known) { const lead = out.findIndex(x => x.kind !== 'more'); if (lead > 0) out.unshift(...out.splice(lead, 1)); }

      const top = TITLES[plain(q)];
      if (top) { out = out.filter(x => x.word !== top); out.unshift({ word: top, score: 99, kind: 'title' }); }

      if (foreign) {
        const raw = typed.toLowerCase().replace(/[^a-z]/g, '');
        const lead = [...((loans && loans(raw)) || []).map(w => ({ word: w, score: 60, kind: 'loan' })), ...loanword(raw).map(w => ({ word: w, score: 50, kind: 'sound' }))];
        const got = new Set(lead.map(x => x.word));
        out = [...lead.filter((x, i) => lead.findIndex(y => y.word === x.word) === i), ...out.filter(x => !got.has(x.word))];
      }
      if (out.length < limit) {
        const got = new Set(out.map(x => x.word));
        for (const g of this.spell(q, Math.min(14, limit - out.length))) if (!got.has(g.word)) out.push(g);
      }
      return out.slice(0, limit);
    }

    // ── Learning ──
    learn(typed, word, prev) {
      const q = fold(clean(typed));
      if (q) { const p = (this.memory.picks[q] ||= {}); p[word] = (p[word] || 0) + 1; }
      if (prev) { const p = (this.memory.pairs[prev] ||= {}); p[word] = (p[word] || 0) + 1; }
      for (const [name, cap] of [['picks', 3000], ['pairs', 3000]]) {
        const ks = Object.keys(this.memory[name]);
        if (ks.length > cap) for (const k of ks.slice(0, ks.length - cap)) delete this.memory[name][k];
      }
    }
    setOwnWords(list) {
      this.own.clear(); this.cache.clear();
      for (const { word, reading } of list) {
        if (!/^[가-힣]+$/.test(word)) continue;
        for (const k of new Set([keyOf(word), reading ? fold(clean(reading)) : ''])) if (k) this.own.set(k, [...(this.own.get(k) || []), word]);
      }
      this.ownReadings = new Map(list.filter(x => x.reading).map(x => [clean(x.reading), x.word]));
    }
    isOwn(key, w) { return !!this.own.get(key)?.includes(w); }
  }

  return { Engine, fold, clean, romanize, romanizeRun, keyOf, matchCost, forms, stemShapes, stemKeys, loanword, levelOf, isSyl };
});
