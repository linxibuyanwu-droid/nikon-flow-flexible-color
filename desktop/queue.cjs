const { atomic, read, id } = require('./core.cjs');

class Queue {
 constructor(file, worker, log, prioritize = null, getConcurrency = () => 1) {
  this.file = file;
  this.worker = worker;
  this.log = log;
  this.prioritize = typeof prioritize === 'function' ? prioritize : null;
  this.jobs = read(file, []);
  this.getConcurrency = getConcurrency;
  this.activeCount = 0;
  this.selecting = false;
  for (const j of this.jobs) {
   if (['rendering', 'queued'].includes(j.state)) {
    j.state = 'failed';
    j.error = '应用重启，请确认后重试';
   }
  }
  this.save();
 }

 save() {
  atomic(this.file, this.jobs);
 }

 find(jobId, deviceId) {
  return this.jobs.find(x => x.id === jobId && (!deviceId || x.deviceId === deviceId)) || null;
 }

 enqueue(input) {
  const old = this.jobs.find(x => x.deviceId === input.deviceId && x.idempotencyKey === input.idempotencyKey);
  if (old) return { job: old, created: false };
  const job = { ...input, id: id(), state: 'queued', created: Date.now() };
  this.jobs.push(job);
  this.save();
  setImmediate(() => this.drain());
  return { job, created: true };
 }

 add(input) {
  return this.enqueue(input).job;
 }

 get busy() { return this.selecting || this.activeCount > 0; }

 concurrency() {
  const value = this.getConcurrency();
  return Number.isFinite(value) ? Math.min(6, Math.max(1, Math.floor(value))) : 1;
 }

 async drain() {
  if (this.selecting) return;
  this.selecting = true;
  try {
   while (this.activeCount < this.concurrency()) {
    const queued = this.jobs.filter(job => job.state === 'queued');
    if (!queued.length) break;
    const hits = [];
    if (this.prioritize && queued.length > 1) {
     for (const job of queued) {
      if (job.state !== 'queued') continue;
      try { if (await this.prioritize(job)) hits.push(job); } catch (_) {}
     }
    }
    if (this.activeCount >= this.concurrency()) break;
    const readyHits = hits.filter(job => job.state === 'queued');
    const pool = readyHits.length ? readyHits : queued.filter(job => job.state === 'queued');
    const job = pool.find(item => item.deviceId !== this.lastDevice) || pool[0];
    if (!job) continue;
    job.state = 'rendering';
    this.activeCount++;
    try {
     this.save();
    } catch (error) {
     this.activeCount--;
     job.state = 'failed';
     job.error = error.message;
     this.log?.write('render','job.save.failed',{jobId:job.id,error:error.message});
     continue;
    }
    this.lastDevice = job.deviceId;
    void this.process(job).catch(error => this.log?.write('render','job.save.failed',{jobId:job.id,error:error.message}));
   }
  } finally {
   this.selecting = false;
  }
 }

 async process(job) {
  try {
   job.result = await this.worker(job);
   if (job.state !== 'canceled') {
    job.state = 'ready';
    job.readyAt = new Date().toISOString();
   }
  } catch (error) {
   if (job.state !== 'canceled') {
    job.state = 'failed';
    job.error = error.message;
   }
   this.log?.write('render','job.failed',{jobId:job.id,error:error.message});
  } finally {
   try {
    this.save();
   } finally {
    this.activeCount--;
    setImmediate(() => this.drain());
   }
  }
 }

 cancel(key) {
  const j = this.jobs.find(x => x.id === key);
  if (j && !['acknowledged', 'ready', 'delivering'].includes(j.state)) {
   j.state = 'canceled';
   this.save();
   return true;
  }
  return false;
 }

 cancelFromDesktop(key, reason = '用户已从电脑端取消发送') {
  const j = this.jobs.find(x => x.id === key);
  if (!j || !['queued', 'ready', 'delivering'].includes(j.state)) return null;
  j.state = 'canceled';
  j.error = reason;
  j.canceledAt = new Date().toISOString();
  this.save();
  return j;
 }

 list(device) {
  return this.jobs.filter(x => !device || x.deviceId === device).map(x => ({ ...x }));
 }
}

module.exports = { Queue };
