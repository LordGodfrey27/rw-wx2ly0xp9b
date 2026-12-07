// Durable job queue stored in the database: idempotent enqueue (dedupe keys), atomic claim with lease,
// crash recovery (expired leases are re-queued), bounded retries with exponential backoff, dead-letter.
import { backoffMs } from '../lib/http-fetch.js';
import { raiseAlert } from '../db/index.js';

export function enqueue(db, type, payload, { dedupeKey = null, maxAttempts = 3, runAt = new Date(), requeueIfFinished = false } = {}) {
  const now = new Date().toISOString();
  if (dedupeKey) {
    const ex = db.get('SELECT id, status FROM job WHERE dedupe_key = ?', dedupeKey);
    if (ex) {
      if (requeueIfFinished && (ex.status === 'done' || ex.status === 'dead')) {
        db.run("UPDATE job SET status='queued', attempts=0, run_at=?, last_error=NULL, locked_by=NULL, locked_until=NULL, payload_json=?, max_attempts=?, updated_at=? WHERE id=?",
          runAt.toISOString(), JSON.stringify(payload), maxAttempts, now, ex.id);
        return { id: ex.id, created: false, requeued: true };
      }
      return { id: ex.id, created: false };
    }
  }
  const r = db.run('INSERT INTO job(type, payload_json, dedupe_key, status, attempts, max_attempts, run_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
    type, JSON.stringify(payload), dedupeKey, 'queued', 0, maxAttempts, runAt.toISOString(), now, now);
  return { id: Number(r.lastInsertRowid), created: true };
}

export function recoverExpiredLeases(db, now = new Date()) {
  return db.run("UPDATE job SET status='queued', locked_by=NULL, locked_until=NULL, updated_at=? WHERE status='running' AND locked_until < ?",
    now.toISOString(), now.toISOString()).changes;
}

// Feed checks always go first (the site never goes stale behind a backlog); then the newest stories first.
export function claimJob(db, workerId, { leaseMs = 5 * 60_000, types = null, now = new Date() } = {}) {
  return db.tx(() => {
    const typeFilter = types ? `AND type IN (${types.map(() => '?').join(',')})` : '';
    const row = db.get(`SELECT id FROM job WHERE status='queued' AND run_at <= ? ${typeFilter} ORDER BY CASE type WHEN 'poll_feed' THEN 0 WHEN 'maintenance' THEN 1 ELSE 2 END, run_at DESC, id DESC LIMIT 1`, now.toISOString(), ...(types || []));
    if (!row) return null;
    db.run("UPDATE job SET status='running', locked_by=?, locked_until=?, attempts=attempts+1, updated_at=? WHERE id=? AND status='queued'",
      workerId, new Date(now.getTime() + leaseMs).toISOString(), now.toISOString(), row.id);
    const job = db.get('SELECT * FROM job WHERE id = ?', row.id);
    return { ...job, payload: JSON.parse(job.payload_json) };
  });
}

export function completeJob(db, job) {
  db.run("UPDATE job SET status='done', locked_by=NULL, locked_until=NULL, last_error=NULL, updated_at=? WHERE id=? AND locked_by=?",
    new Date().toISOString(), job.id, job.locked_by);
}

export function failJob(db, job, error, { now = new Date(), rand = Math.random } = {}) {
  const msg = String(error?.message || error).slice(0, 500);
  const dead = job.attempts >= job.max_attempts || error?.permanent === true;
  db.tx(() => {
    db.run('INSERT INTO job_failure(job_id, type, payload_json, error, attempt, dead, failed_at) VALUES (?,?,?,?,?,?,?)',
      job.id, job.type, job.payload_json, msg, job.attempts, dead ? 1 : 0, now.toISOString());
    if (dead) {
      db.run("UPDATE job SET status='dead', locked_by=NULL, locked_until=NULL, last_error=?, updated_at=? WHERE id=?", msg, now.toISOString(), job.id);
      raiseAlert(db, 'error', 'job_dead', `job:${job.id}`, `Job ${job.id} (${job.type}) moved to dead-letter after ${job.attempts} attempts: ${msg}`);
    } else {
      const next = new Date(now.getTime() + backoffMs(job.attempts, 5_000, 10 * 60_000, rand));
      db.run("UPDATE job SET status='queued', locked_by=NULL, locked_until=NULL, last_error=?, run_at=?, updated_at=? WHERE id=?",
        msg, next.toISOString(), now.toISOString(), job.id);
    }
  });
  return { dead };
}

export function retryDeadJob(db, jobId) {
  return db.run("UPDATE job SET status='queued', attempts=0, run_at=?, last_error=NULL, updated_at=? WHERE id=? AND status='dead'",
    new Date().toISOString(), new Date().toISOString(), jobId).changes;
}
