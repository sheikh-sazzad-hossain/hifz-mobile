// The hifz follower: a port of the laptop app's live.py. It follows a recitation, reveals each word once it is
// said, marks mistakes and added words, finds the surah by itself, goes back / strays / relocks, and runs the
// silence prompt (Alafasy recites on). All logic is plain JS with no DOM; audio comes in with addAudio(), model
// passes go through `asr.hear(samples16k, { priority })`, everything else the follower needs is injected (`deps`).
//
// Differences from live.py (details in PORT.md section 8): one model serves live and check passes (live
// passes have priority); word times come from the CTC frames (live passes need no rough "spread" times);
// the follower is async (two loops sharing one thread: no locks, state is changed synchronously between awaits);
// view() returns data for the UI instead of HTML.
import * as quran from './quran.js';
import { SequenceMatcher } from './difflib.js';
import { detect, stripOpeners, round2 } from './detect.js';
import { pair, percentile, quietPieces } from './pair.js';

export const SAMPLE_RATE = 16000;
export const C = {
  WINDOW_S: 6.0, MAX_WINDOW_S: 20.0, UPDATE_EVERY_S: 0.25, LOOKAHEAD: 12, SHORT_SKIP: 3, LONG_SKIP_RUN: 3,
  FINAL_SKIP: 8, SILENCE: 0.01, DETECT_EVERY_S: 1.2, DETECT_MIN_WORDS: 4, DETECT_MARGIN: 1.4, DETECT_SURE_WORDS: 20,
  AUTO_AYAHS: 10, AUTO_EXTEND_AT: 15, LOST_S: 8, LOST_REDS: 5, LOST_OF: 8, RELOCK_EVERY_S: 4, NEW_SURAH_VOICED_S: 2,
  SWITCH_CONFIDENCE: 0.5, CONFIRMED_WORDS: 15, REWIND_RUN: 3, REWIND_MIN: 3, BACK_WORDS: 80, VERIFY_WINDOW_S: 7,
  VERIFY_MAX_S: 20, STUCK_S: 2.0, PLAY_LAG: 0.6, BACK_GRACE_S: 0.8, BACK_FRAMES: 8, BACK_LOUD: 6, LEAK_BLOCK: 15,
  BACK_VOICE: 0.35, BACK_LEAK: 1.6, QUIET: 0.12, QUIET_FLOOR: 0.004, AUDIT_AFTER: 2, AUDIT_BACK: 120, AUDIT_PAD_S: 0.4,
  AUDIT_ANCHOR: 4, AUDIT_TAIL_S: 3.0, AUDIT_MAX_S: 150.0, AUDIT_VOICE: 0.3, AUDIT_VOICED: 0.5, ADDED_WORD_MAX_S: 2.5,
  AUDIT_AGAIN_S: 1.5, ADDED_TRIES: 3, ADDED_NEAR: 3, ADDED_GAP: 3, REPEAT_AHEAD: 12, REPEAT_FAR_BACK: 400,
  ADDED_CLIP_S: 12.0, LAND_TAIL_S: 0.4, LAND_NEAR_S: 0.45, LAND_TRIES: 3, CLEAR_LETTERS: 5, SAY_WORD_S: 0.12, AGAIN: [[3, 2], [4.5, 1]], NEAR: 0.05, AHEAD_RUN: 4, NUDGE_S: 4, CHECK_EVERY_S: 4.0, MIN_WINDOW_S: 3.0, TARGET_PASS_S: 0.5, FINAL_AUDITS: 2, MAX_CLIP_S: 6.0, CLIP_CONTEXT_WORDS: 2,
};
export const DEFAULT_C = Object.freeze({ ...C });
export const DEFAULT_OPTS = Object.freeze({ slow: true, changed: true, skipped: true, added: true, stray: true, noAdvance: false, silenceHelp: 'surah', promptOnLook: false, teach: true, permanent: true, backAyahs: 1,
  ctxBefore: 2, ctxAfter: 1, myCtx: 2, fixed: false });
// permanent (T7): a mistake stays one though the reciter goes back and recites the place right; only remove() takes it away.
// false: the laptop's live.py, where a word recited again turns green. backAyahs: how many ayahs before the current one may
// be recited again without it being a mistake.
// Engine values from the settings (spec C3 §2.5): back to the defaults, then the overrides. Called only while nothing runs.
export function applyTuning(over = {}) {
  Object.assign(C, DEFAULT_C, over);
  LIKE_CACHE.clear();
  quran.setSimilarRatio(over.SIMILAR_RATIO ?? quran.SIMILAR_RATIO);
}
const FRAME = SAMPLE_RATE / 20; // 50 ms
const JOINED_PARTICLES = new Set(['يا', 'ويا', 'فيا', 'ها']); // vocative/"ha" the model joins to the next word
const OPENER_WORDS = new Set([...quran.words(quran.ISTIADHA), ...quran.words(quran.BASMALA)].map(quran.normalize));
const INVENTED = new Set(['والمومنين']);
const UNIT_ORDER = ['missed', 'pending', 'hint', 'given']; // a joined word shows the worst of its parts

const LIKE_CACHE = new Map();
// a, b normalized: the same word as the model hears it (quran.alike alone takes short words of the same letter
// groups for each other)
function like(a, b) {
  if (a === b) return true;
  const key = `${a}|${b}`;
  let v = LIKE_CACHE.get(key);
  if (v === undefined) {
    v = quran.alike(a, b) && new SequenceMatcher(a, b).ratio() >= 0.5;
    if (LIKE_CACHE.size > 1 << 17) LIKE_CACHE.clear();
    LIKE_CACHE.set(key, v);
  }
  return v;
}
const similar = quran.similar;
function fit(a, b) { // how well a heard word fits, 0 = not at all
  if (a === b) return 1;
  const key = `${a}~${b}`;
  let v = LIKE_CACHE.get(key);
  if (v === undefined) {
    v = similar(a, b) ? new SequenceMatcher(a, b).ratio() : 0;
    if (LIKE_CACHE.size > 1 << 17) LIKE_CACHE.clear();
    LIKE_CACHE.set(key, v);
  }
  return v;
}
const mid = ([s, e]) => (s + e) / 2; // middle of a [start, end] in the recording

// heard[run[j]] is text[k]: how far the run of heard words goes on along the text from there. Returns
// [heard words taken, last text index, words matched].
function runOn(text, heard, run, j, k) {
  let a = j + 1;
  let last = k;
  let matched = 1;
  let taken = j + 1;
  const step = (h, steps) => steps.find((d) => last + d < text.length && like(text[last + d], h)) ?? null;
  while (a < run.length) {
    let d = step(heard[run[a]], matched === 1 ? [1] : [1, 2]);
    if (d !== null) { last += d; matched++; a++; taken = a; continue; }
    if (matched > 1 && a + 1 < run.length) {
      d = step(heard[run[a + 1]], [1, 2]);
      if (d !== null) { last += d; matched++; a += 2; taken = a; continue; }
    }
    break;
  }
  return [taken - j, last, matched];
}

// The run's heard words from j on are the text again, not added: [heard words taken, index of the last text word]
// of the longest such stretch, or null.
function textAgain(text, surahs, heard, run, j, path, resume) {
  const surah = surahs[Math.min(path, text.length - 1)];
  const near = Math.max(0, path - C.BACK_WORDS);
  let best = null; // [matched, -dist, n, last]
  for (let k = Math.max(0, path - C.REPEAT_FAR_BACK); k < Math.min(text.length, path + C.REPEAT_AHEAD + 1); k++) {
    if ((k < near && surahs[k] !== surah) || !like(text[k], heard[run[j]])) continue;
    const [n, last, matched] = runOn(text, heard, run, j, k);
    const into = resume !== null && j + n === run.length && Math.abs(last + 1 - resume) <= 2;
    let ok;
    if (k >= path) ok = k === path || matched >= 3 || (into && last + 1 === resume);
    else ok = matched >= 4 || (k >= near && ((matched >= 2 && (last >= path - 1 || into)) || (into && last + 1 === resume)));
    const d = -Math.abs(path - k);
    if (ok && (best === null || matched > best[0] || (matched === best[0] && d > best[1]))) best = [matched, d, n, last];
  }
  return best && [best[2], best[3]];
}

// Words said in between the text's words that are neither the text nor going back over it, by passage:
// [[place, [heard indices]]], kind (Map heard index → "good" | "bad" | "ins"). onward (T7): of a passage read twice the alignment
// takes a word here and there for one of the next ayah; so what looks added is compared with the text beyond such words too.
function addedPassages(text, surahs, segLo, segHi, heard, onward = false) {
  const pairs = pair(text.slice(segLo, segHi), heard);
  const kind = new Map();
  for (const [ri, hj] of pairs) {
    if (hj !== null) kind.set(hj, ri === null ? 'ins' : (like(text[segLo + ri], heard[hj]) ? 'good' : 'bad'));
  }
  const passages = [];

  function explain(run, path0, resume) { // returns where the text again went on beyond the run: [last heard index, next text index]
    const on = onward ? [...run, ...range(run.at(-1) + 1, heard.length)] : run;
    let path = path0;
    let j = 0;
    const mine = []; // [place, heard indices, j of the last]
    while (j < run.length) {
      const again = textAgain(text, surahs, heard, run, j, path, resume) ?? (onward ? textAgain(text, surahs, heard, on, j, path, null) : null);
      if (again) { const [n, last] = again; path = last + 1; j += n; continue; }
      const m = mine.at(-1);
      if (m && m[0] === path && m[2] === j - 1) { m[1].push(run[j]); m[2] = j; } else mine.push([path, [run[j]], j]);
      j++;
    }
    if (resume === null) return null; // not (yet) in between: the reciter is still on it, or went on elsewhere
    // a passage right before the text is heard again: if text words in between were not heard, it came after them
    const m = mine.at(-1);
    if (m && m[2] === run.length - 1 && resume > m[0]) m[0] = resume;
    for (const [place, idx] of mine) passages.push([place, idx]);
    return j > run.length ? [on[j - 1], path] : null;
  }

  let run = [];
  let cur = segLo;
  let told = -1; // heard up to here is explained
  for (const [ri, hj] of pairs) {
    if (hj === null || hj <= told) continue;
    if (kind.get(hj) !== 'good') { run.push(hj); continue; }
    const beyond = run.some((x) => kind.get(x) === 'ins') ? explain(run, cur, segLo + ri) : null;
    run = [];
    if (beyond) [told, cur] = beyond; else cur = segLo + ri + 1;
  }
  if (run.some((x) => kind.get(x) === 'ins')) explain(run, cur, null);
  const merged = []; // one passage, though a word or two of it were aligned with the text
  for (const [place, idx] of passages) {
    const last = merged.at(-1);
    if (last && idx[0] - last[1].at(-1) <= C.ADDED_GAP + 1) last[1].push(...idx);
    else merged.push([place, [...idx]]);
  }
  return [merged, kind];
}

function commonPrefix(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

// word (heard) looks like a piece of `other` (a text word) that the model heard as two words
function splitPart(word, other) {
  const rev = (s) => [...s].reverse().join('');
  const common = Math.max(commonPrefix(word, other), commonPrefix(rev(word), rev(other)));
  return common >= 4 && common >= 0.6 * Math.min(word.length, other.length);
}

// A heard word (normalized) that can be added before text[place]: a word of the Quran, not one of the
// ta'awwudh/basmala or the model's usual invention, and not like the text right there.
function mayBeAddedAt(word, text, place) {
  if (!quran.mayBeAdded(word) || INVENTED.has(word)) return false;
  for (const o of OPENER_WORDS) if (quran.sameWord(o, word) && new SequenceMatcher(o, word).ratio() >= 0.5) return false;
  for (let k = Math.max(0, place - C.ADDED_NEAR); k < Math.min(text.length, place + C.ADDED_NEAR + 1); k++) if (quran.alike(text[k], word)) return false;
  for (let k = Math.max(0, place - 1); k < Math.min(text.length, place + 2); k++) if (splitPart(word, text[k])) return false;
  return true;
}

const defaultDeps = () => ({
  history: { levels: () => [], weakAttrs: () => [] },
  feedback: { sameAsAccepted: () => false, add: () => {} },
  alafasy: { spanAudio: () => null, wordStart: () => 0, contextAudio: () => null },
  indopak: { ayahWords: () => null },
});

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

export class Follower {
  // deps: { history: { levels(surah) → [[ayah, wi, level]], weakAttrs(surah) → [[ayah, wi, info]] },
  //         feedback: { sameAsAccepted(surah, ayah, wi, heard, clipSamples) → bool, add(...) },
  //         alafasy: { spanAudio(surah, ayah, wi, toEnd) → [src, from, to] | null, wordStart(surah, ayah, wi) → s,
  //                    contextAudio(surah, ayah, wi, before, after) → [src, from, to] | null },
  //         indopak: { ayahWords(surah, ayah) → [shown words] | null }, sleep(ms), newId() }
  constructor(surah = null, first = 1, last = null, deps = {}) {
    this.deps = { ...defaultDeps(), ...deps };
    this.opts = { ...DEFAULT_OPTS, ...(deps.opts ?? {}) };
    this.sleep = deps.sleep ?? sleepReal;
    this._newId = deps.newId ?? (() => Math.random().toString(16).slice(2, 14).padEnd(12, '0'));
    this._running = false;
    this._loops = [];
    this._id = null;
    this._leakSeen = null; // Alafasy's lowest level in the mic so far (kept across recordings)
    this.waitS = C.STUCK_S;
    this.pieceS = deps.pieceS ?? 20; // longest model pass of the check work (a slow phone sets less, so live passes wait less)
    this.look = false; // text shown (reading, not from memory); the app sets it
    this.reset(surah, first, last);
  }

  reset(surah = null, first = 1, last = null) {
    this._running = false;
    this._id = this._newId();
    this.auto = surah === null;
    this.words = [];
    this.weak = new Map(); // "surah:ayah:wi" → level (1..3)
    this.weakInfo = new Map();
    this._rangeEnd = 0; // a range chosen by hand is shown as chosen until recited this far
    this._buf = new Float32Array(SAMPLE_RATE * 60);
    this.len = 0; // samples of audio so far
    this._shown = new Set();
    this._levels = [];
    this._levelsVersion = 0;
    this._p90 = null;
    if (surah !== null) { this._load(surah, first, last); this._rangeEnd = this.words.length; }
    this.pos = 0; // index of the next word expected
    this.updatedAt = 0; // audio length (samples) at the last update
    this.advancedAt = 0; // audio length when the reciter last moved forward
    this.prompt = null; // {id, src, from, to}: the last Alafasy prompt; the page plays it
    this._prompts = 0;
    this.playing = null; // while Alafasy recites: {t0, f0, surah, from, end, voice}
    this._nextPromptAt = 0;
    this._relockAt = 0;
    this._lastCheckAt = 0;
    this._passRate = 0; // measured model seconds per audio second of live passes (0: not measured yet)
    this.paused = false;
    this._block = null; // detect.noAdvance: index of the red word the reciter must fix before going on
    this.stray = null; // {id, surah, ayah}: reciting another surah's ayah right now
    this._strays = 0;
    this._audited = new Set(); // "surah:ayah" re-heard for added words
    this._addedAt = []; // recording times (s) of the added words the audit found
    this._extra = null; // live: { job, heardT } of a heard word that may be an added one, for the check loop
    this._extraSeen = []; // { word (normalized), t (s), n: passes it was heard in, looked } of such words; heard twice = looked into, once
    this._log = []; // T7: what was heard lately, in the order it was said (_remember)
    this._logSpan = [0, 0]; // T7: from when to when the window last added to it went (s)
    this._onward = null; // [from, to] (s) of words he may have gone on to without having come back yet
    this._textAt = []; // when words of the text were heard (starts, the last ones)
    this._exactAt = []; // ...those heard exactly as they are written: never an added word
    this._nudgeAt = 0; // time (s) of the last reminder at a block
    this._ahead = []; // [from, to] (s) of what was recited past a red word that blocked
    this.nudges = 0; // reminders given: the page sounds the error tone again
    this.started = null;
    this.version = 0; // bumped on every change the view would show
  }

  get audio() { return this._buf.subarray(0, this.len); }

  get surah() { return this.words.length ? this.words[Math.min(this.pos, this.words.length - 1)].surah : null; }

  _wordsOf(surah, first, last) {
    // "t": [start, end] s in the recording once heard; "wi": index in its ayah (for Alafasy); "show": the Indo-Pak
    // text shown for it ("" if joined to the next word, see units()); later "looked" (text was on screen when the
    // word was reached) and "slip" (wrong or prompted before the reciter went back and recited it again)
    // T7: "skip": where the word was passed over (see _skipAt); "fixed": a mistake recited right later; "back": the
    // mistake is that the reciter went back further than allowed, to here
    const out = [];
    for (const [n, ws] of quran.ayahs(surah, first, last)) {
      const shown = this.deps.indopak.ayahWords(surah, n) || ws;
      ws.forEach((w, k) => out.push({ surah, ayah: n, wi: k, word: w, norm: quran.normalize(w), status: null, show: shown[k] }));
    }
    return out;
  }

  _load(surah, first, last) {
    this.words = [];
    this.weak = new Map();
    this.weakInfo = new Map();
    this._shown = new Set();
    this._append(surah, first, last);
  }

  _append(surah, first, last) {
    if (!this.words.some((w) => w.surah === surah)) { // where earlier sessions went wrong
      for (const [a, k, lvl] of this.deps.history.levels(surah)) this.weak.set(`${surah}:${a}:${k}`, lvl);
      for (const [a, k, d] of this.deps.history.weakAttrs(surah)) this.weakInfo.set(`${surah}:${a}:${k}`, d);
    }
    this.words.push(...this._wordsOf(surah, first, last));
    this.version++;
  }

  forgetMark(surah, ayah, wi) { // a mark the reciter cleared
    this.weak.delete(`${surah}:${ayah}:${wi}`);
    this.weakInfo.delete(`${surah}:${ayah}:${wi}`);
    this.version++;
  }

  // Keep text ahead of the reciter on screen: the next ayahs and, after a surah's last ayah, the next surah.
  _extend() {
    if (this.opts.fixed) return; // a test card is exactly its words
    const margin = this.auto || this.pos >= this._rangeEnd ? C.AUTO_EXTEND_AT : 1;
    while (this.words.length && this.words.length - this.pos < margin) {
      const last = this.words.at(-1);
      const count = quran.surahInfo(last.surah).ayahs;
      if (last.ayah < count) this._append(last.surah, last.ayah + 1, Math.min(count, last.ayah + C.AUTO_AYAHS));
      else if (last.surah < 114) {
        const nxt = last.surah + 1;
        this._append(nxt, 1, Math.min(quran.surahInfo(nxt).ayahs, C.AUTO_AYAHS));
      } else break;
    }
  }

  // Make sure the surah being recited is shown up to `ayah` and AUTO_AYAHS beyond.
  _showThrough(surah, ayah) {
    const last = this.words.at(-1);
    if (last.surah === surah) {
      const newLast = Math.min(quran.surahInfo(surah).ayahs, ayah + C.AUTO_AYAHS - 1);
      if (newLast > last.ayah) this._append(surah, last.ayah + 1, newLast);
    }
  }

  _partStart(i0) { // index of the first shown word of the surah that word i belongs to
    let i = i0;
    while (i > 0 && this.words[i - 1].surah === this.words[i].surah) i--;
    return i;
  }

  trim(a1, wi1, a2, wi2) { // test card: keep the words from (a1, wi1) to (a2, wi2) of what is loaded
    const i = this.words.findIndex((w) => w.ayah === a1 && w.wi === wi1);
    let j = -1;
    this.words.forEach((w, k) => { if (w.ayah === a2 && w.wi === wi2) j = k; });
    if (i < 0 || j < i) return false;
    this.words = this.words.slice(i, j + 1);
    this._rangeEnd = this.words.length;
    this.pos = 0;
    this._shown = new Set();
    this.version++;
    return true;
  }

  give(n) { // the first n words are given as the card's hint
    for (let k = 0; k < Math.min(n, this.words.length); k++) { this.words[k].status = 'given'; this.words[k].looked = true; }
    this.pos = Math.min(n, this.words.length);
    this.version++;
  }

  _atNewSurah() {
    if (this.opts.fixed) return false; // a surah was recited to its end and the next one has not been begun
    return this.pos > 0 && this.pos < this.words.length && this.pos === this._partStart(this.pos);
  }

  // --- background following ---

  // Follow in two loops (live and check) until halt()/finish(). One model serves both; live passes go first.
  start(asr) {
    this._running = true;
    this._loops = [this._liveLoop(asr), this._checkLoop(asr)];
  }

  async _liveLoop(asr) {
    while (this._running) {
      this.maybePrompt();
      if (this.playing) await this.sleep(50); // the mic hears Alafasy now, not the reciter
      else if (this.surah === null) {
        if (this.len - this.updatedAt >= C.DETECT_EVERY_S * SAMPLE_RATE) await this.findSurah(asr);
        else await this.sleep(100);
      } else if (this.due()) await this.update(asr);
      else await this.sleep(50);
    }
  }

  async _checkLoop(asr) {
    while (this._running) {
      if (this.playing) await this.sleep(100);
      else if (this.newSurahDue() || this.lost()) {
        this._relockAt = this.len;
        await this.findSurah(asr, { relock: true });
      } else if (this.verifyDue() || this.auditDue()) {
        // check work waits while the live loop has new audio to hear (a slow phone: live passes first), but at
        // most CHECK_EVERY_S of audio, so words never stay pending for long
        if (this.due() && this.len - this._lastCheckAt < C.CHECK_EVERY_S * SAMPLE_RATE) { await this.sleep(100); continue; }
        this._lastCheckAt = this.len;
        if (this.verifyDue()) await this.verify(asr); else await this.audit(asr);
      } else await this.sleep(100);
    }
  }

  async halt() {
    this._running = false;
    const loops = this._loops;
    this._loops = [];
    await Promise.all(loops);
  }

  // Stop listening but keep everything, so the reciter can look at (and listen to) the red words.
  async pause(asr) {
    await this.halt();
    this.paused = true;
    this._stopAlafasy(this.len);
    if (this.surah !== null) await this.verify(asr);
    this.version++;
  }

  // Listen again after pause(). Audio from the pause was never added, so the recording just goes on; a short
  // silence keeps the last word before the pause and the first after it apart.
  resume(asr) {
    this.paused = false;
    this.addAudio(new Float32Array(SAMPLE_RATE / 2));
    const now = this.len;
    this.updatedAt = this.advancedAt = this._relockAt = now; // quiet from before the pause is not stuck or lost
    this._nextPromptAt = now + Math.floor(this.waitS * SAMPLE_RATE);
    this.version++;
    this.start(asr);
  }

  // Recording stopped: stop the loops and take one last, longer look.
  async finish(asr) {
    await this.halt();
    this.paused = false;
    this._stopAlafasy(this.len);
    if (this.surah === null) await this.findSurah(asr, { final: true });
    if (this.surah !== null) {
      await this.verify(asr);
      await this.update(asr, { final: true });
      if (this.opts.permanent) await this.verify(asr);
      for (let n = 0; n < C.FINAL_AUDITS; n++) { // the last ayahs recited were not re-heard for added words yet
        if (this.auditDue(true) === null) break;
        await this.audit(asr, { final: true });
      }
    }
    this.version++;
  }

  // --- recognition ---

  addAudio(chunk) { // 16 kHz mono float32
    const n = Math.floor(chunk.length / FRAME) * FRAME;
    for (let f = 0; f < n; f += FRAME) {
      let s = 0;
      for (let i = f; i < f + FRAME; i++) s += chunk[i] * chunk[i];
      this._levels.push(Math.sqrt(s / FRAME));
    }
    this._levelsVersion++;
    if (this.len + chunk.length > this._buf.length) {
      const bigger = new Float32Array(Math.max(this._buf.length * 2, this.len + chunk.length));
      bigger.set(this._buf.subarray(0, this.len));
      this._buf = bigger;
    }
    this._buf.set(chunk, this.len);
    this.len += chunk.length;
  }

  _voice() { // the reciter's voice level: 90th percentile of all frame levels
    if (this._p90 === null || this._p90[0] !== this._levelsVersion) this._p90 = [this._levelsVersion, percentile(this._levels, 90)];
    return this._p90[1];
  }

  quietFor(seconds) { // the last `seconds` of the recording are silence
    const n = Math.floor(seconds * 20);
    if (this._levels.length < n) return false;
    let mx = -Infinity;
    for (let i = this._levels.length - n; i < this._levels.length; i++) mx = Math.max(mx, this._levels[i]);
    return mx < Math.max(C.QUIET_FLOOR, C.QUIET * this._voice());
  }

  // The reciter has been silent for waitS after starting: Alafasy (played by the page) recites on from the next
  // word, and goes on into the next surah, until the reciter's own voice is heard again (or pause/stop).
  maybePrompt() {
    if (this.playing) { this._followAlafasy(); return; }
    if (!this.waitS || this.surah === null || this.done() || (this.look && !this.opts.promptOnLook) || this.len < this._nextPromptAt || this._atNewSurah()
      || !this.words.slice(0, this.pos).some((w) => w.status === 'correct' || w.status === 'given') || !this.quietFor(this.waitS)) return;
    if (this.opts.silenceHelp === 'show' && this.opts.permanent && this._block !== null) { this._nextPromptAt = this.len + Math.floor(this.waitS * SAMPLE_RATE); return; } // the red word is shown already
    if (this.opts.silenceHelp === 'show') { // no audio: the next word is shown once, then waiting starts again
      this.hint();
      this._nextPromptAt = this.len + Math.floor(this.waitS * SAMPLE_RATE);
      return;
    }
    this._playFrom(this.pos, this._voice());
  }

  _playFrom(k, voice) { // Alafasy recites from word k to the end of its surah. voice: the reciter's own level
    const w = this.words[k];
    const stuck = this.opts.permanent && this._block !== null; // strict: only the word to be recited again
    const kind = stuck ? 'word' : this.opts.silenceHelp;
    const left = this.words.filter((x) => x.surah === w.surah && x.ayah === w.ayah).length;
    const last = kind === 'word' ? w.wi : kind === 'words3' ? Math.min(w.wi + 2, left - 1) : null;
    const found = this.deps.alafasy.spanAudio(w.surah, w.ayah, w.wi, kind === 'surah', last);
    if (!found) { this._nextPromptAt = this.len + Math.floor(this.waitS * SAMPLE_RATE); return; }
    this._prompts++;
    this.prompt = { id: `${this._id}-${this._prompts}`, src: found[0], from: found[1].toFixed(2), to: found[2].toFixed(2) };
    this.playing = { t0: this.len, f0: this._levels.length, surah: w.surah, from: found[1], end: found[2], voice, stuck };
    this.version++;
  }

  // While Alafasy recites: show each word as he reaches it (as a hint), go on into the next surah at a surah's
  // end, and stop once the reciter recites again.
  _followAlafasy() {
    const p = this.playing;
    const t = p.from + (this.len - p.t0) / SAMPLE_RATE - C.PLAY_LAG;
    while (!p.stuck && this.pos < this.words.length && this.words[this.pos].surah === p.surah) {
      const w = this.words[this.pos];
      if (this.deps.alafasy.wordStart(w.surah, w.ayah, w.wi) > t) break;
      if (w.status === null) { // after going back, words recited before stay
        w.status = 'hint';
        if (w.looked === undefined) w.looked = this.look;
      }
      this.pos++;
      this._extend();
      this.version++;
    }
    if (this._reciterBack()) this._stopAlafasy(this.len - C.BACK_FRAMES * FRAME);
    else if (t >= p.end) {
      this.playing = null;
      if (p.stuck || this.opts.silenceHelp !== 'surah') { this._stopAlafasy(this.len, p); return; } // ayah / 3 words / 1 word: back to waiting
      if (this.pos < this.words.length) this._playFrom(this.pos, p.voice);
      if (this.playing === null) this._stopAlafasy(this.len, p); // the Quran's end, or no audio for the next surah
    }
  }

  _reciterBack() { // the mic has been loud for the last 0.4 s, well above Alafasy's own level in it
    const p = this.playing;
    const levels = this._levels;
    const start = p.f0 + Math.floor(C.BACK_GRACE_S * 20); // he is heard in the mic from about here
    const past = levels.slice(start, levels.length - C.BACK_FRAMES);
    if (past.length < C.BACK_FRAMES) return false;
    // Alafasy's level in the mic, from his first LEAK_BLOCK only, or less if an earlier prompt measured less
    let leak = percentile(past.slice(0, C.LEAK_BLOCK), 90);
    if (this._leakSeen !== null) leak = Math.min(leak, this._leakSeen);
    if (past.length >= C.LEAK_BLOCK) this._leakSeen = leak;
    const loud = Math.max(C.QUIET_FLOOR, C.BACK_VOICE * p.voice, C.BACK_LEAK * leak);
    return levels.slice(-C.BACK_FRAMES).filter((x) => x >= loud).length >= C.BACK_LOUD;
  }

  // Alafasy stops. What the mic heard of him is silenced, up to just before `onset` (sample where the reciter's
  // voice began), so following never takes his words for the reciter's.
  _stopAlafasy(onset, p = null) {
    p = p ?? this.playing;
    this.playing = null;
    if (!p) return;
    this.version++;
    const cut = Math.max(p.t0, onset - Math.floor(0.2 * SAMPLE_RATE));
    this._buf.fill(0, p.t0, cut);
    const f1 = p.f0 + Math.floor((cut - p.t0) / FRAME);
    this._levels.splice(p.f0, f1 - p.f0); // nor does it count as the reciter's voice level
    this._levelsVersion++;
    const now = this.len;
    this.updatedAt = Math.max(p.t0, cut - SAMPLE_RATE); // following picks up from here
    this.advancedAt = this._relockAt = now;
    this._nextPromptAt = now + Math.floor(this.waitS * SAMPLE_RATE);
  }

  // The live window: WINDOW_S, or shorter when the phone is slow (a pass then takes about TARGET_PASS_S), never under MIN_WINDOW_S.
  _windowS() {
    if (!this._passRate || !this.opts.slow) return C.WINDOW_S; // device.slowPhone off: always the full window
    return Math.max(C.MIN_WINDOW_S, Math.min(C.WINDOW_S, C.TARGET_PASS_S / this._passRate));
  }

  due() { return this.len - this.updatedAt >= C.UPDATE_EVERY_S * SAMPLE_RATE; }

  // One model pass over audio (from sample `offset` of the recording), in pieces cut at quiet moments:
  // [[word, start s, end s]] with times in the whole recording.
  async _hear(asr, audio, offset, priority = 0) {
    const out = [];
    let ms = 0;
    for (const [off, piece] of quietPieces(audio, priority >= 1 ? 20 : this.pieceS)) {
      const r = await asr.hear(piece, { priority });
      ms += r.ms ?? 0;
      const t0 = (offset + off) / SAMPLE_RATE;
      for (const w of r.words) out.push([w.w, t0 + w.t0, t0 + w.t1]);
    }
    this._lastMs = ms;
    return out;
  }

  // Transcribe the recent audio (max 30 s) and lock onto the surah once sure. relock: following seems lost;
  // move only if the recent audio clearly is elsewhere.
  async findSurah(asr, { final = false, relock = false } = {}) {
    const audio = this.audio;
    if (!relock) this.updatedAt = audio.length;
    const stamp = this.advancedAt;
    let offset = Math.max(0, audio.length - 30 * SAMPLE_RATE);
    if (relock) { // only what came since the following stopped (at least 12 s)
      offset = Math.max(offset, Math.min(this.advancedAt - SAMPLE_RATE, audio.length - 12 * SAMPLE_RATE));
    }
    const window = audio.subarray(offset);
    if (window.length === 0 || peak(window) < C.SILENCE) return;
    const heardT = await this._hear(asr, window, offset, relock ? 0 : 1);
    const heard = heardT.map((h) => h[0]);
    // the model tends to invent a word for a word cut off at the end
    const found = detect((final ? heard : heard.slice(0, -1)).join(' '));
    if (!found || found.words < C.DETECT_MIN_WORDS) return;
    if (found.margin < C.DETECT_MARGIN && found.words < C.DETECT_SURE_WORDS && !final) return;
    // moving away while following needs more than finding the surah at the start, except where a surah has just ended
    if (relock && !this._atNewSurah() && (found.words < 2 * C.DETECT_MIN_WORDS || found.margin < C.DETECT_MARGIN)) return;
    let start;
    const was = this.pos;
    if (relock) {
      if (this.advancedAt !== stamp) return; // following moved on meanwhile: not lost after all
      start = this._relockTo(found, heardT, audio.length);
      if (start === null) { // the place seems right; still, a passage further on may be in this longer window
        if (this.opts.permanent && this.advancedAt === stamp) this.follow(heardT, { audioLen: audio.length, from: offset / SAMPLE_RATE, anywhere: true });
        return;
      }
    } else {
      if (this.words.length) return; // found meanwhile (or a new recording began)
      // from an ayah earlier: detect() may leave out the first ayah heard when its words are in the next one too
      const count = quran.surahInfo(found.surah).ayahs;
      this._load(found.surah, Math.max(1, found.first - 1), Math.min(count, found.first + C.AUTO_AYAHS - 1));
      start = 0;
    }
    // A (garbled) ta'awwudh/basmala is left out: aligned with the text, its words pushed the real ones out of place.
    let ht = heardT;
    if (start === this._partStart(start)) {
      const w0 = this.words[start];
      const [rest] = stripOpeners(ht.map((h) => quran.normalize(h[0])), !(w0.surah === 1 && w0.ayah === 1));
      ht = ht.slice(ht.length - rest.length);
    }
    this.advancedAt = this._relockAt = audio.length;
    // catch up over what was already recited while listening; words it skips get the same second look as in live following
    this.pos = this._catchUpStart(start, ht.map((h) => quran.normalize(h[0])));
    const from = this.pos;
    this.follow(ht, { final: true, audioLen: audio.length, from: offset / SAMPLE_RATE, lookahead: ht.length + 4 });
    if (this.opts.permanent) { // no silent jump: what lies between is skipped, unless the re-hearing finds it (following fell behind)
      const here = this.words[start].surah;
      if (relock && from > was && this.words[was].surah === here && this._begun(was)) this._skip(was, from, this.pos);
    } else for (const w of this.words.slice(start)) if (w.status === 'missed') w.status = 'pending';
    this.version++;
  }

  // Where in the text from `start` on the heard words (normalized) begin: the first of 3 words in a row found in them.
  _catchUpStart(start, heard) {
    const seg = this.words.slice(start).map((w) => w.norm);
    const found = new Set();
    for (const [ri, hj] of pair(seg, heard)) if (ri !== null && hj !== null && similar(seg[ri], heard[hj])) found.add(start + ri);
    const sorted = [...found].sort((a, b) => a - b);
    const first = sorted.find((k) => found.has(k + 1) && found.has(k + 2));
    const k = first !== undefined ? first : (sorted.length ? sorted[0] : start);
    // a misheard first word or two: still from the start of the ayah, so they get checked
    let ayahStart = k;
    while (ayahStart > start && this.words[ayahStart - 1].surah === this.words[k].surah && this.words[ayahStart - 1].ayah === this.words[k].ayah) ayahStart--;
    return k - ayahStart <= C.SHORT_SKIP ? ayahStart : k;
  }

  // Following seemed lost and the recent audio is `found`: where to follow on from (an index; the words from there
  // may have been replaced), or null to stay.
  _relockTo(found, heardT, audioLen) {
    const here = this.words[Math.min(this.pos, this.words.length - 1)];
    const { surah: s, first, last } = found;
    if (s === here.surah && first - 1 <= here.ayah && here.ayah <= last + 1) return null; // right place; the reciter is struggling
    const part = this._partStart(Math.min(this.pos, this.words.length - 1));
    const heard = heardT.map((h) => quran.normalize(h[0]));
    if (this.opts.fixed) { // test card: never moves to another surah; only rewinds inside the card, or warns
      if (s !== here.surah) {
        if (this.stray === null || this.stray.surah !== s) { this._strays++; this.stray = { id: `${this._id}-s${this._strays}`, surah: s, ayah: first }; this.version++; }
      } else { const back = this._wentBack(heard, this.pos); if (back !== null) this._rewind(back, audioLen, heardT); }
      return null;
    }
    if (s === here.surah && last < here.ayah) {
      // went back further than follow() looks; even before what is shown: show those too
      const shownFrom = this.words[part].ayah;
      if (first < shownFrom) {
        const added = this._wordsOf(s, first, shownFrom - 1);
        this.words.splice(part, 0, ...added);
        this.pos += added.length;
        this._shown = new Set([...this._shown].map((k) => (k >= part ? k + added.length : k)));
        this.version++;
      }
      const back = this._wentBack(heard, this.pos);
      if (back !== null) this._rewind(back, audioLen, heardT);
      return null;
    }
    if (s !== here.surah && this.words.slice(0, part).some((w) => w.surah === s && w.ayah === last)) {
      const back = this._wentBack(heard, this.pos); // back into the surah recited before this one
      if (back !== null) this._rewind(back, audioLen, heardT);
      return null;
    }
    if (s === here.surah) {
      // jumped ahead in the surah, or following fell far behind: go on from there, keeping everything recited on screen
      this._showThrough(s, last);
      for (let k = this.pos; k < this.words.length; k++) if (this.words[k].surah === s && this.words[k].ayah === first) return k;
      return null;
    }
    if (found.confidence < C.SWITCH_CONFIDENCE) return null;
    const nxt = this.words.slice(part, part + 15).filter((w) => w.surah === here.surah).map((w) => w.norm);
    if (this.pos === part && pair(nxt, heard).filter(([ri, hj]) => ri !== null && hj !== null && similar(nxt[ri], heard[hj])).length >= 3) {
      return null; // it is the surah shown next after all; following will catch up
    }
    if (this.pos > part && this._confirmed()) {
      // recited on into another surah by mistake: show that, don't follow it there
      if (!this.opts.stray) return null;
      if (this.stray === null || this.stray.surah !== s) {
        this._strays++;
        this.stray = { id: `${this._id}-s${this._strays}`, surah: s, ayah: first };
        this.version++;
      }
      return null;
    }
    // another surah begun after one ended (or the surah was found wrong at first): it replaces what was shown from there
    this.words.splice(part);
    const count = quran.surahInfo(s).ayahs;
    const firstShown = Math.max(1, first - 1); // as at the start (findSurah)
    if (part === 0) this._load(s, firstShown, Math.min(count, first + C.AUTO_AYAHS - 1));
    else this._append(s, firstShown, Math.min(count, first + C.AUTO_AYAHS - 1));
    this.stray = null;
    return part;
  }

  // A surah ended and the reciter is reciting, but not on into the next surah: look for which surah it is.
  newSurahDue() {
    if (!this._atNewSurah() || this.len - this._relockAt < C.DETECT_EVERY_S * SAMPLE_RATE) return false;
    const since = (this.len - this.advancedAt) / SAMPLE_RATE;
    return this._voicedS(since) >= C.NEW_SURAH_VOICED_S;
  }

  // Surah found, but the reciter keeps reciting without the text moving on, or most recent words are red.
  lost() {
    if (this.surah === null || this.done() || this.len - this._relockAt < C.RELOCK_EVERY_S * SAMPLE_RATE) return false;
    const settled = this.words.slice(0, this.pos).filter((w) => w.status !== 'hint' && w.status !== 'given').slice(-C.LOST_OF);
    const reds = settled.filter((w) => w.status === 'missed');
    // T7: a skipped passage is one event, however many words; what was corrected says nothing about the place now
    if ((this.opts.permanent ? new Set(reds.filter((w) => !w.fixed).map((w) => w.skip?.at)).size : reds.length) >= C.LOST_REDS) return true;
    const stalled = this.len - Math.max(this.advancedAt, this._nextPromptAt - Math.floor(this.waitS * SAMPLE_RATE));
    return stalled >= C.LOST_S * SAMPLE_RATE && !this.quietFor(C.STUCK_S) && this._voicedS(stalled / SAMPLE_RATE) >= C.LOST_S / 2;
  }

  // Enough of the surah being recited was recited right that it can't be a wrong detection.
  _confirmed() {
    if (this.opts.fixed) return true;
    const part = this._partStart(Math.min(this.pos, this.words.length - 1));
    const s = this.words[part].surah;
    return this.words.slice(part).filter((w) => w.surah === s && w.status === 'correct').length >= C.CONFIRMED_WORDS;
  }

  _voicedS(seconds) { // seconds of recitation (not silence) in the last `seconds`
    const n = Math.floor(seconds * 20);
    const recent = n > 0 ? this._levels.slice(-n) : [];
    if (!recent.length) return 0.0;
    const floor = Math.max(C.QUIET_FLOOR, C.QUIET * this._voice());
    return recent.filter((x) => x >= floor).length / 20;
  }

  pending() { const out = []; this.words.forEach((w, i) => { if (w.status === 'pending') out.push(i); }); return out; }

  // Word i was heard next to its neighbour in the text, wherever in `heard` (normalized).
  // heardT (T7): it counts only where the word was passed over, not where the reciter went back to it.
  _said(i, heard, heardT = null) {
    const sk = heardT && this.words[i].skip;
    const inGap = (k) => !sk || (mid(heardT[k].slice(1)) >= sk.from && mid(heardT[k].slice(1)) < sk.at);
    const pairs = heard.slice(0, -1).map((a, k) => [a, heard[k + 1], k]);
    const before = (a) => sk && i > 0 && fit(this.words[i - 1].norm, a) > fit(this.words[i].norm, a); // the word before it, which only sounds like it
    for (const j of [i - 1, i]) { // the pair before the word, then the pair after it
      if (j >= 0 && j + 1 < this.words.length
        && pairs.some(([a, b, k]) => similar(this.words[j].norm, a) && similar(this.words[j + 1].norm, b) && (j === i ? inGap(k) && !before(a) : inGap(k + 1)))) return true;
    }
    return false;
  }

  // Skipped words may be judged now: their re-hearing gets a little of what comes after the place gone on from (the
  // model's last word in a window is often garbage). At once when nothing more will be heard.
  verifyDue() {
    const p = this.pending();
    if (!this.opts.permanent || !this._running) return p.length > 0;
    return p.some((i) => !this.words[i].skip || this.len >= this.words[i].skip.ripe * SAMPLE_RATE);
  }

  // Re-hear skipped words with the model (or check them against heardT); only those it can't find become mistakes.
  async verify(asr, heardT = null) {
    let pending = this.pending();
    if (!pending.length) return;
    if (heardT !== null) { this._settle(heardT); return; }
    if (this.opts.permanent) { await this._verifySkips(asr); return; }
    // from a little before the first of them (it may have waited), or the last 7 s
    let t = null;
    for (let k = pending[0]; k >= 0; k--) if (this.words[k].t) { t = this.words[k].t[0]; break; }
    const audio = this.audio;
    let offset = audio.length - Math.floor(C.VERIFY_WINDOW_S * SAMPLE_RATE);
    if (t !== null) offset = Math.min(offset, Math.floor((t - 1.5) * SAMPLE_RATE));
    offset = Math.max(0, offset, audio.length - Math.floor(C.VERIFY_MAX_S * SAMPLE_RATE));
    const heardWords = await this._hear(asr, audio.subarray(offset), offset, 0);
    const heard = heardWords.map((h) => quran.normalize(h[0]));
    const unsure = [];
    for (const i of this.pending()) {
      if (this._said(i, heard)) this.words[i].status = 'correct'; else unsure.push(i);
    }
    this.version++;
    if (!unsure.length) return;
    this._retime(heardWords, unsure);
    this._settle(heardWords);
  }

  _settle(heardT) { // pending words heard in heardT become said; the others mistakes
    const heard = heardT.map((h) => quran.normalize(h[0]));
    for (const i of this.pending()) {
      if (this._said(i, heard)) this.words[i].status = 'correct'; else this._markMissed(i, heardT);
    }
    this.version++;
  }

  // T7: re-hear the places where words were passed over, and judge by what was said there and then.
  async _verifySkips(asr) {
    if (!this.verifyDue()) return;
    const skips = this.pending().map((i) => this.words[i].skip);
    let end = Math.min(this.len, Math.floor((Math.max(...skips.map((s) => s.ripe)) + 1) * SAMPLE_RATE));
    if (this.len - end < SAMPLE_RATE) end = this.len;
    const from = Math.floor((Math.min(...skips.map((s) => s.from)) - 1.5) * SAMPLE_RATE);
    const start = Math.max(0, Math.min(from, end - Math.floor(C.VERIFY_WINDOW_S * SAMPLE_RATE)), end - C.AUDIT_MAX_S * SAMPLE_RATE);
    const heardT = await this._hear(asr, this.audio.subarray(start, end), start, 0);
    let red = null;
    for (const s of new Set(this.pending().map((i) => this.words[i].skip))) {
      if (!skips.includes(s) || (this._running && this.len < s.ripe * SAMPLE_RATE)) continue; // passed over meanwhile
      let unsaid = this._unsaid(s, heardT);
      if (!unsaid.length) continue;
      // Was the reciter really further on? The words gone on from are heard there again, or he recited on from them.
      const there = (hs) => s.land.some(([w, t]) => hs.some((h) => Math.abs(mid(h.slice(1)) - t) < C.LAND_NEAR_S && (s.alone ? w.norm === quran.normalize(h[0]) : similar(w.norm, quran.normalize(h[0])))));
      const landed = (!s.returned && this.pos > this.words.indexOf(s.end) + 1) || there(heardT);
      if (!landed) {
        if (this._running && ++s.tries < C.LAND_TRIES) { s.ripe = this.len / SAMPLE_RATE + C.LAND_TAIL_S; continue; } // hear it once more, with more after it
        this._unskip(unsaid, s);
        continue;
      }
      // There was time to say them: the model's mishearings change with the window, so hear it in others too before calling it a mistake.
      // (One word he went on to and came back from must be heard in all of them.)
      let sure = true;
      for (const [a, b] of !s.alone && s.gap[2] - s.gap[1] < C.SAY_WORD_S * unsaid.length ? [] : C.AGAIN) {
        const from2 = Math.max(0, Math.floor((s.from - a) * SAMPLE_RATE), Math.floor((s.at - C.VERIFY_MAX_S) * SAMPLE_RATE));
        const again = await this._hear(asr, this.audio.subarray(from2, Math.floor((s.at + b) * SAMPLE_RATE)), from2, 0);
        unsaid = this._unsaid(s, again);
        sure = !s.alone || there(again);
        if (!unsaid.length || !sure) break;
      }
      if (!sure) { this._unskip(unsaid, s); continue; }
      for (const i of unsaid) { this._markMissed(i, heardT); if (this.words[i].status === 'missed') red = Math.min(red ?? i, i); }
    }
    if (red !== null) this._maybeBlock(red);
    this.version++;
  }

  _unsaid(s, heardT) { // the words of skip s that were not heard (heardT) where they were passed over
    const heard = heardT.map((h) => quran.normalize(h[0]));
    const mine = () => this.pending().filter((i) => this.words[i].skip === s);
    if (mine().length) this._realign(s, mine(), heard, heardT);
    for (const i of mine()) if (this._said(i, heard, heardT)) this._wasSaid(i);
    return mine();
  }

  // Skipped words `mine`: with a little more heard after them, the word "gone on from" may turn out to be one of them
  // (…وما for the ما before it): then those heard were said, and the rest were passed over before the next one heard.
  _realign(s, mine, heard, heardT) {
    const near = (j) => Math.abs(mid(heardT[j].slice(1)) - s.at);
    const lo = Math.max(0, mine[0] - C.REWIND_RUN);
    const land = mine.at(-1) + 1;
    const first = heardT.findIndex((h) => h[2] > s.gap[0] - 0.1);
    if (first < 0) return;
    const text = this.words.slice(lo, Math.max(land, this.words.indexOf(s.end)) + C.REWIND_RUN).map((w) => w.norm);
    const said = pair(text, heard.slice(first), C.NEAR)
      .filter(([ri, hj]) => ri !== null && hj !== null && similar(text[ri], heard[first + hj])).map(([ri, hj]) => [lo + ri, first + hj]);
    for (const [k, j] of said) if (mine.includes(k) && mid(heardT[j].slice(1)) >= s.from && mid(heardT[j].slice(1)) < s.at) this._wasSaid(k);
    const on = heardT.reduce((b, _, j) => (near(j) < near(b) ? j : b), first);
    const taken = said.find(([k, j]) => k >= mine[0] && j === on);
    if (!taken || taken[0] >= land) return;
    for (const [k, j] of said) if (k >= mine[0] && k < this.pos) { this.words[k].t = [heardT[j][1], heardT[j][2]]; if (mine.includes(k)) this._wasSaid(k); }
    const left = mine.filter((k) => this.words[k].status === 'pending');
    const next = said.find(([k]) => k > left[0]);
    if (next) { s.at = mid(heardT[next[1]].slice(1)); s.gap[2] = heardT[next[1]][1]; }
  }

  // The words from `k0` to before `land` were passed over: what follows them was heard, from the word at `land` on. Kept with
  // each of them, for judging them later by the recording's times:
  //   from, at: they could only have been said between these (the word before them; the middle of the first word after them)
  //   gap: as _explain wants it; land: the words gone on from, one of which must be heard again, and when (only the second, unless the first is clear: the last word of a window is often garbage); end, until: the last word of that run and its end; ripe: from when on
  //   (s in the recording) a re-hearing tells; tries: re-hearings in which the words gone on from were not heard
  _skipAt(k0, land, end, clear) {
    const before = [];
    for (let k = k0 - 1; k >= 0 && before.length < C.CLIP_CONTEXT_WORDS; k--) if (this.words[k].t) before.push(this.words[k].t);
    const t = this.words[land].t;
    const b = before[0] ?? null;
    const from = b ? Math.min(b[0], t[0]) : 0;
    const prev = b ? Math.min(b[1], t[0]) : Math.max(0, t[0] - 2);
    const run = land < end && this.words[land + 1].t?.[0] >= t[0] ? (clear ? [land, land + 1] : [land + 1]) : [land];
    return { from, at: mid(t), gap: [before.at(-1)?.[0] ?? prev, prev, t[0]], land: run.map((k) => [this.words[k], mid(this.words[k].t)]), until: this.words[end].t?.[1] ?? t[1], end: this.words[end], ripe: this.words[run[0]].t[1] + C.LAND_TAIL_S, tries: 0 };
  }

  _skip(k0, land, posAfter, clear = false) { // words k0..land-1 not recited yet become pending: verify() judges them
    while (land < posAfter && !this.words[land].t) land++;
    if (land >= posAfter) return;
    const s = this._skipAt(k0, land, posAfter - 1, clear);
    if (s.at - s.from > C.AUDIT_MAX_S) return; // following stood still for so long that it says nothing
    for (let k = k0; k < land; k++) {
      const w = this.words[k];
      if (w.status !== null) continue;
      if (w.looked === undefined) w.looked = this.look;
      w.status = 'pending';
      w.skip = s;
    }
  }

  _wasSaid(i) { // a passed-over word was heard where it belongs after all
    const w = this.words[i];
    w.status = 'correct';
    delete w.skip;
    delete w.fixed;
  }

  // The words "gone on from" were a mishearing: the reciter is still at the words that seemed skipped.
  _unskip(list, s) {
    for (const i of list) if (this.words[i].fixed) this._wasSaid(i); // recited since: that was the first time
    const left = list.filter((i) => this.words[i].status === 'pending');
    if (!left.length) return;
    for (let k = left[0]; k <= this.words.indexOf(s.end); k++) if (this.words[k].status !== 'missed') { this.words[k].status = null; delete this.words[k].skip; delete this.words[k].t; }
    this.pos = Math.min(this.pos, left[0]);
  }

  // Word i was matched with what was heard at its time w.t. T7: said again after going back, a mistake stays one.
  _match(i) {
    const w = this.words[i];
    if (!this.opts.permanent) { if (!w.added) w.status = 'correct'; return; } // audit's marks stay red
    if (w.status === 'correct' || w.status === 'given' || w.back) return;
    const m = mid(w.t);
    if (w.skip && m >= w.skip.at) { if (w.t[0] >= w.skip.until - 0.05) w.fixed = true; return; } // (before it: the words gone on from themselves)
    if (w.skip && m < w.skip.from) return; // the same word earlier in the text
    if (!w.added) this._wasSaid(i);
  }

  _begun(k) { // something of the surah of word k was recited before it
    return this.words.slice(this._partStart(k), k).some((w) => w.status !== null);
  }

  _ayahWords(i) { // indices [lo, hi) of the shown words of word i's ayah
    const { surah, ayah } = this.words[i];
    const same = (k) => this.words[k].surah === surah && this.words[k].ayah === ayah;
    let lo = i;
    let hi = i;
    while (lo > 0 && same(lo - 1)) lo--;
    while (hi < this.words.length && same(hi)) hi++;
    return [lo, hi];
  }

  // The first recently finished ayah not yet re-heard for added words, as [lo, hi]: all its words judged and the
  // reciter AUDIT_AFTER words past it. final: the recording has stopped; one of the last FINAL_AUDITS ayahs.
  auditDue(final = false) {
    if (!this.opts.added) return null; // detect.added off: no added-word audit (saves the phone's time too)
    if (this._extra && !final) return [];
    const due = (lo, hi) => {
      const w = this.words[lo];
      if (this._audited.has(`${w.surah}:${w.ayah}`)) return false;
      for (let k = lo; k < hi; k++) if (!['correct', 'missed', 'hint', 'given'].includes(this.words[k].status)) return false;
      return true;
    };
    if (final) {
      let i = this.pos;
      for (let n = 0; n < C.FINAL_AUDITS; n++) {
        if (i <= 0) break;
        const [lo, hi] = this._ayahWords(i - 1);
        if (due(lo, hi)) return [lo, hi];
        i = lo;
      }
      return null;
    }
    let i = Math.max(0, this.pos - C.AUDIT_BACK);
    while (i < this.pos) {
      const [lo, hi] = this._ayahWords(i);
      if (hi + C.AUDIT_AFTER > this.pos) return null;
      if (due(lo, hi)) return [lo, hi];
      i = hi;
    }
    return null;
  }

  // Re-hear a finished ayah for words the reciter added: said in between the text's words, and neither the text
  // nor going back over it. Each such passage turns the word it was said before red, with what was said.
  async audit(asr, { final = false } = {}) {
    const due = this.auditDue(final);
    if (due === null) return;
    if (!due.length) { // T7: a word just heard between two words of the text
      const { job, heardT } = this._extra;
      this._extra = null;
      const found = await this._addedFound(asr, job, heardT);
      if (found.length) this._markAdded(heardT, found);
      return;
    }
    const w0 = this.words[due[0]];
    this._audited.add(`${w0.surah}:${w0.ayah}`);
    const job = this._auditJob(due);
    if (job === null) return;
    let heardT = await this._hear(asr, this.audio.subarray(job.start, job.end), job.start, 0);
    let found = await this._addedFound(asr, job, heardT);
    // T7: words that were heard live again and again, but not in this long window: once more, cut a little differently
    if (!found.length && this._extraSeen.some((e) => e.n >= 3 && !e.looked && e.t * SAMPLE_RATE > job.start && e.t * SAMPLE_RATE < job.end && !this._textAt.some((a) => Math.abs(a - e.t) < 0.2))) {
      const start = Math.max(0, job.start - SAMPLE_RATE);
      heardT = await this._hear(asr, this.audio.subarray(start, job.end), start, 0);
      found = await this._addedFound(asr, job, heardT);
    }
    if (found.length) this._markAdded(heardT, found);
  }

  // T7: an added word is found at once, not only after its ayah. Of the heard words between two that matched the text (`at`:
  // text index → heard index), one that may be added (the audit's own filters) and was heard there in two passes is left
  // for the check loop, which looks at it as the audit does. Not one that was the text itself in an earlier pass (_textAt):
  // once the reciter goes back, the words before that are left over in the alignment.
  _lookForExtra(heard, heardT, at, lo) {
    const text = this.words.map((w) => w.norm);
    const used = new Set(at.values());
    let j = -1;
    // (what comes after the last text word, except at the window's end where the model invents, is only noted: for the audit)
    for (const [k, h] of [...at, [this.pos, heardT.findLastIndex((x) => x[2] < this.len / SAMPLE_RATE - C.LAND_TAIL_S) + 1]]) {
      for (let x = j + 1; j >= 0 && x < h && k <= this.pos; x++) {
        const t = heardT[x][1];
        if (used.has(x) || (this._onward && t >= this._onward[0] - 0.05 && t < this._onward[1]) || this._textAt.some((a) => Math.abs(a - t) < 0.2) || this._addedAt.some((a) => Math.abs(a - t) < 0.5) || !mayBeAddedAt(heard[x], text, k) || !this._voiced(t, heardT[x][2], this._voice())) continue;
        const e = this._extraSeen.find((y) => Math.abs(y.t - t) < 0.3 && quran.sameWord(y.word, heard[x]));
        if (!e) { this._extraSeen.push({ word: heard[x], t, n: 1, looked: false }); continue; }
        e.n++;
        if (e.looked || this._extra || k === this.pos) continue;
        e.looked = true;
        const view = [...this.words];
        this._extra = { heardT, job: { view, own: view.slice(lo, this.pos), seg: [lo, Math.min(this.pos + C.AUDIT_AFTER, view.length)], voice: this._voice(), addedAt: [...this._addedAt] } };
      }
      j = h;
    }
  }

  _auditJob([lo, hi]) {
    const pLo = lo > 0 ? this._ayahWords(lo - 1)[0] : lo;
    // the anchor: the last words heard before the ayah (further back if those of the ayah before were never heard)
    const before = [];
    for (let k = lo - 1; k > Math.max(-1, lo - 1 - C.BACK_WORDS) && before.length < C.AUDIT_ANCHOR; k--) if (this.words[k].t) before.push(k);
    const aLo = before.length ? Math.min(...before) : pLo;
    const firsts = [];
    for (const k of [...before, ...range(lo, Math.min(hi, lo + C.AUDIT_ANCHOR))]) {
      if (this.words[k].t) firsts.push(this.words[k].tFirst ?? this.words[k].t[0]);
    }
    if (!firsts.length) return null;
    if (!before.length) firsts.push(C.AUDIT_PAD_S); // from the start of the recording (at most AUDIT_MAX_S)
    // up to when the words right after it were last heard, not to now
    let end = this.len;
    const past = [];
    for (let k = hi; k < Math.min(hi + C.AUDIT_AFTER + 1, this.words.length); k++) if (this.words[k].t) past.push(this.words[k].t[1]);
    if (past.length) end = Math.min(end, Math.floor((Math.max(...past) + C.AUDIT_TAIL_S) * SAMPLE_RATE));
    const start = Math.max(0, Math.floor((Math.min(...firsts) - C.AUDIT_PAD_S) * SAMPLE_RATE), end - Math.floor(C.AUDIT_MAX_S * SAMPLE_RATE));
    if (end - start < SAMPLE_RATE) return null;
    const view = [...this.words]; // the dicts: the list may change meanwhile
    return { start, end, view, own: view.slice(lo, Math.min(hi + 1, view.length)),
      seg: [aLo, Math.min(this.pos + C.AUDIT_AFTER, view.length)],
      voice: this._levels.length ? this._voice() : 0.0, addedAt: [...this._addedAt] };
  }

  // The added passages to mark (addedPassages), as [[the word it was said before, first and last heard index]].
  async _addedFound(asr, job, heardT) {
    const { view } = job;
    const text = view.map((w) => w.norm);
    const heard = heardT.map((h) => quran.normalize(h[0]));
    const [passages, kind] = addedPassages(text, view.map((w) => w.surah), job.seg[0], job.seg[1], heard, this.opts.permanent);
    const found = [];
    for (const [place, idx] of passages) {
      if (place >= view.length || !job.own.some((w) => w === view[place])) continue; // left to the audit of its own ayah
      if (idx.some((j) => job.addedAt.some((t) => Math.abs(heardT[j][1] - t) < 0.5))
        || job.addedAt.some((t) => { const d = heardT[idx[0]][1] - t; return d > 0 && d <= 2.0; })) continue; // found before
      // Only over the reciter's voice, and with a word aligned with no text word
      const maybe = idx.filter((j) => !this._recitedAhead(heardT[j][1]) && !this._exactAt.some((a) => Math.abs(a - heardT[j][1]) < 0.2) && mayBeAddedAt(heard[j], text, place) && this._voiced(heardT[j][1], heardT[j][2], job.voice));
      if (!maybe.some((j) => kind.get(j) === 'ins')) continue;
      // heard again in a short window of its own: the model's mishearings and inventions change with the window
      let again = false;
      for (const j of maybe.slice(0, C.ADDED_TRIES)) if (await this._heardAgain(asr, heard[j], heardT[j][1], heardT[j][2])) { again = true; break; }
      if (again) found.push([view[place], idx[0], idx.at(-1)]);
    }
    return found;
  }

  // Turn the words added passages were said before red, each with what was said (and its clip), unless the reciter
  // marked the same reading there as right before.
  _markAdded(heardT, found) {
    for (const [w, first, last] of found) {
      for (let j = first; j <= last; j++) this._addedAt.push(heardT[j][1]);
      const k = this.words.indexOf(w);
      if (k < 0) continue; // gone from the view (another surah was found)
      const context = heardT[Math.max(0, first - C.CLIP_CONTEXT_WORDS)][1];
      this._explain(k, heardT, [context, heardT[first][1], heardT[last][2]]);
      if (!this.deps.feedback.sameAsAccepted(w.surah, w.ayah, w.wi, w.heard, w.clip)) {
        w.status = 'missed';
        w.added = true;
        if (this.opts.permanent) { // corrected once the word is recited again after this time
          const n = heardT.findIndex(([h, t0]) => t0 >= heardT[last][2] - 0.05 && similar(w.norm, quran.normalize(h)));
          w.skip = { at: n < 0 ? heardT[last][2] + 1 : heardT[n][2] };
          w.skip.until = w.skip.at;
          w.fixed = !!w.t && mid(w.t) > w.skip.at;
        }
        this._maybeBlock(k);
      }
    }
    this.version++;
  }

  async _heardAgain(asr, norm, startS, endS) { // the word (normalized) is heard again from AUDIT_AGAIN_S around its time
    const a = Math.max(0, Math.floor((startS - C.AUDIT_AGAIN_S) * SAMPLE_RATE));
    const r = await asr.hear(this.audio.subarray(a, Math.floor((endS + C.AUDIT_AGAIN_S) * SAMPLE_RATE)), { priority: 0 });
    return r.words.some((h) => quran.sameWord(norm, quran.normalize(h.w)));
  }

  // A word was really said between these times: loud somewhere, and not silent most of the time.
  _voiced(startS, endS, voice) {
    if (endS - startS > C.ADDED_WORD_MAX_S) return false;
    const part0 = this.audio.subarray(Math.floor(startS * SAMPLE_RATE), Math.floor(endS * SAMPLE_RATE) + FRAME);
    const n = Math.floor(part0.length / FRAME);
    if (!n) return false;
    let mx = 0;
    let voiced = 0;
    const floor = Math.max(C.QUIET_FLOOR, C.QUIET * voice);
    for (let f = 0; f < n; f++) {
      let s = 0;
      for (let i = f * FRAME; i < (f + 1) * FRAME; i++) s += part0[i] * part0[i];
      const lvl = Math.sqrt(s / FRAME);
      if (lvl > mx) mx = lvl;
      if (lvl >= floor) voiced++;
    }
    return mx >= Math.max(C.QUIET_FLOOR, C.AUDIT_VOICE * voice) && voiced / n >= C.AUDIT_VOICED;
  }

  // Exact times (from heardT) for the words near `around`.
  _retime(heardT, around) {
    const lo = Math.max(0, Math.min(...around) - 12);
    const hi = Math.min(this.words.length, Math.max(...around) + 12);
    const seg = this.words.slice(lo, hi).map((w) => w.norm);
    const heard = heardT.map((h) => quran.normalize(h[0]));
    for (const [ri, hj] of pair(seg, heard)) {
      if (ri !== null && hj !== null && similar(seg[ri], heard[hj])) this.words[lo + ri].t = [heardT[hj][1], heardT[hj][2]];
    }
  }

  // Word i wasn't heard next to its neighbours: red, unless what was heard in its place is that word after all, or it
  // was recited the same way as a time the reciter marked as right.
  _markMissed(i, heardT) {
    this._explain(i, heardT); // before turning red, so the view has its details
    const w = this.words[i];
    const raw = w.heard.split(/\s+/).filter(Boolean);
    const heard = raw.map(quran.normalize);
    if (this.opts.permanent && w.skip) { // of a passage passed over, only what was heard for this word
      const mine = range(0, this.words.length).filter((k) => this.words[k].skip === w.skip);
      if (mine.length > heard.length) w.heard = raw[pair(mine.map((k) => this.words[k].norm), heard).find(([ri]) => ri === mine.indexOf(i))[1]] ?? '';
    }
    const ok = heard.some((h) => similar(w.norm, h)) || quran.within(w.norm, heard) // one word heard split in two
      || (this.opts.permanent && heard.some((h, j) => heard[j + 1] && similar(w.norm, h + heard[j + 1])))
      || JOINED_PARTICLES.has(w.norm) // يَا أَيُّهَا is usually written as one word by the model
      || (w.heard ? !this.opts.changed : !this.opts.skipped) // detect.changed / detect.skipped off: not red
      || this.deps.feedback.sameAsAccepted(w.surah, w.ayah, w.wi, w.heard, w.clip);
    if (this.opts.permanent) { if (ok) this._wasSaid(i); else w.status = 'missed'; return; } // _verifySkips blocks, once for a whole passage
    w.status = ok ? 'correct' : 'missed';
    if (!ok) this._maybeBlock(i);
  }

  // detect.noAdvance (spec C3 §6.5): a word before the reciter's place turned red: the words after it go back to hidden and
  // following waits for that word to be recited again.
  _maybeBlock(k) {
    if (!this.opts.noAdvance || this._block !== null || !this._running || k >= this.pos || (this.opts.permanent && this.words[k].fixed)) return;
    this._block = k;
    this._nudgeAt = this.len / SAMPLE_RATE;
    for (let i = k + 1; i < this.pos; i++) { const st = this.words[i].status; if (st === 'correct' || st === 'pending') this.words[i].status = null; }
    this.pos = k;
    this.version++;
  }

  // T7, strict: whether the red word i is recited again in what was just heard, after heard index `after` (at: text index →
  // heard index). Next to its neighbour in the text, or by itself where no word soon after it fits as well.
  // The words gone on from do not count, but the last of them may be the red words themselves, recited again and only sounding
  // like that place: then what follows is rather the text after the red words than the text after that place.
  _blockHeard(i, heard, heardT, at, after) {
    const w = this.words[i];
    const near = (k, h) => this.words[k] && heard[h] !== undefined && similar(this.words[k].norm, heard[h]);
    const past = heardT.findIndex((h) => h[1] >= w.skip.until - 0.05); // the first word heard after them
    if (past < 0) return null;
    const goesOn = (k) => heard.slice(past, past + C.REWIND_RUN).reduce((a, h, x) => a + (this.words[k + x] ? fit(this.words[k + x].norm, h) : 0), 0); // ...from word k
    const again = (j) => mid(heardT[j].slice(1)) > w.skip.at && range(j, past + 1).every((x) => near(i + x - j, x)) && goesOn(i + past - j) > goesOn(this.words.indexOf(w.skip.end) + 1);
    for (let j = after + 1; j < heard.length; j++) {
      if (!similar(w.norm, heard[j]) || (j < past && !again(j))) continue;
      if (near(i - 1, j - 1) || near(i + 1, j + 1)) return j;
      if ((at.get(i) === j || w.norm.length > 2) && !this.words.slice(i + 1, i + 1 + C.LOOKAHEAD).some((x) => fit(x.norm, heard[j]) >= fit(w.norm, heard[j]))) return j;
    }
    return null;
  }

  // For a word that turned red: what the model heard in its place, and clips of that part of the recording.
  _explain(i, heardT, gap = null) {
    const w = this.words[i];
    let before;
    let after;
    let context;
    if (gap === null && this.opts.permanent && w.skip?.gap) { // the times when it was passed over; words of the same passage heard since narrow them
      gap = [...w.skip.gap];
      for (let k = i - 1; k >= 0 && this.words[k].t; k--) { const m = mid(this.words[k].t); if (m > gap[1] && m < w.skip.at) { gap[1] = this.words[k].t[1]; break; } }
      for (let k = i + 1; k < this.words.length && this.words[k].t; k++) { const m = mid(this.words[k].t); if (m > gap[1] && m < gap[2]) { gap[2] = this.words[k].t[0]; break; } }
    }
    if (gap !== null) {
      [context, before, after] = gap;
      after = Math.min(after, before + C.ADDED_CLIP_S);
    } else {
      const timedBefore = [];
      for (let k = i - 1; k >= 0 && timedBefore.length < C.CLIP_CONTEXT_WORDS; k--) if (this.words[k].t) timedBefore.push(k);
      before = timedBefore.length ? this.words[timedBefore[0]].t[1] : null;
      after = null;
      for (let k = i + 1; k < this.words.length; k++) if (this.words[k].t) { after = this.words[k].t[0]; break; }
      const endOfAudio = this.len / SAMPLE_RATE;
      if (before === null) before = Math.max(0.0, (after !== null ? after : endOfAudio) - 2.0);
      if (after === null || after <= before) after = Math.min(endOfAudio, before + 2.0);
      after = Math.min(after, before + C.MAX_CLIP_S);
      context = timedBefore.length ? this.words[timedBefore.at(-1)].t[0] : before;
    }
    context = Math.min(Math.max(context, before - 4.0), before); // after going back, words before may carry later times
    const pad = w.skip?.gap && !w.added ? 0 : 0.15; // of words passed over the neighbours' times are exact: not those neighbours again
    w.heard = heardT.filter(([, s, e]) => before - pad <= (s + e) / 2 && (s + e) / 2 <= after + pad).map((h) => h[0]).join(' ');
    w.heardPre = heardT.filter(([, s, e]) => context - 0.15 <= (s + e) / 2 && (s + e) / 2 < before - 0.15).map((h) => h[0]).join(' ');
    // the spans (s in the recording) let a mark be reviewed later
    w.span = [round2(Math.max(0.0, before - 0.25)), round2(after + 0.25)];
    w.ctxSpan = [round2(Math.max(0.0, context - 0.2)), w.span[1]];
    const cut = ([a, b]) => this.audio.slice(Math.floor(a * SAMPLE_RATE), Math.floor(b * SAMPLE_RATE));
    w.clip = cut(w.span);
    w.clipCtx = cut(w.ctxSpan);
  }

  // Hear the latest WINDOW_S (back to where the last pass ended, if a pass was slow). final: recording stopped; hear
  // everything since the last progress (max 30 s).
  async update(asr, { final = false } = {}) {
    const audio = this.audio;
    const last = this.updatedAt;
    this.updatedAt = audio.length;
    let start = Math.min(audio.length - Math.floor(this._windowS() * SAMPLE_RATE), last - SAMPLE_RATE);
    start = Math.max(start, audio.length - Math.floor(C.MAX_WINDOW_S * SAMPLE_RATE));
    if (final) start = Math.max(audio.length - 30 * SAMPLE_RATE, Math.min(start, this.advancedAt - 2 * SAMPLE_RATE));
    start = Math.max(0, start);
    const window = audio.subarray(start);
    if (window.length === 0 || peak(window) < C.SILENCE) return;
    const heardT = await this._hear(asr, window, start, final ? 0 : 1);
    if (!final && this._lastMs > 0) this._passRate = this._lastMs / 1000 / (window.length / SAMPLE_RATE); // s of model time per s of audio
    this.follow(heardT, { final, audioLen: audio.length, from: start / SAMPLE_RATE });
  }

  // Move forward over the expected words found in what was just heard. heardT: [[word, start s, end s]], times in
  // the whole recording.
  follow(heardT, { final = false, audioLen = null, from = heardT[0]?.[1], lookahead = C.LOOKAHEAD, anywhere = false } = {}) { // from: where the window begins (s)
    if (this._ahead.length) heardT = heardT.filter((h) => !this._wasAhead(h[1]));
    if (!heardT.length || this.done()) return;
    const keep = this.opts.permanent;
    if (keep && this._block === null && this._wentOnAndBack(this._remember(heardT, from, (audioLen ?? this.len) / SAMPLE_RATE))) heardT = heardT.filter((h) => !this._wasAhead(h[1]));
    if (!heardT.length) return;
    const heard = heardT.map((h) => quran.normalize(h[0]));
    // the window still holds some words confirmed earlier, so look a bit back too
    let lo = Math.max(0, this.pos - heard.length);
    if (keep) for (let n = 0, k = this.pos - 1; k >= 0 && n < heard.length; k--) { lo = Math.min(lo, k); n += this.words[k].status === 'correct' ? 1 : 0; } // skipped words are not in what was heard
    // ahead: `lookahead` words not yet recited (after going back, the ones recited before don't count)
    let hi = this.pos;
    let ahead = 0;
    while (hi < this.words.length && ahead < lookahead) {
      const st = this.words[hi].status;
      ahead += st === null || st === 'pending' ? 1 : 0;
      hi++;
    }
    const seg = this.words.slice(lo, hi).map((w) => w.norm);
    const matched = new Set();
    const at = new Map(); // text index → heard index
    for (const [ri, hj] of pair(seg, heard, keep ? C.NEAR : 0)) if (ri !== null && hj !== null && similar(seg[ri], heard[hj])) at.set(lo + ri, hj);
    if (keep) this._onlyNew(at, heard, heardT, hi);
    for (const [k, hj] of at) {
      matched.add(k);
      const w = this.words[k];
      w.t = [heardT[hj][1], heardT[hj][2]]; // where in the recording it was said
      if (w.tFirst === undefined) w.tFirst = heardT[hj][1]; // ...first (audit)
      if (keep) this._wasText(heardT[hj][1], heard[hj] === w.norm);
    }
    if (keep && this._block !== null) { // strict: the red word must be recited again before anything else moves
      if (!this._unblock(heard, heardT, at, audioLen ?? this.len)) return;
      for (const k of matched) if (!at.has(k)) matched.delete(k);
    } else if (this._block !== null) { // blocked on a red word: it must be recited again before anything else moves
      if (!matched.has(this._block)) return;
      const b = this.words[this._block];
      b.slip = true; b.added = false; b.status = 'pending';
      this._block = null;
    }
    // Runs of matched words: one starting at the next word is always taken. One further on (skipping words) needs 2-3
    // in a row, so a stray common word or a ta'awwudh/basmala echo can't jump ahead.
    let newPos = this.pos;
    let i = this.pos;
    while (i < hi) {
      if (!matched.has(i)) { i++; continue; }
      let end = i;
      while (matched.has(end + 1)) end++;
      // after going back, skipping words that were already recited costs nothing
      const run = end - i + 1;
      const gap = i - newPos;
      let skip = 0;
      for (let k = newPos; k < i; k++) { const st = this.words[k].status; skip += st === null || st === 'pending' ? 1 : 0; }
      if (gap === 0 || run >= C.LONG_SKIP_RUN || (run >= 2 && (skip <= C.SHORT_SKIP || (final && skip <= C.FINAL_SKIP)))) {
        if (!keep || !skip || !this._fitsBefore(i, range(i, end + 1).map((k) => heard[at.get(k)]))) newPos = end + 1;
      } else if (keep && final && run >= 2 && this._clearRun({ p: newPos, k: i, run: range(i, end + 1).map((k) => ({ h: heard[at.get(k)] })) })) newPos = end + 1; // nothing more comes to tell
      else if (keep && run === 1 && skip && skip <= C.SHORT_SKIP && at.get(newPos - 1) === at.get(i) - 1 && heardT[at.get(i)][2] <= (audioLen ?? this.len) / SAMPLE_RATE - 0.3 // not at the window's end, where the model invents
        && this._clearWord(i, heard[at.get(i)])) {
        newPos = end + 1;
      }
      i = end + 1;
    }
    if (newPos === this.pos && lookahead === C.LOOKAHEAD) {
      const back = this._wentBack(heard);
      if (back !== null && !(keep && this._fitsAhead(back, heard, heardT))) { this._rewind(back, audioLen ?? this.len, heardT); this.version++; return; }
      if (keep) newPos = this._passageAhead(heard, heardT, at, matched, anywhere) ?? newPos;
    }
    // Skipped words wait as "pending" until verify() has the model re-hear them; a live pass often just misses a word.
    for (let k = this.pos; k < newPos; k++) {
      const w = this.words[k];
      if (w.looked === undefined) w.looked = this.look;
      if (matched.has(k)) this._match(k);
      else if (keep) { if (w.status === null && newPos - this.pos) { let land = k; while (!matched.has(land)) land++; this._skip(k, land, newPos, this._clearWord(land, heard[at.get(land)])); } }
      else if (w.status === 'correct' || w.status === 'hint' || w.status === 'missed') { /* recited before the reciter went back */ }
      else if (final) this._markMissed(k, heardT);
      else w.status = 'pending';
    }
    // a skipped word may be heard clearly in a later, overlapping window
    for (const k of matched) {
      const w = this.words[k];
      if (k < this.pos && (w.status === 'pending' || w.status === 'missed')) this._match(k);
    }
    if (newPos > this.pos) {
      this.advancedAt = audioLen ?? this.len;
      this.stray = null; // back in this surah
    }
    this.pos = newPos;
    if (keep) for (const e of this._log) for (const [k, hj] of at) if (k < newPos && Math.abs(mid(e.t) - mid(heardT[hj].slice(1))) < 0.2) e.word = this.words[k];
    if (keep && this.opts.added && this._block === null) this._lookForExtra(heard, heardT, at, lo);
    this._extend();
    this.version++;
  }

  _wasText(t, exact = false) {
    const add = (list) => (list.some((x) => Math.abs(x - t) < 0.2) ? list : [...list.slice(-300), t]);
    this._textAt = add(this._textAt);
    if (exact) this._exactAt = add(this._exactAt);
  }

  // T7: a word not reached yet can only be heard after the one before it. Without this the old audio in the window, once
  // its context is gone, is matched with the same phrase further on.
  _onlyNew(at, heard, heardT, hi) {
    let k = this.pos - 1;
    while (k >= 0 && !this.words[k].t) k--;
    if (k < 0) return;
    const last = mid(this.words[k].t);
    if (at.has(k) && mid(heardT[at.get(k)].slice(1)) > last - 0.3) return; // matched where it was said last: the alignment keeps the order itself
    const early = [...at].filter(([x, j]) => x >= this.pos && heardT[j][1] < last);
    if (!early.length) return;
    for (const x of [...at.keys()]) if (x >= this.pos) at.delete(x);
    const first = heardT.findIndex((h) => h[1] >= last);
    if (first < 0) return;
    for (const [ri, hj] of pair(this.words.slice(this.pos, hi).map((w) => w.norm), heard.slice(first), C.NEAR)) {
      if (ri !== null && hj !== null && similar(this.words[this.pos + ri].norm, heard[first + hj])) at.set(this.pos + ri, first + hj);
    }
    for (const x of [...at.keys()]) if (x < this.pos && at.get(x) >= first) at.delete(x);
  }

  // T7: the heard words `hs`, matched with the text from word i on, fit an earlier place just as well (the words expected
  // now, or some recited before): not a jump ahead. One more word usually tells.
  _fitsBefore(i, hs, may = () => true) {
    const sum = (m) => {
      const fits = hs.map((h, x) => (this.words[m + x] ? fit(this.words[m + x].norm, h) : 0));
      return fits.includes(0) ? -1 : fits.reduce((a, b) => a + b, 0);
    };
    const here = sum(i);
    for (let m = i - 1; m >= Math.max(0, this.pos - C.BACK_WORDS); m--) if (may(m) && sum(m) >= here - 1e-9) return true;
    return false;
  }

  // T7: one heard word is enough to show that words were skipped: long, clearly word i, and no other near sounds like it.
  _clearWord(i, h) {
    if (Math.min(h.length, this.words[i].norm.length) < 4 || fit(this.words[i].norm, h) < 0.85) return false;
    for (let m = Math.max(0, this.pos - C.LOOKAHEAD); m < Math.min(this.words.length, i + C.LOOKAHEAD); m++) if (m !== i && similar(this.words[m].norm, h)) return false;
    return true;
  }

  // T7: add a window's words to the log: { h (normalized), t: [start, end], word: the text word it was taken for once following
  // passed it }. The model garbles what lies at the edge of a window: where a later window overlaps the log, the first half stays as it was heard.
  _remember(heardT, begin, end) {
    const [was0, was1] = this._logSpan; // the window before this one
    const from = begin > was0 + 0.05 && was1 > begin ? (begin + was1) / 2 : heardT[0][1] - 0.05;
    this._logSpan = [begin, end];
    const old = this._log.filter((e) => e.t[0] < from).slice(-60);
    const was = this._log.filter((e) => e.t[0] >= from && e.word);
    const until = old.at(-1)?.t[1] ?? 0;
    const now = heardT.filter((h) => h[1] >= from || mid(h.slice(1)) > until).map(([w, a, b]) => ({ h: quran.normalize(w), t: [a, b], word: was.find((e) => Math.abs(mid(e.t) - (a + b) / 2) < 0.2)?.word ?? null }));
    if (now[0]?.t[0] < until - 0.1) now.shift();
    this._log = [...old, ...now];
    return this._log;
  }

  // T7: the log against the text, in the order the words were said (the alignment of a window only shows the last time): did he
  // go on further on, and then come back to the place he had left, or before it? What lies between was passed over, however few
  // words he said there. Without coming back it stays open (_onward): more words, or the end, tell. True if anything was marked.
  _wentOnAndBack(log) {
    let p = this.words.slice(0, this.pos).some((w) => w.t) ? null : this.pos; // the word expected next
    let prev = null; // the last entry that was the text
    let on = null; // { p: the place he left, k: where he went on, next, run: [entries], before: [entries] }
    const found = [];
    this._onward = null;
    log.forEach((e, j) => {
      const own = e.word ? this.words.indexOf(e.word) : -1;
      if (own >= 0 && (!on || own >= on.k)) on = null; // following went there itself
      if (p === null && own < 0) return;
      const k = own >= 0 ? own : this._placeOf(e, log.slice(j + 1, j + 3), p, on, prev === null || prev === log[j - 1]);
      if (k === null) return;
      if (on && k >= on.k) { on.run.push(e); on.next = k + 1; } else {
        // the first words after a pause are often misheard: two in a row a little after the place he left are coming back too
        const near = on?.run.length > 1 && k > on.p && k <= on.p + C.SHORT_SKIP && [e, log[j + 1]].every((x, n) => x && this.words[k + n] && fit(this.words[k + n].norm, x.h) >= 0.85);
        if (on && (k <= on.p || near) && this._clearRun(on)) found.push(on);
        on = own < 0 && k > p && this.words.slice(p, k).some((w) => w.status !== 'correct') ? { p, k, next: k + 1, run: [e], before: [log[j - 2], prev] } : null;
      }
      p = k + 1;
      prev = e;
    });
    if (on && this._clearRun(on)) this._onward = [on.run[0].t[0], on.run.at(-1).t[1]];
    for (const o of found) {
      const [first, last] = [o.run[0].t, o.run.at(-1).t];
      const [ctx, b] = o.before.map((x) => x?.t ?? null);
      const s = { from: b ? mid(b) + 0.01 : Math.max(0, first[0] - 2), at: mid(first), gap: [(ctx ?? b)?.[0] ?? first[0], b ? b[1] : first[0], first[0]],
        land: o.run.slice(0, 2).map((x, n) => [this.words[o.k + n], mid(x.t)]), until: last[1], end: this.words[o.next - 1], ripe: last[1] + C.LAND_TAIL_S, tries: 0, returned: true, alone: o.run.length === 1 };
      for (const w of this.words.slice(o.p, o.k)) if (w.status === null) { w.status = 'pending'; w.skip = s; if (w.looked === undefined) w.looked = this.look; }
      this._ahead.push([first[0], last[1]]); // these words count for nothing else
    }
    if (found.length) this._log = log.filter((e) => !this._wasAhead(e.t[0]));
    return found.length > 0;
  }

  // The text word (index) the entry `e` of the log is, when word p is expected; next: the two entries after it; on: he may have gone
  // on further on just now; near: it was said right after the last one. What fits best together with those heard next; of equals
  // the one expected, then the place he left, then the nearest.
  _placeOf(e, next, p, on, near) {
    const fits = (k, x) => (x && this.words[k] ? fit(this.words[k].norm, x.h) : 0);
    let best = null;
    let most = 0;
    const look = (k, more, alone) => {
      const one = fits(k, e);
      const two = one && fits(k + 1, next[0]);
      if (!one || !(two || alone(one))) return;
      const sum = one + two + (two && fits(k + 2, next[1])) + more;
      if (sum > most + 1e-9) { best = k; most = sum; }
    };
    look(p, 0.5, () => true);
    if (on) look(on.p, 0.1, (one) => one === 1);
    const back = range(Math.max(0, p - C.BACK_WORDS), p);
    const far = (k) => (on && k <= on.p ? on.p - k : Math.abs(k - p)); // coming back, he starts near the place he left
    for (const k of [...back, ...this._reach(p)].sort((a, b) => far(a) - far(b) || a - b)) {
      if (k < p) look(k, 0, () => k >= p - C.SHORT_SKIP); // one word alone, far back: chance
      else look(k, 0, (one) => one === 1 && near && e.h.length > (k - p > C.SHORT_SKIP ? 2 : 1));
    }
    return best;
  }

  _reach(p) { // where he may go on when words are skipped at p: the look-ahead, and the starts of the later ayahs
    const out = range(p + 1, Math.min(p + C.LOOKAHEAD + 1, this.words.length));
    const surah = this.words[Math.min(p, this.words.length - 1)].surah;
    for (let k = p + C.LOOKAHEAD + 1; k < this.words.length && this.words[k].surah === surah; k++) if (this.words[k].wi === 0) out.push(k);
    return out;
  }

  // The run of words he may have gone on to is that place, and not one between, nor one before where he would start again: in the
  // same ayah, at the start of an ayah, or no further back than he would have gone on.
  _clearRun({ p, k, run }) {
    if (run.length === 1) {
      if (this.words[k].norm !== run[0].h || run[0].h.length < (k - p > C.SHORT_SKIP ? 3 : 2)) return false;
    } else { // all but one of them clearly, and not just two short words
      const right = run.filter((e, x) => this.words[k + x] && fit(this.words[k + x].norm, e.h) >= 0.85);
      if (right.length < run.length - 1 || right.reduce((n, e) => n + e.h.length, 0) < C.CLEAR_LETTERS) return false;
    }
    const ayah = p > 0 ? this._ayahWords(p - 1)[0] : 0;
    return !this._fitsBefore(k, run.map((e) => e.h), (q) => q >= ayah || p - q <= k - p || this.words[q].wi === 0);
  }

  // T7: the reciter went on at an ayah further on than the look-ahead reaches: its first three words were heard, in this
  // surah and fitting nowhere before. anywhere (following seemed lost): AHEAD_RUN words, wherever in an ayah. Returns the
  // index to follow on from.
  _passageAhead(heard, heardT, at, matched, anywhere) {
    const surah = this.words[Math.max(0, this.pos - 1)].surah;
    if (!this._begun(this.pos)) return null; // nothing recited yet: beginning elsewhere skips nothing
    let last = this.pos - 1;
    while (last >= 0 && !this.words[last].t) last--;
    const after = last >= 0 ? mid(this.words[last].t) : 0;
    for (let k = this.pos + 1; k < this.words.length && this.words[k].surah === surah; k++) {
      const starts = this.words[k].wi === 0;
      if (!starts && !anywhere) continue;
      const n = starts ? 3 : C.AHEAD_RUN;
      for (let j = 0; j + n <= heard.length; j++) {
        if (heardT[j][1] < after || !range(0, n).every((x) => this.words[k + x] && similar(this.words[k + x].norm, heard[j + x])) || this._fitsBefore(k, heard.slice(j, j + n))) continue;
        for (const x of [...at.keys()]) if (x >= this.pos) { at.delete(x); matched.delete(x); }
        for (let x = 0; x < n; x++) { this.words[k + x].t = [heardT[j + x][1], heardT[j + x][2]]; at.set(k + x, j + x); matched.add(k + x); }
        return k + n;
      }
    }
    return null;
  }

  // T7, strict: what was recited past the red word while that word blocked counts for nothing: neither as recited nor as a
  // mistake of its own. _wasAhead: of a block that is over; _recitedAhead: of the present one too.
  _wasAhead(t) { return this._ahead.some(([from, to]) => t >= from - 0.05 && t < to - 0.1); }
  _recitedAhead(t) {
    const open = this._block === null ? null : this.words[this._block].skip;
    return (!!open && t >= aheadFrom(open) - 0.05) || this._wasAhead(t);
  }

  // T7, strict: true once the red word was recited again (following goes on after it); else nothing moves.
  _unblock(heard, heardT, at, audioLen) {
    let b = this._block;
    let last = at.get(b) ?? -1;
    const w0 = this.words[b];
    if (last >= 0 && !w0.added && mid(w0.t) < w0.skip.at) { this._wasSaid(b); b++; } // the same audio, heard better: it had been said
    else {
      last = this._blockHeard(b, heard, heardT, at, -1);
      if (last === null) {
        const now = this.len / SAMPLE_RATE;
        if (now - this._nudgeAt >= C.NUDGE_S && [...at].some(([k, j]) => k > b && heardT[j][1] > this._nudgeAt)) { this.nudges++; this._nudgeAt = now; this.version++; } // reciting on regardless
        return false;
      }
      this._ahead.push([aheadFrom(w0.skip), heardT[last][1]]);
      this.words[b].fixed = true;
      this.words[b].t = [heardT[last][1], heardT[last][2]];
      b++;
      while (this.words[b]?.status === 'missed' && !this.words[b].fixed && this.words[b].skip) { // the other words of a skipped passage, one by one
        const j = this._blockHeard(b, heard, heardT, at, last);
        if (j === null) { this._block = this.pos = b; this._nudgeAt = this.len / SAMPLE_RATE; this.advancedAt = audioLen; this.version++; return false; }
        this.words[b].fixed = true;
        this.words[b].t = [heardT[j][1], heardT[j][2]];
        last = j;
        b++;
      }
    }
    this._block = null;
    this.pos = b;
    this.advancedAt = audioLen;
    for (const [k, j] of [...at]) if (k < b || j <= last) at.delete(k);
    return true;
  }

  // The last REWIND_RUN heard words (normalized) are a passage at least REWIND_MIN words before the current place: the
  // reciter went back to recite it again. Returns the index of that passage's first word, or null.
  _wentBack(heard, back = C.BACK_WORDS) {
    const n = C.REWIND_RUN;
    for (const drop of [0, 1]) { // the model may invent a last word for one cut off at the window's end
      const tail = heard.slice(Math.max(0, heard.length - drop - n), heard.length - drop);
      if (tail.length < n) continue;
      // from a little past the current place: the reciter may be a word or two ahead of the view
      for (let k = Math.min(this.pos + n, this.words.length - n); k >= Math.max(0, this.pos - back); k--) {
        let all = true;
        for (let m = 0; m < n; m++) if (!similar(this.words[k + m].norm, tail[m])) { all = false; break; }
        if (all) {
          if (k + n > this.pos - C.REWIND_MIN) return null;
          const a = this.words[k + n - 1];
          const b = this.words[k + n];
          return a.surah !== b.surah || a.ayah !== b.ayah ? null : k; // a passage that ends its ayah doesn't count
        }
      }
    }
    return null;
  }

  // T7: of the passage he seems to have gone back to (word `back` on) no word is new audio (a later window garbled what had been
  // heard well), or only the last ones are, and those fit a place ahead better.
  _fitsAhead(back, heard, heardT) {
    const here = this.words[this.pos - 1]?.t;
    if (!here) return false;
    const n = C.REWIND_RUN;
    const j = [n, n + 1].map((x) => heard.length - x).find((a) => a >= 0 && range(0, n).every((m) => similar(this.words[back + m].norm, heard[a + m])));
    const news = range(0, n).filter((m) => mid(heardT[j + m].slice(1)) >= mid(here) + 0.05);
    if (!news.length) return true;
    if (news.length === n) return false;
    const sum = (k) => news.reduce((a, m, x) => a + (this.words[k + x] ? fit(this.words[k + x].norm, heard[j + m]) : 0), 0);
    return range(this.pos, this.pos + C.LOOKAHEAD).some((k) => sum(k) > sum(back + news[0]) + 1e-9);
  }

  // Follow on from the passage at word k that the reciter went back to.
  _rewind(k, audioLen, heardT = null) {
    if (this.opts.permanent) { this._rewindKeep(k, audioLen, heardT); return; }
    for (const w of this.words.slice(k, this.pos)) if (w.status === 'missed' || w.status === 'hint') w.slip = true;
    for (let i = k; i < k + C.REWIND_RUN; i++) if (!this.words[i].added && this.words[i].status !== 'given') this.words[i].status = 'correct';
    this.pos = k + C.REWIND_RUN;
    this.advancedAt = audioLen;
    this.stray = null;
    this.version++;
  }

  // T7: the same, but mistakes stay (now corrected), and going back further than allowed is one more.
  _rewindKeep(k, audioLen, heardT) {
    const heard = heardT.map((h) => quran.normalize(h[0]));
    const n = C.REWIND_RUN;
    const j = [n, n + 1].map((x) => heard.length - x).find((a) => a >= 0 && range(0, n).every((m) => similar(this.words[k + m].norm, heard[a + m])));
    // a first word or two may still be from before he went back, only sounding like the text there
    const here = this.words[this.pos - 1].t;
    let from = here ? range(0, n).filter((m) => mid(heardT[j + m].slice(1)) < mid(here) + 0.05).length : 0;
    if (from === n) from = 0;
    // how many ayahs back, of those he recited in full: not one with words skipped (he went back for them), prompted or only shown
    const key = (w) => `${w.surah}:${w.ayah}`;
    const over = this.words.slice(k + from, this.pos).filter((w) => key(w) !== key(this.words[k + from]));
    const broken = new Set(over.filter((w) => w.status !== 'correct' && !(w.status === 'missed' && (w.fixed || w.added))).map(key));
    const ayahs = new Set(over.map(key).filter((x) => !broken.has(x))).size;
    for (const w of this.words.slice(k, this.pos)) if (w.status === 'hint') w.slip = true;
    for (let i = k + from; i < k + n; i++) {
      this.words[i].t = [heardT[j + i - k][1], heardT[j + i - k][2]];
      this._wasText(this.words[i].t[0]);
      this._match(i);
    }
    const w = ayahs > this.opts.backAyahs ? this.words.slice(k + from, k + n).find((x) => x.status === 'correct') : null;
    if (w) {
      this._explain(this.words.indexOf(w), heardT, [heardT[Math.max(0, j - C.CLIP_CONTEXT_WORDS)][1], heardT[j][1], heardT[j + n - 1][2]]);
      w.status = 'missed';
      w.back = w.fixed = true;
    }
    this.pos = k + n;
    this.advancedAt = audioLen;
    this.stray = null;
    this.version++;
  }

  // The reciter says red word i was recited right: show it as said, and remember the mishearing. false if i isn't red.
  accept(i) { return this.remove(i); }

  // Spec C3 §6.1: the reciter removes a red word (restorable). detect.teachOnRemove: the reading is remembered too.
  remove(i, taught = false) { // taught: this reading was taught already (its saved mark was cleared)
    if (!(i >= 0 && i < this.words.length) || this.words[i].status !== 'missed') return false;
    const w = this.words[i];
    if (this.opts.teach && !taught) { this.deps.feedback.add(w.surah, w.ayah, w.wi, w.word, w.heard ?? '', w.clip ?? null); taught = true; }
    w.removed = { added: !!w.added, slip: !!w.slip, taught, heard: w.heard ?? '', fixed: !!w.fixed, back: !!w.back, skip: w.skip };
    w.status = 'correct';
    w.slip = false;
    w.added = false;
    delete w.fixed; delete w.back; delete w.skip;
    if (this._block === i) { this._block = null; this.pos = i + 1; }
    this.version++;
    return true;
  }

  restore(i) { // puts a removed mistake back (and takes back what was taught)
    const w = this.words[i];
    if (!w?.removed) return false;
    if (w.removed.taught) this.deps.feedback.undo?.(w.surah, w.ayah, w.wi, w.removed.heard);
    w.status = 'missed';
    w.added = w.removed.added;
    w.slip = w.removed.slip;
    if (w.removed.fixed) w.fixed = true;
    if (w.removed.back) w.back = true;
    if (w.removed.skip) w.skip = w.removed.skip;
    delete w.removed;
    this.version++;
    return true;
  }

  peekRest() { // the rest of the ayah (from the next word) as hints
    if (this.surah === null || this.done()) return;
    const w0 = this.words[this._block ?? this.pos];
    while (!this.done() && this.words[this._block ?? this.pos].surah === w0.surah && this.words[this._block ?? this.pos].ayah === w0.ayah) this.hint();
  }

  hint() { // reveal the next word without reciting it
    if (this._block !== null) { // at a block the hint shows the red word itself and ends the block
      const w = this.words[this._block];
      if (!this.opts.permanent) { w.status = 'hint'; w.added = false; } // T7: it stays the mistake it is
      this.pos = this._block + 1;
      this._block = null;
      this.version++;
      return;
    }
    if (this.surah !== null && !this.done()) {
      if (this.words[this.pos].status === null) {
        this.words[this.pos].status = 'hint';
        if (this.words[this.pos].looked === undefined) this.words[this.pos].looked = this.look;
      }
      this.pos++;
      this._extend();
      this.version++;
    }
  }

  done() { return this.words.length > 0 && this.pos >= this.words.length; }

  // --- the view ---

  // Word indices shown as one word: a word our text writes apart but the Indo-Pak text joins to the next goes with it.
  units() {
    const units = [];
    let cur = [];
    this.words.forEach((w, k) => {
      cur.push(k);
      const nxt = this.words[k + 1];
      if (w.show || !nxt || nxt.surah !== w.surah || nxt.ayah !== w.ayah) { units.push(cur); cur = []; }
    });
    return units;
  }

  _unitText(u) { return this.words[u.at(-1)].show || u.map((k) => this.words[k].word).join(' '); }

  _neighbours(unitK, units, before, after) { // shown text of up to `before` words before and `after` after, in its surah
    const s = this.words[units[unitK][0]].surah;
    const pre = units.slice(Math.max(0, unitK - before), unitK).filter((u) => this.words[u[0]].surah === s).map((u) => this._unitText(u));
    const post = units.slice(unitK + 1, unitK + 1 + after).filter((u) => this.words[u[0]].surah === s).map((u) => this._unitText(u));
    return [pre.join(' '), post.join(' ')];
  }

  // Everything the page draws, as plain data. `fresh` marks words that became visible since the last view() call.
  view() {
    if (this.surah === null) return { waiting: true, paused: this.paused, running: this._running, version: this.version };
    const units = this.units();
    const out = [];
    const shown = new Set();
    let fresh = 0;
    units.forEach((unit, u) => {
      const first = this.words[unit[0]];
      const last = this.words[unit.at(-1)];
      const title = unit[0] === 0 || this.words[unit[0] - 1].surah !== first.surah ? { surah: first.surah, ayah: first.ayah } : null;
      const statuses = unit.map((k) => this.words[k].status);
      const status = statuses.includes(null) ? null : (UNIT_ORDER.find((s) => statuses.includes(s)) ?? 'correct');
      const keys = unit.map((k) => `${this.words[k].surah}:${this.words[k].ayah}:${this.words[k].wi}`);
      const weak = Math.max(0, ...keys.map((key) => this.weak.get(key) ?? 0));
      const item = { unit, text: this._unitText(unit), status, weak, title, ayahEnd: null, here: unit.includes(this.pos), marked: false };
      if (status === 'missed') item.fixed = unit.every((k) => this.words[k].status !== 'missed' || !!this.words[k].fixed); // recited right later
      if (weak && status !== 'missed') {
        const [pre, post] = this._neighbours(u, units, 2, 1);
        item.mark = { surah: first.surah, ayah: first.ayah, wi: first.wi, word: item.text, pre, post, info: keys.map((key) => this.weakInfo.get(key)).find((x) => x !== undefined) ?? null };
      }
      if (status !== null) {
        shown.add(unit.at(-1));
        if (!this._shown.has(unit.at(-1))) item.fresh = fresh++;
        if (status === 'missed') {
          const k = unit.find((x) => this.words[x].status === 'missed');
          const w = this.words[k];
          const [pre, post] = this._neighbours(u, units, 2, 1);
          item.error = { k, word: item.text, pre, post, heard: w.heard ?? '', heardPre: w.heardPre ?? '', clip: w.clipCtx ?? w.clip ?? null,
            added: !!w.added, kind: mistakeKind(w), fixed: item.fixed, alafasy: this.deps.alafasy.contextAudio(w.surah, w.ayah, w.wi, this.opts.ctxBefore, this.opts.ctxAfter) };
        }
      }
      const nxt = this.words[unit.at(-1) + 1];
      if (!nxt || nxt.surah !== last.surah || nxt.ayah !== last.ayah) item.ayahEnd = { surah: last.surah, ayah: last.ayah };
      out.push(item);
    });
    this._shown = shown;
    const now = this.words[Math.min(this.pos, this.words.length - 1)];
    const info = quran.surahInfo(now.surah);
    if (this._block !== null) out.forEach((it) => { if (it.unit.includes(this._block)) it.block = true; });
    const count = (st) => this.words.filter((w) => w.status === st).length;
    return {
      waiting: false, items: out, pos: this.pos, running: this._running, paused: this.paused, auto: this.auto, version: this.version,
      head: { surah: now.surah, english: info.english, arabic: info.name, ayah: now.ayah, ayahs: info.ayahs, said: count('correct'), missed: count('missed'), hints: count('hint') },
      errors: count('missed'), block: this._block !== null, nudges: this.nudges, prompt: this.prompt, playing: !!this.playing,
      stray: this.stray ? { id: this.stray.id, surah: this.stray.surah, english: quran.surahInfo(this.stray.surah).english, ayah: this.stray.ayah, current: info.english } : null,
    };
  }
}

const aheadFrom = (skip) => skip.gap?.[1] ?? skip.at; // since the word before it (s)

// What sort of mistake a red word (or its `removed` record) is: r.kind.<this>
export const mistakeKind = (w) => (w.back ? 'back' : w.added ? 'added' : w.heard ? 'changed' : 'skipped');

function peak(a) { let m = 0; for (let i = 0; i < a.length; i++) { const v = Math.abs(a[i]); if (v > m) m = v; } return m; }
function range(a, b) { const r = []; for (let i = a; i < b; i++) r.push(i); return r; }
