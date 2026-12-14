import * as crypto from 'node:crypto';

export type JobStage =
  | 'queued'
  | 'resolving'
  | 'downloading'
  | 'checking_remote'
  | 'uploading'
  | 'verifying'
  | 'done'
  | 'error'
  | 'cancelled';

export interface JobSnapshot {
  id: string;
  kind: 'download' | 'deploy';
  host?: string;
  version?: string;
  arch?: 'x64' | 'arm64';
  stage: JobStage;
  bytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  etaSec: number | null;
  message: string;
  error?: string;
  result?: unknown;
  createdAt: string;
  updatedAt: string;
}

interface InternalJob {
  snapshot: JobSnapshot;
  controller: AbortController;
}

export class JobStore {
  private readonly jobs = new Map<string, InternalJob>();

  createJob(kind: 'download' | 'deploy', meta: { host?: string; version?: string; arch?: 'x64' | 'arm64' }): {
    id: string;
    signal: AbortSignal;
  } {
    const id = crypto.randomUUID().slice(0, 8);
    const now = new Date().toISOString();
    const controller = new AbortController();
    const snapshot: JobSnapshot = {
      id,
      kind,
      host: meta.host,
      version: meta.version,
      arch: meta.arch,
      stage: 'queued',
      bytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      etaSec: null,
      message: '任务已创建',
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.set(id, { snapshot, controller });

    // Keep at most 40 finished jobs
    if (this.jobs.size > 40) {
      for (const [k, v] of this.jobs.entries()) {
        if (['done', 'error', 'cancelled'].includes(v.snapshot.stage)) {
          this.jobs.delete(k);
          if (this.jobs.size <= 40) break;
        }
      }
    }
    return { id, signal: controller.signal };
  }

  updateJob(id: string, patch: Partial<JobSnapshot>): void {
    const item = this.jobs.get(id);
    if (!item) return;
    Object.assign(item.snapshot, patch, { updatedAt: new Date().toISOString() });
  }

  getJob(id: string): JobSnapshot | null {
    const item = this.jobs.get(id);
    return item ? { ...item.snapshot } : null;
  }

  listJobs(): JobSnapshot[] {
    const all = Array.from(this.jobs.values()).map((j) => ({ ...j.snapshot, result: undefined }));
    const active = all.filter((j) => !['done', 'error', 'cancelled'].includes(j.stage));
    const finished = all.filter((j) => ['done', 'error', 'cancelled'].includes(j.stage)).slice(-10);
    return [...active, ...finished];
  }

  cancelAll(): number {
    let count = 0;
    for (const [id] of this.jobs.entries()) {
      if (this.cancelJob(id)) count++;
    }
    return count;
  }

  cancelJob(id: string): boolean {
    const item = this.jobs.get(id);
    if (!item) return false;
    if (['done', 'error', 'cancelled'].includes(item.snapshot.stage)) return false;
    item.controller.abort();
    item.snapshot.stage = 'cancelled';
    item.snapshot.message = '任务已取消';
    item.snapshot.updatedAt = new Date().toISOString();
    return true;
  }
}
