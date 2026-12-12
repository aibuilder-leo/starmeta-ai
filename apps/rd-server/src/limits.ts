export class RateLimited extends Error {
  constructor(readonly retryAfter: number) { super('操作过于频繁，请稍后重试'); }
}

/** Sliding window for the single-writer process, charged after permission and replay checks. */
export class MinuteLimit {
  private readonly counts = new Map<string, number[]>();
  private sweep = 0;
  constructor(private readonly max: number) {}
  take(key: string, now = Date.now()) {
    if (now >= this.sweep) {
      for (const [id, times] of this.counts) if (times[times.length - 1]! <= now - 60000) this.counts.delete(id);
      this.sweep = now + 60000;
    }
    const current = (this.counts.get(key) ?? []).filter(time => time > now - 60000);
    if (current.length >= this.max) throw new RateLimited(Math.ceil((current[0]! + 60000 - now) / 1000));
    current.push(now);
    this.counts.set(key, current);
  }
}
