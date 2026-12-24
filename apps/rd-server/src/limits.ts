export class RateLimited extends Error {
  constructor(readonly retryAfter: number) { super('操作过于频繁，请稍后重试'); }
}

export function takeMinuteSlot(times: number[], max: number, now: number) {
  const current = times.filter(time => time > now - 60000);
  if (current.length >= max) throw new RateLimited(Math.ceil((current[0]! + 60000 - now) / 1000));
  current.push(now);
  return current;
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
    this.counts.set(key, takeMinuteSlot(this.counts.get(key) ?? [], this.max, now));
  }
}
