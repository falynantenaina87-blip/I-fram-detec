export interface ProgressSample {
  elapsedMs: number;
  count: number;
}

export interface ProgressSnapshot {
  elapsedMs: number;
  ratePerSec: number | null;
  etaSeconds: number | null;
  remainingItems: number;
  unitLabel: string;
}

export class ProgressTracker {
  private unitLabel: string;
  private nowFn: () => number;
  private startedAt: number | null = null;
  private pausedAt: number | null = null;
  private finishedAt: number | null = null;
  private totalPausedMs = 0;
  private totalItems = 0;
  private processed = 0;
  private samples: ProgressSample[] = [];
  private windowMs: number;

  constructor(unitLabel = 'éléments', nowFn: () => number = () => Date.now(), windowMs = 90_000) {
    this.unitLabel = unitLabel;
    this.nowFn = nowFn;
    this.windowMs = windowMs;
  }

  reset(unitLabel?: string): void {
    if (unitLabel) this.unitLabel = unitLabel;
    this.startedAt = null;
    this.pausedAt = null;
    this.finishedAt = null;
    this.totalPausedMs = 0;
    this.totalItems = 0;
    this.processed = 0;
    this.samples = [];
  }

  start(totalItems: number, unitLabel?: string): void {
    if (unitLabel) this.unitLabel = unitLabel;
    this.startedAt = this.nowFn();
    this.pausedAt = null;
    this.finishedAt = null;
    this.totalPausedMs = 0;
    this.totalItems = Math.max(0, Math.round(totalItems));
    this.processed = 0;
    this.samples = [{ elapsedMs: 0, count: 0 }];
  }

  finish(): void {
    if (this.startedAt === null || this.finishedAt !== null) return;
    if (this.pausedAt !== null) {
      this.totalPausedMs += Math.max(0, this.nowFn() - this.pausedAt);
      this.pausedAt = null;
    }
    this.finishedAt = this.nowFn();
  }

  setTotal(totalItems: number): void {
    this.totalItems = Math.max(0, Math.round(totalItems));
  }

  pause(): void {
    if (this.startedAt === null || this.pausedAt !== null || this.finishedAt !== null) return;
    this.pausedAt = this.nowFn();
  }

  resume(): void {
    if (this.startedAt === null || this.pausedAt === null) return;
    const now = this.nowFn();
    this.totalPausedMs += Math.max(0, now - this.pausedAt);
    this.pausedAt = null;
    const elapsedMs = this.getActiveElapsedMs(now);
    this.samples.push({ elapsedMs, count: this.processed });
  }

  update(processedInRun: number, totalItems?: number): void {
    if (this.startedAt === null) {
      this.start(totalItems ?? processedInRun);
    }
    if (totalItems !== undefined) {
      this.totalItems = Math.max(0, Math.round(totalItems));
    }
    const safeCount = Math.max(0, processedInRun);
    this.processed = safeCount;
    const elapsedMs = this.getActiveElapsedMs();
    const last = this.samples[this.samples.length - 1];
    if (!last || elapsedMs > last.elapsedMs || safeCount !== last.count) {
      this.samples.push({ elapsedMs, count: safeCount });
    }
    const cutoff = elapsedMs - this.windowMs;
    while (this.samples.length > 2 && this.samples[1].elapsedMs <= cutoff) {
      this.samples.shift();
    }
    if (this.samples.length > 120) {
      this.samples = [this.samples[0], ...this.samples.slice(-119)];
    }
  }

  private getActiveElapsedMs(nowOverride?: number): number {
    if (this.startedAt === null) return 0;
    const end = this.finishedAt ?? this.pausedAt ?? nowOverride ?? this.nowFn();
    return Math.max(0, end - this.startedAt - this.totalPausedMs);
  }

  getSnapshot(): ProgressSnapshot {
    const elapsedMs = this.getActiveElapsedMs();
    const remainingItems = Math.max(0, this.totalItems - this.processed);

    if (this.startedAt === null || this.processed < 1 || elapsedMs < 250) {
      return {
        elapsedMs,
        ratePerSec: null,
        etaSeconds: null,
        remainingItems,
        unitLabel: this.unitLabel,
      };
    }

    const overallRate = this.processed / (elapsedMs / 1000);
    let effectiveRate = overallRate;

    if (this.samples.length >= 2) {
      const oldest = this.samples[0];
      const latest = this.samples[this.samples.length - 1];
      const dtSec = (latest.elapsedMs - oldest.elapsedMs) / 1000;
      const dCount = latest.count - oldest.count;
      if (dtSec >= 1 && dCount >= 1) {
        const windowRate = dCount / dtSec;
        effectiveRate = 0.7 * windowRate + 0.3 * overallRate;
      }
    }

    const ratePerSec = Number.isFinite(effectiveRate) && effectiveRate > 0 ? effectiveRate : null;
    const etaSeconds =
      remainingItems === 0
        ? 0
        : ratePerSec !== null
          ? remainingItems / ratePerSec
          : null;

    return {
      elapsedMs,
      ratePerSec,
      etaSeconds,
      remainingItems,
      unitLabel: this.unitLabel,
    };
  }
}

export function formatDurationFr(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return 'Calcul...';
  }
  if (seconds === 0) return '0 s';
  if (seconds < 1) return '< 1 s';

  const totalSec = Math.round(seconds);
  if (totalSec < 60) {
    return `${totalSec} s`;
  }

  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return remSec > 0 ? `${totalMin} min ${String(remSec).padStart(2, '0')} s` : `${totalMin} min`;
  }

  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return `${totalHours} h ${String(remMin).padStart(2, '0')} min`;
  }

  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return `${days} j ${remHours} h ${String(remMin).padStart(2, '0')} min`;
}

export function formatSpeedFr(ratePerSec: number | null | undefined, unitLabel: string): string {
  if (ratePerSec === null || ratePerSec === undefined || !Number.isFinite(ratePerSec) || ratePerSec <= 0) {
    return '—';
  }
  if (ratePerSec >= 100) {
    return `${Math.round(ratePerSec)} ${unitLabel}/s`;
  }
  if (ratePerSec >= 1) {
    return `${ratePerSec.toFixed(1).replace('.', ',')} ${unitLabel}/s`;
  }
  const perMin = ratePerSec * 60;
  if (perMin >= 1) {
    return `${perMin.toFixed(1).replace('.', ',')} ${unitLabel}/min`;
  }
  const perHour = ratePerSec * 3600;
  return `${perHour.toFixed(1).replace('.', ',')} ${unitLabel}/h`;
}
