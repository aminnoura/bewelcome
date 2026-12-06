import type { Db } from "../db.ts";
import type { Where } from "../policy.ts";

type Pending = { value: unknown; resolve: (row: Record<string, unknown> | null) => void; reject: (e: unknown) => void };

/**
 * Per-request batching for to-one relations: every `load(model, field, value)` made in the
 * same tick becomes one `findMany({ where: { field: { in: values }, AND: scope } })`.
 * Keeps a list of 100 messages with their sender to 2 queries instead of 101.
 */
export class BatchLoader {
  private queues = new Map<string, { model: string; field: string; scope: Where; items: Pending[] }>();
  private cache = new Map<string, Promise<Record<string, unknown> | null>>();
  private scheduled = false;

  constructor(private readonly db: Db) {}

  load(model: string, field: string, value: unknown, scope: Where): Promise<Record<string, unknown> | null> {
    const scopeKey = JSON.stringify(scope);
    const cacheKey = `${model}|${field}|${scopeKey}|${typeof value}:${String(value)}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    const promise = new Promise<Record<string, unknown> | null>((resolve, reject) => {
      const queueKey = `${model}|${field}|${scopeKey}`;
      let queue = this.queues.get(queueKey);
      if (!queue) {
        queue = { model, field, scope, items: [] };
        this.queues.set(queueKey, queue);
      }
      queue.items.push({ value, resolve, reject });
      if (!this.scheduled) {
        this.scheduled = true;
        setImmediate(() => void this.flush());
      }
    });
    this.cache.set(cacheKey, promise);
    return promise;
  }

  private async flush(): Promise<void> {
    const queues = [...this.queues.values()];
    this.queues.clear();
    this.scheduled = false;
    await Promise.all(
      queues.map(async ({ model, field, scope, items }) => {
        try {
          const values = [...new Set(items.map((i) => i.value))];
          const where: Where = { [field]: { in: values } };
          if (Object.keys(scope).length) where.AND = [scope];
          const rows: Record<string, unknown>[] = await delegate(this.db, model).findMany({ where });
          const byValue = new Map<string, Record<string, unknown>>();
          for (const row of rows) {
            const k = String(row[field]);
            if (!byValue.has(k)) byValue.set(k, row);
          }
          for (const item of items) item.resolve(byValue.get(String(item.value)) ?? null);
        } catch (error) {
          for (const item of items) item.reject(error);
        }
      }),
    );
  }
}

// Prisma's model delegates share one shape; the generated per-model types can't be indexed by a runtime name.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Delegate = any;

export function delegate(db: Db, model: string): Delegate {
  const d = (db as unknown as Record<string, Delegate>)[model.charAt(0).toLowerCase() + model.slice(1)];
  if (!d) throw new Error(`No Prisma delegate for model ${model}`);
  return d;
}
