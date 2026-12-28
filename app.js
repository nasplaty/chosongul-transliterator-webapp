/**
 * app.js — Saebyok interface: editor, suggestions, documents, settings.
 * The language work is all in engine.js.
 */
(() => {
  'use strict';
  const { Engine, romanize, romanizeRun, loanword, fold, clean } = Saebyok;
  const $ = id => document.getElementById(id);
  const phone = matchMedia('(max-width: 820px)');
  const editor = $('main-editor'), latin = $('latin'), page = $('writing'), box = $('candidate-box'), list = $('candidate-list');

  // ── Version number: set in index.html, <meta name="version"> ───────
  const VERSION = document.querySelector('meta[name=version]').content;
  for (const v of document.querySelectorAll('.version')) v.textContent = VERSION;
  document.title = document.title.replace('》', '》 ' + VERSION);

  // ── Saved settings ─────────────────────────────────────────────────
  const store = {
    get(k, d) { const v = localStorage.getItem(k); return v === null ? d : v; },
    json(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); return true; } catch { return false; } },
  };
  const on = (k, d = true) => store.get(k, String(d)) === 'true';

  // ── Toast ──────────────────────────────────────────────────────────
  let toastTimer;
  function toast(msg, action, run) {
    const t = $('toast'), [text, btn] = t.children;
    text.innerHTML = named(msg);
    btn.hidden = !action;
    btn.textContent = action || '';
    btn.onclick = () => { t.hidden = true; run(); };
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, action ? 6000 : Math.max(2200, msg.length * 75));
  }

  // ── Editor text and cursor ─────────────────────────────────────────
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const getText = () => editor.textContent.replace(/\u00a0/g, ' ');
  function toHtml(text) {
    let h = esc(text);
    if (on('setting_honorifics')) h = h.replace(/김정은|김일성|김정일/g, '<span class="honorific">$&</span>').replace(/김정숙/g, '<span class="honorific-pink">$&</span>');
    return text.endsWith('\n') ? h + '<br>' : h;
  }
  /** Titles are plain text apart from the leaders' names, which are bolder and a little larger. */
  function named(text) { const h = esc(text); return on('setting_honorifics') ? h.replace(/김정은|김일성|김정일|김정숙/g, '<span class="name">$&</span>') : h; }
  function titleField(el, onType, onEnter) {
    const paint = text => {
      const h = named(text);
      if (el.innerHTML === h) return;
      const s = getSelection(), here = document.activeElement === el && s.rangeCount && el.contains(s.focusNode);
      let at = 0;
      if (here) { const r = document.createRange(); r.selectNodeContents(el); r.setEnd(s.focusNode, s.focusOffset); at = Math.min(text.length, r.toString().length); }
      el.innerHTML = h;
      if (here) s.collapse(...pointAt(at, el));
    };
    const read = () => el.textContent.replace(/\s/g, ' ').slice(0, 80);
    el.addEventListener('beforeinput', e => { if (e.inputType.startsWith('format')) e.preventDefault(); });
    el.addEventListener('input', e => { if (!e.isComposing) paint(read()); onType?.(read().trim()); });
    el.addEventListener('compositionend', () => paint(read()));
    el.addEventListener('blur', () => { paint(read().trim()); el.scrollLeft = 0; });
    el.addEventListener('paste', e => { e.preventDefault(); document.execCommand('insertText', false, e.clipboardData.getData('text/plain').replace(/\s+/g, ' ')); });
    el.addEventListener('drop', e => e.preventDefault());
    el.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); onEnter(); } });
    return { get: () => read().trim(), set: paint };
  }
  function selection() {
    const s = getSelection();
    if (!s.rangeCount || !editor.contains(s.getRangeAt(0).startContainer)) return saved;
    const r = s.getRangeAt(0), pre = document.createRange();
    pre.selectNodeContents(editor);
    pre.setEnd(r.startContainer, r.startOffset);
    const a = pre.toString().length;
    return [a, a + r.toString().length];
  }
  let saved = [0, 0];
  document.addEventListener('selectionchange', () => {
    if (document.activeElement !== editor) return;
    saved = selection();
    if (!box.hidden && buffer()?.start !== shown.start) hide();
  });
  function pointAt(offset, el = editor) {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n, last = null;
    while ((n = walk.nextNode())) { if (offset <= n.length) return [n, offset]; offset -= n.length; last = n; }
    return last ? [last, last.length] : [el, 0];
  }
  function rangeOf(a, b) { const r = document.createRange(); r.setStart(...pointAt(a)); r.setEnd(...pointAt(b)); return r; }
  function setCaret(a) {
    const r = rangeOf(a, a), s = getSelection();
    s.removeAllRanges(); s.addRange(r);
    saved = [a, a];
    const c = caretBox(a), p = page.getBoundingClientRect();
    if (c.bottom > p.bottom - 12) page.scrollTop += c.bottom - p.bottom + 40;
    else if (c.top < p.top) page.scrollTop -= p.top - c.top + 20;
  }
  function caretBox(a) {
    const text = getText();
    const r = a < text.length && text[a] !== '\n' ? rangeOf(a, a + 1) : rangeOf(a, a);
    const b = r.getClientRects()[0];
    if (b && b.height) return b;
    if (a > 0 && text[a - 1] !== '\n') { const q = rangeOf(a - 1, a).getClientRects(); const e = q[q.length - 1]; if (e) return new DOMRect(e.right, e.top, 0, e.height); }
    const e = editor.getBoundingClientRect(), lh = parseFloat(getComputedStyle(editor).lineHeight);
    const br = editor.querySelector('br');
    return new DOMRect(e.left, br && a === text.length ? editor.getBoundingClientRect().top + (text.split('\n').length - 1) * lh : e.top, 0, lh);
  }

  /** Put new text in the editor and place the cursor. */
  function write(text, caret) {
    const h = toHtml(text);
    if (editor.innerHTML !== h) editor.innerHTML = h;
    if (document.activeElement === editor || !phone.matches) { editor.focus({ preventScroll: true }); setCaret(caret); } else saved = [caret, caret];
    changed(text);
  }
  /** The start screen: the logo with the cursor under it. Writing opens up the page. */
  const rootClass = document.documentElement.classList;
  let headline = null; // {title, date, url, list, source}
  const strip = $('news'), calm = matchMedia('(prefers-reduced-motion: reduce)'), tops = new Map();
  let away = 0, goal = 0, way = 0, glide = 0, resting = 0; // how far the headline has scrolled out of view, see slide()
  function setStart(v) {
    v = v && latin.hidden;
    if (rootClass.contains('start') === v) return;
    rootClass.toggle('start', v);
    slide(0, true);
    if (!v) shelf(false);
    const until = performance.now() + 320; // keep the suggestions at the cursor while the page opens
    (function follow() { place(); if (performance.now() < until) requestAnimationFrame(follow); })();
  }
  /** Nothing may cover the headline, because it carries the leader's name. The windows and every shade start below it, and so does a sidebar that would reach it.
      This is always up to date, not only while something is open: a sidebar that is closing is still on the page */
  function clearNews() {
    const n = $('news'), end = Math.max(0, Math.ceil(n.getBoundingClientRect().bottom)) + 'px', root = document.documentElement.style;
    rootClass.toggle('reaches', Math.min(...[...n.children].filter(a => a.offsetWidth).map(a => a.getBoundingClientRect().left)) < $('shelf').offsetWidth + 8);
    if (root.getPropertyValue('--clear-top') !== end) root.setProperty('--clear-top', end);
  }
  new ResizeObserver(clearNews).observe($('news'));
  function changed(text) {
    if (text) setStart(false);
    doc.text = text; doc.updated = Date.now();
    saveSoon(); drawCounts(text); drawLatin(text); drawTools();
  }

  // ── Undo history (the browser's own is lost whenever words convert) ─
  let past = [], future = [], lastKind = '', lastTime = 0;
  function record(kind, text, caret) {
    const now = Date.now(), top = past[past.length - 1];
    if (top && top.t === text) { top.c = caret; return; }
    if (kind === 'type' && lastKind === 'type' && now - lastTime < 900 && past.length > 1 && !/\s$/.test(text.slice(0, caret))) past[past.length - 1] = { t: text, c: caret };
    else past.push({ t: text, c: caret });
    if (past.length > 300) past.shift();
    future = []; lastKind = kind; lastTime = now;
  }
  function travel(from, to) {
    if (from === past ? past.length < 2 : !future.length) return;
    to.push(from.pop());
    const s = past[past.length - 1];
    lastKind = 'undo'; hide();
    write(s.t, s.c);
    kept = buffer()?.start ?? -1; // an undone word stays in Latin letters
    drawTools();
  }
  const undo = () => travel(past, future);
  const redo = () => { if (!future.length) return; past.push(future.pop()); const s = past[past.length - 1]; lastKind = 'redo'; hide(); write(s.t, s.c); };

  function replace(a, b, str, caret = a + str.length, kind = 'edit') {
    const t = getText();
    const next = t.slice(0, a) + str + t.slice(b);
    record(kind, next, caret);
    write(next, caret);
  }

  // ── The word being typed ───────────────────────────────────────────
  let kept = -1; // start of a word the person chose to leave in Latin letters
  function buffer(at) {
    let [a, b] = selection();
    if (a !== b) return null;
    if (at !== undefined) a = at;
    const before = getText().slice(0, a);
    const m = before.match(/[A-Za-zŏŭŎŬ'’]+$/);
    if (m) {
      const w = m[0].replace(/^['’]+/, '');
      if (w && (!/['’]$/.test(w) || /[ktph]['’]$/i.test(w))) return { start: a - w.length, end: a, text: w };
    }
    if (/["']$/.test(before)) return { start: a - 1, end: a, text: before[a - 1], quote: true };
    return null;
  }
  const before = start => {
    const t = getText().slice(0, start), m = t.match(/([가-힣]+)( ?)$/);
    return m ? { prev: m[1], attached: !m[2] } : { prev: '', attached: false };
  };

  // ── Suggestions ────────────────────────────────────────────────────
  let eng = null, gloss = '', foreign = false, timer = 0;
  let shown = { start: -1, end: -1, text: '', items: [], at: 0 };
  const PAGE = 10;

  function refresh() {
    clearTimeout(timer); timer = 0;
    const b = buffer();
    if (!b) { kept = -1; return hide(); }
    if (b.start === kept) return hide();
    kept = -1;
    if (b.quote) { show(b, [{ word: '《》', kind: 'mark' }, { word: '〈〉', kind: 'mark' }]); return; }
    if (!eng) return;
    const c = before(b.start);
    show(b, eng.suggest(b.text, { ...c, foreign, loans: foreign ? loans : null }));
  }
  function show(b, items) {
    if (!items.length) return hide();
    shown = { ...b, items, at: 0 };
    box.hidden = false;
    setExpanded(false);
    drawList();
    if (window.Highlight && CSS.highlights) CSS.highlights.set('typing', new Highlight(rangeOf(b.start, b.end)));
  }
  function hide() {
    clearTimeout(timer); timer = 0;
    if (box.hidden) return;
    box.hidden = true;
    shown = { start: -1, end: -1, text: '', items: [], at: 0 };
    window.CSS?.highlights?.delete('typing');
  }
  function drawList() {
    const { items, at } = shown;
    const first = phone.matches ? 0 : Math.floor(at / PAGE) * PAGE;
    const view = phone.matches ? items : items.slice(first, first + PAGE);
    list.replaceChildren(...view.map((x, i) => {
      const li = document.createElement('li');
      li.className = 'cand-item' + (first + i === at ? ' on' : '') + (x.kind === 'guess' ? ' guess' : '');
      li.setAttribute('role', 'option'); li.setAttribute('aria-selected', first + i === at);
      li.dataset.i = first + i;
      const num = document.createElement('span'); num.className = 'cand-num'; num.textContent = (i + 1) % 10;
      const w = document.createElement('span'); w.className = 'cand-word'; w.lang = 'ko'; w.textContent = x.word;
      if (on('setting_honorifics')) { if (/^(김정은|김일성|김정일)$/.test(x.word)) w.classList.add('honorific'); if (x.word === '김정숙') w.classList.add('honorific-pink'); }
      const info = document.createElement('span'); info.className = 'cand-info'; info.textContent = describe(x);
      li.append(num, w, info);
      return li;
    }));
    const cur = items[at], meaning = cur && meaningOf(cur);
    $('cand-note').textContent = items[0].kind === 'guess' ? 'Not in the dictionary, spelled by sound'
      : meaning && meaning.hanja && on('setting_gloss') ? `${cur.base || cur.word} ${meaning.hanja}` : 'Space to use, Esc to keep Latin';
    $('cand-prev').disabled = first === 0;
    $('cand-next').disabled = first + PAGE >= items.length;
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    place();
  }
  function place() {
    if (box.hidden) return;
    if (phone.matches) { box.style.left = box.style.top = ''; return; }
    const c = caretBox(shown.start), h = box.offsetHeight, w = box.offsetWidth;
    const below = c.bottom + 8;
    const top = below + h < innerHeight - 8 ? below : Math.max(8, c.top - h - 8);
    box.style.top = top + 'px';
    box.style.left = Math.max(8, Math.min(c.left - 40, innerWidth - w - 12)) + 'px';
  }
  function move(d) {
    const n = Math.max(0, Math.min(shown.items.length - 1, shown.at + d));
    if (n !== shown.at) { shown.at = n; drawList(); }
  }
  function turn(d) {
    const p = Math.floor(shown.at / PAGE) + d;
    if (p >= 0 && p * PAGE < shown.items.length) { shown.at = p * PAGE; drawList(); }
  }
  function setExpanded(v) { box.classList.toggle('open', v); $('btn-expand').setAttribute('aria-expanded', v); $('btn-expand').setAttribute('aria-label', v ? 'Show fewer suggestions' : 'Show all suggestions'); }

  /** Swap the typed letters for the chosen word. `extra` counts characters typed after them. */
  function commit(i = shown.at, extra = 0) {
    const x = shown.items[i];
    if (!x) return false;
    const { start, end, text } = shown;
    const mark = x.kind === 'mark';
    const space = !mark && on('setting_space', false) && !/^\s/.test(getText().slice(end + extra)) ? ' ' : '';
    if (!mark && on('setting_learn')) { eng.learn(text, x.word, before(start).prev); saveMemory(); }
    hide();
    replace(start, end + extra, x.word + space, start + (mark ? 1 : x.word.length + space.length), 'commit');
    return true;
  }
  /** Make sure the list matches what is typed right now (fast typists beat the timer). */
  function settle() {
    if (timer) refresh();
    return !box.hidden && shown.start !== kept;
  }

  // ── Meanings ───────────────────────────────────────────────────────
  const glossCache = new Map();
  function glossOf(word) {
    if (!gloss) return null;
    if (glossCache.has(word)) return glossCache.get(word);
    let lo = 0, hi = gloss.length, out = null;
    while (lo < hi) {
      const s = gloss.lastIndexOf('\n', ((lo + hi) >> 1) - 1) + 1, from = Math.max(s, lo);
      const e = gloss.indexOf('\n', from), line = gloss.slice(from, e < 0 ? gloss.length : e), tab = line.indexOf('\t');
      const w = line.slice(0, tab);
      if (w === word) { const [, en, hanja] = line.split('\t'); out = { en, hanja: hanja || '' }; break; }
      if (w < word) lo = from + line.length + 1; else hi = from;
    }
    if (glossCache.size > 4000) glossCache.clear();
    glossCache.set(word, out);
    return out;
  }
  // Straight after a word, 의 and 에 are its endings, not the nouns in the dictionary
  const ENDINGS = { 의: { en: '’s, of', hanja: '' }, 에: { en: 'at, in, to', hanja: '' } };
  const meaningOf = x => (ENDINGS[x.word] && before(shown.start).attached ? ENDINGS[x.word] : null) || glossOf(x.word) || (x.base ? glossOf(x.base) : null);
  function describe(x) {
    if (x.kind === 'own') return 'my word';
    if (x.kind === 'title') return '★';
    if (!on('setting_gloss')) return '';
    return meaningOf(x)?.en || (x.kind === 'guess' ? 'by sound' : '');
  }
  // English → Chosongul, read backwards out of the meanings
  let english = null;
  function loans(raw) {
    if (!gloss) return [];
    if (!english) {
      english = new Map();
      for (const line of gloss.split('\n')) {
        const [w, en] = line.split('\t');
        if (!en) continue;
        for (const g of en.toLowerCase().split(/[,;] /)) {
          const k = g.replace(/^(a|an|the) /, '');
          const m = k.match(/^(?:[a-z]+ )?([a-z]+)$/); // "computer", and "electronic computer"
          if (m) { const a = english.get(m[1]); if (a) a.push(w); else english.set(m[1], [w]); }
        }
      }
    }
    const sound = fold(romanizeRun(loanword(raw)[0] || '가'));
    const near = w => { const k = fold(romanizeRun(w)); let n = 0; for (const c of new Set(k.replace(/[aeiou]/g, ''))) if (sound.includes(c)) n++; return (k[0] === sound[0] ? 2 : 0) + n / Math.max(2, k.length / 2); };
    return (english.get(raw) || []).map(w => [w, near(w) * 2 + (eng.has(w)?.[1] || 0) * 0.4 - w.length * 0.3]).sort((a, b) => b[1] - a[1]).slice(0, 4).map(x => x[0]);
  }

  // ── Editor events ──────────────────────────────────────────────────
  editor.addEventListener('beforeinput', e => {
    const t = e.inputType;
    if (t === 'historyUndo') { e.preventDefault(); return undo(); }
    if (t === 'historyRedo') { e.preventDefault(); return redo(); }
    if (t.startsWith('format')) return e.preventDefault();
    const enter = t === 'insertParagraph' || t === 'insertLineBreak';
    if ((enter || (t === 'insertText' && e.data === ' ')) && e.cancelable && !(e.isComposing && !enter)) {
      if (settle()) { e.preventDefault(); commit(); return; }
      if (enter) { e.preventDefault(); const [a, b] = selection(); replace(a, b, '\n'); }
    }
  });
  editor.addEventListener('input', e => {
    const text = getText(), [caret] = selection();
    // Phone keyboards can send a whole word with its space at once: convert it afterwards
    if (eng && e.data?.endsWith(' ')) {
      const b = buffer(caret - 1);
      if (b && !b.quote && b.start !== kept) {
        if (shown.start !== b.start || shown.text !== b.text) shown = { ...b, items: eng.suggest(b.text, { ...before(b.start), foreign, loans: foreign ? loans : null }), at: 0 };
        if (commit(shown.at, 1)) return;
      }
    }
    if (!e.isComposing && editor.innerHTML !== toHtml(text)) { editor.innerHTML = toHtml(text); setCaret(caret); }
    record('type', text, caret);
    changed(text);
    clearTimeout(timer);
    if (buffer()) timer = setTimeout(refresh, box.hidden ? 60 : 25); else refresh();
  });
  editor.addEventListener('paste', e => {
    e.preventDefault();
    const [a, b] = selection();
    hide();
    replace(a, b, e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n'));
  });
  editor.addEventListener('drop', e => {
    const s = e.dataTransfer.getData('text/plain');
    if (!s) return;
    e.preventDefault();
    const [, b] = saved; replace(b, b, s);
  });
  editor.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
      else if (k === 'y') { e.preventDefault(); redo(); }
      return;
    }
    if (e.key === 'Tab') return hide();
    if (e.altKey || e.isComposing) return;
    if (/^[0-9]$/.test(e.key) && !phone.matches && settle()) {
      const first = Math.floor(shown.at / PAGE) * PAGE, i = first + ((+e.key + 9) % 10);
      if (shown.items[i]) { e.preventDefault(); commit(i); }
      return;
    }
    if (box.hidden) return;
    const act = { ArrowDown: () => move(1), ArrowUp: () => move(-1), ArrowRight: () => turn(1), ArrowLeft: () => turn(-1), PageDown: () => turn(1), PageUp: () => turn(-1), Escape: () => { kept = shown.start; hide(); } }[e.key];
    if (act) { e.preventDefault(); act(); }
  });
  editor.addEventListener('focus', () => { if (phone.matches) setStart(false); });
  editor.addEventListener('blur', () => { if (!phone.matches) hide(); else if (!getText()) setStart(true); });
  page.addEventListener('scroll', () => {
    place();
    const l = $('latin-text'), room = page.scrollHeight - page.clientHeight; // the Latin side follows along
    if (!latin.hidden && !phone.matches && room > 0) l.scrollTop = page.scrollTop / room * (l.scrollHeight - l.clientHeight);
  }, { passive: true });
  // The whole page is writable: a press anywhere puts the cursor at the end
  const sheet = document.querySelector('.page');
  const pressed = e => !latin.contains(e.target) && !editor.contains(e.target) && !(e.target === page && e.offsetX > page.clientWidth);
  sheet.addEventListener('mousedown', e => { if (!phone.matches && pressed(e)) { e.preventDefault(); editor.focus({ preventScroll: true }); setCaret(getText().length); } });
  sheet.addEventListener('click', e => { if (phone.matches && pressed(e)) { editor.focus({ preventScroll: true }); setCaret(getText().length); } });
  // On the start screen that includes the space around the headline and the disclaimer. Pressing a headline never takes the cursor away
  for (const el of [strip, document.querySelector('.foot')]) {
    const writes = e => rootClass.contains('start') && !e.target.closest('a');
    el.addEventListener('mousedown', e => { if (phone.matches || !(writes(e) || el === strip)) return; e.preventDefault(); if (writes(e)) editor.focus({ preventScroll: true }); });
    el.addEventListener('click', e => { if (phone.matches && writes(e)) editor.focus({ preventScroll: true }); });
  }
  addEventListener('resize', () => { place(); if (goal) slide(strip.offsetHeight, true); clearNews(); });

  // ── The headline scrolls away ──────────────────────────────────────
  // While writing it is like the top of the page: scrolling down, on it or on the text, takes it out of view first, and scrolling
  // all the way up brings it back. There is no button to close it, and on the start screen it stays where it is.
  const desk = document.querySelector('.desk'), latinText = $('latin-text');
  const scroller = t => ((phone.matches ? !latin.hidden : latinText.contains(t)) ? latinText : page);
  function put(v) {
    away = v; desk.style.setProperty('--away', v + 'px');
    for (const a of [page, latinText]) tops.set(a, a.scrollTop); // the text got more or less room: that isn't someone scrolling
    place(); clearNews();
  }
  /** Scroll it to `to` pixels out of view: at once under a finger, or as smoothly as a page scrolls for a mouse wheel */
  function slide(to, now) {
    to = Math.max(0, Math.min(strip.offsetHeight, to));
    way = Math.sign(to - goal) || way; goal = to;
    cancelAnimationFrame(glide);
    if (now || calm.matches) return put(goal);
    const from = away, began = performance.now();
    (function step(t) { const k = Math.min(1, Math.max(0, (t - began) / 130)); put(from + (goal - from) * k * (2 - k)); if (k < 1) glide = requestAnimationFrame(step); })(began);
  }
  /** It never stops half way, because that would cut through the name */
  function finish(wait) {
    clearTimeout(resting);
    resting = setTimeout(() => { if (goal > 0 && goal < strip.offsetHeight) slide(way > 0 ? strip.offsetHeight : 0); }, wait);
  }
  const still = t => rootClass.contains('start') || !!t.closest?.('.cand, .tools, .size-pop');
  desk.addEventListener('wheel', e => {
    if (still(e.target) || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    const a = scroller(e.target), by = e.deltaMode === 1 ? e.deltaY * 20 : e.deltaMode === 2 ? e.deltaY * a.clientHeight : e.deltaY;
    if (by > 0 ? goal >= strip.offsetHeight : goal <= 0 || a.scrollTop > 0) return; // the text's turn
    e.preventDefault(); slide(goal + by); finish(140);
  }, { passive: false });
  let finger = null;
  desk.addEventListener('touchstart', e => { finger = e.touches.length === 1 && !still(e.target) ? e.touches[0].clientY : null; clearTimeout(resting); }, { passive: true });
  desk.addEventListener('touchmove', e => {
    if (finger === null) return;
    const y = e.touches[0].clientY, by = finger - y; finger = y;
    if (by > 0 || scroller(e.target).scrollTop <= 0) slide(goal + by, true);
  }, { passive: true });
  for (const t of ['touchend', 'touchcancel']) desk.addEventListener(t, () => finish(0));
  // Any other way of scrolling: the scroll bar or the keys. Only a person's own scrolling takes it away, never the app following the cursor
  let byHand = 0, upKey = 0;
  desk.addEventListener('keydown', e => {
    byHand = /^(PageDown|ArrowDown|End)$/.test(e.key) ? performance.now() + 600 : 0;
    upKey = /^(PageUp|ArrowUp|Home)$/.test(e.key) ? performance.now() + 600 : 0;
    if (goal > 0 && scroller(e.target).scrollTop <= 0 && (e.key === 'PageUp' || (e.key === 'Home' && e.ctrlKey))) slide(0); // already at the top
  }, true);
  for (const a of [page, latinText]) a.addEventListener('pointerdown', e => { byHand = e.pointerType === 'mouse' && e.target === a && e.offsetX > a.clientWidth ? Infinity : 0; });
  addEventListener('pointerup', () => { byHand = 0; });
  for (const a of [page, latinText]) a.addEventListener('scroll', () => {
    const was = tops.get(a) || 0, at = a.scrollTop; tops.set(a, at);
    if (still(a)) return;
    if (at > was && goal < strip.offsetHeight && performance.now() < byHand) { slide(goal + at - was, true); finish(140); }
    else if (at < was && goal > 0 && (at <= 0 || (at < 30 && performance.now() < upKey))) { a.scrollTop = 0; slide(0); } // keys stop at the first line, just short of the top
  }, { passive: true });
  strip.addEventListener('focusin', () => { if (goal) slide(0, true); }); // reached with the Tab key

  // Pressing a suggestion or tool must not take focus (or the phone keyboard) away
  for (const el of [box, $('tools'), $('more-menu')]) el.addEventListener('mousedown', e => e.preventDefault());
  list.addEventListener('click', e => { const li = e.target.closest('.cand-item'); if (li) commit(+li.dataset.i); });
  $('btn-expand').onclick = () => setExpanded(!box.classList.contains('open'));
  $('cand-prev').onclick = () => turn(-1);
  $('cand-next').onclick = () => turn(1);
  // ── Documents ──────────────────────────────────────────────────────
  let docs = store.json('saebyok_docs', null), doc;
  const blank = (text = '') => ({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: '', text, updated: Date.now() });
  if (!Array.isArray(docs) || !docs.length) {
    const old = localStorage.getItem('choson_editor_saved'); // text from the previous version
    const holder = new DOMParser().parseFromString(old || '', 'text/html').body;
    docs = [blank(holder.textContent)];
  }
  const nameOf = d => d.title || d.text.trim().split('\n')[0].slice(0, 40) || 'Untitled';
  let saveTimer, warned = false;
  function saveNow() {
    clearTimeout(saveTimer);
    const ok = store.set('saebyok_docs', docs) && store.set('saebyok_open', doc.id);
    if (!ok && !warned) { warned = true; toast('This browser is out of space, so new text isn’t being saved. Copy or export it.'); }
    drawDocs();
  }
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 300); };
  addEventListener('pagehide', saveNow);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });
  // Another tab changed the documents: keep both sets of work
  addEventListener('storage', e => {
    if (e.key !== 'saebyok_docs' || !e.newValue) return;
    let theirs; try { theirs = JSON.parse(e.newValue); } catch { return; }
    docs = theirs.map(d => (d.id === doc.id ? doc : d));
    if (!docs.includes(doc)) docs.unshift(doc);
    drawDocs();
  });

  const title = titleField($('doc-title'), t => { doc.title = t; saveSoon(); }, () => { editor.focus(); setCaret(saved[1]); });
  const rename = titleField($('rename-input'), null, () => $('rename-form').requestSubmit());
  function open(d) {
    doc = d;
    hide(); kept = -1;
    past = [{ t: d.text, c: d.text.length }]; future = []; lastKind = '';
    editor.innerHTML = toHtml(d.text);
    saved = [d.text.length, d.text.length];
    title.set(d.title);
    setStart(!d.text && !(phone.matches && document.activeElement === editor));
    page.scrollTop = 0; slide(0, true);
    drawCounts(d.text); drawLatin(d.text); drawTools(); drawDocs();
    store.set('saebyok_open', d.id);
    if (!phone.matches) { editor.focus({ preventScroll: true }); setCaret(d.text.length); }
  }
  function drawDocs() {
    $('doc-list').replaceChildren(...docs.map(d => {
      const li = document.createElement('li'); li.className = 'doc' + (d === doc ? ' on' : '');
      const b = document.createElement('button'); b.className = 'doc-open'; if (d === doc) b.setAttribute('aria-current', 'true');
      const t = document.createElement('b'); t.innerHTML = named(nameOf(d));
      const s = document.createElement('small'); s.textContent = when(d.updated);
      b.append(t, s); b.onclick = () => { if (d !== doc) { saveNow(); open(d); } shelf(false); };
      const x = document.createElement('button'); x.className = 'doc-del'; x.setAttribute('aria-label', 'Delete ' + nameOf(d));
      x.innerHTML = '<svg><use href="#i-trash"/></svg>'; x.onclick = () => remove(d);
      li.append(b, x);
      return li;
    }));
  }
  function when(t) {
    const d = new Date(t), today = new Date();
    return d.toDateString() === today.toDateString() ? 'Today, ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() !== today.getFullYear() && { year: 'numeric' }) });
  }
  function remove(d) {
    const i = docs.indexOf(d);
    if (i < 0) return;
    docs.splice(i, 1);
    const spare = docs.length ? null : blank();
    if (spare) docs.push(spare);
    if (d === doc) open(docs[Math.min(i, docs.length - 1)]);
    saveNow();
    toast(`Deleted “${nameOf(d)}”`, 'Undo', () => {
      if (spare && !spare.text && docs.includes(spare)) docs.splice(docs.indexOf(spare), 1);
      docs.splice(Math.min(i, docs.length), 0, d); open(d); saveNow();
    });
  }
  $('btn-new').onclick = () => { shelf(false); if (!doc.text && !doc.title) { setStart(true); return editor.focus(); } saveNow(); const d = blank(); docs.unshift(d); open(d); saveNow(); editor.focus(); };
  $('t-rename').onclick = () => { menu(false); rename.set(doc.title); $('rename-input').dataset.hint = nameOf(doc); $('rename-modal').showModal(); $('rename-input').focus(); getSelection().collapse(...pointAt(80, $('rename-input'))); };
  $('rename-form').addEventListener('submit', e => { e.preventDefault(); doc.title = rename.get(); title.set(doc.title); saveNow(); $('rename-modal').close(); toast('Renamed'); });

  function shelf(v) {
    const was = $('shelf').classList.contains('open');
    if (v === was) return;
    $('shelf').classList.toggle('open', v); $('scrim').hidden = !v;
    if (v) { editor.blur(); hide(); $('btn-shelf-close').focus(); }
    else if (!phone.matches) editor.focus({ preventScroll: true });
  }
  $('btn-shelf').onclick = () => shelf(true);
  $('btn-shelf-close').onclick = $('scrim').onclick = () => shelf(false);
  addEventListener('keydown', e => { if (e.key === 'Escape' && $('shelf').classList.contains('open')) shelf(false); });

  // ── Open .txt files ────────────────────────────────────────────────
  async function readText(file) {
    if (file.size > 1.5e6) throw new Error(`${file.name} is too big to open here. The limit is 1.5 MB.`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const wide = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : '';
    let text;
    if (wide) text = new TextDecoder(wide).decode(bytes);
    else try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = new TextDecoder('euc-kr').decode(bytes); } // older Korean files
    if (text.includes('\0')) throw new Error(`${file.name} isn’t a plain text file.`);
    return text.replace(/\r\n?/g, '\n');
  }
  async function importFiles(files) {
    let last = null, n = 0;
    for (const f of files) {
      try {
        const d = blank(await readText(f));
        d.title = f.name.replace(/\.(txt|text)$/i, '').slice(0, 80);
        docs.unshift(d); last = d; n++;
      } catch (err) { toast(err.message); }
    }
    if (!last) return;
    if (!doc.text && !doc.title) docs.splice(docs.indexOf(doc), 1); // don't leave an empty page behind
    shelf(false); open(last); saveNow();
    if (n === files.length) toast(n === 1 ? `Opened “${last.title}”` : `Opened ${n} files`);
  }
  $('btn-import').onclick = () => $('file-input').click();
  $('file-input').onchange = async e => { await importFiles([...e.target.files]); e.target.value = ''; };
  const hasFiles = e => e.dataTransfer?.types.includes('Files');
  addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); rootClass.add('dropping'); } });
  addEventListener('dragleave', e => { if (!e.relatedTarget) rootClass.remove('dropping'); });
  addEventListener('drop', e => { rootClass.remove('dropping'); if (hasFiles(e)) { e.preventDefault(); importFiles([...e.dataTransfer.files]); } });

  // ── Copy, export, clear ────────────────────────────────────────────
  async function copy(text, done = 'Copied') {
    if (!text.trim()) return toast('Nothing to copy yet');
    try { await navigator.clipboard.writeText(text); toast(done); } catch { toast('Couldn’t copy. Select the text and copy it yourself.'); }
  }
  $('btn-copy').onclick = () => (latin.hidden ? copy(getText()) : copy($('latin-text').textContent, 'Latin letters copied'));
  async function exportText() {
    const text = getText();
    if (!text.trim()) return toast('Nothing to save yet');
    const name = nameOf(doc).replace(/[\\/:*?"<>|]/g, ' ').trim() + '.txt';
    const file = new File([text.replace(/\n/g, '\r\n')], name, { type: 'text/plain' });
    if (phone.matches && navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file] }); return; } catch (err) { if (err.name === 'AbortError') return; } }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('Saved ' + name);
  }
  function clear() {
    if (!getText()) return;
    hide(); replace(0, getText().length, '');
    toast('Text cleared', 'Undo', undo);
  }
  $('btn-export').onclick = exportText;
  $('btn-clear').onclick = clear;
  $('t-export').onclick = () => { menu(false); exportText(); };
  $('t-clear').onclick = () => { menu(false); clear(); };
  function menu(v) { $('more-menu').hidden = !v; $('t-more').setAttribute('aria-expanded', v); }
  $('t-more').onclick = () => menu($('more-menu').hidden);
  document.addEventListener('pointerdown', e => { if (!e.target.closest('#more-menu, #t-more')) menu(false); });
  $('t-undo').onclick = undo; $('t-redo').onclick = redo;
  $('t-quote').onclick = () => { const [a, b] = selection(); const t = getText().slice(a, b); replace(a, b, `《${t}》`, a + 1 + t.length); };
  function drawTools() { $('t-undo').disabled = past.length < 2; $('t-redo').disabled = !future.length; $('t-clear').disabled = $('t-export').disabled = !doc.text; }
  function drawCounts(t) {
    const n = [...t.replace(/\s/g, '')].length, w = (t.match(/\S+/g) || []).length;
    const line = n ? `${n.toLocaleString()} character${n === 1 ? '' : 's'}, ${w.toLocaleString()} word${w === 1 ? '' : 's'}` : '';
    for (const el of document.querySelectorAll('.counts')) el.textContent = line;
  }

  // ── Romanize ───────────────────────────────────────────────────────
  let latinStyle = store.get('latin_style', 'kp');
  $('latin-marks').checked = on('latin_marks');
  function drawLatin(t = getText()) {
    if (latin.hidden) return;
    for (const b of $('latin-style').children) b.setAttribute('aria-checked', b.dataset.latin === latinStyle);
    const h = esc(romanize(t, { style: latinStyle, marks: $('latin-marks').checked, names: true, said: true }));
    $('latin-text').innerHTML = on('setting_honorifics') ? h.replace(/\bKim (Il Sung|Jong Il|Jong Un)\b/g, '<span class="honorific">$&</span>').replace(/\bKim Jong Suk\b/g, '<span class="honorific-pink">$&</span>') : h;
  }
  $('latin-style').onclick = e => { const v = e.target.dataset.latin; if (v) { latinStyle = v; store.set('latin_style', v); drawLatin(); } };
  $('latin-marks').onchange = e => { store.set('latin_marks', String(e.target.checked)); drawLatin(); };
  /** PC: beside the text. Phone: in place of it. Copy always means the letters on show. */
  function showLatin(v) {
    hide(); menu(false);
    if (v && phone.matches) editor.blur();
    latin.hidden = !v;
    rootClass.toggle('latin-on', v);
    $('btn-reverse').setAttribute('aria-pressed', v);
    $('btn-copy').setAttribute('aria-label', v ? 'Copy Latin' : 'Copy'); // the button itself always says Copy
    setStart(!v && !getText());
    drawLatin();
  }
  $('btn-reverse').onclick = $('t-reverse').onclick = () => showLatin(latin.hidden);
  $('btn-latin-back').onclick = () => showLatin(false);

  // ── Typing mode ────────────────────────────────────────────────────
  function setMode(f) {
    foreign = f;
    rootClass.toggle('loan', f); // changes the hint on an empty page
    const seen = +store.get('loan_tip', 0);
    if (f && getText() && seen < 3) { store.set('loan_tip', String(seen + 1)); toast('Type it as spelled: computer → 콤퓨터'); }
    $('btn-loan').setAttribute('aria-checked', f);
    if (!phone.matches || document.activeElement === editor) editor.focus();
    refresh();
  }
  $('btn-loan').addEventListener('mousedown', e => e.preventDefault());
  $('btn-loan').onclick = () => setMode(!foreign);

  // ── My words ───────────────────────────────────────────────────────
  let words = store.json('saebyok_words', []);
  const reading = w => romanize(w, { marks: false });
  function drawWords() {
    $('word-list').replaceChildren(...words.map(w => {
      const li = document.createElement('li'), b = document.createElement('b'), s = document.createElement('span'), x = document.createElement('button');
      b.textContent = w.word; b.lang = 'ko'; s.textContent = w.reading || reading(w.word);
      x.className = 'icon-btn'; x.setAttribute('aria-label', 'Remove ' + w.word); x.innerHTML = '<svg><use href="#i-trash"/></svg>';
      x.onclick = () => { words = words.filter(y => y !== w); saveWords(); };
      li.append(b, s, x); return li;
    }));
  }
  function saveWords() { store.set('saebyok_words', words); eng?.setOwnWords(words); drawWords(); }
  $('word-ko').addEventListener('input', e => { const w = e.target.value.trim(); $('word-la').placeholder = /^[가-힣]+$/.test(w) ? reading(w) : 'Filled in for you'; });
  $('word-form').addEventListener('submit', e => {
    e.preventDefault();
    const word = $('word-ko').value.trim(), la = $('word-la').value.trim(), err = $('word-error');
    err.hidden = true;
    if (!/^[가-힣]+$/.test(word)) { err.textContent = 'Use Chosongul only, with no spaces.'; err.hidden = false; return $('word-ko').focus(); }
    if (la && !clean(la)) { err.textContent = 'Use Latin letters for how you type it.'; err.hidden = false; return $('word-la').focus(); }
    words = [{ word, reading: la }, ...words.filter(w => w.word !== word)];
    saveWords(); e.target.reset(); $('word-la').placeholder = 'Filled in for you'; $('word-ko').focus();
  });

  // ── Dialogs ────────────────────────────────────────────────────────
  for (const [btn, dlg] of [['btn-tutorial', 'tutorial-modal'], ['btn-words', 'words-modal'], ['btn-settings', 'settings-modal']]) $(btn).onclick = () => { shelf(false); $(dlg).showModal(); };
  for (const d of document.querySelectorAll('dialog')) {
    d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });
    d.addEventListener('close', () => { if (!phone.matches) { editor.focus({ preventScroll: true }); setCaret(saved[1]); } });
  }

  // ── Settings ───────────────────────────────────────────────────────
  const themeNow = () => store.get('setting_theme', store.get('setting_light_theme', 'false') === 'true' ? 'light' : 'dark');
  const systemLight = matchMedia('(prefers-color-scheme: light)');
  function applyTheme() {
    const t = themeNow(), real = t === 'auto' ? (systemLight.matches ? 'light' : 'dark') : t;
    document.documentElement.dataset.theme = real;
    document.querySelector('meta[name=theme-color]').content = real === 'light' ? '#cbddf5' : '#0c0e20';
    for (const b of $('theme-pick').children) b.setAttribute('aria-checked', b.dataset.themeSet === t);
  }
  $('theme-pick').onclick = e => { const t = e.target.dataset.themeSet; if (t) { store.set('setting_theme', t); applyTheme(); } };
  systemLight.addEventListener('change', applyTheme);
  applyTheme();

  const root = document.documentElement.style;
  const font = $('font-selector');
  font.value = store.get('choson_font', font.options[0].value);
  if (font.selectedIndex < 0) font.selectedIndex = 0;
  const applyFont = () => root.setProperty('--font-korean', font.value);
  font.onchange = () => { store.set('choson_font', font.value); applyFont(); };
  applyFont();

  const sizeKey = () => (phone.matches ? 'mobile_font_size' : 'pc_font_size');
  function applySize(v) {
    const s = Math.max(14, Math.min(48, +v || +store.get(sizeKey(), phone.matches ? 22 : 26)));
    if (v) store.set(sizeKey(), String(s));
    const at = page.scrollTop / page.scrollHeight; // stay at the same part of a long text
    root.setProperty('--text-size', s + 'px');
    page.scrollTop = at * page.scrollHeight;
    for (const el of document.querySelectorAll('.size-in')) el.value = s;
    for (const el of document.querySelectorAll('.size-out')) el.textContent = s;
    for (const el of document.querySelectorAll('[data-step]')) el.disabled = +el.dataset.step < 0 ? s <= 14 : s >= 48;
    place();
    return s;
  }
  for (const el of document.querySelectorAll('.size-in')) el.oninput = () => applySize(el.value);
  for (const el of document.querySelectorAll('[data-step]')) { el.onmousedown = e => e.preventDefault(); el.onclick = () => applySize(applySize() + +el.dataset.step); }
  function sizePop(v) {
    if ($('size-pop').hidden === !v) return;
    $('size-pop').hidden = !v; $('btn-size').setAttribute('aria-expanded', v);
    if (v) hide();
  }
  $('btn-size').onclick = () => sizePop($('size-pop').hidden);
  document.addEventListener('pointerdown', e => { if (!e.target.closest('.size')) sizePop(false); });
  addEventListener('keydown', e => { if (e.key === 'Escape' && !$('size-pop').hidden) { sizePop(false); editor.focus({ preventScroll: true }); } });
  phone.addEventListener('change', () => { applySize(); shelf(false); menu(false); sizePop(false); hide(); });
  applySize();

  for (const [id, key, def, after] of [
    ['set-gloss', 'setting_gloss', true], ['set-space', 'setting_space', false], ['set-learn', 'setting_learn', true],
    ['set-splash', 'setting_splash_screen', true], ['set-honorifics', 'setting_honorifics', true, () => { editor.innerHTML = toHtml(getText()); title.set(doc.title); drawDocs(); drawLatin(); drawNews(); }],
  ]) { const el = $(id); if (localStorage.getItem(key) === null) store.set(key, String(def)); el.checked = on(key); el.onchange = () => { store.set(key, String(el.checked)); after?.(); }; }

  let memTimer;
  const saveMemory = () => { clearTimeout(memTimer); memTimer = setTimeout(() => store.set('saebyok_memory', eng.memory), 800); };
  $('btn-forget').onclick = () => { if (eng) eng.memory = { picks: {}, pairs: {} }; clearTimeout(memTimer); localStorage.removeItem('saebyok_memory'); toast('Learned words forgotten'); };

  // ── Phone keyboard: keep everything inside the part you can see ────
  const vv = window.visualViewport;
  let tallest = 0;
  function fit() {
    if (!vv || !phone.matches) { for (const p of ['--vh', '--vt', '--kb']) root.removeProperty(p); document.documentElement.classList.remove('kb'); return; }
    tallest = Math.max(tallest, vv.height);
    root.setProperty('--vh', vv.height + 'px');
    root.setProperty('--vt', vv.offsetTop + 'px');
    root.setProperty('--kb', Math.max(0, innerHeight - vv.height - vv.offsetTop) + 'px');
    document.documentElement.classList.toggle('kb', tallest - vv.height > 140);
    clearNews();
  }
  vv?.addEventListener('resize', fit); vv?.addEventListener('scroll', fit);
  addEventListener('orientationchange', () => { tallest = 0; });
  phone.addEventListener('change', fit);
  fit();

  // ── Start ──────────────────────────────────────────────────────────
  function status(cls, text) { const s = $('db-status'); s.className = 'db-status ' + cls; s.lastElementChild.textContent = text; }
  /** The newest headline. It comes from our own news.json, so a slow news site never slows us down. */
  function drawNews() {
    if (!headline) return;
    const { title: text, date, url, list: all } = headline, item = $('news-item');
    $('news-list').firstElementChild.innerHTML = named('경애하는 김정은동지의 혁명활동소식');
    item.firstElementChild.innerHTML = named(text);
    item.lastElementChild.textContent = `[${date.replace(/-/g, '.')}.]`;
    item.href = url; $('news-list').href = all;
    $('news-list').title = `Opens ${new URL(url).host} in a new tab`;
    item.title = text + '\n' + $('news-list').title; // the line is cut short on narrow windows
    $('news').classList.add('on'); clearNews();
  }
  function setNews(n) {
    const ours = /^http:\/\/(kcna\.kp|www\.vok\.rep\.kp)\//;
    if (!n || typeof n.title !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(n.date) || !ours.test(n.url) || !ours.test(n.list)) return false;
    headline = n; drawNews(); return true;
  }
  // The headline from last time shows at once, so the toolbar doesn't move when the file arrives
  setNews(store.json('saebyok_news', null));
  async function loadNews() {
    const r = await fetch('news.json').catch(() => null);
    if (!r) return; // no connection: keep what we have
    if (setNews(r.ok ? await r.json().catch(() => null) : null)) return store.set('saebyok_news', headline);
    localStorage.removeItem('saebyok_news'); headline = null; $('news').classList.remove('on');
  }

  async function load(url, progress) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    if (!progress || !r.body) return r.text();
    const dec = new TextDecoder(), rd = r.body.getReader(), out = [];
    let n = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; n += value.length; out.push(dec.decode(value, { stream: true })); progress(n); }
    return out.join('') + dec.decode();
  }
  async function start() {
    status('loading', 'Loading dictionary');
    try {
      const text = await load('data/dict.txt', n => status('loading', `Loading dictionary, ${(n / 1e6).toFixed(1)} MB`));
      eng = new Engine(text);
      const m = store.json('saebyok_memory', null);
      if (m?.picks && m?.pairs) eng.memory = m;
      eng.setOwnWords(words);
      status('ready', 'Dictionary ready');
      if (buffer()) refresh();
      gloss = await load('data/gloss.txt').catch(() => '');
      if (!box.hidden) drawList();
    } catch (err) {
      console.error('[Saebyok]', err);
      status('error', 'Dictionary didn’t load');
      toast('The dictionary didn’t load. Check your connection.', 'Try again', start);
    }
  }
  open(docs.find(d => d.id === store.get('saebyok_open', '')) || docs[0]);
  drawWords();
  requestAnimationFrame(() => requestAnimationFrame(() => rootClass.add('live'))); // no motion on the first paint
  start();
  loadNews();

  // '2' = has seen this How to use. Version 1.1 wrote 'true', so people coming from it see the new one once
  const firstVisit = () => { if (store.get('saebyok_tutorial_seen', '') !== '2') { store.set('saebyok_tutorial_seen', '2'); $('tutorial-modal').showModal(); } };
  if ($('splash-quote-screen')?.hidden === false) addEventListener('splash-done', firstVisit, { once: true }); else firstVisit();

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
