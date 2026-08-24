'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { buildCorpus, parseTimestamp, epochToIso, canonicalizeString, crc32c, utf8Compare } = require('./server.js');

let passed = 0;
function ok(desc, cond) {
  if (cond) {
    passed++;
  } else {
    console.error('FAIL:', desc);
    process.exitCode = 1;
  }
}

/* ---- timestamp example from spec ---- */
{
  const epoch = parseTimestamp('2026-01-02T05:30:00+05:30');
  ok('timestamp offset example parses', epoch !== null);
  ok('timestamp offset example normalizes correctly', epochToIso(epoch) === '2026-01-02T00:00:00.000Z');
}

/* ---- timestamp edge cases ---- */
ok('Z with ms', epochToIso(parseTimestamp('2026-01-02T00:00:00.5Z')) === '2026-01-02T00:00:00.500Z');
ok('Z with 2-digit ms', epochToIso(parseTimestamp('2026-01-02T00:00:00.05Z')) === '2026-01-02T00:00:00.050Z');
ok('no fraction', epochToIso(parseTimestamp('2026-01-02T00:00:00Z')) === '2026-01-02T00:00:00.000Z');
ok('offset 14:00 valid', parseTimestamp('2026-01-02T00:00:00+14:00') !== null);
ok('offset 14:30 invalid (hour14 needs :00)', parseTimestamp('2026-01-02T00:00:00+14:30') === null);
ok('offset 15:00 invalid (too big)', parseTimestamp('2026-01-02T00:00:00+15:00') === null);
ok('Feb 29 2024 valid (leap)', parseTimestamp('2024-02-29T00:00:00Z') !== null);
ok('Feb 29 2023 invalid (not leap)', parseTimestamp('2023-02-29T00:00:00Z') === null);
ok('Feb 29 2000 valid (div400 leap)', parseTimestamp('2000-02-29T00:00:00Z') !== null);
ok('Feb 29 1900 invalid (div100 not leap)', parseTimestamp('1900-02-29T00:00:00Z') === null);
ok('hour 24 invalid', parseTimestamp('2026-01-02T24:00:00Z') === null);
ok('bad month invalid', parseTimestamp('2026-13-02T00:00:00Z') === null);
ok('garbage invalid', parseTimestamp('not-a-date') === null);
ok('4-digit fraction invalid (regex)', parseTimestamp('2026-01-02T00:00:00.1234Z') === null);

/* ---- canonicalization ---- */
ok('canon lowercases + trims + collapses ws', canonicalizeString('  Hello   World \t\n') === 'hello world');
ok('canon NFKC (fullwidth to ascii)', canonicalizeString('ＡＢＣ') === 'abc');

/* ---- crc32c known vector ---- */
// CRC32C("123456789") = 0xE3069283 (well-known test vector)
ok('crc32c known test vector', crc32c(Buffer.from('123456789', 'utf8')) === 'e3069283');

/* ---- utf8Compare ---- */
ok('utf8Compare basic', utf8Compare('a', 'b') < 0);
ok('utf8Compare equal', utf8Compare('a', 'a') === 0);

/* ---- helper to build a valid object ---- */
function makeObject({ uri = 'gs://bucket/object', generation = '1', fetchedGeneration = generation, schemaId = 'training-v1', rows }) {
  const content = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const crc = crc32c(Buffer.from(content, 'utf8'));
  return { uri, generation, fetchedGeneration, crc32c: crc, schemaId, content };
}

function entityBucket(entity) {
  const canon = canonicalizeString(entity);
  const hash = crypto.createHash('sha256').update(Buffer.from(canon, 'utf8')).digest();
  return hash[0] % 10;
}

// Find entity strings that land in each bucket for deterministic testing.
function findEntityForBucket(targetBucket, prefix) {
  let i = 0;
  while (true) {
    const candidate = `${prefix}${i}`;
    if (entityBucket(candidate) === targetBucket) return candidate;
    i++;
    if (i > 100000) throw new Error('could not find candidate');
  }
}

const trainEntity = findEntityForBucket(0, 'train-entity-');
const valEntity = findEntityForBucket(6, 'val-entity-');
const testEntity = findEntityForBucket(8, 'test-entity-');

const basePolicy = {
  minTime: '2020-01-01T00:00:00Z',
  maxTime: '2030-01-01T00:00:00Z',
  contaminationThreshold: 0.8,
};

/* ---- basic happy path: one train, one validation, one test row ---- */
{
  const obj = makeObject({
    rows: [
      { id: 'id-1', entity: trainEntity, eventTime: '2025-01-01T00:00:00Z', revision: 1, text: 'the quick brown fox' },
      { id: 'id-2', entity: valEntity, eventTime: '2025-01-01T00:00:00Z', revision: 1, text: 'completely different words here' },
      { id: 'id-3', entity: testEntity, eventTime: '2025-01-01T00:00:00Z', revision: 1, text: 'another unrelated sentence entirely' },
    ],
  });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('happy path: no rejected objects', result.rejectedObjects.length === 0);
  ok('happy path: no rejected rows', result.rejectedRows.length === 0);
  ok('happy path: 1 train row', result.splits.train.length === 1);
  ok('happy path: 1 validation row', result.splits.validation.length === 1);
  ok('happy path: 1 test row', result.splits.test.length === 1);
  ok('happy path: lineage has 1 entry', result.lineage.length === 1);
  ok('happy path: digests are 64-hex', /^[0-9a-f]{64}$/.test(result.digests.train));
}

/* ---- dedup: same tuple, different revision ---- */
{
  const obj = makeObject({
    rows: [
      { id: 'id-b', entity: trainEntity, eventTime: '2025-01-01T00:00:00Z', revision: 1, text: 'dup text' },
      { id: 'id-a', entity: trainEntity, eventTime: '2025-01-01T00:00:00Z', revision: 5, text: 'dup text' },
    ],
  });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('dedup: 1 rejected row', result.rejectedRows.length === 1);
  ok('dedup: rejected row is the lower revision', result.rejectedRows[0].id === 'id-b');
  ok('dedup: rejected reason is DUPLICATE', result.rejectedRows[0].reasonCodes.includes('DUPLICATE'));
  ok('dedup: winner (id-a) survives into a split', result.splits.train.some((r) => r.id === 'id-a'));
}

/* ---- dedup tie on revision: smallest UTF-8 id wins ---- */
{
  const obj = makeObject({
    rows: [
      { id: 'zzz', entity: trainEntity, eventTime: '2025-01-01T00:00:00Z', revision: 3, text: 'tie text' },
      { id: 'aaa', entity: trainEntity, eventTime: '2025-01-01T00:00:00Z', revision: 3, text: 'tie text' },
    ],
  });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('dedup tie: aaa wins', result.splits.train.some((r) => r.id === 'aaa'));
  ok('dedup tie: zzz rejected', result.rejectedRows.some((r) => r.id === 'zzz'));
}

/* ---- object rejection: bad URI ---- */
{
  const obj = makeObject({ uri: 'http://not-gs/uri', rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('bad uri rejected', result.rejectedObjects.length === 1);
  ok('bad uri code', result.rejectedObjects[0].reasonCodes.includes('URI_INVALID'));
  ok('bad uri reported as string', result.rejectedObjects[0].uri === 'http://not-gs/uri');
}

/* ---- object rejection: uri not a string -> null in report ---- */
{
  const obj = makeObject({ rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  obj.uri = 12345;
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('non-string uri reported as null', result.rejectedObjects[0].uri === null);
}

/* ---- object rejection: generation mismatch ---- */
{
  const obj = makeObject({ generation: '5', fetchedGeneration: '6', rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('generation mismatch code', result.rejectedObjects[0].reasonCodes.includes('GENERATION_MISMATCH'));
}

/* ---- object rejection: generation invalid (non-decimal) ---- */
{
  const obj = makeObject({ generation: 'abc', fetchedGeneration: 'abc', rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('generation invalid code', result.rejectedObjects[0].reasonCodes.includes('GENERATION_INVALID'));
}

/* ---- object rejection: crc mismatch ---- */
{
  const obj = makeObject({ rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  obj.crc32c = '00000000';
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('crc mismatch code', result.rejectedObjects[0].reasonCodes.includes('CRC32C_MISMATCH'));
}

/* ---- object rejection: crc invalid syntax ---- */
{
  const obj = makeObject({ rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  obj.crc32c = 'NOTHEX!!';
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('crc invalid code', result.rejectedObjects[0].reasonCodes.includes('CRC32C_INVALID'));
  ok('crc invalid means no mismatch code also emitted', !result.rejectedObjects[0].reasonCodes.includes('CRC32C_MISMATCH'));
}

/* ---- object rejection: wrong schemaId ---- */
{
  const obj = makeObject({ schemaId: 'training-v2', rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('schema invalid code', result.rejectedObjects[0].reasonCodes.includes('SCHEMA_INVALID'));
}

/* ---- object rejection: empty file ---- */
{
  const obj = makeObject({ rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  obj.content = '   \n\n  ';
  obj.crc32c = crc32c(Buffer.from(obj.content, 'utf8'));
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('empty file schema invalid', result.rejectedObjects[0].reasonCodes.includes('SCHEMA_INVALID'));
}

/* ---- object rejection: malformed JSON line ---- */
{
  const obj = makeObject({ rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  obj.content = '{not valid json}\n';
  obj.crc32c = crc32c(Buffer.from(obj.content, 'utf8'));
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('jsonl invalid code', result.rejectedObjects[0].reasonCodes.includes('JSONL_INVALID'));
}

/* ---- object rejection: row wrong shape (extra key) ---- */
{
  const obj = makeObject({ rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't', extra: 1 }] });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('row wrong shape -> schema invalid', result.rejectedObjects[0].reasonCodes.includes('SCHEMA_INVALID'));
}

/* ---- object rejection: multiple independent codes ---- */
{
  const obj = makeObject({ uri: 'bad', generation: 'x', fetchedGeneration: 'y', schemaId: 'wrong', rows: [{ id: 'x', entity: 'e', eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  obj.crc32c = 'zzzzzzzz';
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  const codes = result.rejectedObjects[0].reasonCodes;
  ok('multi-code: URI_INVALID', codes.includes('URI_INVALID'));
  ok('multi-code: GENERATION_INVALID', codes.includes('GENERATION_INVALID'));
  ok('multi-code: CRC32C_INVALID', codes.includes('CRC32C_INVALID'));
  ok('multi-code: SCHEMA_INVALID', codes.includes('SCHEMA_INVALID'));
  ok('multi-code: codes sorted', JSON.stringify(codes) === JSON.stringify(dedupeSort(codes)));
}
function dedupeSort(codes) {
  return Array.from(new Set(codes)).sort(utf8Compare);
}

/* ---- policy invalid rejects all retained rows ---- */
{
  const obj = makeObject({ rows: [{ id: 'x', entity: trainEntity, eventTime: '2025-01-01T00:00:00Z', revision: 0, text: 't' }] });
  const result = buildCorpus({ policy: { minTime: 'nope', maxTime: '2030-01-01T00:00:00Z', contaminationThreshold: 0.5 }, objects: [obj] });
  ok('policy invalid -> POLICY_INVALID', result.rejectedRows.some((r) => r.reasonCodes.includes('POLICY_INVALID')));
  ok('policy invalid -> empty splits', result.splits.train.length === 0 && result.splits.validation.length === 0 && result.splits.test.length === 0);
}

/* ---- out of window ---- */
{
  const obj = makeObject({ rows: [{ id: 'x', entity: trainEntity, eventTime: '2015-01-01T00:00:00Z', revision: 0, text: 't' }] });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('out of window code', result.rejectedRows.some((r) => r.reasonCodes.includes('OUT_OF_WINDOW')));
}

/* ---- train contamination ---- */
{
  const sharedText = 'the exact same words in both rows for contamination test';
  const obj = makeObject({
    rows: [
      { id: 'train-row', entity: trainEntity, eventTime: '2025-01-01T00:00:00Z', revision: 0, text: sharedText },
      { id: 'val-row', entity: valEntity, eventTime: '2025-01-01T00:00:00Z', revision: 0, text: sharedText },
    ],
  });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  ok('contamination: val row rejected', result.rejectedRows.some((r) => r.id === 'val-row' && r.reasonCodes.includes('TRAIN_CONTAMINATION')));
  ok('contamination: train row kept', result.splits.train.some((r) => r.id === 'train-row'));
}

/* ---- top-level 400s ---- */
{
  const r1 = (() => {
    try {
      return buildCorpus({ objects: [] });
    } catch (e) {
      return 'threw';
    }
  })();
  // buildCorpus itself doesn't do the 400 check (that's in the HTTP layer); just sanity check policy undefined doesn't crash logic path isn't hit here.
}

/* ---- empty splits digest = sha256("") ---- */
{
  const result = buildCorpus({ policy: basePolicy, objects: [] });
  const emptyDigest = crypto.createHash('sha256').update(Buffer.from('', 'utf8')).digest('hex');
  ok('empty digest matches sha256("")', result.digests.train === emptyDigest);
}

/* ---- deterministic key order in serialized row JSON ---- */
{
  const obj = makeObject({ rows: [{ id: 'ord-1', entity: trainEntity, eventTime: '2025-01-01T00:00:00Z', revision: 2, text: 'ordering check' }] });
  const result = buildCorpus({ policy: basePolicy, objects: [obj] });
  const row = result.splits.train.find((r) => r.id === 'ord-1');
  ok('row key order', JSON.stringify(row) === JSON.stringify({ id: row.id, entity: row.entity, eventTime: row.eventTime, revision: row.revision, text: row.text }));
  ok('row serializes with exact key order string', Object.keys(row).join(',') === 'id,entity,eventTime,revision,text');
}

console.log(`\n${passed} checks passed.`);
if (process.exitCode) {
  console.log('SOME TESTS FAILED');
} else {
  console.log('ALL TESTS PASSED');
}
