#!/usr/bin/env node
/**
 * ai-config-file-mockup — Mock AI Engine (File-type jobs)
 *
 * Stands in for the real engine's :8899 config endpoint so the Central
 * backend (central_apis) can run offline video jobs end-to-end while the
 * real engine is down.
 *
 * Endpoints served:
 *   POST   /api/ai_config    — ack {"success":true}; src_type "file" starts a simulation
 *   DELETE /api/jobs/:jobID  — cancel running simulations for that job_id
 *   GET    /healthz          — liveness
 *   GET    /jobs             — active simulations (debug)
 *
 * Webhooks fired back at CENTRAL_BASE_URL:
 *   POST /webhook/ai/jobs/progress  — X-AI-Timestamp + X-AI-Signature = sha256=HMAC(secret, ts + "." + body)
 *   POST /webhook/events            — X-Signature = sha256=HMAC(secret, body)
 *
 * Node built-ins only — no npm install needed.
 */
'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Config (env)
// ---------------------------------------------------------------------------
const PORT = parseInt(process.env.PORT || '8899', 10);
const CENTRAL_BASE_URL = (process.env.CENTRAL_BASE_URL || '').replace(/\/+$/, '');
const WEBHOOK_HMAC_SECRET = process.env.WEBHOOK_HMAC_SECRET || '';
// Backend's ProgressSecret(): WEBHOOK_PROGRESS_HMAC_SECRET, falling back to WEBHOOK_HMAC_SECRET
const PROGRESS_HMAC_SECRET = process.env.WEBHOOK_PROGRESS_HMAC_SECRET || WEBHOOK_HMAC_SECRET;
const JOB_DURATION_SEC = Math.max(3, parseInt(process.env.JOB_DURATION_SEC || '30', 10));
const EVENTS_PER_JOB = Math.max(0, parseInt(process.env.EVENTS_PER_JOB || '5', 10));

if (!CENTRAL_BASE_URL) {
  console.error('[config] CENTRAL_BASE_URL is not set — acks will work but no webhook will be sent back!');
}
if (!WEBHOOK_HMAC_SECRET) {
  console.error('[config] WEBHOOK_HMAC_SECRET is not set — Central will reject webhooks (401)!');
}

// 1x1 baseline JPEG used as image_full / image_crop on fake events.
const TINY_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDn6KKK+ZP3s//Z';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function uuidv4() {
  return crypto.randomUUID();
}

function hmacHex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

const PLATE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const REGIONS = ['Region A', 'Region B', 'Region C', 'Region D', 'Region E'];
function randomLicensePlate() {
  const c = () => PLATE_LETTERS[Math.floor(Math.random() * PLATE_LETTERS.length)];
  const num = Math.floor(Math.random() * 9000) + 1000;
  return `${c()}${c()}-${num} ${REGIONS[Math.floor(Math.random() * REGIONS.length)]}`;
}

// 512-dim unit vector, matches the Qdrant face_embeddings collection size.
function randomFaceEmbedding() {
  const v = new Array(512);
  let norm = 0;
  for (let i = 0; i < 512; i++) {
    v[i] = Math.random() * 2 - 1;
    norm += v[i] * v[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < 512; i++) v[i] = +(v[i] / norm).toFixed(6);
  return v;
}

// POST JSON to Central with retries. sign(body) returns extra headers.
function postWebhook(path, bodyObj, sign, attempt = 1) {
  const MAX_ATTEMPTS = 3;
  const body = JSON.stringify(bodyObj);
  const url = new URL(CENTRAL_BASE_URL + path);
  const mod = url.protocol === 'https:' ? https : http;

  return new Promise((resolve) => {
    const req = mod.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...sign(body),
        },
        timeout: 10000,
      },
      (res) => {
        let chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const respBody = Buffer.concat(chunks).toString().slice(0, 300);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            log(`[webhook] POST ${path} -> ${res.statusCode} ${respBody}`);
            resolve(true);
          } else {
            log(`[webhook] POST ${path} -> ${res.statusCode} ${respBody} (attempt ${attempt}/${MAX_ATTEMPTS})`);
            retry();
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => {
      log(`[webhook] POST ${path} error: ${err.message} (attempt ${attempt}/${MAX_ATTEMPTS})`);
      retry();
    });
    req.end(body);

    function retry() {
      if (attempt >= MAX_ATTEMPTS) return resolve(false);
      setTimeout(() => postWebhook(path, bodyObj, sign, attempt + 1).then(resolve), attempt * 2000);
    }
  });
}

function signProgress(body) {
  const ts = Math.floor(Date.now() / 1000).toString();
  return {
    'X-AI-Timestamp': ts,
    'X-AI-Signature': 'sha256=' + hmacHex(PROGRESS_HMAC_SECRET, ts + '.' + body),
  };
}

function signEvent(body) {
  return { 'X-Signature': 'sha256=' + hmacHex(WEBHOOK_HMAC_SECRET, body) };
}

// ---------------------------------------------------------------------------
// Job simulation
// ---------------------------------------------------------------------------
const activeJobs = new Map(); // simKey -> { jobId, assignmentId, module, src, status, progress, eventsSent, timers[] }

function startSimulation(cfg) {
  const sim = {
    jobId: cfg.job_id,
    assignmentId: cfg.assignment_id,
    module: cfg.module,
    src: cfg.src || '',
    status: 'queued',
    progress: 0,
    eventsSent: 0,
    startedAt: null,
    videoDurationSec: 30 + Math.floor(Math.random() * 90),
    timers: [],
    lastUpdatedMs: 0,
    createdAt: new Date().toISOString(),
  };
  const key = sim.assignmentId;
  activeJobs.set(key, sim);

  // updated_at is Central's ordering/idempotency key — must be strictly increasing.
  const nextUpdatedAt = () => {
    sim.lastUpdatedMs = Math.max(Date.now(), sim.lastUpdatedMs + 1);
    return new Date(sim.lastUpdatedMs).toISOString();
  };

  const sendProgress = (status, progress, extra = {}) => {
    sim.status = status;
    sim.progress = progress;
    return postWebhook(
      '/webhook/ai/jobs/progress',
      {
        schema_version: '1.0',
        job_id: sim.jobId,
        assignment_id: sim.assignmentId,
        src_type: 'file',
        src: sim.src,
        status,
        progress,
        video_duration_sec: sim.videoDurationSec,
        processed_sec: Math.round((progress / 100) * sim.videoDurationSec),
        events_count: sim.eventsSent,
        started_at: sim.startedAt,
        updated_at: nextUpdatedAt(),
        ...extra,
      },
      signProgress
    );
  };

  const sendEvent = () => {
    const isFace = sim.module === 'face';
    const data = isFace
      ? { confidence: +(0.8 + Math.random() * 0.19).toFixed(4), face_embedding: randomFaceEmbedding() }
      : { confidence: +(0.8 + Math.random() * 0.19).toFixed(4), plate_number: randomLicensePlate() };
    sim.eventsSent++;
    return postWebhook(
      '/webhook/events',
      {
        event_uid: uuidv4(),
        event_type: isFace ? 'FACE' : 'LPR',
        assignment_id: sim.assignmentId,
        timestamp: new Date().toISOString(),
        data,
        image_full: TINY_JPEG_B64,
        image_crop: TINY_JPEG_B64,
      },
      signEvent
    );
  };

  const schedule = (delayMs, fn) => {
    sim.timers.push(setTimeout(fn, delayMs));
  };

  const totalMs = JOB_DURATION_SEC * 1000;

  // t=0: queued
  schedule(50, () => sendProgress('queued', 0));

  // processing ticks at 10..90%
  const steps = [10, 30, 50, 70, 90];
  steps.forEach((p, i) => {
    schedule(Math.round(((i + 1) / (steps.length + 1)) * totalMs), () => {
      if (!sim.startedAt) sim.startedAt = new Date().toISOString();
      sendProgress('processing', p);
    });
  });

  // fake detection events spread across the processing window
  for (let i = 0; i < EVENTS_PER_JOB; i++) {
    const at = Math.round(totalMs * (0.15 + 0.7 * ((i + Math.random()) / EVENTS_PER_JOB)));
    schedule(at, sendEvent);
  }

  // t=end: done
  schedule(totalMs, async () => {
    await sendProgress('done', 100, { finished_at: new Date().toISOString() });
    activeJobs.delete(key);
    log(`[sim] job done: job_id=${sim.jobId} assignment_id=${sim.assignmentId} events=${sim.eventsSent}`);
  });

  log(
    `[sim] started: module=${sim.module} job_id=${sim.jobId} assignment_id=${sim.assignmentId} ` +
      `duration=${JOB_DURATION_SEC}s events=${EVENTS_PER_JOB}`
  );
}

function cancelSimulationsByJobId(jobId) {
  let n = 0;
  for (const [key, sim] of activeJobs) {
    if (sim.jobId === jobId) {
      sim.timers.forEach(clearTimeout);
      activeJobs.delete(key);
      n++;
      log(`[sim] cancelled: job_id=${sim.jobId} assignment_id=${sim.assignmentId}`);
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 5 * 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;

  try {
    if (req.method === 'POST' && path === '/api/ai_config') {
      const raw = await readBody(req);
      let cfg;
      try {
        cfg = JSON.parse(raw);
      } catch {
        return json(res, 400, { success: false, error: 'invalid JSON' });
      }
      log(
        `[api] POST /api/ai_config module=${cfg.module} src_type=${cfg.src_type} ` +
          `job_id=${cfg.job_id} assignment_id=${cfg.assignment_id} ` +
          `api_key=${req.headers['x-api-key'] ? 'present' : 'none'} signature=${req.headers['x-signature'] ? 'present' : 'none'}`
      );

      if (!cfg.job_id || !cfg.assignment_id) {
        return json(res, 400, { success: false, error: 'job_id and assignment_id are required' });
      }

      if (cfg.src_type === 'file') {
        startSimulation(cfg);
      } else {
        log(`[api] src_type=${cfg.src_type} — ack only, no simulation`);
      }

      return json(res, 200, {
        success: true,
        action: 'create',
        job_id: cfg.job_id,
        assignment_id: cfg.assignment_id,
      });
    }

    if (req.method === 'DELETE' && /^\/api\/jobs\/[^/]+$/.test(path)) {
      const jobId = decodeURIComponent(path.split('/').pop());
      const n = cancelSimulationsByJobId(jobId);
      log(`[api] DELETE /api/jobs/${jobId} — cancelled ${n} simulation(s)`);
      return json(res, 200, { success: true, job_id: jobId, cancelled: n });
    }

    if (req.method === 'GET' && path === '/healthz') {
      return json(res, 200, { ok: true, active_jobs: activeJobs.size });
    }

    if (req.method === 'GET' && path === '/jobs') {
      const jobs = [...activeJobs.values()].map((s) => ({
        job_id: s.jobId,
        assignment_id: s.assignmentId,
        module: s.module,
        status: s.status,
        progress: s.progress,
        events_sent: s.eventsSent,
        created_at: s.createdAt,
      }));
      return json(res, 200, { active: jobs.length, jobs });
    }

    return json(res, 404, { success: false, error: 'not found' });
  } catch (err) {
    log(`[api] error handling ${req.method} ${path}: ${err.message}`);
    return json(res, 500, { success: false, error: err.message });
  }
});

server.listen(PORT, () => {
  log(`Mock AI Engine (file jobs) listening on :${PORT}`);
  log(`  CENTRAL_BASE_URL=${CENTRAL_BASE_URL || '(unset!)'}`);
  log(`  JOB_DURATION_SEC=${JOB_DURATION_SEC} EVENTS_PER_JOB=${EVENTS_PER_JOB}`);
  log(`  progress secret=${PROGRESS_HMAC_SECRET ? 'set' : 'MISSING'} event secret=${WEBHOOK_HMAC_SECRET ? 'set' : 'MISSING'}`);
});
