'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { findByName } = require('../lib/name-match');

// Invented guests only.
const BOOKED = ['Marina Kowalska', 'Alexander Petrov', 'Giorgi Beridze', 'Pawel Wisniewski', 'Bjørn Søndergård', 'Łukasz Żółć', 'Julia Kovalenko',
  'Ana Maria Lopez Garcia', 'Mohammed Al Saud', 'Li Wei', 'Jan van der Berg', "Sinéad O'Connor", 'Dimitris Papadopoulos', 'Sergey Ivanov',
  'Jean-Pierre Dubois', 'Mary Jane Watson', 'David Cohen', 'Aram Sargsyan', 'John S', 'Smith 02 Emma', 'Mehmet İnan', 'Nguyễn Thị Hương'];
const pool = list => list.map((guest, i) => ({ id: 'r' + i, reservationNumber: String(900000 + i), guest }));
const POOL = pool(BOOKED);
const found = (typed, p = POOL) => { const r = findByName(typed, p); return r.best ? r.best.guest : null; };

const REAL = {
  'Marina Kowalska': ['Marina Kowalska', 'Kowalska Marina', 'KOWALSKA, MARINA', 'Marina Kovalskaya', 'Марина Ковальская', 'Marnia Kowalska', 'Marnia Kowalsak', 'Mrs Marina Kowalska'],
  'Alexander Petrov': ['Александр Петров', 'Aleksandr Petrov', 'Петров Александр'],
  'Giorgi Beridze': ['გიორგი ბერიძე', 'Giorgi Berdze'],
  'Pawel Wisniewski': ['Pavel Vishnevsky', 'Paweł Wiśniewski'],
  'Bjørn Søndergård': ['Bjorn Sondergaard', 'Bjorn Sondergard'],
  'Łukasz Żółć': ['Lukasz Zolc'],
  'Julia Kovalenko': ['Юлия Коваленко', 'Yuliya Kovalenko'],
  'Ana Maria Lopez Garcia': ['Ana Garcia', 'Ana Lopez Garcia', 'Garcia Ana'],
  'Mohammed Al Saud': ['محمد سعود', 'Mohamed Alsaud', 'Mohammed Saud'],
  'Li Wei': ['Li Wei', 'Wei Li'],
  'Jan van der Berg': ['Jan Vanderberg', 'Jan Berg', 'Jan van der Berg'],
  "Sinéad O'Connor": ['Sinead Oconnor', 'Sinead O’Connor'],
  'Dimitris Papadopoulos': ['Δημήτρης Παπαδόπουλος'],
  'Sergey Ivanov': ['Сергей Иванов', 'Mr Sergei Ivanov'],
  'Jean-Pierre Dubois': ['Jeanpierre Dubois', 'Jean Pierre Dubois', 'Dubois Jean'],
  'Mary Jane Watson': ['Maryjane Watson', 'Mary Watson'],
  'David Cohen': ['דוד כהן'],
  'Aram Sargsyan': ['Արամ Սարգսյան'],
  'John S': ['John Smith'],
  'Smith 02 Emma': ['Emma Smith'],
  'Mehmet İnan': ['Mehmet Inan'],
  'Nguyễn Thị Hương': ['Nguyen Huong', 'Huong Thi Nguyen'],
};

test('real guests are found: accents, other alphabets, word order, missing middle names, small typos', () => {
  const missed = [];
  for (const [booking, typed] of Object.entries(REAL)) for (const t of typed) { const got = found(t); if (got !== booking) missed.push(`${t} -> ${got}`); }
  assert.deepEqual(missed, []);
});

const GUESSES = [
  'mar mar', 'ina ska', 'Marina Marina', 'Anna Anna', 'mari kowal', 'ale ale', 'an li', 'Marina', 'Kowalska', 'Mar Kowalska', 'M Kowalska', 'Marina K',
  'Marina Smith', 'John Kowalska', 'Mari Kowalska', 'Marina Kowal', 'anna maria john david elena sofia ivan petrov kowalska smith',
  'one two three Marina Kowalska four five', 'Julia Yuliya', 'Petrov Petrova', 'Jon Smith', 'J Smith', 'Maryjane', 'محمد محمد', 'Ana Ana',
];

test('guesses are refused: pieces, a name typed twice, one name only, initials, lists of names', () => {
  const got = GUESSES.map(t => [t, found(t)]).filter(([, g]) => g);
  assert.deepEqual(got, []);
});

test('a booking whose name is one word repeated needs the booking number', () => {
  assert.equal(found('Mohammed Mohammed', pool(['Mohammed Mohammed'])), null);
});

test('when the typed words fit two different people, neither is opened', () => {
  const p = pool(['Anna Maria Rossi', 'Anna Maria Bianchi']);
  assert.equal(found('Anna Maria', p), null);
  assert.equal(found('Anna Rossi', p), 'Anna Maria Rossi');
});

test('the same person with two rooms is still found', () => {
  assert.equal(found('Marina Kowalska', pool(['Marina Kowalska', 'Marina Kowalska'])), 'Marina Kowalska');
});

test('a booking where exactly one name was right is reported as a near miss', () => {
  const r = findByName('Marina Smith', POOL);
  assert.deepEqual(r.near.map(x => x.guest).sort(), ['Marina Kowalska', 'Smith 02 Emma']);   // each has one of the two words
  assert.deepEqual(findByName('Zzzz Qqqq', POOL).near, []);
});

test('empty and symbol-only input finds nothing', () => {
  for (const t of ['', '   ', '...', '123 456', 'mr mrs']) assert.equal(found(t), null);
});

test('a booking that has only an initial can be typed exactly as it is booked', () => {
  assert.equal(found('John S'), 'John S');
});

test('a hyphenated first name on its own is still only a first name', () => {
  assert.equal(found('Jean-Pierre'), null);
  assert.equal(found('Jean-Pierre Dubois'), 'Jean-Pierre Dubois');
  assert.equal(found('Jean-Pierre', pool(['Jean-Pierre'])), 'Jean-Pierre');   // unless that is the whole booked name
});
