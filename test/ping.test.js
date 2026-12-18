'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'src', 'ping.js');
const TOKEN = 'tok_TESTTOKEN1234567890';

// Mock of Hollowbeat's ping API, mirroring src/server/http/ping.ts behaviour:
// POST/GET /api/ping/:token[/start|/fail]; unknown token -> 404 {ok:false,error:"Unknown watch."};
// known token -> 200 {ok:true,...}. Records every request.
async function startMock(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: data };
      requests.push(entry);
      const m = req.url.split('?')[0].match(/^\/api\/ping\/([^/]+)(\/start|\/fail)?$/);
      if (!m || m[1] !== TOKEN) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Unknown watch.' }));
      }
      const kind = m[2] === '/start' ? 'start' : m[2] === '/fail' ? 'fail' : 'ping';
      const custom = handler && handler(entry, requests.length, kind);
      if (custom === 'hang') return; // never respond -> client timeout
      if (custom) {
        res.writeHead(custom.status, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(custom.body ?? {}));
      }
      let parsed = {};
      try { parsed = data ? JSON.parse(data) : {}; } catch { parsed = {}; }
      const count = Array.isArray(parsed) ? parsed.length : parsed.count;
      let outcome = kind === 'start' ? 'started' : kind === 'fail' ? 'fail' : 'ok';
      let reason = null;
      if (kind === 'ping' && count === 0) { outcome = 'bad'; reason = 'count was 0, below the minimum of 1'; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, paused: false, overLimit: false, outcome, reason, status: outcome === 'ok' ? 'up' : 'down', watch: 'Nightly sync' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

function run(env) {
  const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-')), 'out.txt');
  fs.writeFileSync(outFile, '');
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('INPUT_')) clean[k] = v;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], { env: { ...clean, GITHUB_OUTPUT: outFile, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => {
      const outputs = {};
      const text = fs.readFileSync(outFile, 'utf8');
      const re = /^(.+?)<<(hb_\w+)\n([\s\S]*?)\n\2$/gm;
      let m;
      while ((m = re.exec(text))) outputs[m[1]] = m[3];
      resolve({ code, stdout, stderr, outputs });
    });
  });
}

test('ok ping with rows sends POST JSON {count,status} to /api/ping/:token', async () => {
  const mock = await startMock();
  try {
    const r = await run({ INPUT_URL: `${mock.base}/api/ping/${TOKEN}`, INPUT_STATUS: 'ok', INPUT_ROWS: '12', INPUT_RETRIES: '0', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(mock.requests.length, 1);
    const q = mock.requests[0];
    assert.equal(q.method, 'POST');
    assert.equal(q.url, `/api/ping/${TOKEN}`);
    assert.equal(q.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(q.body), { count: 12, status: 'success' });
    assert.equal(r.outputs.delivered, 'true');
    assert.equal(r.outputs['http-status'], '200');
    assert.equal(r.outputs.outcome, 'ok');
    assert.equal(r.outputs.watch, 'Nightly sync');
    assert.equal(r.outputs.count, '12');
    assert.equal(r.outputs.kind, 'ok');
  } finally { await mock.close(); }
});

test('rows 0 is still sent, with status "empty", and a hollow outcome only warns', async () => {
  const mock = await startMock();
  try {
    const r = await run({ 'INPUT_MONITOR-URL': `${mock.base}/api/ping/${TOKEN}`, INPUT_ROWS: '0', INPUT_RETRIES: '0', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(mock.requests[0].body), { count: 0, status: 'empty' });
    assert.equal(r.outputs.outcome, 'bad');
    assert.match(r.outputs.reason, /count was 0/);
    assert.match(r.stdout, /::warning::Hollowbeat recorded/);
  } finally { await mock.close(); }
});

test('status fail posts to /fail; auto + failed job posts to /fail; start posts to /start', async () => {
  const mock = await startMock();
  try {
    const url = `${mock.base}/api/ping/${TOKEN}`;
    let r = await run({ INPUT_URL: url, INPUT_STATUS: 'fail', INPUT_RETRIES: '0', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 0, r.stdout);
    r = await run({ INPUT_URL: url, INPUT_STATUS: 'auto', 'INPUT_JOB-STATUS': 'failure', INPUT_RETRIES: '0' });
    assert.equal(r.code, 0, r.stdout);
    r = await run({ INPUT_URL: url, INPUT_STATUS: 'auto', 'INPUT_JOB-STATUS': 'success', INPUT_RETRIES: '0' });
    assert.equal(r.code, 0, r.stdout);
    r = await run({ INPUT_URL: url, INPUT_STATUS: 'start', INPUT_RETRIES: '0', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(mock.requests.map((q) => q.url), [
      `/api/ping/${TOKEN}/fail`,
      `/api/ping/${TOKEN}/fail`,
      `/api/ping/${TOKEN}`,
      `/api/ping/${TOKEN}/start`,
    ]);
    assert.deepEqual(JSON.parse(mock.requests[0].body), { status: 'error' });
    assert.deepEqual(JSON.parse(mock.requests[1].body), { output: 'GitHub Actions job failure', status: 'error' });
    assert.equal(mock.requests[3].body, '');
    assert.equal(r.outputs.outcome, 'started');
  } finally { await mock.close(); }
});

test('a URL that already ends in /fail or has a trailing slash is normalised', async () => {
  const mock = await startMock();
  try {
    const r = await run({ INPUT_URL: `${mock.base}/api/ping/${TOKEN}/fail/`, INPUT_STATUS: 'ok', INPUT_RETRIES: '0', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(mock.requests[0].url, `/api/ping/${TOKEN}`);
  } finally { await mock.close(); }
});

test('JSON object payload is forwarded, rows overrides count, output input sets output', async () => {
  const mock = await startMock();
  try {
    const r = await run({
      INPUT_URL: `${mock.base}/api/ping/${TOKEN}`,
      INPUT_PAYLOAD: JSON.stringify({ status: 'success', count: 3, result: { id: 'abc' } }),
      INPUT_ROWS: '5',
      INPUT_OUTPUT: 'exported rows',
      INPUT_RETRIES: '0', 'INPUT_JOB-STATUS': 'success',
    });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(JSON.parse(mock.requests[0].body), { status: 'success', count: 5, result: { id: 'abc' }, output: 'exported rows' });
  } finally { await mock.close(); }
});

test('JSON array payload (via body alias) is sent as the array so Hollowbeat infers count', async () => {
  const mock = await startMock();
  try {
    const r = await run({ INPUT_URL: `${mock.base}/api/ping/${TOKEN}`, INPUT_BODY: '[{"id":1},{"id":2}]', INPUT_RETRIES: '0', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(mock.requests[0].headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(mock.requests[0].body), [{ id: 1 }, { id: 2 }]);
    assert.equal(r.outputs.count, '2');
  } finally { await mock.close(); }
});

test('plain text payload is sent as output', async () => {
  const mock = await startMock();
  try {
    const r = await run({ INPUT_URL: `${mock.base}/api/ping/${TOKEN}`, INPUT_PAYLOAD: 'backup finished', INPUT_RETRIES: '0', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(JSON.parse(mock.requests[0].body), { output: 'backup finished', status: 'success' });
  } finally { await mock.close(); }
});

test('unknown token -> 404, no retry, exit 1 when fail-on-error=true', async () => {
  const mock = await startMock();
  try {
    const r = await run({ INPUT_URL: `${mock.base}/api/ping/wrong`, INPUT_ROWS: '1', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 1);
    assert.equal(mock.requests.length, 1);
    assert.equal(r.outputs.delivered, 'false');
    assert.equal(r.outputs['http-status'], '404');
    assert.match(r.stdout, /::error::.*Unknown watch/);
  } finally { await mock.close(); }
});

test('delivery failure with fail-on-error=false exits 0 with a warning', async () => {
  const mock = await startMock();
  try {
    const r = await run({ INPUT_URL: `${mock.base}/api/ping/wrong`, 'INPUT_FAIL-ON-ERROR': 'false', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /::warning::.*Unknown watch/);
  } finally { await mock.close(); }
});

test('5xx is retried and succeeds on a later attempt', async () => {
  const mock = await startMock((entry, n) => (n < 3 ? { status: 503, body: { ok: false } } : null));
  try {
    const r = await run({ INPUT_URL: `${mock.base}/api/ping/${TOKEN}`, INPUT_ROWS: '2', INPUT_RETRIES: '3', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(mock.requests.length, 3);
    assert.equal(r.outputs.delivered, 'true');
  } finally { await mock.close(); }
});

test('timeout per attempt is honoured and retries stop after the configured count', async () => {
  const mock = await startMock(() => 'hang');
  try {
    const started = Date.now();
    const r = await run({ INPUT_URL: `${mock.base}/api/ping/${TOKEN}`, INPUT_TIMEOUT: '1', INPUT_RETRIES: '1', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 1);
    assert.equal(mock.requests.length, 2);
    assert.match(r.stdout, /timed out after 1s/);
    assert.ok(Date.now() - started < 8000, 'took too long');
  } finally { await mock.close(); }
});

test('network error (connection refused) fails loudly by default', async () => {
  const r = await run({ INPUT_URL: `http://127.0.0.1:9/api/ping/${TOKEN}`, INPUT_RETRIES: '0', 'INPUT_JOB-STATUS': 'success' });
  assert.equal(r.code, 1);
  assert.equal(r.outputs['http-status'], '0');
});

test('bad inputs fail before any request is sent', async () => {
  const mock = await startMock();
  try {
    for (const env of [
      {},
      { INPUT_URL: 'not a url' },
      { INPUT_URL: `${mock.base}/somewhere/else` },
      { INPUT_URL: `${mock.base}/api/ping/${TOKEN}`, INPUT_STATUS: 'maybe' },
      { INPUT_URL: `${mock.base}/api/ping/${TOKEN}`, INPUT_ROWS: 'twelve' },
      { INPUT_URL: `${mock.base}/api/ping/${TOKEN}`, INPUT_PAYLOAD: '{"count": ' },
      { INPUT_URL: `${mock.base}/api/ping/${TOKEN}`, 'INPUT_FAIL-ON-ERROR': 'maybe' },
    ]) {
      const r = await run(env);
      assert.equal(r.code, 1, JSON.stringify(env) + r.stdout);
    }
    assert.equal(mock.requests.length, 0);
  } finally { await mock.close(); }
});

test('auto without job-status is an input error; cancelled jobs report fail', async () => {
  const mock = await startMock();
  try {
    const url = `${mock.base}/api/ping/${TOKEN}`;
    let r = await run({ INPUT_URL: url, INPUT_STATUS: 'auto', INPUT_RETRIES: '0' });
    assert.equal(r.code, 1);
    r = await run({ INPUT_URL: url, 'INPUT_JOB-STATUS': '${{ job.status }}', INPUT_RETRIES: '0' });
    assert.equal(r.code, 1);
    assert.equal(mock.requests.length, 0);
    r = await run({ INPUT_URL: url, 'INPUT_JOB-STATUS': 'cancelled', INPUT_RETRIES: '0' });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(mock.requests[0].url, `/api/ping/${TOKEN}/fail`);
  } finally { await mock.close(); }
});

test('the token is masked in GitHub Actions logs and redacted in output', async () => {
  const mock = await startMock();
  try {
    const r = await run({ INPUT_URL: `${mock.base}/api/ping/${TOKEN}`, GITHUB_ACTIONS: 'true', INPUT_RETRIES: '0', 'INPUT_JOB-STATUS': 'success' });
    assert.equal(r.code, 0);
    assert.ok(r.stdout.includes(`::add-mask::${TOKEN}`));
    assert.ok(!r.stdout.replace(`::add-mask::${TOKEN}`, '').includes(TOKEN), 'token leaked in logs');
  } finally { await mock.close(); }
});
