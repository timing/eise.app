// Shared analytics-DB access for the scripts in this directory.
//
//   import { openAnalyticsDb } from './lib/db.mjs';
//   const { db, q, qAll } = openAnalyticsDb();
//
//   const rows = await q('SELECT ...', [since]);          // one query
//   const [a, b, c] = await qAll([                        // three, ONE round trip
//     ['SELECT ...', [since]],
//     ['SELECT ...', [since]],
//     'SELECT ...',
//   ]);
//
// WHY THIS EXISTS
//
// Measured 2026-12-22 against the Bunny preview tier: the DB has a fine
// baseline (p50 82-250 ms) punctuated by random multi-second spikes, up to
// 19 s, on queries as trivial as `SELECT 1`. The spikes are not ours to fix:
// they hit a statement that touches no table, takes no lock and reads no
// page, and they track neither our request rate nor production write volume.
// `scripts/db-latency.mjs` and `scripts/db-rate-test.mjs` re-measure this.
//
// Since we cannot remove the spikes, this module reduces exposure to them in
// the only two ways available:
//
//   1. FEWER REQUESTS. Every statement is an independent chance to roll a
//      spike, so `qAll` sends a batch as one request. Eight queries went from
//      760-1195 ms sequential to 74-271 ms batched.
//
//   2. RETRY ON ERROR. A failed request is retried immediately. This never
//      duplicates work that is still running, so it is safe to leave on.
//
// WHAT WE DELIBERATELY DO NOT DO: hedging (firing a second copy when the
// first is slow). It was tried and reverted on 2026-12-22. It works for a
// trivial `SELECT 1`, but the real reports here are expensive scans that
// legitimately take 1.5-3.7s, and one gpu-conditions JOIN takes ~20s. A
// 1500 ms hedge therefore duplicated nearly every substantial query and
// roughly doubled the load: gpu-conditions went 29s -> 46s and raw-outcomes
// 33s -> 51s. Slowness here is usually the query actually working, and we
// cannot tell that apart from a platform spike in time to act on it. Run
// with ANALYTICS_DB_DEBUG=1 to see per-query durations before reconsidering.
//
// RETRY IS FOR READS ONLY. Replaying an INSERT or DELETE would duplicate it.
// `q`/`qAll` are read helpers; use the returned `db` directly for anything
// that writes (see prune-pings.mjs).
import { createClient } from '@libsql/client';

// Bunny returns a hard 502 now and then, and it can persist for a second or
// two, so the backoff has to outlast it. A 200/400 ms ramp was measured
// burning all its attempts inside one 502 and failing the whole script.
const MAX_ATTEMPTS = 4;
const BACKOFF_MS = [500, 1500, 4000];

const stats = { queries: 0, retries: 0 };

// ANALYTICS_DB_DEBUG=1 prints every query's duration. Use it before assuming
// a slow script is the platform's fault -- it is often one bad scan.
const DEBUG = process.env.ANALYTICS_DB_DEBUG === '1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry a read that FAILED. We never give up on one that is merely slow:
// see the note above. `attempt` must be idempotent.
async function withRetry(attempt) {
	stats.queries++;
	let lastErr;
	for (let i = 0; i < MAX_ATTEMPTS; i++) {
		try { return await attempt(); }
		catch (e) {
			lastErr = e;
			if (i < MAX_ATTEMPTS - 1) { stats.retries++; await sleep(BACKOFF_MS[i]); }
		}
	}
	throw lastErr;
}

export function openAnalyticsDb({ url, authToken } = {}) {
	const dbUrl = url || process.env.ANALYTICS_DB_URL;
	if (!dbUrl) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }
	const db = createClient({ url: dbUrl, authToken: authToken || process.env.ANALYTICS_DB_TOKEN });

	// Same signature as the hand-rolled `q` these scripts already define, so
	// it is a drop-in replacement.
	const q = async (sql, args = []) => {
		const t0 = process.hrtime.bigint();
		const r = await withRetry(() => db.execute({ sql, args }));
		if (DEBUG) console.error(`[db] ${String(Math.round(Number(process.hrtime.bigint() - t0) / 1e6)).padStart(6)} ms  ${sql.replace(/\s+/g, ' ').trim().slice(0, 70)}`);
		return r.rows;
	};

	// Accepts ['SELECT ...', 'SELECT ...'] or [[sql, args], ...] or the
	// {sql, args} objects libsql takes, and returns one row-array per entry
	// in the same order.
	const qAll = async (statements) => {
		const stmts = statements.map((s) => {
			if (typeof s === 'string') return { sql: s, args: [] };
			if (Array.isArray(s)) return { sql: s[0], args: s[1] ?? [] };
			return s;
		});
		if (!stmts.length) return [];
		const t0 = process.hrtime.bigint();
		const results = await withRetry(() => db.batch(stmts, 'read'));
		if (DEBUG) console.error(`[db] ${String(Math.round(Number(process.hrtime.bigint() - t0) / 1e6)).padStart(6)} ms  BATCH of ${stmts.length}`);
		return results.map((r) => r.rows);
	};

	return { db, q, qAll, stats };
}

// For a script that wants to report retries. Returns null on a clean run so
// callers can print it unconditionally.
export function dbSummary() {
	if (!stats.retries) return null;
	return `[db: ${stats.queries} reads, ${stats.retries} retried after an error]`;
}
