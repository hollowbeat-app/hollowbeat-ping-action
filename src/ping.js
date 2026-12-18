'use strict';
// Hollowbeat Ping GitHub Action. Zero dependencies; runs on the Node 24 action runtime.

const fs = require('node:fs');

const USER_AGENT = 'hollowbeat-ping-action/1.0 (+https://hollowbeat.com)';

class InputError extends Error {}

function env(name) {
  const v = process.env[name];
  return v == null ? '' : String(v).trim();
}

function escapeCmd(s) {
  return String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function log(msg) { process.stdout.write(msg + '\n'); }
function warn(msg) { process.stdout.write(`::warning::${escapeCmd(msg)}\n`); }
function error(msg) { process.stdout.write(`::error::${escapeCmd(msg)}\n`); }

function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const v = value == null ? '' : String(value);
  if (!file) return;
  const delim = 'hb_' + Math.random().toString(36).slice(2);
  fs.appendFileSync(file, `${name}<<${delim}\n${v}\n${delim}\n`);
}

function parseBool(value, fallback, label) {
  if (value === '') return fallback;
  const v = value.toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(v)) return true;
  if (['false', '0', 'no', 'n'].includes(v)) return false;
  throw new InputError(`${label} must be true or false (got "${value}").`);
}

function parseNumber(value, fallback, label, { min, integer }) {
  if (value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) {
    throw new InputError(`${label} must be ${integer ? 'an integer' : 'a number'} >= ${min} (got "${value}").`);
  }
  return n;
}

// Accepts the base ping URL, or the same URL with /start or /fail appended.
function normalizeBaseUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new InputError('url is not a valid URL. Use the ping URL from your Hollowbeat watch, e.g. https://hollowbeat.com/api/ping/YOUR-TOKEN.'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new InputError('url must start with https://.');
  u.hash = '';
  let path = u.pathname.replace(/\/+$/, '');
  path = path.replace(/\/(start|fail)$/, '');
  if (!/\/api\/ping\/[^/]+$/.test(path)) {
    throw new InputError('url does not look like a Hollowbeat ping URL. Expected https://hollowbeat.com/api/ping/YOUR-TOKEN.');
  }
  u.pathname = path;
  return u;
}

function redact(urlString) {
  try {
    const u = new URL(urlString);
    u.pathname = u.pathname.replace(/(\/api\/ping\/)[^/]+/, '$1***');
    if (u.search) u.search = '?***';
    return u.toString();
  } catch { return '(invalid url)'; }
}

function resolveKind(status, jobStatus) {
  const s = (status || 'auto').toLowerCase();
  if (s === 'start') return 'start';
  if (['ok', 'success', 'ping'].includes(s)) return 'ok';
  if (['fail', 'failure', 'error'].includes(s)) return 'fail';
  if (s === 'auto') {
    const j = (jobStatus || '').toLowerCase();
    if (!j || j.includes('${{')) {
      throw new InputError('status is auto, so job-status must be set to ${{ job.status }}. Or set status to ok, fail, or start explicitly.');
    }
    return j === 'success' ? 'ok' : 'fail';
  }
  throw new InputError(`status must be auto, start, ok, or fail (got "${status}").`);
}

function buildRequest(kind) {
  const rowsRaw = env('INPUT_ROWS');
  const payloadRaw = env('INPUT_PAYLOAD') || env('INPUT_BODY');
  const outputRaw = env('INPUT_OUTPUT');
  const jobStatus = env('INPUT_JOB-STATUS');

  let count = null;
  if (rowsRaw !== '') {
    const n = Number(rowsRaw);
    if (!Number.isFinite(n)) throw new InputError(`rows must be a number (got "${rowsRaw}").`);
    count = Math.round(n);
  }

  let body;
  let contentType;
  let parsed = null;
  if (payloadRaw !== '') {
    const looksJson = payloadRaw.startsWith('{') || payloadRaw.startsWith('[');
    if (looksJson) {
      try { parsed = JSON.parse(payloadRaw); } catch { throw new InputError('payload looks like JSON but could not be parsed.'); }
    }
  }

  if (parsed !== null && typeof parsed === 'object') {
    if (Array.isArray(parsed)) {
      if (count == null) count = parsed.length;
      if (rowsRaw !== '' || outputRaw !== '') {
        const obj = { items: parsed, count };
        if (outputRaw !== '') obj.output = outputRaw;
        obj.status = defaultStatus(kind, count, jobStatus);
        parsed = obj;
      }
      body = JSON.stringify(parsed);
    } else {
      const obj = Object.assign({}, parsed);
      if (count != null) obj.count = count;
      else if (obj.count != null && Number.isFinite(Number(obj.count))) count = Math.round(Number(obj.count));
      if (outputRaw !== '') obj.output = outputRaw;
      if (obj.status == null) obj.status = defaultStatus(kind, count, jobStatus);
      body = JSON.stringify(obj);
    }
    contentType = 'application/json';
  } else if (payloadRaw !== '') {
    // Plain text payload becomes the output note.
    const obj = { output: outputRaw !== '' ? outputRaw : payloadRaw };
    if (count != null) obj.count = count;
    obj.status = defaultStatus(kind, count, jobStatus);
    body = JSON.stringify(obj);
    contentType = 'application/json';
  } else {
    const obj = {};
    if (count != null) obj.count = count;
    if (outputRaw !== '') obj.output = outputRaw;
    else if (kind === 'fail' && jobStatus && jobStatus.toLowerCase() !== 'success') obj.output = `GitHub Actions job ${jobStatus.toLowerCase()}`;
    if (kind !== 'start' || count != null) obj.status = defaultStatus(kind, count, jobStatus);
    body = Object.keys(obj).length ? JSON.stringify(obj) : '';
    contentType = 'application/json';
  }
  return { body, contentType, count };
}

function defaultStatus(kind, count, jobStatus) {
  if (kind === 'fail') return 'error';
  if (kind === 'start') return 'started';
  if (count === 0) return 'empty';
  return 'success';
}

function targetUrl(base, kind) {
  const u = new URL(base.toString());
  if (kind === 'start') u.pathname += '/start';
  if (kind === 'fail') u.pathname += '/fail';
  return u.toString();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function send(url, body, contentType, { timeoutMs, retries }) {
  let last = { delivered: false, httpStatus: 0, json: null, error: '' };
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const delay = Math.min(1000 * 2 ** (attempt - 1), 8000);
      log(`Retrying in ${delay / 1000}s (attempt ${attempt + 1} of ${retries + 1})...`);
      await sleep(delay);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const init = {
        method: 'POST',
        headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
        signal: controller.signal,
        redirect: 'follow',
      };
      if (body !== '') {
        init.body = body;
        init.headers['content-type'] = contentType;
      }
      const res = await fetch(url, init);
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      last = { delivered: res.status === 200 && json && json.ok === true, httpStatus: res.status, json, error: '' };
      if (last.delivered) return last;
      const retryable = res.status === 429 || res.status >= 500;
      last.error = json && json.error ? String(json.error) : `HTTP ${res.status}`;
      if (!retryable) return last;
    } catch (e) {
      const msg = e && e.name === 'AbortError' ? `timed out after ${timeoutMs / 1000}s` : (e && e.cause && e.cause.code) || (e && e.message) || String(e);
      last = { delivered: false, httpStatus: 0, json: null, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }
  return last;
}

async function main() {
  let failOnError = true;
  const outputs = { delivered: 'false', 'http-status': '0', outcome: '', reason: '', watch: '', kind: '', count: '' };
  try {
    failOnError = parseBool(env('INPUT_FAIL-ON-ERROR'), true, 'fail-on-error');
    const rawUrl = env('INPUT_URL') || env('INPUT_MONITOR-URL');
    if (!rawUrl) throw new InputError('No ping URL given. Set the url input to your watch ping URL (store it as a secret).');
    const base = normalizeBaseUrl(rawUrl);
    const kind = resolveKind(env('INPUT_STATUS'), env('INPUT_JOB-STATUS'));
    const timeoutS = parseNumber(env('INPUT_TIMEOUT'), 10, 'timeout', { min: 1, integer: false });
    const retries = parseNumber(env('INPUT_RETRIES'), 3, 'retries', { min: 0, integer: true });
    const req = buildRequest(kind);
    const url = targetUrl(base, kind);
    outputs.kind = kind;
    outputs.count = req.count == null ? '' : String(req.count);

    if (process.env.GITHUB_ACTIONS === 'true') {
      const token = base.pathname.split('/').pop();
      if (token) process.stdout.write(`::add-mask::${escapeCmd(token)}\n`);
    }

    log(`Hollowbeat: sending ${kind} ping to ${redact(url)}${req.body ? ` with ${req.body}` : ''}`);
    const result = await send(url, req.body, req.contentType, { timeoutMs: timeoutS * 1000, retries });
    outputs['http-status'] = String(result.httpStatus || 0);

    if (!result.delivered) {
      const hint = result.httpStatus === 404 ? ' Unknown watch: check that the secret holds the full ping URL of an existing watch.' : '';
      const msg = `Hollowbeat ping was not delivered (${result.error || 'unknown error'}).${hint}`;
      if (failOnError) { error(msg); process.exitCode = 1; } else { warn(msg); }
      return;
    }

    outputs.delivered = 'true';
    const j = result.json || {};
    outputs.outcome = j.outcome || '';
    outputs.reason = j.reason || '';
    outputs.watch = j.watch || '';
    const name = j.watch ? `"${j.watch}"` : 'watch';
    if (j.outcome === 'bad') {
      warn(`Hollowbeat recorded ${name} as hollow: ${j.reason || 'outcome check failed'}. Hollowbeat sends the alert.`);
    } else if (j.outcome === 'fail') {
      log(`Hollowbeat recorded a failure for ${name}${j.reason ? `: ${j.reason}` : ''}.`);
    } else if (j.outcome === 'ignored') {
      warn(`Hollowbeat stored the ping but did not evaluate it: ${j.reason || 'watch paused or over plan limit'}.`);
    } else {
      log(`Hollowbeat accepted the ${kind} ping for ${name} (outcome: ${j.outcome || 'unknown'}).`);
    }
  } catch (e) {
    if (e instanceof InputError) {
      if (failOnError) { error(`Hollowbeat Ping: ${e.message}`); process.exitCode = 1; } else { warn(`Hollowbeat Ping: ${e.message}`); }
    } else {
      const msg = `Hollowbeat Ping: unexpected error: ${e && e.message ? e.message : e}`;
      if (failOnError) { error(msg); process.exitCode = 1; } else { warn(msg); }
    }
  } finally {
    for (const [k, v] of Object.entries(outputs)) setOutput(k, v);
  }
}

if (require.main === module) {
  main();
}

module.exports = { normalizeBaseUrl, resolveKind, buildRequest };
