'use strict';

const http = require('http');
const crypto = require('crypto');

/* ============================== CRC32C ============================== */

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0x82f63b78 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32c(buf) {
  let crc = 0xffffffff >>> 0;
  for (let i = 0; i < buf.length; i++) {
    crc = (CRC32C_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  return crc.toString(16).padStart(8, '0');
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/* ========================== UTF-8 byte compare ======================== */

function utf8Compare(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/* ============================ Timestamps ============================== */

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeap(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y, m) {
  if (m === 2 && isLeap(y)) return 29;
  return DAYS_IN_MONTH[m - 1];
}

// Returns epoch milliseconds (number) or null if invalid.
function parseTimestamp(str) {
  if (typeof str !== 'string') return null;
  const m = TS_RE.exec(str);
  if (!m) return null;

  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  const hour = parseInt(m[4], 10);
  const minute = parseInt(m[5], 10);
  const second = parseInt(m[6], 10);
  const fracStr = m[7] ? m[7].slice(1) : '';
  const offsetStr = m[8];

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23) return null;
  if (minute > 59) return null;
  if (second > 59) return null;

  let ms = 0;
  if (fracStr) {
    const padded = (fracStr + '000').slice(0, 3);
    ms = parseInt(padded, 10);
  }

  let offsetMinutes = 0;
  if (offsetStr !== 'Z') {
    const sign = offsetStr[0] === '-' ? -1 : 1;
    const oh = parseInt(offsetStr.slice(1, 3), 10);
    const om = parseInt(offsetStr.slice(4, 6), 10);
    if (oh > 14) return null;
    if (oh === 14 && om !== 0) return null;
    if (om > 59) return null;
    offsetMinutes = sign * (oh * 60 + om);
  }

  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  dt.setUTCHours(hour, minute, second, ms);
  const localEpoch = dt.getTime();
  return localEpoch - offsetMinutes * 60000;
}

function pad(n, len) {
  return String(Math.abs(n)).padStart(len, '0');
}

function epochToIso(ms) {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const yStr = (y < 0 ? '-' : '') + pad(y, 4);
  return (
    `${yStr}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}` +
    `T${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}` +
    `.${pad(d.getUTCMilliseconds(), 3)}Z`
  );
}

/* ========================== Canonicalization =========================== */

function canonicalizeString(s) {
  let t = s.normalize('NFKC');
  t = t.toLowerCase();
  t = t.trim();
  t = t.replace(/\s+/gu, ' ');
  return t;
}

/* ============================ Validation =============================== */

const GS_URI_RE = /^gs:\/\/[^/]+\/.+$/s;
const DECIMAL_RE = /^\d+$/;
const CRC_SYNTAX_RE = /^[0-9a-f]{8}$/;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateRowShape(row) {
  if (!isPlainObject(row)) return null;
  const keys = Object.keys(row);
  if (keys.length !== 5) return null;
  const required = ['id', 'entity', 'eventTime', 'revision', 'text'];
  for (const k of required) if (!keys.includes(k)) return null;

  if (typeof row.id !== 'string') return null;
  if (typeof row.entity !== 'string') return null;
  if (typeof row.text !== 'string') return null;
  if (typeof row.eventTime !== 'string') return null;

  const epoch = parseTimestamp(row.eventTime);
  if (epoch === null) return null;

  if (typeof row.revision !== 'number') return null;
  if (!Number.isInteger(row.revision)) return null;
  if (row.revision < 0) return null;
  if (row.revision > Number.MAX_SAFE_INTEGER) return null;

  return {
    id: row.id,
    entity: row.entity,
    eventTimeEpoch: epoch,
    revision: row.revision,
    text: row.text,
  };
}

function splitLines(content) {
  return content.split(/\r\n|\r|\n/);
}

function validateObject(obj) {
  const o = isPlainObject(obj) ? obj : {};
  const codes = new Set();

  const uriRaw = o.uri;
  const uriIsString = typeof uriRaw === 'string';
  const uriValid = uriIsString && GS_URI_RE.test(uriRaw);
  if (!uriValid) codes.add('URI_INVALID');

  const genA = o.generation;
  const genB = o.fetchedGeneration;
  const genAValid = typeof genA === 'string' && DECIMAL_RE.test(genA);
  const genBValid = typeof genB === 'string' && DECIMAL_RE.test(genB);
  if (!genAValid || !genBValid) {
    codes.add('GENERATION_INVALID');
  } else if (BigInt(genA) !== BigInt(genB)) {
    codes.add('GENERATION_MISMATCH');
  }

  const crc = o.crc32c;
  const crcSyntaxValid = typeof crc === 'string' && CRC_SYNTAX_RE.test(crc);
  if (!crcSyntaxValid) codes.add('CRC32C_INVALID');

  const contentIsString = typeof o.content === 'string';
  if (!contentIsString) codes.add('SCHEMA_INVALID');
  if (o.schemaId !== 'training-v1') codes.add('SCHEMA_INVALID');

  if (contentIsString && crcSyntaxValid) {
    const actual = crc32c(Buffer.from(o.content, 'utf8'));
    if (actual !== crc) codes.add('CRC32C_MISMATCH');
  }

  let rows = null;
  if (contentIsString) {
    const lines = splitLines(o.content).filter((l) => l.trim() !== '');
    if (lines.length === 0) {
      codes.add('SCHEMA_INVALID');
    } else {
      let jsonlInvalid = false;
      const parsed = [];
      for (const line of lines) {
        try {
          parsed.push(JSON.parse(line));
        } catch (e) {
          jsonlInvalid = true;
          break;
        }
      }
      if (jsonlInvalid) {
        codes.add('JSONL_INVALID');
      } else {
        let shapeOk = true;
        const shaped = [];
        for (const r of parsed) {
          const v = validateRowShape(r);
          if (v === null) {
            shapeOk = false;
            break;
          }
          shaped.push(v);
        }
        if (!shapeOk) codes.add('SCHEMA_INVALID');
        else rows = shaped;
      }
    }
  }

  const accepted = codes.size === 0;
  return {
    accepted,
    codes: Array.from(codes),
    uriForReport: uriIsString ? uriRaw : null,
    rows: accepted ? rows : null,
    generation: accepted ? genA : null,
    crc32c: accepted ? crc : null,
    schemaId: accepted ? o.schemaId : null,
    uri: accepted ? uriRaw : null,
  };
}

/* ======================== reason-code utilities ========================= */

function dedupeSortCodes(codes) {
  const uniq = Array.from(new Set(codes));
  uniq.sort(utf8Compare);
  return uniq;
}

function sortByKeyThenJson(arr, keyFn) {
  return arr.slice().sort((a, b) => {
    const c = utf8Compare(keyFn(a), keyFn(b));
    if (c !== 0) return c;
    return utf8Compare(JSON.stringify(a), JSON.stringify(b));
  });
}

/* ============================ Core pipeline ============================= */

function wordSet(text) {
  const matches = text.match(/[\p{L}\p{N}]+/gu) || [];
  return new Set(matches.map((w) => w.toLowerCase()));
}

function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 1 : inter / union;
}

function rowJsonObj(r) {
  return { id: r.id, entity: r.entity, eventTime: r.eventTime, revision: r.revision, text: r.text };
}

function compactRowStr(r) {
  return JSON.stringify(rowJsonObj(r));
}

function sortRows(rows) {
  return rows.slice().sort((a, b) => {
    const c = utf8Compare(a.id, b.id);
    if (c !== 0) return c;
    return utf8Compare(compactRowStr(a), compactRowStr(b));
  });
}

function digestFor(rowsSorted) {
  let buf = '';
  for (const r of rowsSorted) buf += compactRowStr(r) + '\n';
  return sha256Hex(Buffer.from(buf, 'utf8'));
}

function buildCorpus(body) {
  const policyRaw = body.policy;
  const objectsArr = body.objects;

  const rejectedObjectsRaw = [];
  const lineageRaw = [];
  const allRows = [];

  for (const obj of objectsArr) {
    const v = validateObject(obj);
    if (!v.accepted) {
      rejectedObjectsRaw.push({ uri: v.uriForReport, reasonCodes: v.codes });
    } else {
      lineageRaw.push({ uri: v.uri, generation: v.generation, crc32c: v.crc32c, schemaId: v.schemaId });
      for (const r of v.rows) allRows.push(r);
    }
  }

  const canonRows = allRows.map((r) => ({
    id: r.id,
    entity: canonicalizeString(r.entity),
    eventTime: epochToIso(r.eventTimeEpoch),
    revision: r.revision,
    text: canonicalizeString(r.text),
  }));

  // Deduplicate by [entity, eventTime, text]
  const groups = new Map();
  for (const r of canonRows) {
    const key = JSON.stringify([r.entity, r.eventTime, r.text]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const winners = [];
  const rejectedRowsRaw = [];

  for (const group of groups.values()) {
    let winner = group[0];
    for (let i = 1; i < group.length; i++) {
      const cand = group[i];
      if (cand.revision > winner.revision) winner = cand;
      else if (cand.revision === winner.revision && utf8Compare(cand.id, winner.id) < 0) winner = cand;
    }
    for (const r of group) {
      if (r === winner) winners.push(r);
      else rejectedRowsRaw.push({ id: r.id, reasonCodes: ['DUPLICATE'] });
    }
  }

  // Policy validity
  const minEpoch = isPlainObject(policyRaw) ? parseTimestamp(policyRaw.minTime) : null;
  const maxEpoch = isPlainObject(policyRaw) ? parseTimestamp(policyRaw.maxTime) : null;
  const threshold = isPlainObject(policyRaw) ? policyRaw.contaminationThreshold : undefined;
  const thresholdValid =
    typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0 && threshold <= 1;
  const policyValid = isPlainObject(policyRaw) && minEpoch !== null && maxEpoch !== null && thresholdValid;

  const windowRows = [];
  if (!policyValid) {
    for (const r of winners) rejectedRowsRaw.push({ id: r.id, reasonCodes: ['POLICY_INVALID'] });
  } else {
    for (const r of winners) {
      const epoch = parseTimestamp(r.eventTime);
      if (epoch < minEpoch || epoch > maxEpoch) {
        rejectedRowsRaw.push({ id: r.id, reasonCodes: ['OUT_OF_WINDOW'] });
      } else {
        windowRows.push(r);
      }
    }
  }

  // Bucket assignment
  const trainCandidates = [];
  const validationCandidates = [];
  const testCandidates = [];
  for (const r of windowRows) {
    const hash = crypto.createHash('sha256').update(Buffer.from(r.entity, 'utf8')).digest();
    const bucket = hash[0] % 10;
    if (bucket <= 5) trainCandidates.push(r);
    else if (bucket <= 7) validationCandidates.push(r);
    else testCandidates.push(r);
  }

  const trainWordSets = trainCandidates.map((r) => wordSet(r.text));

  function checkContamination(candidates, out) {
    for (const r of candidates) {
      const ws = wordSet(r.text);
      let contaminated = false;
      for (const tws of trainWordSets) {
        if (jaccard(ws, tws) >= threshold) {
          contaminated = true;
          break;
        }
      }
      if (contaminated) rejectedRowsRaw.push({ id: r.id, reasonCodes: ['TRAIN_CONTAMINATION'] });
      else out.push(r);
    }
  }

  const validation = [];
  const test = [];
  checkContamination(validationCandidates, validation);
  checkContamination(testCandidates, test);

  const trainSorted = sortRows(trainCandidates);
  const validationSorted = sortRows(validation);
  const testSorted = sortRows(test);

  const digests = {
    train: digestFor(trainSorted),
    validation: digestFor(validationSorted),
    test: digestFor(testSorted),
  };

  const rejectedObjects = sortByKeyThenJson(
    rejectedObjectsRaw.map((o) => ({ uri: o.uri, reasonCodes: dedupeSortCodes(o.reasonCodes) })),
    (o) => (o.uri === null ? '' : o.uri)
  );
  const rejectedRows = sortByKeyThenJson(
    rejectedRowsRaw.map((r) => ({ id: r.id, reasonCodes: dedupeSortCodes(r.reasonCodes) })),
    (r) => r.id
  );
  const lineage = sortByKeyThenJson(lineageRaw, (l) => l.uri);

  return {
    splits: {
      train: trainSorted.map(rowJsonObj),
      validation: validationSorted.map(rowJsonObj),
      test: testSorted.map(rowJsonObj),
    },
    rejectedObjects,
    rejectedRows,
    digests,
    lineage,
  };
}

/* =============================== HTTP =================================== */

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const path = (req.url || '').split('?')[0];

  if (req.method === 'GET' && (path === '/' || path === '/healthz')) {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (req.method !== 'POST' || path !== '/build-corpus') {
    sendJson(res, 404, { error: 'NOT_FOUND' });
    return;
  }

  const chunks = [];
  let size = 0;
  const MAX_BYTES = 200 * 1024 * 1024; // 200MB safety cap

  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BYTES) {
      req.destroy();
      return;
    }
    chunks.push(c);
  });

  req.on('end', () => {
    let body;
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      body = raw.length ? JSON.parse(raw) : undefined;
    } catch (e) {
      sendJson(res, 400, { error: 'INVALID_INPUT' });
      return;
    }

    if (!isPlainObject(body) || body.policy === undefined || !Array.isArray(body.objects)) {
      sendJson(res, 400, { error: 'INVALID_INPUT' });
      return;
    }

    let result;
    try {
      result = buildCorpus(body);
    } catch (e) {
      console.error(e);
      sendJson(res, 500, { error: 'INTERNAL_ERROR' });
      return;
    }

    sendJson(res, 200, result);
  });

  req.on('error', () => {
    sendJson(res, 400, { error: 'INVALID_INPUT' });
  });
});

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => {
    console.log(`build-corpus service listening on port ${PORT}`);
  });
}

module.exports = {
  buildCorpus,
  parseTimestamp,
  epochToIso,
  canonicalizeString,
  crc32c,
  sha256Hex,
  utf8Compare,
};
