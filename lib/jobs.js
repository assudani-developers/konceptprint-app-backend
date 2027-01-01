// Slow work (shrinking a video, reading a big PDF) runs after the upload has been answered, so a phone or a
// proxy never gives up while waiting. The app asks GET /api/workspace/jobs/:id until it is done.
// Kept in memory: this server runs as one process, and a job lost in a restart is simply sent again.
import { randomBytes } from 'crypto';

const KEEP_MS = 60 * 60e3;
const jobs = new Map();
const lanes = new Map(); // lane name -> promise of the last job in it

const sweep = () => { for (const [id, j] of jobs) if (Date.now() - j.at > KEEP_MS && ['done', 'failed'].includes(j.status)) jobs.delete(id); };
export const waitingIn = (lane) => [...jobs.values()].filter((j) => j.lane === lane && ['waiting', 'working'].includes(j.status)).length;

/** One job at a time per lane, so a small server is never busy with three videos together. */
export function startJob(lane, owner, work) {
  sweep();
  const job = { id: randomBytes(9).toString('hex'), lane, owner, status: 'waiting', progress: 0, result: null, error: '', at: Date.now() };
  jobs.set(job.id, job);
  const run = async () => {
    job.status = 'working';
    try {
      job.result = await work((p) => { job.progress = Math.max(job.progress, Math.min(99, Math.round(p) || 0)); });
      if (job.result?.error) { job.status = 'failed'; job.error = job.result.error; } else { job.status = 'done'; job.progress = 100; }
    } catch (err) {
      job.status = 'failed';
      job.error = err?.friendly ? err.message : 'This did not work. Please try again.';
      if (!err?.friendly) console.error(`[job:${lane}]`, err);
    }
    job.at = Date.now();
  };
  const next = (lanes.get(lane) || Promise.resolve()).then(run);
  lanes.set(lane, next);
  return job;
}
export function jobFor(id, owner) {
  const j = jobs.get(String(id || ''));
  return j && j.owner === owner ? { id: j.id, status: j.status, progress: j.progress, error: j.error, result: j.status === 'done' ? j.result : null } : null;
}
