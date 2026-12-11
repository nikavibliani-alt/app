'use strict';
/**
 * Which booking a typed name belongs to (guest page: name + arrival date).
 *
 * Generous with how a real guest writes their own name: accents, other alphabets, word order, missing middle names,
 * a small slip. Strict with guessing: two different whole words of the name are needed, a piece of a word does not
 * count, and the same word typed twice counts once. The wrong-try limits are in lib/search-guard.js.
 */

const letters = (from, to) => Object.fromEntries([...from].map((c, i) => [c, to[i]]));

// Alphabets that write their vowels are turned into Latin letters; both the booking and the typed name go through this.
const TO_LATIN = {
  // Cyrillic (Russian, Ukrainian, Serbian, Kazakh and neighbours)
  ...letters('абвгдежзийклмнопрстуфхцчшщъыьэюяёєіїґўђјљњћџқғңүұһөә',
    ['a', 'b', 'v', 'g', 'd', 'e', 'zh', 'z', 'i', 'y', 'k', 'l', 'm', 'n', 'o', 'p', 'r', 's', 't', 'u', 'f', 'kh', 'ts', 'ch', 'sh', 'shch', '', 'y', '', 'e', 'yu', 'ya',
      'e', 'ye', 'i', 'yi', 'g', 'u', 'dj', 'j', 'lj', 'nj', 'c', 'dz', 'k', 'g', 'n', 'u', 'u', 'h', 'o', 'a']),
  // Georgian
  ...letters('აბგდევზთიკლმნოპჟრსტუფქღყშჩცძწჭხჯჰ',
    ['a', 'b', 'g', 'd', 'e', 'v', 'z', 't', 'i', 'k', 'l', 'm', 'n', 'o', 'p', 'zh', 'r', 's', 't', 'u', 'p', 'k', 'gh', 'q', 'sh', 'ch', 'ts', 'dz', 'ts', 'ch', 'kh', 'j', 'h']),
  // Armenian
  ...letters('աբգդեզէըթժիլխծկհձղճմյնշոչպջռսվտրցւփքօֆ',
    ['a', 'b', 'g', 'd', 'e', 'z', 'e', 'e', 't', 'zh', 'i', 'l', 'kh', 'ts', 'k', 'h', 'dz', 'gh', 'ch', 'm', 'y', 'n', 'sh', 'o', 'ch', 'p', 'j', 'r', 's', 'v', 't', 'r', 'ts', 'v', 'p', 'k', 'o', 'f']),
};
const GREEK = letters('αβγδεζηθικλμνξοπρσςτυφχψω',
  ['a', 'v', 'g', 'd', 'e', 'z', 'i', 'th', 'i', 'k', 'l', 'm', 'n', 'ks', 'o', 'p', 'r', 's', 's', 't', 'y', 'f', 'h', 'ps', 'o']);
const LATIN_EXTRA = { ß: 'ss', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', æ: 'ae', œ: 'oe', ı: 'i', ə: 'e', ħ: 'h' };

// Arabic and Hebrew leave vowels out, so they are compared by their consonants only.
const CONSONANT_SCRIPT = {
  ...letters('ابتثجحخدذرزسشصضطظعغفقكلمنهويىةئؤءٱکیپچژگ',
    ['a', 'b', 't', 'th', 'j', 'h', 'h', 'd', 'dh', 'r', 'z', 's', 'sh', 's', 'd', 't', 'z', 'a', 'gh', 'f', 'k', 'k', 'l', 'm', 'n', 'h', 'v', 'y', 'a', '', 'y', 'v', '', 'a', 'k', 'y', 'p', 'ch', 'zh', 'g']),
  ...letters('אבגדהוזחטיכךלמםנןסעפףצץקרשת',
    ['a', 'b', 'g', 'd', 'h', 'v', 'z', 'h', 't', 'y', 'k', 'k', 'l', 'm', 'm', 'n', 'n', 's', 'a', 'p', 'f', 'ts', 'ts', 'k', 'r', 'sh', 't']),
};

const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'prof', 'sir', 'mister']);
const SMALL_WORDS = new Set(['al', 'el', 'bin', 'bint', 'ibn', 'abu', 'de', 'da', 'di', 'del', 'della', 'dos', 'das', 'van', 'von', 'den', 'der', 'la', 'le', 'du']);
const MAX_TYPED_WORDS = 6;   // longer is a list of guesses, not a name
const MAX_EXTRA_WORDS = 2;   // typed words the booking does not have (middle names)

const collapse = s => s.replace(/(.)\1+/g, '$1');
const dropVowels = s => s.replace(/[aeiouyv]/g, '');

/** Spelling variants of one sound become one: Julia/Yuliya, Kowalska/Kovalska, Khalid/Halid. */
const fold = latin => collapse(latin
  .replace(/sch/g, 'sh').replace(/tch/g, 'ch').replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/kh/g, 'h').replace(/q/g, 'k').replace(/w/g, 'v').replace(/x/g, 'ks')
  .replace(/c(?=[eiy])/g, 's').replace(/c(?!h)/g, 'k').replace(/[jy]/g, 'i'));

/** The consonants of a Latin spelling, for comparing with Arabic and Hebrew. */
const latinBones = latin => dropVowels(collapse(latin.replace(/ph/g, 'f').replace(/kh/g, 'h').replace(/ck/g, 'k').replace(/q/g, 'k').replace(/w/g, 'v').replace(/x/g, 'ks').replace(/c(?!h)/g, 'k')));

function readWord(raw) {
  if (/^[֐-׿؀-ۿݐ-ݿ]+/.test(raw.normalize('NFKD'))) {
    const heard = [...raw.normalize('NFKD').replace(/\p{M}/gu, '')].map(c => CONSONANT_SCRIPT[c] ?? '').join('');
    const bones = dropVowels(collapse(heard));
    return bones ? { latin: '', key: '', bones, consonantsOnly: true } : null;
  }
  let s = [...raw.replace(/ու/g, 'u').replace(/և/g, 'ev')].map(c => TO_LATIN[c] ?? c).join('');
  s = s.normalize('NFKD').replace(/\p{M}/gu, '');
  s = s.replace(/ου/g, 'ou').replace(/μπ/g, 'b').replace(/ντ/g, 'd').replace(/γκ/g, 'g');
  s = [...s].map(c => GREEK[c] ?? LATIN_EXTRA[c] ?? c).join('');
  const plain = /^[a-z]+$/.test(s);
  return s ? { latin: s, key: plain ? fold(s) : s, bones: plain ? latinBones(s) : '', consonantsOnly: false } : null;
}

/** The words of a name: titles and numbers out, "van", "al" and the like marked as small words. chunk = which spaced part. */
function words(name) {
  const chunks = String(name || '').slice(0, 120).toLowerCase().normalize('NFC').replace(/['’`´ʼ‘]/g, '').split(/[\s,./]+/);
  const list = chunks.flatMap((chunk, i) => chunk.split(/[^\p{L}\p{M}]+/u).filter(w => w && !TITLES.has(w)).map(readWord).filter(Boolean).map(w => ({ ...w, chunk: i })));
  const big = list.filter(w => !SMALL_WORDS.has(w.latin)).length;
  list.forEach(w => { w.small = big >= 2 && SMALL_WORDS.has(w.latin); });
  return list;
}

const identity = w => w.consonantsOnly ? '#' + w.bones : w.key;

/** Typed words, each one once. */
function typedWords(name) {
  const seen = new Set();
  return words(name).filter(w => !seen.has(identity(w)) && seen.add(identity(w)));
}

/** What can be matched as one piece of a name: a word, two neighbours written together, a word with its small words. */
function units(list) {
  const out = [];
  const join = idx => {
    const latin = idx.map(i => list[i].latin).join('');
    return { latin, key: fold(latin), bones: latinBones(latin), consonantsOnly: false };
  };
  list.forEach((w, i) => {
    if (w.small) return;
    out.push({ ...w, covers: [i] });
    if (w.consonantsOnly) return;
    const before = [];
    for (let j = i - 1; j >= 0 && list[j].small; j--) before.unshift(j);
    if (before.length) out.push({ ...join([...before, i]), covers: [...before, i] });
    const next = list[i + 1];
    if (next && !next.small && !next.consonantsOnly && w.latin.length >= 2 && next.latin.length >= 2) out.push({ ...join([i, i + 1]), covers: [i, i + 1], pair: true });
  });
  return out;
}

/** Edit distance where two swapped neighbours count as one slip. */
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

const isLetter = w => /^[a-z]$/.test(w.latin);

/** How a typed unit matches a booked one: 'exact', 'bones', 'typo', 'initial' or ''. */
function compare(typed, booked) {
  if (typed.consonantsOnly || booked.consonantsOnly) return typed.bones.length >= 2 && typed.bones === booked.bones ? 'bones' : '';
  if (isLetter(booked)) return typed.latin.startsWith(booked.latin) ? 'initial' : '';   // the booking itself has only an initial
  if (isLetter(typed)) return '';   // a guest's own initial proves nothing
  if (typed.key === booked.key) return 'exact';
  const shorter = Math.min(typed.latin.length, booked.latin.length);
  if (shorter < 4) return '';   // short words must be exact: no pieces
  const d = distance(typed.key, booked.key);
  if (d === 1) {
    const [a, b] = typed.key.length < booked.key.length ? [typed.key, booked.key] : [booked.key, typed.key];
    const cutOff = a !== b && a.length < b.length && (b.startsWith(a) || b.endsWith(a));
    return cutOff && shorter < 5 ? '' : 'typo';
  }
  return d === 2 && Math.min(typed.key.length, booked.key.length) >= 8 ? 'typo' : '';
}

const WORTH = { exact: 4, bones: 3, typo: 2, initial: 1 };

function enough(matched) {
  if (matched.length < 2) return false;
  const sure = matched.filter(m => m.kind === 'exact' || m.kind === 'bones');
  if (matched.some(m => m.kind === 'initial') && !sure.some(m => m.typed.latin.length >= 3)) return false;
  if (sure.length === matched.length) return !matched.every(m => m.kind === 'bones' && m.typed.bones.length < 3);
  if (sure.some(m => (m.typed.latin || m.typed.bones).length >= 3)) return true;
  return !sure.length && matched.every(m => m.typed.latin.length >= 6);
}

/**
 * A hyphenated first name is one part of a name, not two: the matches must reach two spaced parts on both sides,
 * unless they cover the whole booked name.
 */
function wholeEnough(chosen, typedList, booked) {
  const parts = (list, side) => new Set(chosen.flatMap(m => m[side].covers).filter(i => !list[i].small).map(i => list[i].chunk)).size;
  const covered = new Set(chosen.flatMap(m => m.booked.covers));
  return (parts(typedList, 'typed') >= 2 && parts(booked, 'booked') >= 2) || booked.every((w, i) => w.small || covered.has(i));
}

/** { score (0 = not this booking), sureWords: how many of the booked words were matched surely }. */
function matchName(typedList, bookedName) {
  const booked = typedWords(bookedName).slice(0, 8);   // a repeated word in the booking also counts once
  if (!typedList.length || !booked.length) return { score: 0, sureWords: 0 };
  const pairs = [];
  for (const t of units(typedList)) for (const b of units(booked)) { const kind = compare(t, b); if (kind) pairs.push({ typed: t, booked: b, kind }); }
  const sureWords = new Set(pairs.filter(p => p.kind === 'exact' || p.kind === 'bones').flatMap(p => p.booked.covers)).size;

  const bigTyped = typedList.filter(w => !w.small).length;
  if (bigTyped > MAX_TYPED_WORDS) return { score: 0, sureWords };
  let best = 0;
  const used = { typed: new Set(), booked: new Set() };
  const walk = (from, chosen) => {
    const covered = new Set(chosen.flatMap(m => m.typed.covers).filter(i => !typedList[i].small));
    if (enough(chosen) && wholeEnough(chosen, typedList, booked) && bigTyped - covered.size <= MAX_EXTRA_WORDS) best = Math.max(best, chosen.reduce((s, m) => s + WORTH[m.kind], 0));
    for (let k = from; k < pairs.length; k++) {
      const p = pairs[k];
      if (p.typed.covers.some(i => used.typed.has(i)) || p.booked.covers.some(i => used.booked.has(i))) continue;
      p.typed.covers.forEach(i => used.typed.add(i));
      p.booked.covers.forEach(i => used.booked.add(i));
      walk(k + 1, [...chosen, p]);
      p.typed.covers.forEach(i => used.typed.delete(i));
      p.booked.covers.forEach(i => used.booked.delete(i));
    }
  };
  walk(0, []);
  return { score: best, sureWords };
}

/**
 * bookings: [{guest | guestName, ...}] arriving on the typed date.
 * best: the booking the name belongs to, or null (also when it fits two different people equally well).
 * near: bookings where exactly one word of the name was right, for the per-booking limit.
 */
function findByName(typed, bookings) {
  const list = typedWords(typed);
  const hits = [];
  const near = [];
  for (const b of bookings) {
    const name = b.guest || b.guestName || '';
    const m = matchName(list, name);
    if (m.score) hits.push({ b, score: m.score, who: typedWords(name).filter(w => !w.small).map(identity).sort().join(' ') });
    else if (m.sureWords === 1) near.push(b);
  }
  hits.sort((x, y) => y.score - x.score);
  const clear = hits.length && !hits.some(h => h.score === hits[0].score && h.who !== hits[0].who);
  return { best: clear ? hits[0].b : null, near };
}

module.exports = { findByName };
