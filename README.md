# 《새벽》 Saebyok
**A Chosongul Transliterator Webapp**

Saebyok is a client-side, predictive web-based text editor that allows users to type Chosongul (Korean) using the modified DPRK standard of McCune-Reischauer romanization rules. It is designed to be fast, responsive, and completely functional without a backend server.

## Features

- **Phonetic typing:** Latin letters become Chosongul as you type. Accents are optional (`choson` or `chosŏn`), and `k' t' p' ch'` give ㅋ ㅌ ㅍ ㅊ.
- **Verb endings and particles:** `kongbuhayossumnida` → 공부하였습니다, `hakkyoeso` → 학교에서. The particle 의 is said "e", so a final `e` offers both 의 and 에 (`chosone` → 조선의, 조선에), the one real texts use more with that word first.
- **Meanings:** short English glosses and hanja help tell homophones apart.
- **Learning:** words you pick move up next time. Everything stays in the browser.
- **Loanwords** (called Foreign mode before 2.1; **hidden for now**, the code is all still there: remove `hidden` from `#btn-loan` and from its line in How to use, both in `index.html`): type a word from another language as it is spelled, `computer` → 콤퓨터, with a spelled-by-sound fallback.
- **Romanize:** turns Chosongul back into Latin letters, in DPRK or McCune–Reischauer style. In DPRK style 의 is `ŭi` at the front or in the middle of a word (의사 `ŭisa`) and `e` at the back, as it is said (조선의 `josŏne`); McCune–Reischauer always writes `ŭi`. The leaders' names keep their official spelling (`Kim Jong Un`) and stand out as they do in the text.
- **Documents, My words, undo/redo.** Open `.txt` files (or drop them on the page) and save as `.txt`.
- **Newest headline**, linking to its source (see below).
- **Works offline** after the first visit, and installs as an app.

## Version number

Change it near the top of `index.html`, in three lines that stand together:

```html
<meta name="version" content="2.1" />
<title>Saebyok 2.1 - …</title>
<meta property="og:title" content="Saebyok 2.1 - …" />
```

The small logo, start screen and About text follow by themselves. Then change `name` and `short_name` in `manifest.json`, which is what the installed app is called.

## The headline

`news.json` holds the newest 경애하는 김정은동지의 혁명활동소식 headline: title, date and links. Visitors load only that small file from our own site, never the news sites.

On the start screen it sits at the top in the page's own colours, and is always there. While writing it is a strip above the toolbar in KCNA's colours (`.news` in `app.css`: background `#fceded`, line under it `#fde4e4`, heading `#d90014`, title `#444`). It carries the leader's name, so there is no button to close it, it has no animation, and nothing covers or darkens it: the sidebar, the windows and their shade start below it (`--clear-top`, set by `clearNews()` in `app.js`). While writing it behaves like the top of the page: scrolling down takes it out of view, and scrolling all the way up brings it back (`slide()` in `app.js`). Only a person's own scrolling does that, never the app itself.

`.github/workflows/news.yml` runs `.github/scripts/news.mjs` on GitHub four times a day. It reads KCNA's list, or VOK's front page if KCNA doesn't answer, and commits `news.json` when there is something newer. That commit makes Vercel publish the site again. If neither site answers, the last headline stays.

- It only runs once these files are on the `main` branch. To run it by hand: Actions → News line → Run workflow.
- To put VOK first, swap the two entries in `SOURCES` in `news.mjs`.
- The heading is part of `index.html` and links to KCNA's list. Without `news.json` it stands alone, without a title.
- GitHub pauses scheduled jobs after 60 days without activity in the repository, and sends an email first.

## Files

| File | What it does |
| --- | --- |
| `engine.js` | Suggestions, conjugation, romanization. No page code, so it also runs in Node. |
| `app.js`, `app.css`, `index.html` | The interface |
| `sw.js` | Offline support |
| `news.json` | The newest headline, written by `.github/scripts/news.mjs` |
| `data/dict.txt`, `data/gloss.txt` | Dictionary and meanings, built by the scripts below |

`db.json` belonged to the previous engine and is no longer loaded.

## Working on it

The scripts live in `tools/`, next to this folder.

```
node tools/serve.js                                      preview at http://127.0.0.1:8765
node tools/typing-tests.js                               typing accuracy tests
node tools/news-tests.mjs                                headline helper tests
node web/.github/scripts/news.mjs                        fetch the newest headline now
python tools/e2e.py                                      browser tests (preview must be running)
python tools/extract.py && node tools/build-dict.js      rebuild the dictionary
```
