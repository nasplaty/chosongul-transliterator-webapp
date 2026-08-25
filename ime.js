/**
 * ime.js — Saebyok Frontend Engine  (JSON edition — no WASM required)
 *
 * Architecture:
 *  1. KP_Rules (JS port) — reverse_parse() reconstructs Chosongul candidates
 *     from a roman-typed string, including assimilation reversal.
 *  2. JSON DB index — db.json is fetched once and cached in IndexedDB.
 *     Lookup: dbIndex[romanKey] → [[word, freq], ...]  (pre-sorted by freq)
 *  3. IME Controller — intercepts Space keypress, runs the pipeline, displays
 *     a numbered candidate box, and confirms Chosongul on 1–0 keypress.
 */

// ═══════════════════════════════════════════════════════════════════
// SECTION 1 — KP_Rules (JavaScript port)
// ═══════════════════════════════════════════════════════════════════

const CHO_LIST = [
  ['g','k'],['kk'],['n'],['d','t'],['tt'],['r','l'],['m'],
  ['b','p'],['pp'],['s'],['ss'],[''],['j','ch','z'],['jj','tch'],
  ['ch','chh'],['k','kh'],['t','th'],['p','ph'],['h']
];
const JUNG_LIST = [
  ['a'],['ae'],['ya'],['yae'],['o','eo'],['e'],['yo','yeo'],
  ['ye'],['o'],['wa'],['wae'],['oe','oi'],['yo'],['u'],
  ['wo'],['we'],['wi','ui'],['yu'],['u','eu'],['ui', 'e'],['i']
];
const JONG_LIST = [
  [''],['k','g'],['kk'],['k','ks'],['n'],['n','nj','j'],['n','nh','h'],
  ['d','t'],['l','r'],['l','lg','lk','k','g'],['l','lm','m'],['l','lb','p','b'],
  ['l','ls','s'],['l','lt','t','d'],['l','lp','p'],['l','lh','h'],['m'],
  ['p','b'],['p','ps','s'],['s','t'],['ss','t'],['ng'],
  ['j','z','t'],['ch','t'],['k','kh'],['t','th'],['p','ph'],['h','t']
];

const MR_CHO_OVERRIDES = { 0:'k', 3:'t', 7:'p', 12:'ch' };

// Foreign sound → Korean approximation map (longest-match first)
const FOREIGN_MAP = [
  ['th','t'],['ph','p'],['f','p'],['v','b'],['z','j'],['x','ks'],['q','k']
];

// Build inverse maps once at module load
function buildInverseMaps() {
  const choInv  = new Map();
  const jungInv = new Map();
  const jongInv = new Map();

  CHO_LIST.forEach((variants, i) =>
    variants.forEach(v => {
      if (!choInv.has(v)) choInv.set(v, new Set());
      choInv.get(v).add(i);
    })
  );
  JUNG_LIST.forEach((variants, i) =>
    variants.forEach(v => {
      if (!jungInv.has(v)) jungInv.set(v, new Set());
      jungInv.get(v).add(i);
    })
  );
  JONG_LIST.forEach((variants, i) =>
    variants.forEach(v => {
      if (!jongInv.has(v)) jongInv.set(v, new Set());
      jongInv.get(v).add(i);
    })
  );

  const choMax  = Math.max(...[...choInv.keys()].filter(k=>k).map(k=>k.length), 0);
  const jungMax = Math.max(...[...jungInv.keys()].map(k=>k.length), 0);
  const jongMax = Math.max(...[...jongInv.keys()].filter(k=>k).map(k=>k.length), 0);

  return { choInv, jungInv, jongInv, choMax, jungMax, jongMax };
}

const MAPS = buildInverseMaps();

/** Convert (cho, jung, jong) index triple to a Chosongul character, or null if invalid. */
function syllableToChar(cho, jung, jong) {
  const code = 44032 + cho * 588 + jung * 28 + jong;
  return (code >= 44032 && code <= 55203) ? String.fromCodePoint(code) : null;
}

/** Recursive syllable parser — fills `out` with complete Chosongul strings.
 *
 *  Safety guarantees:
 *    • Hard result cap (maxResults): stops as soon as enough candidates found.
 *    • Wall-clock time budget (deadline): self-aborts after PARSE_BUDGET_MS ms
 *      so the main thread is never blocked longer than one animation frame,
 *      regardless of input length. The `deadline` object is shared by reference
 *      across all recursive calls so the check is O(1).
 */
function parseIntoChosongul(s, pos, currentSyllables, out, maxResults, deadline) {
  if (out.size >= maxResults) return;
  if (performance.now() > deadline.t) return; // time-budget exceeded — abort branch

  if (pos === s.length) {
    if (currentSyllables.length > 0) {
      const chars = currentSyllables.map(([c,j,k]) => syllableToChar(c,j,k));
      if (chars.every(Boolean)) out.add(chars.join(''));
    }
    return;
  }

  const { choInv, jungInv, jongInv, choMax, jungMax, jongMax } = MAPS;

  for (let choLen = choMax; choLen >= 0; choLen--) {
    const choStr = s.slice(pos, pos + choLen);
    let choIndices;
    if (choLen === 0) {
      choIndices = new Set([11]); // ㅇ silent initial
    } else if (choInv.has(choStr)) {
      choIndices = choInv.get(choStr);
    } else {
      continue;
    }

    const afterCho = pos + choLen;

    for (let jungLen = jungMax; jungLen >= 1; jungLen--) {
      const jungStr = s.slice(afterCho, afterCho + jungLen);
      if (!jungInv.has(jungStr)) continue;
      const jungIndices = jungInv.get(jungStr);
      const afterJung = afterCho + jungLen;

      for (let jongLen = jongMax; jongLen >= 0; jongLen--) {
        const jongStr = s.slice(afterJung, afterJung + jongLen);
        let jongIndices;
        if (jongLen === 0) {
          jongIndices = new Set([0]);
        } else if (jongInv.has(jongStr)) {
          jongIndices = new Set(jongInv.get(jongStr));
        } else {
          continue;
        }

        const afterJong = afterJung + jongLen;
        const nextChar = s[afterJong];
        
        // Phonological Assimilation Reverse Mapping
        if (nextChar === 'n' || nextChar === 'm') {
          if (jongStr === 'm') {
            jongIndices.add(17); // ㅂ
            jongIndices.add(26); // ㅍ
          } else if (jongStr === 'n') {
            jongIndices.add(7);  // ㄷ
            jongIndices.add(19); // ㅅ
            jongIndices.add(20); // ㅆ
            jongIndices.add(22); // ㅈ
            jongIndices.add(23); // ㅊ
            jongIndices.add(25); // ㅌ
            jongIndices.add(27); // ㅎ
          } else if (jongStr === 'ng') {
            jongIndices.add(1);  // ㄱ
            jongIndices.add(2);  // ㄲ
            jongIndices.add(24); // ㅋ
          }
        } else if (nextChar === 'l' || nextChar === 'r') {
          if (jongStr === 'l' || jongStr === 'r') {
            jongIndices.add(4); // ㄴ
          }
        }

        for (const ci of choIndices) {
          for (const ji of jungIndices) {
            for (const ki of jongIndices) {
              parseIntoChosongul(
                s, afterJong,
                [...currentSyllables, [ci, ji, ki]],
                out, maxResults, deadline
              );
              if (out.size >= maxResults) return;
              if (performance.now() > deadline.t) return;
            }
          }
        }
      }
    }
  }
}

// Maximum ms the recursive parser is allowed to run per call.
const PARSE_BUDGET_MS = 40;

// Input length beyond which the combinatorial parser is skipped entirely.
const PARSE_MAX_INPUT_LEN = 18;

/** Generate all possible Chosongul words for a typed roman string. */
function reverseParse(typedRoman, maxResults = 500) {
  const s = typedRoman.toLowerCase().replace(/[^a-z]/g, '');
  if (!s) return new Set();

  // ── Long-input fast path ────────────────────────────────────────────
  if (s.length > PARSE_MAX_INPUT_LEN) return new Set();

  // Generate reverse-assimilation string variants
  const variants = new Set([s]);

  for (let i = 0; i < s.length - 1; i++) {
    if (s.slice(i, i+2) === 'll' || s.slice(i, i+2) === 'lr') {
      variants.add(s.slice(0,i) + 'nr' + s.slice(i+2));
      variants.add(s.slice(0,i) + 'nl' + s.slice(i+2));
    }
  }
  if (s.includes('ngm')) variants.add(s.replace('ngm', 'km'));
  if (s.includes('ngn')) variants.add(s.replace('ngn', 'kn'));
  if (s.includes('mm'))  variants.add(s.replace('mm',  'pm'));
  if (s.includes('mn'))  variants.add(s.replace('mn',  'pn'));
  if (s.includes('nm'))  variants.add(s.replace('nm',  'tm'));
  if (s.includes('nn'))  variants.add(s.replace('nn',  'tn'));
  if (s.includes('ss'))  variants.add(s.replace('ss',  'ts'));
  
  // H-coda aspiration reverse mapping
  if (s.includes('kh'))  variants.add(s.replace('kh',  'hk'));
  if (s.includes('th'))  variants.add(s.replace('th',  'ht'));
  if (s.includes('ph'))  variants.add(s.replace('ph',  'hp'));
  if (s.includes('ch'))  variants.add(s.replace('ch',  'hj'));
  if (s.includes('tch')) variants.add(s.replace('tch', 'hj'));

  // Silent 'H' (ㅎ dropping) reverse mapping — only add ONE variant per
  // sequence (the first match) to keep the variant set bounded.
  // Previously this could add ~38 variants for long inputs.
  const droppedH = [
    'oa', 'ou', 'oe', 'oi', 'oo',
    'aa', 'au', 'ae', 'ai', 'ao',
    'ea', 'eu', 'ee', 'ei', 'eo',
    'ua', 'uu', 'ue', 'ui', 'uo',
    'ia', 'iu', 'ie', 'ii', 'io',
    'na', 'nu', 'ne', 'ni', 'no',
    'ra', 'ru', 're', 'ri', 'ro',
    'la', 'lu', 'le', 'li', 'lo'
  ];
  for (const seq of droppedH) {
    if (s.includes(seq)) {
      variants.add(s.replace(seq, seq[0] + 'h' + seq[1]));
    }
  }

  const candidates = new Set();
  const deadline = { t: performance.now() + PARSE_BUDGET_MS };

  for (const variant of variants) {
    parseIntoChosongul(variant, 0, [], candidates, maxResults, deadline);
    if (candidates.size >= maxResults) break;
    if (performance.now() > deadline.t) break; // budget exhausted across variants
  }
  return candidates;
}

/** Get the single canonical roman key for a Chosongul word. */
function getCanonicalRomanKey(word, style = 'kp') {
  let parts = [];
  for (const char of word) {
    const code = char.codePointAt(0);
    if (code >= 44032 && code <= 55203) {
      const offset  = code - 44032;
      const choIdx  = Math.floor(offset / 588);
      const jungIdx = Math.floor((offset % 588) / 28);
      const jongIdx = offset % 28;
      const cho  = (style === 'mr' && MR_CHO_OVERRIDES[choIdx] != null)
                   ? MR_CHO_OVERRIDES[choIdx] : CHO_LIST[choIdx][0];
      const jung = JUNG_LIST[jungIdx][0];
      const jong = JONG_LIST[jongIdx][0];
      parts.push(cho + jung + jong);
    } else {
      parts.push(char);
    }
  }
  let raw = parts.join('');
  raw = raw.replace(/nr/g, 'll').replace(/nl/g, 'll');
  raw = raw.replace(/km/g, 'ngm').replace(/kn/g, 'ngn');
  raw = raw.replace(/pm/g, 'mm').replace(/pn/g, 'mn');
  raw = raw.replace(/tm/g, 'nm').replace(/tn/g, 'nn');
  return raw.toLowerCase().replace(/[^a-z]/g, '');
}

/** Transcribe foreign-sound roman text to Korean phoneme approximation. */
function transcribeForeign(text) {
  let s = text.toLowerCase().replace(/[^a-z]/g, '');
  for (const [from, to] of FOREIGN_MAP) s = s.split(from).join(to);
  return s;
}

// ═══════════════════════════════════════════════════════════════════
// SECTION 1b — Foreign Loanword Syllabifier
// Converts transcribed roman phonemes → Chosongul using Korean loanword
// phonological rules. 
// ═══════════════════════════════════════════════════════════════════
 
const FL_CHO = {
  b:7,  d:3,  g:0,  h:18, j:12, ch:14, k:15,
  l:5,  r:5,  m:6,  n:2,  p:17, s:9,   sh:9,
  t:16, ng:11, '':11          // '' = null onset (ㅇ placeholder)
};
 
const FL_JUNG = {
  a:0,  ae:1, e:5,  i:20, o:8,  u:13, eu:18,  // basic
  ya:2, ye:7, yo:12, yu:17,                    // y-glide
  wa:9, we:15, wi:16, wo:14, oe:11             // w-glide
};

/**
 * Tokenise a (post-foreign-map) roman string into phoneme tokens.
 * Handles digraphs ng / ch / sh, then merges w/y + following vowel
 * into compound vowel tokens (wa, ye, …).
 */
function tokenizeForeignPhonemes(s) {
  const SIMPLE_V = new Set(['a','e','i','o','u']);
  const raw = [];
  let i = 0;
  while (i < s.length) {
    const di = s.slice(i, i + 2);
    if (di === 'ng' || di === 'ch' || di === 'sh') {
      raw.push(di); i += 2;
    } else {
      raw.push(s[i]); i++;
    }
  }
  // Merge w/y + following simple vowel into one compound token
  const merged = [];
  for (let k = 0; k < raw.length; k++) {
    if ((raw[k] === 'w' || raw[k] === 'y') &&
        k + 1 < raw.length && SIMPLE_V.has(raw[k + 1])) {
      merged.push(raw[k] + raw[k + 1]);
      k++;
    } else {
      merged.push(raw[k]);
    }
  }
  return merged;
}

/**
 * Convert foreign phoneme roman text → Chosongul string.
 */
function foreignSyllabify(romanText) {
  if (!romanText) return '';

  // Collapse doubled consonants so e.g. "pijja" (pizza) → "pija"
  // Doubled vowels are kept (aa, oo are meaningful in some languages)
  const deduped = romanText.replace(/([bcdfghjklmnpqrstvwxyz])\1+/g, '$1');
  const tokens  = tokenizeForeignPhonemes(deduped);

  const isVow = t => (t in FL_JUNG) || (t.length === 1 && 'aeiou'.includes(t));

  const chars = [];
  let j = 0;
  while (j < tokens.length) {
    const tok = tokens[j];
    let onset, vowel;

    if (isVow(tok)) {
      // Bare vowel — null onset (ㅇ)
      onset = ''; vowel = tok; j++;
    } else if (j + 1 < tokens.length && isVow(tokens[j + 1])) {
      // Consonant + Vowel: normal CV syllable
      onset = tok; vowel = tokens[j + 1]; j += 2;
    } else {
      // Consonant before consonant or at end: insert ㅡ
      onset = tok; vowel = 'eu'; j++;
    }

    const cho  = FL_CHO[onset] ?? FL_CHO[''];
    const jung = FL_JUNG[vowel];
    if (jung === undefined) continue; // unmappable — skip
    const ch = syllableToChar(cho, jung, 0); // jong=0: always open syllable
    if (ch) chars.push(ch);
  }

  return chars.join('');
}

// ═══════════════════════════════════════════════════════════════════
// SECTION 2 — Stemming Helpers
// ═══════════════════════════════════════════════════════════════════

/** Drops the final consonant (JONG) from a Chosongul character, if any. */
function stripJong(char) {
  const code = char.codePointAt(0);
  if (code >= 44032 && code <= 55203) {
    const offset = code - 44032;
    const jongIdx = offset % 28;
    if (jongIdx > 0) {
      const baseCode = code - jongIdx;
      return { baseChar: String.fromCodePoint(baseCode), jongIdx };
    }
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════════
// SECTION 3 — JSON DB loader with IndexedDB caching
// ═══════════════════════════════════════════════════════════════════

const DB_JSON_URL = 'db.json?v=11';
const IDB_NAME    = 'choson-ime-v20';
const IDB_STORE   = 'cache';
const IDB_DB_KEY  = 'db.json';

let dbIndex = null;
let validPrefixes = new Set(); // Object: romanKey → [[word, freq], ...]

function openIDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = e => e.target.result.createObjectStore(IDB_STORE);
    req.onsuccess  = e => resolve(e.target.result);
    req.onerror    = e => reject(e.target.error);
  });
}

function idbGet(idb, key) {
  return new Promise((resolve, reject) => {
    const req = idb.transaction(IDB_STORE, 'readonly')
                   .objectStore(IDB_STORE).get(key);
    req.onsuccess = e => resolve(e.target.result);
    req.onerror   = e => reject(e.target.error);
  });
}

function idbPut(idb, key, value) {
  return new Promise((resolve, reject) => {
    const req = idb.transaction(IDB_STORE, 'readwrite')
                   .objectStore(IDB_STORE).put(value, key);
    req.onsuccess = () => resolve();
    req.onerror   = e => reject(e.target.error);
  });
}

async function loadDB() {
  setDbStatus('loading', 'Loading DB…');

  let idb;
  try { idb = await openIDB(); } catch { idb = null; }

  // Try IndexedDB cache first
  if (idb) {
    try {
      const cached = await idbGet(idb, IDB_DB_KEY);
      if (cached) {
        dbIndex = JSON.parse(cached);
        const keys = Object.keys(dbIndex).length;
        setDbStatus('ready', `DB ready (${keys.toLocaleString()} keys, cached)`);
        console.log('[IME] DB loaded from IndexedDB cache, keys:', keys);
        return;
      }
    } catch (e) {
      console.warn('[IME] IndexedDB read failed, fetching fresh:', e);
    }
  }

  // Fetch from server
  setDbStatus('loading', 'Downloading DB…');
  const resp = await fetch(DB_JSON_URL);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching db.json`);

  const text = await resp.text();
  try {
    dbIndex = JSON.parse(text);
  } catch (parseErr) {
    const sizeMb = (new Blob([text]).size / 1024 / 1024).toFixed(1);
    throw new Error(`DB parse failed (${sizeMb} MB received). Device may be low on memory.`);
  }

  // Build valid prefix set
  validPrefixes.clear();
  for (const key in dbIndex) {
    for (const [w] of dbIndex[key]) {
      for(let i=1; i<=w.length; i++) validPrefixes.add(w.slice(0,i));
    }
  }

  const keys   = Object.keys(dbIndex).length;
  const sizeMb = (new Blob([text]).size / 1024 / 1024).toFixed(2);
  setDbStatus('ready', `DB ready (${keys.toLocaleString()} keys)`);
  const dbSizeLabel = document.getElementById('db-size-label');
  if (dbSizeLabel) dbSizeLabel.textContent = `DB: ${sizeMb} MB`;
  console.log('[IME] DB fetched from server, keys:', keys, 'size:', sizeMb, 'MB');

  // Cache in IndexedDB for next load
  if (idb) {
    try { await idbPut(idb, IDB_DB_KEY, text); }
    catch (e) { console.warn('[IME] IndexedDB write failed:', e); }
  }
}

// ═══════════════════════════════════════════════════════════════════
// SECTION 3 — Query engine
// ═══════════════════════════════════════════════════════════════════

// KPS 9566 valid Chosongul syllable set filter
const VALID_CHOSONGUL_CHARS = new Set("가각간갇갈갉갊감갑값갓갔강갖갗같갚갛개객갠갤갬갭갯갰갱갸갹갼걀걈걋걍걔걘걜거걱건걷걸걹걺검겁것겄겅겆겉겊겋게겍겐겔겜겝겟겠겡겨격겪견겯결겸겹겻겼경곁계곈곌곕곗고곡곤곧골곪곬곯곰곱곳공곶곺과곽관괃괄괆괌괍괏괐광괘괙괜괠괩괬괭괴괵괸괼굄굅굇굈굉교굔굘굡굣구국군굳굴굵굶굻굼굽굿궁궂궈궉권궐궘궜궝궤궥궷귀귁귄귈귐귑귓규균귤귬귱그극근귿글긁긇금급긋긍긔기긱긴긷길긺김깁깃깅깆깇깉깊까깍깎깐깓깔깖깜깝깟깠깡깥깨깩깬깰깸깹깻깼깽꺄꺅꺈꺌꺠꺼꺽꺾껀껄껌껍껏껐껑께껙껜껠껨껩껫껬껭껴껸껼꼇꼈꼍꼐꼬꼭꼰꼱꼲꼴꼼꼽꼿꽁꽂꽃꽈꽉꽌꽐꽛꽜꽝꽤꽥꽨꽬꽹꾀꾁꾄꾈꾐꾑꾕꾜꾸꾹꾼꾿꿀꿇꿈꿉꿋꿍꿎꿔꿘꿜꿥꿧꿨꿩꿰꿱꿴꿸뀀뀁뀄뀅뀌뀐뀔뀜뀝뀡뀨끄끅끈끊끌끎끓끔끕끗끙끝끼끽낀낄낌낍낏낑나낙낚낛난낟날낡낢남납낫났낭낮낯낱낳내낵낸낼냄냅냇냈냉냐냑냔냘냠냡냥냬너넉넊넋넌널넒넓넘넙넛넜넝넢넣네넥넨넬넴넵넷넸넹녀녁년녈념녑녓녔녕녘녜녠노녹논놀놂놈놉놋농높놓놔놘놜놧놨놰뇌뇐뇔뇜뇝뇟뇨뇩뇬뇰뇸뇹뇻뇽누눅눈눋눌눔눕눗눙눞눠눨눳눴눼뉘뉜뉠뉨뉩뉭뉴뉵뉸뉼늄늅늉느늑는늘늙늚늠늡늣능늦늪늬늰늴늼닁니닉닌닐닒님닙닛닝닢다닥닦단닫달닭닮닯닲닳담답닷닸당닺닻닾닿대댁댄댈댐댑댓댔댕댜댸더덕덖던덛덜덞덟덤덥덧덨덩덫덮덯데덱덴덷델뎀뎁뎃뎄뎅뎌뎐뎔뎠뎡뎨뎬도독돈돋돌돎돐돔돕돗동돛돝돠돤돨돼됀됄됐되된될됨됩됫됬됭됴두둑둔둘둠둡둣둥둬둰둴둼둿뒀뒈뒝뒤뒥뒨뒬뒴뒵뒷뒹듀듄듈듐듕드득든듣들듥듦듧듬듭듯등듸듼딀딉딍디딕딘딛딜딤딥딧딨딩딪딮따딱딲딴딸딿땀땁땃땄땅땋때땍땐땔땜땝땟땠땡땨땰떠떡떤떨떪떫떰떱떳떴떵떻떼떽뗀뗄뗌뗍뗏뗐뗑뗘뗬또똑똔똘똠똡똣똥똬똰똴뙈뙉뙤뙨뚀뚜뚝뚠뚤뚫뚬뚭뚱뚸뛌뛔뛰뛴뛸뜀뜁뜅뜌뜨뜩뜬뜯뜰뜸뜹뜻뜽띄띅띈띌띔띕띙띠띡띤띨띰띱띳띵라락란랄람랍랏랐랑랒랖랗래랙랜랠램랩랫랬랭랴략랸랼럄럅럇량럐러럭런럴럼럽럿렀렁렆렇레렉렌렐렘렙렛렜렝려력련렬렴렵렷렸령례롄롈롑롓로록론롤롬롭롯롱롶롸롼뢉뢍뢔뢨뢰뢴뢸룀룁룃룄룅료룐룔룜룝룟룡루룩룬룰룸룹룻룽뤄뤘뤠뤼뤽륀륄륌륏륑류륙륜률륨륩륫륭르륵른를름릅릇릉릊릍릎릐릔릘릠리릭린릴림립릿링맆마막만많맏말맑맒맘맙맛망맞맟맡맣매맥맨맬맴맵맷맸맹맺먀먁먄먈먐먕먜머먹먼멀멁멂멈멉멋멌멍멎멓메멕멘멜멤멥멧멨멩며멱면멸몀몁몃몄명몇몌몐모목몫몬몯몰몲몸몹못몽뫃뫄뫈뫘뫙뫠뫼묀묄묌묍묏묑묘묜묠묩묫무묵묶문묻물묽묾뭄뭅뭇뭉뭍뭏뭐뭔뭘뭠뭡뭣뭤뭬뮈뮌뮐뮤뮥뮨뮬뮴뮷뮹므믄믈믐믑믓믕믜믠믬미믹민믿밀밂밈밉밋밌밍및밑바박밖밗반받발밝밞밟밤밥밧방밭배백밴밷밸뱀뱁뱃뱄뱅뱉뱌뱍뱐뱜뱝뱨버벅번벋벌벍벎범법벗벘벙벚벜베벡벤벧벨벰벱벳벴벵벼벽변별볌볍볏볐병볓볕볘볜보복볶본볼봄봅봇봉봏봐봔봡봣봤봬봰뵀뵈뵉뵌뵐뵘뵙뵜뵤뵨뵬부북분붇불붉붊붐붑붓붕붙붚붜붤붯붰붴붸뷔뷕뷘뷜뷩뷰뷴뷸븀븁븃븅브븍븐블븜븝븟븡븨븬븰븽비빅빈빌빎빔빕빗빙빚빛빠빡빤빨빪빰빱빳빴빵빻빼빽뺀뺄뺌뺍뺏뺐뺑뺘뺙뺜뺨뺴뻐뻑뻔뻗뻘뻠뻣뻤뻥뻬뻭뻰뻴뻼뼁뼈뼉뼘뼙뼛뼜뼝뽀뽁뽄뽈뽐뽑뽓뽕뽜뾔뾰뿅뿌뿍뿐뿔뿜뿝뿟뿡뿨쀠쀼쁑쁘쁜쁠쁨쁩쁴삐삑삔삘삠삡삣삥사삭삯산삳살삵삶삼삽삿샀상샅새색샌샐샘샙샛샜생샤샥샨샬샴샵샷샹섀섄섈섐섕서석섞섟선섣설섦섧섬섭섯섰성섶세섹센셀셈셉셋셌셍셑셒셔셕션셜셤셥셧셨셩셰셴셸솅소속솎손솓솔솖솜솝솟송솥솨솩솬솰솻솽쇄쇈쇌쇔쇗쇘쇠쇡쇤쇨쇰쇱쇳쇴쇵쇼쇽숀숄숌숍숏숑수숙순숟술숨숩숫숭숯숱숲숴쉈쉐쉑쉔쉘쉠쉡쉥쉬쉭쉰쉴쉼쉽쉿슁슈슉슌슐슘슙슛슝스슥슨슬슭슲슳슴습슷승싀싄시식신싣실싫심십싯싱싶싸싹싻싼쌀쌈쌉쌋쌌쌍쌓쌔쌕쌘쌜쌤쌥쌧쌨쌩쌰쌴쌸썅썌써썩썪썬썰썲썸썹썻썼썽쎄쎅쎈쎌쎔쎕쎙쎠쎼쏀쏘쏙쏜쏟쏠쏢쏨쏩쏫쏭쏴쏵쏸쏼쐇쐈쐉쐐쐑쐤쐬쐭쐰쐴쐼쐽쑀쑈쑌쑐쑘쑝쑤쑥쑨쑬쑴쑵쑹쒀쒔쒜쒠쒭쒸쒼쓔쓘쓧쓩쓰쓱쓴쓸쓺쓿씀씁씅씌씐씔씜씨씩씬씯씰씸씹씻씼씽아악안앉않알앍앎앒앓암압앗았앙앝앞앟애액앤앨앰앱앳앴앵야약얀얃얄얇얌얍얏얐양얕얗얘얜얠얩어억언얹얻얼얽얾엄업없엇었엉엊엌엎엏에엑엔엘엠엡엣엤엥여역엮연엳열엶엷염엽엾엿였영옅옆옇예옌옐옘옙옛옜옝오옥온올옭옮옰옳옴옵옷옹옻옾와왁완왇왈왐왑왓왔왕왜왝왠왬왯왱외왹왼욀욈욉욋욍요욕욘욜욤욥욧용우욱운울욹욺움웁웃웅워웍원월웜웝웟웠웡웨웩웬웰웸웹웻웽윁위윅윈윌윔윕윗윙유육윤율윰윱윳융윷으윽은읃을읅읊음읍읏응읒읓읔읕읖읗의읜읠읨읫이익인일읽읾잃임입잇있잉잊잎자작잔잖잗잘잚잠잡잣잤장잦재잭잰잴잼잽잿쟀쟁쟈쟉쟌쟎쟐쟘쟙쟝쟤쟨쟬저적전절젊점접젓젔정젖제젝젠젤젬젭젯젰젱젶져젹젼졀졈졉졋졌졍졔졘졜조족존졸졺좀좁좃종좆좇좋좌좍좐좔좝좟좡좨좼좽죄죈죌죔죕죗죘죙죠죡죤죨죰죵주죽준줄줅줆줌줍줏중줘줬줴줸줼쥄쥅쥈쥐쥑쥔쥗쥘쥠쥡쥣쥬쥰쥴쥼즁즈즉즌즐즘즙즛증즤지직진짇질짊짐집짓징짖짙짚짜짝짠짢짤짧짬짭짯짰짱째짹짼쨀쨈쨉쨋쨌쨍쨔쨘쨤쨩쨰쨴쩌쩍쩐쩔쩗쩜쩝쩟쩠쩡쩨쩩쩬쩰쩸쩹쩽쪄쪘쪠쪼쪽쫀쫄쫌쫍쫏쫑쫒쫓쫗쫘쫙쫜쫠쫬쫭쫴쬈쬐쬔쬘쬠쬡쬤쬬쬰쬼쭁쭈쭉쭌쭐쭘쭙쭛쭝쭤쭸쭹쮀쮜쮸쯀쯔쯕쯘쯜쯤쯧쯩쯪쯰쯴찌찍찐찔찜찝찟찡찢찦찧차착찬찮찰참찹찻찼창찾채책챈챌챔챕챗챘챙챠챤챦챨챰챱챵챼처척천철첨첩첫첬청체첵첸첼쳄쳅쳇쳈쳉쳐쳑쳔쳘쳤쳬쳰촁초촉촌촐촘촙촛총촤촥촨촬촹쵀쵄최쵠쵤쵬쵭쵯쵱쵸쵼춀춈추축춘춛출춤춥춧충춰췃췄췌췐취췬췰췸췹췻췽츄츈츌츔츙츠측츤츨츰츱츳층츼치칙친칟칠칡침칩칫칭카칵칸칼캄캅캇캈캉캎캐캑캔캘캠캡캣캤캥캪캬캭캰캼캽컁컈커컥컨컫컬컴컵컷컸컹컽컾케켁켄켈켐켑켓켕켜켠켤켬켭켯켰켱켸코콕콘콜콤콥콧콩콰콱콴콸쾀쾅쾌쾐쾔쾡쾨쾰쿄쿠쿡쿤쿨쿰쿱쿳쿵쿼퀀퀄퀑퀘퀙퀠퀭퀴퀵퀸퀼큄큅큇큉큐큔큘큠크큭큰클큼큽킁킈키킥킨킬킴킵킷킹킾타탁탄탈탉탐탑탓탔탕탚태택탠탤탬탭탯탰탱탶탸탼턍턔터턱턴털턺텀텁텃텄텅테텍텐텔템텝텟텡텦텨텬텼톄톈토톡톤톨톰톱톳통톺톼퇀퇘퇴퇸툇툉툐투툭툰툴툼툽툿퉁퉈퉜퉤퉨퉸튀튁튄튈튐튑튕튜튠튤튬튱트특튼튿틀틂틈틉틋틍틔틘틜틤틥티틱틴틸팀팁팃팅파팍팎판팔팖팜팝팟팠팡팥패팩팬팰팸팹팻팼팽퍄퍅퍠퍼퍽펀펄펌펍펏펐펑페펙펜펠펨펩펫펭펲펴펵편펼폄폅폇폈평폐폔폘폡폣포폭폰폴폼폽폿퐁퐈퐝푀푄표푠푤푭푯푸푹푼푿풀풂품풉풋풍풔풩퓌퓐퓔퓜퓟퓨퓬퓰퓸퓻퓽프픈플픔픕픗픙픠픤피픽핀필핌핍핏핑하학한할핥함합핫항해핵핸핼햄햅햇했행햐향햬허헉헌헐헒헕헗험헙헛헝헤헥헨헬헴헵헷헸헹혀혁현혈혐협혓혔형혜혠혤혭호혹혼혿홀홅홈홉홋홍홑화확환활홤홥홧황홰홱홴횃횄횅회획횐횔횝횟횡효횬횰횹횻후훅훈훌훑훔훕훗훙훠훡훤훨훰훵훼훽휀휄휑휘휙휜휠휨휩휫휭휴휵휸휼흄흇흉흐흑흔흖흗흘흙흝흠흡흣흥흩희흰흴흼흽힁히힉힌힐힘힙힛힝");
function isWordValidKPS(word) {
  for (let i = 0; i < word.length; i++) {
    const char = word[i];
    if (char >= "\uAC00" && char <= "\uD7A3") {
      if (!VALID_CHOSONGUL_CHARS.has(char)) return false;
    }
  }
  return true;
}

const HONORIFIC_NAMES = {
  'kimilsung': '김일성',
  'kimilsong': '김일성',
  'kimjongil': '김정일',
  'kimjongun': '김정은',
  'kimjungeun': '김정은',
  'kimjongsuk': '김정숙',
  'wonsunim': '원수님',
  'janggunim': '장군님',
  'janggunnim': '장군님',
  'suryongnim': '수령님',
  'suryeongnim': '수령님',
  'suryungnim': '수령님',
  'chosonminjujuuiinminkonghwaguk': '조선민주주의인민공화국',
  'chosonminjujuuiinminkonghwakuk': '조선민주주의인민공화국',
  'josonminjujuuiinminkonghwaguk': '조선민주주의인민공화국',
  'joseonminjujuuiinminkonghwaguk': '조선민주주의인민공화국',
  'joseonminjujuuiinminkonghwakuk': '조선민주주의인민공화국',
  'josonminjujuuiinminkonghwakuk': '조선민주주의인민공화국'
};

/**
 * Look up a set of roman keys in the JSON index.
 * Returns top `limit` results sorted by frequency descending.
 */
function queryDB(romanKeys, limit = 10) {
  if (!dbIndex) return [];

  // Merge results from all roman keys, keeping highest freq per word
  const wordMap = new Map(); // word → { freq, romanKey }
  for (const key of romanKeys) {
    const entries = dbIndex[key];
    if (!entries) continue;
    for (const [word, freq] of entries) {
      const existing = wordMap.get(word);
      if (!existing || existing.freq < freq) {
        wordMap.set(word, { freq, romanKey: key });
      }
    }
  }

  return [...wordMap.entries()]
    .sort((a, b) => b[1].freq - a[1].freq)
    .slice(0, limit)
    .map(([word, { freq, romanKey }]) => ({ word, frequency: freq, romanKey }));
}

function getComplexity(word) {
  let score = 0;
  for (let i = 0; i < word.length; i++) {
    const cp = word.codePointAt(i);
    if (cp >= 0xAC00 && cp <= 0xD7A3) {
      const jongIdx = (cp - 0xAC00) % 28;
      const complex = [3, 5, 6, 9, 10, 11, 12, 13, 14, 15, 18]; // double consonants
      if (complex.includes(jongIdx)) score += 100;
      else if (jongIdx > 0) score += 10;
    }
  }
  return score;
}

/** Full suggest pipeline for a typed roman word. */



function hasBN(word) {
  for (let i = 0; i < word.length - 1; i++) {
    const cp1 = word.charCodeAt(i);
    const cp2 = word.charCodeAt(i + 1);
    if (cp1 >= 44032 && cp1 <= 55203 && cp2 >= 44032 && cp2 <= 55203) {
      const jong1 = (cp1 - 44032) % 28;
      const cho2 = Math.floor((cp2 - 44032) / 588);
      if (jong1 === 17 && cho2 === 2) return true; // ㅂ(17), ㄴ(2)
    }
  }
  return false;
}

function smartScoreTokenize(r) {
  if (typeof dbIndex === 'undefined' || !dbIndex || !r) return null;
  const m = new Map();
  function d(i) {
    if (i === r.length) return { score: 0, chosongul: '' };
    if (m.has(i)) return m.get(i);
    let b = null;
    for (let e = i + 1; e <= r.length; e++) {
      const rawChunk = r.slice(i, e);
      // Generate possible aliases
      let baseAlias = rawChunk.replace(/z/g, 'j').replace(/x/g, 'ks').replace(/th/g, 't').replace(/f/g, 'p').replace(/v/g, 'b').replace(/q/g, 'k');
      let aliases = [rawChunk];
      if (baseAlias !== rawChunk) aliases.push(baseAlias);
      
      if (rawChunk.includes('mn')) {
        aliases.push(rawChunk.replace(/mn/g, 'pn'));
        if (baseAlias !== rawChunk) aliases.push(baseAlias.replace(/mn/g, 'pn'));
      }
      
      for (const k of aliases) {
        if (dbIndex[k] && dbIndex[k].length > 0) {
          const t = dbIndex[k][0];
          const rm = d(e);
          if (rm !== null) {
            const lengthBonus = rawChunk.length * rawChunk.length * 1000000;
            let s = lengthBonus + t[1] + rm.score;
            if (rawChunk.includes('mn') && t[0] && hasBN(t[0])) {
              s += 500000; // Boost ㅂㄴ matches
            }
            if (!b || s > b.score) b = { score: s, chosongul: t[0] + rm.chosongul };
          }
        }
      }
    }
    m.set(i, b);
    return b;
  }
  return d(0);
}

function runSuggest(query) {
  if (query === '"' || query === "'") {
    showCandidates(query, [
      { word: '《》', frequency: 1, romanKey: query },
      { word: '〈〉', frequency: 1, romanKey: query }
    ]);
    return;
  }

  const typedWord = query.toLowerCase();
  const isTooLong = typedWord.length > PARSE_MAX_INPUT_LEN;

  // If foreign mode is active, pre-process query through the foreign-sound map
  // (f→p, v→b, z→j, x→ks, th→t, ph→p, q→k) before running the KP parse
  const parseWord = state.foreignMode ? transcribeForeign(typedWord) : typedWord;
  const candidates = reverseParse(parseWord);
  
  const romanKeys = new Set();
  romanKeys.add(typedWord);
  for (const w of candidates) {
    if (w.length === 0) continue;
    romanKeys.add(getCanonicalRomanKey(w, 'kp'));
    romanKeys.add(getCanonicalRomanKey(w, 'mr'));
  }

  // 1. Query JSON index (Native matches)
  let results = queryDB(romanKeys, 10);

  // 1.5 Smart Compound Scoring
  const rawRoman = typedWord.replace(/[^a-z]/g, '');
  const smList = [smartScoreTokenize(rawRoman)];
  if (rawRoman.includes('mn')) {
    smList.push(smartScoreTokenize(rawRoman.replace(/mn/g, 'pn')));
  }

  for (const sm of smList) {
    if (sm && sm.chosongul) {
      if (!results.find(x => x.word === sm.chosongul)) {
        results.push({ word: sm.chosongul, frequency: '?', _internalFreq: sm.score, romanKey: typedWord });
      }
    }
  }


  
  
  // 2. Fallback Grammar/Stemming logic (Derived matches)
  if (results.length < 10 && candidates.size > 0) {
    let derivedResults = [];
    for (const w of candidates) {
      if (w.length < 2) continue;
      if (results.find(r => r.word === w)) continue; // Native match exists
      
      let stem1 = null, stem2 = w.slice(0, -1), stem3 = w.slice(0, -2);
      const stripped = stripJong(w[w.length - 1]);
      if (stripped && (stripped.jongIdx === 4 || stripped.jongIdx === 8 || stripped.jongIdx === 16)) {
        stem1 = w.slice(0, -1) + stripped.baseChar;
      }
      
      const stemsToCheck = [stem1, stem2, stem3].filter(s => s && s.length > 0);
      for (const stem of stemsToCheck) {
        const stemKeys = [getCanonicalRomanKey(stem, 'kp'), getCanonicalRomanKey(stem, 'mr')];
        const stemRes = queryDB(stemKeys, 1);
        if (stemRes.length > 0) {
          if (!derivedResults.find(r => r.word === w)) {
            // Label with ? so it doesn't steal focus from native matches
            derivedResults.push({ word: w, _internalFreq: stemRes[0].frequency, romanKey: getCanonicalRomanKey(w, 'kp'), frequency: '?' });
          }
          break;
        }
      }
    }
    
    if (derivedResults.length > 0) {
      derivedResults.sort((a, b) => {
        const compA = getComplexity(a.word);
        const compB = getComplexity(b.word);
        if (compA !== compB) return compA - compB;
        return (b._internalFreq || 0) - (a._internalFreq || 0);
      });
      results = [...results, ...derivedResults];
      results = results.slice(0, 10);
    }
  }

  const honorificMatch = HONORIFIC_NAMES[query.toLowerCase()];
  if (honorificMatch) {
    results = results.filter(r => r.word !== honorificMatch);
    results.unshift({ word: honorificMatch, frequency: 999999, romanKey: query.toLowerCase() });
  }

  // 4. Pad with unverified raw phonetic candidates up to MAX_CANDIDATES
  const MAX_CANDIDATES = 30;
  if (results.length < MAX_CANDIDATES && candidates.size > 0) {
    const existingWords = new Set(results.map(r => r.word));
    const fallback = [...candidates]
      .filter(w => !existingWords.has(w) && [...w].every(c => {
        const cp = c.codePointAt(0);
        return cp >= 0xAC00 && cp <= 0xD7A3;
      }))
      .sort((a, b) => {
        // Boost morphologically valid prefixes
        const scoreA = validPrefixes.has(a) ? 3 : (a.length > 1 && validPrefixes.has(a.slice(0, -1)) ? 2 : (a.length > 2 && validPrefixes.has(a.slice(0, -2)) ? 1 : 0));
        const scoreB = validPrefixes.has(b) ? 3 : (b.length > 1 && validPrefixes.has(b.slice(0, -1)) ? 2 : (b.length > 2 && validPrefixes.has(b.slice(0, -2)) ? 1 : 0));
        
        if (scoreA !== scoreB) return scoreB - scoreA;

        const lenDiff = a.length - b.length;
        if (lenDiff !== 0) return lenDiff;
        return getComplexity(a) - getComplexity(b);
      });

    const needed = MAX_CANDIDATES - results.length;
    const additional = fallback.slice(0, needed).map(w => ({ word: w, frequency: '?', romanKey: '?' }));
    results = results.concat(additional);
  }

  // ── Foreign mode: inject direct phonetic syllabifier result ─────────
  if (state.foreignMode) {
    const directChosongul = foreignSyllabify(parseWord);
    if (directChosongul && directChosongul.length > 0) {
      const alreadyPresent = results.some(r => r.word === directChosongul);
      if (!alreadyPresent) {
        // Insert at position 0, or at 1 if an honorific already holds slot 0
        const insertAt = (results.length > 0 && results[0].frequency === 999999) ? 1 : 0;
        results.splice(insertAt, 0, {
          word:      directChosongul,
          frequency: 999998,   // top priority below honorifics (999999)
          romanKey:  typedWord
        });
      }
    }
  }
  // ── Long-word prefix fallback ────────────────────────────────────────
  // If the parser returned nothing (either budget exhausted or length guard
  // triggered), progressively try shorter prefixes of the typed word against
  // the DB. This way the user still sees the closest matching known word
  // while they keep typing the full compound word.
  if (results.length === 0 && isTooLong) {
    for (let len = typedWord.length - 1; len >= 6; len--) {
      const prefix = typedWord.slice(0, len);
      const prefixResults = queryDB(new Set([prefix]), 5);
      if (prefixResults.length > 0) {
        results = prefixResults;
        break;
      }
    }
  }

  if (typedWord.includes('mn')) {
    results.sort((a, b) => {
      const aIsTop = a.frequency >= 999998;
      const bIsTop = b.frequency >= 999998;
      
      if (aIsTop && !bIsTop) return -1;
      if (!aIsTop && bIsTop) return 1;
      if (aIsTop && bIsTop) return 0;
      
      const aBN = hasBN(a.word);
      const bBN = hasBN(b.word);
      
      if (aBN && !bBN) return -1;
      if (!aBN && bBN) return 1;
      return 0;
    });
  }

  results = results.filter(r => isWordValidKPS(r.word));
  showCandidates(typedWord, results, isTooLong);
}

// ═══════════════════════════════════════════════════════════════════
// SECTION 4 — IME Controller
// ═══════════════════════════════════════════════════════════════════

const state = {
  foreignMode:      false,
  activeCandidates: [],
  allCandidates:    [],
  candidatePage:    0,
  activeQuery:      '',
  anchorPos:        0,
  savedCaretPos:    0, // Tracks caret position to recover from mobile focus loss
};

// DOM refs
const editor = document.getElementById('main-editor');
const candidateBox  = document.getElementById('candidate-box');
const candidateList = document.getElementById('candidate-list');
const queryLabel    = document.getElementById('candidate-query-label');
const fallbackDiv   = document.getElementById('candidate-fallback');
const fallbackMsg   = document.getElementById('fallback-msg');
let infoInterval = null;
let infoIndex = 0;
const btnMode       = document.getElementById('btn-mode');
const btnCopy       = document.getElementById('btn-copy');
const btnExpand     = document.getElementById('btn-expand');

function setDbStatus(cls, label) {
  // Desktop
  const dot = document.querySelector('.db-dot');
  if (dot) dot.className = `db-dot ${cls}`;
  const dLabel = document.querySelector('.db-label');
  if (dLabel) dLabel.textContent = label;
  
  // Mobile
  const mobileStatus = document.getElementById('mobile-db-status');
  if (mobileStatus) {
    mobileStatus.innerHTML = `<div class="db-dot ${cls}"></div> ${label}`;
  }

  // Dismiss loading overlay once DB is ready (or on error — don't block UI)
  if (cls === 'ready' || cls === 'error') {
    const loader = document.getElementById('app-loader');
    if (loader) loader.classList.add('loader-hidden');
  }
}


// ── ContentEditable Caret Utilities ──────────────────────────────────────────
function getEditorText() {
  return editor.textContent || '';
}

function getCaretPosition(element) {
  let caretOffset = 0;
  const sel = window.getSelection();
  if (sel.rangeCount > 0) {
    const range = sel.getRangeAt(0);
    const preCaretRange = range.cloneRange();
    preCaretRange.selectNodeContents(element);
    preCaretRange.setEnd(range.endContainer, range.endOffset);
    caretOffset = preCaretRange.toString().length;
  }
  return caretOffset;
}

// Track selection changes so we know where the cursor was before the editor lost focus
document.addEventListener('selectionchange', () => {
  if (document.activeElement === editor || editor.contains(document.activeElement)) {
    state.savedCaretPos = getCaretPosition(editor);
  }
});

function setCaretPosition(element, offset) {
  const sel = window.getSelection();
  const range = document.createRange();
  let charCount = 0, node;

  const nodeStack = [element];
  let found = false;

  while (!found && (node = nodeStack.pop())) {
    if (node.nodeType === 3) {
      const nextCharCount = charCount + node.length;
      if (offset <= nextCharCount) {
        range.setStart(node, offset - charCount);
        range.setEnd(node, offset - charCount);
        found = true;
      }
      charCount = nextCharCount;
    } else {
      let i = node.childNodes.length;
      while (i--) {
        nodeStack.push(node.childNodes[i]);
      }
    }
  }

  if (found) {
    sel.removeAllRanges();
    sel.addRange(range);
  } else {
    // If not found, place caret at the end
    if (element.childNodes.length > 0) {
       const last = element.lastChild;
       if (last.nodeType === 3) {
         range.setStart(last, last.length);
         range.setEnd(last, last.length);
       } else {
         range.setStartAfter(last);
         range.setEndAfter(last);
       }
       sel.removeAllRanges();
       sel.addRange(range);
    }
  }
}

// ── Hero → Navbar transition ────────────────────────────────────────────

// -- Visual Viewport Sync for Mobile Keyboard --------------------------------
function syncVisualViewport() {
  if (window.visualViewport) {
    const vv = window.visualViewport;
    document.documentElement.style.setProperty('--vv-height', vv.height + 'px');
    document.documentElement.style.setProperty('--vv-top', vv.offsetTop + 'px');
  }
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncVisualViewport);
  window.visualViewport.addEventListener('scroll', syncVisualViewport);
  syncVisualViewport();
}


let hasTyped = false;

function triggerTypingState() {
  if (hasTyped) return;
  hasTyped = true;

  const heroLogo = document.getElementById('hero-logo');
  const navbar   = document.getElementById('site-navbar');

  if (navbar) navbar.classList.add('is-visible');
  if (heroLogo) heroLogo.classList.add('is-hiding');
}

// ── Candidate box ──────────────────────────────────────────────────
function showCandidates(query, allResults, isTooLong = false) {
  if (!allResults || allResults.length === 0) {
    hideCandidates();
    if (isTooLong) {
      showToast(`"${query}" is too long for real-time suggestions. Try typing word-by-word`);
    } else {
      showToast(`No dictionary match for "${query}". Try exploring different spelling combinations.`);
    }
    return;
  }
  state.activeQuery     = query;
  state.allCandidates   = allResults;
  state.candidatePage   = 0;
  state.selectedIndex   = 0;
  queryLabel.textContent = `"${query}"`;
  // Collapse expand panel on new query
  candidateBox.classList.remove('mobile-expanded');
  renderCandidatePage();
  candidateBox.classList.remove('hidden');
}

function renderCandidatePage() {
  const endIdx = (state.candidatePage + 1) * 10;
  const visible = state.allCandidates.slice(0, endIdx);
  state.activeCandidates = visible;

  candidateList.innerHTML = '';
  visible.forEach((item, i) => {
    const li = document.createElement('li');
    li.className = 'candidate-item';
    li.setAttribute('role', 'option');

    // Keys 1–9 then 0 for first 10; subsequent items show —
    const keyLabel = i < 10 ? ((i + 1) % 10).toString() : '—';
    const freq = item.frequency;
    const freqHtml = (freq === 999999)
      ? `<span class="candidate-freq">★</span>`
      : (freq === 999998)
        ? `<span class="candidate-freq" style="color:var(--accent-2)">foreign</span>`
      : (typeof freq === 'number' && freq > 0)
        ? `<span class="candidate-freq">${freq.toLocaleString()}</span>`
        : `<span class="candidate-freq" style="color:var(--warning)">?</span>`;

    const isHonorific = (item.word === '김일성' || item.word === '김정일' || item.word === '김정은');
    const isPinkHonorific = (item.word === '김정숙');
    
    let wordClass = 'candidate-word';
    if (isHonorific) wordClass += ' honorific';
    if (isPinkHonorific) wordClass += ' honorific-pink';

    li.innerHTML = `
      <span class="candidate-num">${keyLabel}</span>
      <span class="${wordClass}">${item.word}</span>
      <span class="candidate-roman">${item.romanKey}</span>
      ${freqHtml}
    `;

    li.style.animationDelay = `${i * 0.02}s`;
    li.addEventListener('click', () => confirmCandidate(i));
    candidateList.appendChild(li);
  });

  // Show/hide expand button
  if (btnExpand) {
    const hasMore = endIdx < state.allCandidates.length;
    btnExpand.style.display = hasMore ? '' : 'none';
    const mobileUp = document.getElementById('btn-mobile-up');
    if (mobileUp && document.getElementById('candidate-box').classList.contains('mobile-expanded')) {
      mobileUp.style.opacity = hasMore ? '1' : '0.2';
      mobileUp.style.pointerEvents = hasMore ? 'auto' : 'none';
    } else if (mobileUp) {
      mobileUp.style.opacity = '1';
      mobileUp.style.pointerEvents = 'auto';
    }
  }

  // Fallback note and disclaimer rotating logic
  const hasVerified = visible.some(r => typeof r.frequency === 'number' && r.frequency > 0);
  
  if (infoInterval) {
    clearInterval(infoInterval);
    infoInterval = null;
  }
  
  const messages = [];
  if (!hasVerified) {
    messages.push('No DB match. Displaying phonetically possible forms.');
  }
  messages.push("Tip: For long words, typing word by word works better.");
  messages.push("e.g., for 국무위원회연주단, type 'kukmu' first, choose, then 'wiwonhoe', and 'yonjudan'.");
  messages.push("Tip: Use the Arrow Keys (↑ ↓ ← →) to navigate through the candidates.");

  fallbackDiv.classList.remove('hidden');
  
  // Also update the mobile fallback bar
  const mobileFallbackBar = document.getElementById('mobile-fallback-bar');
  if (mobileFallbackBar) {
    if (!hasVerified) {
      mobileFallbackBar.textContent = `"${state.activeQuery}" - No DB match. Displaying phonetically possible forms.`;
      mobileFallbackBar.classList.remove('hidden');
    } else {
      mobileFallbackBar.classList.add('hidden');
    }
  }
  
  infoIndex = 0;
  fallbackMsg.textContent = messages[0];
  fallbackMsg.style.transition = 'none';
  fallbackMsg.style.opacity = '1';
  
  if (messages.length > 1) {
    infoInterval = setInterval(() => {
      fallbackMsg.style.transition = 'opacity 1s ease';
      fallbackMsg.style.opacity = '0';
      
      setTimeout(() => {
        infoIndex = (infoIndex + 1) % messages.length;
        fallbackMsg.textContent = messages[infoIndex];
        fallbackMsg.style.opacity = '1';
      }, 500);
    }, 4000);
  }
  
  updateSelection();
}

function updateSelection() {
  const items = candidateList.querySelectorAll('.candidate-item');
  items.forEach((item, i) => {
    if (i === state.selectedIndex) {
      item.classList.add('highlighted');
      item.scrollIntoView({ block: 'nearest' });
    } else {
      item.classList.remove('highlighted');
    }
  });
}

function hideCandidates() {
  if (infoInterval) {
    clearInterval(infoInterval);
    infoInterval = null;
  }
  candidateBox.classList.add('hidden');
  state.activeCandidates = [];
  state.allCandidates    = [];
  state.activeQuery = '';
}

// ── Confirm a candidate by index ──────────────────────────────────────────
function confirmCandidate(index) {
  const item = state.activeCandidates[index];
  if (!item) return;

  const text = getEditorText();
  // If the editor has focus, use current caret position. Otherwise (mobile tap), use the saved position.
  const hasFocus = (document.activeElement === editor || editor.contains(document.activeElement));
  const caretPos = hasFocus ? getCaretPosition(editor) : (state.savedCaretPos || 0);

  const textBeforeCaret = text.slice(0, caretPos);
  const textAfterCaret = text.slice(caretPos);

  const q = state.activeQuery;
  const lowerBefore = textBeforeCaret.toLowerCase();
  
  let newVal;
  let newCaretPos = caretPos;

  const isQuote = (item.word === '《》' || item.word === '〈〉');
  if (lowerBefore.endsWith(q.toLowerCase())) {
     const prefix = textBeforeCaret.slice(0, textBeforeCaret.length - q.length);
     newVal = prefix + item.word + textAfterCaret;
     newCaretPos = prefix.length + (isQuote ? 1 : item.word.length);
  } else {
     newVal = textBeforeCaret + item.word + textAfterCaret;
     newCaretPos = textBeforeCaret.length + (isQuote ? 1 : item.word.length);
  }
  
  const escaped = newVal
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const isHonorificsEnabled2 = localStorage.getItem('setting_honorifics') !== 'false';
    editor.innerHTML = isHonorificsEnabled2 ? escaped
      .replace(/(김정은|김일성|김정일)/g, '<span class="honorific">$1</span>')
      .replace(/(김정숙)/g, '<span class="honorific-pink">$1</span>') : escaped;
  
  setCaretPosition(editor, newCaretPos);

  hideCandidates();
  clearTimeout(debounceTimer);
  updateGhostToken('');
  editor.focus();
}

// ── Ghost token ─────────────────────────────────────────────────────────
function updateGhostToken(text) {}

// ── Mode toggle ─────────────────────────────────────────────────────────
function toggleMode() {
  state.foreignMode = !state.foreignMode;
  
  // Desktop button
  if (btnMode) {
    btnMode.setAttribute('aria-pressed', state.foreignMode);
    const iconGlobe = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>`;
    const iconFlag  = `🇰🇵`;
    btnMode.querySelector('.mode-icon').innerHTML   = state.foreignMode ? iconGlobe : iconFlag;
    btnMode.querySelector('.mode-label').textContent = state.foreignMode ? 'Foreign' : 'KP Standard';
  }
  
  // Mobile button
  const btnMobileMode = document.getElementById('btn-mobile-mode');
  if (btnMobileMode) {
    btnMobileMode.textContent = state.foreignMode ? 'Switch to KP Standard' : 'Switch to Foreign Mode';
  }

  


    
    const btnForeignSettings = document.getElementById('btn-foreign-mode-settings');
    if (btnForeignSettings) {
      btnForeignSettings.classList.toggle('on', state.foreignMode);
      btnForeignSettings.setAttribute('aria-checked', state.foreignMode ? 'true' : 'false');
      const fmText = btnForeignSettings.querySelector('.fm-text');
      if (fmText) fmText.textContent = state.foreignMode ? 'ON' : 'OFF';
    }

    showToast(state.foreignMode ? 'Foreign mode activated' : 'KP Standard mode');
}

if (btnMode) btnMode.addEventListener('click', toggleMode);

  const btnForeignSettings = document.getElementById('btn-foreign-mode-settings');
  if (btnForeignSettings) {
    btnForeignSettings.addEventListener('click', () => {
      toggleMode();
      // Sync toggle-switch state
      const isOn = state.foreignMode;
      btnForeignSettings.classList.toggle('on', isOn);
      btnForeignSettings.setAttribute('aria-checked', isOn ? 'true' : 'false');
      const fmText = btnForeignSettings.querySelector('.fm-text');
      if (fmText) fmText.textContent = isOn ? 'ON' : 'OFF';
      editor.focus();
    });
  }


// ── Copy ────────────────────────────────────────────────────────────────
btnCopy.addEventListener('click', async () => {
  const text = getEditorText();
  if (!text.trim()) return;
  try {
    await navigator.clipboard.writeText(text);
    btnCopy.classList.add('copied');
    btnCopy.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" shape-rendering="geometricPrecision"><polyline points="20 6 9 17 4 12"></polyline></svg> <span class="btn-text">Copied</span>';
    showToast('Text copied to clipboard');
    setTimeout(() => {
      btnCopy.classList.remove('copied');
      btnCopy.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg> Copy`;
    }, 2000);
  } catch { showToast('Copy failed. Please select text manually'); }
});

// ── Clear ─────────────────────────────────────────────────────────────────
const btnClear = document.getElementById('btn-clear');
if (btnClear) {
  const clearModal = document.getElementById('clear-modal');
  const btnClearConfirm = document.getElementById('btn-clear-confirm');
  const btnClearCancel = document.getElementById('btn-clear-cancel');
  
  btnClear.addEventListener('click', () => {
    // If editor is already empty, don't bother asking
    if (!editor.textContent.trim()) return;
    openModal(clearModal);
  });
  
  if (btnClearConfirm) {
    btnClearConfirm.addEventListener('click', () => {
      editor.innerHTML = '';
      hideCandidates();
      updateGhostToken('');
      updateHighlights();
      closeModal(clearModal);
      editor.focus();
    });
  }
  
  if (btnClearCancel) {
    btnClearCancel.addEventListener('click', () => {
      closeModal(clearModal);
      editor.focus();
    });
  }
}

// ── Text Size Controls ────────────────────────────────────────────────────
const btnTextDec = document.getElementById('btn-text-decrease');
  const btnTextInc = document.getElementById('btn-text-increase');
  const textSizeIndicator = document.getElementById('text-size-indicator');
  
  // Load saved PC font size or default to 22
  let currentFontSizePx = parseInt(localStorage.getItem('pc_font_size'), 10) || 22;
  editor.style.fontSize = currentFontSizePx + 'px';
  
  function updateTextSizeIndicator() {
    if (textSizeIndicator) {
      textSizeIndicator.textContent = currentFontSizePx + 'px';
    }
  }
  // Initialize indicator on load
  updateTextSizeIndicator();
  
  if (btnTextDec && btnTextInc) {
    btnTextDec.addEventListener('click', () => {
      currentFontSizePx = Math.max(14, currentFontSizePx - 2);
      editor.style.fontSize = `${currentFontSizePx}px`;
      localStorage.setItem('pc_font_size', currentFontSizePx);
      updateTextSizeIndicator();
    });
    btnTextInc.addEventListener('click', () => {
      currentFontSizePx = Math.min(48, currentFontSizePx + 2);
      editor.style.fontSize = `${currentFontSizePx}px`;
      localStorage.setItem('pc_font_size', currentFontSizePx);
      updateTextSizeIndicator();
    });
  }

// ── Tutorial modal ────────────────────────────────────────────────────
const tutorialModal = document.getElementById('tutorial-modal');
const btnTutorial   = document.getElementById('btn-tutorial');
const btnModalClose = document.getElementById('btn-modal-close');

const settingsModal = document.getElementById('settings-modal');
const btnSettings   = document.getElementById('btn-settings');
const btnSettingsClose = document.getElementById('btn-settings-close');

// ── Modal focus trap ──────────────────────────────────────────────────
const FOCUSABLE_SEL = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
let activeFocusTrap = null;

function openModal(modal) {
  modal.classList.remove('hidden');
  // Focus the first focusable element (usually the close ✕ button)
  const focusable = [...modal.querySelectorAll(FOCUSABLE_SEL)];
  if (focusable.length) focusable[0].focus();

  function onTab(e) {
    if (e.key !== 'Tab') return;
    const items = [...modal.querySelectorAll(FOCUSABLE_SEL)];
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first) { e.preventDefault(); last.focus(); }
    } else {
      if (document.activeElement === last)  { e.preventDefault(); first.focus(); }
    }
  }

  if (activeFocusTrap) activeFocusTrap(); // remove any previous trap
  modal.addEventListener('keydown', onTab);
  activeFocusTrap = () => modal.removeEventListener('keydown', onTab);
}

function closeModal(modal) {
  modal.classList.add('hidden');
  if (activeFocusTrap) { activeFocusTrap(); activeFocusTrap = null; }
  if (editor) editor.focus(); // return focus to the editor
}

if (btnTutorial) {
  btnTutorial.addEventListener('click', () => openModal(tutorialModal));
}
if (btnModalClose) {
  btnModalClose.addEventListener('click', () => closeModal(tutorialModal));
}
if (tutorialModal) {
  tutorialModal.addEventListener('click', e => {
    if (e.target === tutorialModal) closeModal(tutorialModal);
  });
}

if (btnSettings) {
  btnSettings.addEventListener('click', () => openModal(settingsModal));
}
if (btnSettingsClose) {
  btnSettingsClose.addEventListener('click', () => closeModal(settingsModal));
}

  // Tab switching logic for Settings
  
  const fontSelector = document.getElementById('font-selector');
  if (fontSelector) {
    const savedFont = localStorage.getItem('choson_font');
    if (savedFont) {
      fontSelector.value = savedFont;
      document.documentElement.style.setProperty('--font-korean', savedFont);
    }
        fontSelector.addEventListener('change', (e) => {
      const newFont = e.target.value;
      document.documentElement.style.setProperty('--font-korean', newFont);
      localStorage.setItem('choson_font', newFont);
    });
  }

  // Mobile font size slider
  const mobileFontSlider = document.getElementById('mobile-font-slider');
  const mobileFontVal = document.getElementById('mobile-font-val');
  if (mobileFontSlider) {
    const savedSize = localStorage.getItem('mobile_font_size');
    if (savedSize) {
      mobileFontSlider.value = savedSize;
      document.documentElement.style.setProperty('--mobile-font-size', savedSize + 'px');
      if (mobileFontVal) mobileFontVal.textContent = savedSize + 'px';
    }
    mobileFontSlider.addEventListener('input', (e) => {
      const val = e.target.value;
      document.documentElement.style.setProperty('--mobile-font-size', val + 'px');
      if (mobileFontVal) mobileFontVal.textContent = val + 'px';
      localStorage.setItem('mobile_font_size', val);
    });
  }

  const settingsTabs = document.querySelectorAll('.settings-tab');
  const settingsPanes = document.querySelectorAll('.settings-pane');
  
  settingsTabs.forEach(tab => {
    tab.addEventListener('click', () => {
      // Remove active from all
      settingsTabs.forEach(t => t.classList.remove('active'));
      settingsPanes.forEach(p => p.classList.remove('active'));
      
      // Add active to clicked
      tab.classList.add('active');
      const targetId = tab.getAttribute('data-tab');
      document.getElementById(targetId).classList.add('active');
    });
  });

  

  if (settingsModal) {
  settingsModal.addEventListener('click', e => {
    if (e.target === settingsModal) closeModal(settingsModal);
  });
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (tutorialModal && !tutorialModal.classList.contains('hidden')) closeModal(tutorialModal);
    if (settingsModal && !settingsModal.classList.contains('hidden')) closeModal(settingsModal);
  }
});

// ── Example chips (inside modal) ─────────────────────────────────────────
const examplesGrid = document.getElementById('examples-grid');
if (examplesGrid) {
  examplesGrid.addEventListener('click', e => {
    const chip = e.target.closest('.example-chip');
    if (!chip) return;
    const q = chip.dataset.query;
    if (tutorialModal) tutorialModal.classList.add('hidden');
    editor.innerText = (getEditorText().trimEnd() ? getEditorText().trimEnd() + ' ' : '') + q;
    updateHighlights();
    editor.focus();
    triggerTypingState();
    runSuggest(q);
  });
}

// ── Toast ─────────────────────────────────────────────────────────────────
function showToast(msg, duration = 2400) {
  document.querySelectorAll('.toast').forEach(t => t.remove());
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), duration);
}

// ── Keyboard handler ──────────────────────────────────────────────────
let debounceTimer = null;

editor.addEventListener('paste', e => {
  e.preventDefault();
  const text = (e.originalEvent || e).clipboardData.getData('text/plain');
  const currentText = getEditorText();
  const pos = getCaretPosition(editor);
  editor.textContent = currentText.slice(0, pos) + text + currentText.slice(pos);
  setCaretPosition(editor, pos + text.length);
  updateHighlights();
});

editor.addEventListener('keydown', e => {
  const boxOpen = !candidateBox.classList.contains('hidden');

  if (boxOpen) {
    if (e.key >= '1' && e.key <= '9') { e.preventDefault(); confirmCandidate(parseInt(e.key) - 1); return; }
    if (e.key === '0')                 { e.preventDefault(); confirmCandidate(9); return; }
    if (e.key === 'Escape')            { e.preventDefault(); hideCandidates(); return; }

    if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (state.selectedIndex < state.activeCandidates.length - 1) {
        state.selectedIndex++;
        updateSelection();
      }
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (state.selectedIndex > 0) {
        state.selectedIndex--;
        updateSelection();
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const items = candidateList.querySelectorAll('.candidate-item');
      if (!items.length) return;
      const currentRect = items[state.selectedIndex].getBoundingClientRect();
      let bestIndex = -1, minDistance = Infinity;
      for (let i = state.selectedIndex + 1; i < items.length; i++) {
        const rect = items[i].getBoundingClientRect();
        if (rect.top > currentRect.bottom - 5) {
          const dist = Math.abs((currentRect.left + currentRect.width/2) - (rect.left + rect.width/2));
          if (dist < minDistance) { minDistance = dist; bestIndex = i; }
          if (rect.top > currentRect.bottom + 30) break;
        }
      }
      if (bestIndex !== -1) {
        state.selectedIndex = bestIndex;
        updateSelection();
      } else if (state.activeCandidates.length < state.allCandidates.length) {
        state.candidatePage++;
        renderCandidatePage();
        setTimeout(() => {
          state.selectedIndex++;
          updateSelection();
        }, 0);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      const items = candidateList.querySelectorAll('.candidate-item');
      if (!items.length) return;
      const currentRect = items[state.selectedIndex].getBoundingClientRect();
      let bestIndex = -1, minDistance = Infinity;
      for (let i = state.selectedIndex - 1; i >= 0; i--) {
        const rect = items[i].getBoundingClientRect();
        if (rect.bottom < currentRect.top + 5) {
          const dist = Math.abs((currentRect.left + currentRect.width/2) - (rect.left + rect.width/2));
          if (dist < minDistance) { minDistance = dist; bestIndex = i; }
          if (rect.bottom < currentRect.top - 30) break;
        }
      }
      if (bestIndex !== -1) {
        state.selectedIndex = bestIndex;
        updateSelection();
      }
      return;
    }

    // Space — confirm selected candidate
    if (e.key === ' ') {
      e.preventDefault();
      confirmCandidate(state.selectedIndex);
      return;
    }

    // Enter — confirm selected candidate
    if (e.key === 'Enter') {
      e.preventDefault();
      confirmCandidate(state.selectedIndex);
      return;
    }
  }

  // Catch standard Enter to inject simple text newline if box is not open
  if (!boxOpen && e.key === 'Enter') {
    e.preventDefault();
    const text = getEditorText();
    const pos = getCaretPosition(editor);
    editor.textContent = text.slice(0, pos) + '\n' + text.slice(pos);
    setCaretPosition(editor, pos + 1);
    updateHighlights();
    return;
  }

  // When candidate box is closed:
  if (e.key === ' ') {
    const buf = getRomanBuffer();
    if (buf) {
      e.preventDefault();
      clearTimeout(debounceTimer);
      runSuggest(buf);
    }
  }

  if (e.key === 'Enter') {
    const buf = getRomanBuffer();
    if (buf) {
      e.preventDefault();
      clearTimeout(debounceTimer);
      // Run suggest synchronously if possible, or confirm top match immediately
      runSuggest(buf);
      if (state.activeCandidates.length > 0) {
        confirmCandidate(0);
      }
      const text = getEditorText() + '\n';
      state.anchorPos = text.length;
      editor.innerHTML = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/(김일성|김정일|김정은)/g, '<span class="honorific">$1</span>')
        .replace(/(김정숙)/g, '<span class="honorific-pink">$1</span>');
      setCaretPosition(editor, text.length);
    }
  }
});

// ── Roman buffer helper ──────────────────────────────────────────────────
// Returns the roman buffer immediately preceding the caret
function getRomanBuffer() {
  const text = getEditorText();
  const pos = getCaretPosition(editor);
  const textBeforeCaret = text.slice(0, pos);
  
  // Find continuous alphabet characters OR a quote at the end of textBeforeCaret
  const match = textBeforeCaret.match(/([a-zA-Z]+|["'])$/);
  return match ? match[0] : '';
}

function updateHighlights() {
  const text = getEditorText();
  if (!text) {
    if (editor.innerHTML !== '') editor.innerHTML = '';
    return;
  }
  const pos = getCaretPosition(editor);
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const isHonorificsEnabled = localStorage.getItem('setting_honorifics') !== 'false';
  let highlighted = isHonorificsEnabled ? escaped
      .replace(/(김정은|김일성|김정일)/g, '<span class="honorific">$1</span>')
      .replace(/(김정숙)/g, '<span class="honorific-pink">$1</span>')
      .replace(/([《》〈〉])/g, '<span class="kp-font">$1</span>') : escaped;
  
  if (highlighted.endsWith('\n')) {
    highlighted += '<br>';
  }
  
  // Only update if it actually changed to avoid layout thrashing
  if (editor.innerHTML !== highlighted) {
    editor.innerHTML = highlighted;
    setCaretPosition(editor, pos);
  }
}

editor.addEventListener('pointerdown', () => { if (window.innerWidth <= 900) triggerTypingState(); });

editor.addEventListener('input', () => {
  updateHighlights();
  triggerTypingState();

  const buf = getRomanBuffer();
  updateGhostToken(buf);

  clearTimeout(debounceTimer);
  if (buf) {
    // Adaptive debounce: give longer words more time to finish being typed
    // before running the suggestion pipeline. Short words stay snappy at 380ms.
    // Long words (beyond the parser threshold) wait 600ms to avoid
    // firing on every intermediate keystroke of a long compound word.
    const delay = buf.length > PARSE_MAX_INPUT_LEN ? 600 : 380;
    debounceTimer = setTimeout(() => runSuggest(buf), delay);
  } else {
    hideCandidates();
  }
});

// ── Expand button ────────────────────────────────────────────────────────
if (btnExpand) {
  btnExpand.addEventListener('click', () => {
    state.candidatePage++;
    renderCandidatePage();
  });
}


// ═══════════════════════════════════════════════════════════════════
// SECTION 5 — Initialization
// ═══════════════════════════════════════════════════════════════════

async function init() {
  try {
    await loadDB();
    updateHighlights();
    editor.focus();
  } catch (err) {
    console.error('[IME] Failed to load DB:', err);
    setDbStatus('error', 'DB load failed');
    showToast(`DB load failed: ${err.message}`, 5000);
  }
}

init();

// --- Mobile Menu Logic ---
document.addEventListener('DOMContentLoaded', () => {

  // Mobile disclaimer cycling
  const mobileDisclaimerText = document.getElementById('mobile-disclaimer-text');
  if (mobileDisclaimerText) {
    const disclaimerMessages = [
      "This project is still in development, and the recommendation system may make mistakes.",
      "Tip: For long words, typing word by word works better."
    ];
    let discIndex = 0;
    setInterval(() => {
      mobileDisclaimerText.style.transition = 'opacity 1s ease-in-out';
      mobileDisclaimerText.style.opacity = '0';
      setTimeout(() => {
          discIndex = (discIndex + 1) % disclaimerMessages.length;
          mobileDisclaimerText.textContent = disclaimerMessages[discIndex];
          mobileDisclaimerText.style.opacity = '1';
        }, 1000); // wait for fade out
    }, 8000); // swap every 8 seconds
  }

  const btnMenu = document.getElementById('btn-mobile-menu');
  const menu = document.getElementById('mobile-menu');
  const btnTut = document.getElementById('btn-mobile-tutorial');
  const tutModal = document.getElementById('tutorial-modal');
  const btnMobileSettings = document.getElementById('btn-mobile-settings');

  if (btnMenu && menu) {
    btnMenu.addEventListener('click', (e) => {
      menu.classList.toggle('hidden');
      e.stopPropagation();
    });
    document.addEventListener('click', (e) => {
      if (!menu.contains(e.target) && e.target !== btnMenu) {
        menu.classList.add('hidden');
      }
    });
  }
  
  if (btnTut && menu && tutModal) {
    btnTut.addEventListener('click', () => {
      menu.classList.add('hidden');
      openModal(tutModal);
    });
  }
  if (btnMobileSettings && menu && settingsModal) {
    btnMobileSettings.addEventListener('click', () => {
      menu.classList.add('hidden');
      openModal(settingsModal);
    });
  }

  const btnMobileMode = document.getElementById('btn-mobile-mode');
  if (btnMobileMode && menu) {
    btnMobileMode.addEventListener('click', () => {
      toggleMode();
      menu.classList.add('hidden'); // Close menu after toggling
    });
  }

  // --- Mobile Expand Toggle ---
  const btnMobileUp = document.getElementById('btn-mobile-up');
  const btnMobileDown = document.getElementById('btn-mobile-down');
  const candidateBoxEl = document.getElementById('candidate-box');

  if (btnMobileUp && candidateBoxEl) {
    btnMobileUp.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!candidateBoxEl.classList.contains('mobile-expanded')) {
        candidateBoxEl.classList.add('mobile-expanded');
        renderCandidatePage();
      } else {
        if (state.allCandidates && state.activeCandidates && 
            state.activeCandidates.length < state.allCandidates.length) {
          state.candidatePage++;
          renderCandidatePage();
        }
      }
    });
  }
  if (btnMobileDown && candidateBoxEl) {
    btnMobileDown.addEventListener('click', (e) => {
      e.stopPropagation();
      candidateBoxEl.classList.remove('mobile-expanded');
      btnMobileUp.style.opacity = '1';
      btnMobileUp.style.pointerEvents = 'auto';
    });
  }
});




  // Splash Screen & Honorific Toggles
  const btnSplash = document.getElementById('setting-splash-screen-btn');
  const btnHonorifics = document.getElementById('setting-honorifics-btn');
  const btnTheme = document.getElementById('setting-theme-btn');

  function updateToggleBtn(btn, state) {
    if (!btn) return;
    btn.setAttribute('aria-checked', state ? 'true' : 'false');
    btn.classList.toggle('on', state);
    const textEl = btn.querySelector('.fm-text');
    if (textEl) textEl.textContent = state ? 'ON' : 'OFF';
  }

  if (btnSplash) {
    let state = localStorage.getItem('setting_splash_screen') !== 'false';
    updateToggleBtn(btnSplash, state);
    btnSplash.addEventListener('click', () => {
      state = !state;
      localStorage.setItem('setting_splash_screen', state);
      updateToggleBtn(btnSplash, state);
    });
  }

  if (btnHonorifics) {
    let state = localStorage.getItem('setting_honorifics') !== 'false';
    updateToggleBtn(btnHonorifics, state);
    btnHonorifics.addEventListener('click', () => {
      state = !state;
      localStorage.setItem('setting_honorifics', state);
      updateToggleBtn(btnHonorifics, state);
      updateHighlights(); // instantly apply/remove highlights
    });
  }

  if (btnTheme) {
    let state = localStorage.getItem('setting_light_theme') === 'true';
    updateToggleBtn(btnTheme, state);
    if (state) document.documentElement.classList.add('light-theme');
    
    btnTheme.addEventListener('click', () => {
      state = !state;
      localStorage.setItem('setting_light_theme', state);
      updateToggleBtn(btnTheme, state);
      if (state) {
        document.documentElement.classList.add('light-theme');
      } else {
        document.documentElement.classList.remove('light-theme');
      }
    });
  }

  // Load theme immediately at top of script to avoid flash if possible (already checking on DOM load)



  // --- LocalStorage Persistence (MutationObserver) ---
window.addEventListener('DOMContentLoaded', () => {
  const ed = document.getElementById('main-editor');
  if (!ed) return;
  
  const saved = localStorage.getItem('choson_editor_saved');
  if (saved) {
    ed.innerHTML = saved;
    // move cursor to end
    setTimeout(() => {
      try {
        const range = document.createRange();
        const sel = window.getSelection();
        range.selectNodeContents(ed);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch(e) {}
    }, 10);
  }
  
  const observer = new MutationObserver(() => {
    localStorage.setItem('choson_editor_saved', ed.innerHTML);
  });
  observer.observe(ed, { childList: true, characterData: true, subtree: true });
});
