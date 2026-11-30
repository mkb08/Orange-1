import { PGlite } from '@electric-sql/pglite';
import { SyndicateDataCollector } from './dataCollector.ts';

let sharedInstance: Promise<PGlite> | null = null;
let schemaSeq = 0;

/**
 * One PGlite (real Postgres, in-process) instance per test file, each test in its own schema: a fresh
 * WASM boot costs ~2 s, so 16 tests would otherwise take a minute. The collector is disposed (queued
 * writes committed, nothing closed) when the test ends.
 */
/** The per-process shared PGlite instance (one WASM boot for the whole test run). */
export async function sharedPglite(): Promise<PGlite> {
  if (!sharedInstance) {
    sharedInstance = (async () => {
      const db = new PGlite();
      await db.waitReady;
      return db;
    })().catch((err) => {
      sharedInstance = null;
      throw err;
    });
  }
  return sharedInstance;
}

export async function makeTestCollector(t: { after: (fn: () => unknown) => void }): Promise<SyndicateDataCollector> {
  schemaSeq += 1;
  const collector = new SyndicateDataCollector({
    pgliteInstance: await sharedPglite(),
    schema: `t${schemaSeq}`,
  });
  await collector.init();
  t.after(() => collector.dispose());
  return collector;
}
