// Canonical SQL for resolving what happened to one stack attempt.
//
// THE BUG THIS EXISTS TO PREVENT
// Every outcome query used to resolve a start by "the first terminal event
// later in the same session":
//
//   (SELECT x.event_name FROM events x
//     WHERE x.session_id = st.sid AND x.ts >= st.start_ts
//       AND x.event_name IN ('stack_finished','stack_failed','stack_cancelled')
//    ORDER BY x.ts ASC LIMIT 1)
//
// That cross-attributes. In a session that starts, dies silently, and is then
// retried successfully, the FIRST start picks up the SECOND attempt's
// stack_finished and scores as a success. Measured over 21 days (2026-12-10,
// n=3887 own-footage starts): 531 starts were credited with another attempt's
// terminal event, 325 of them a stack_finished. Silent went from a reported
// 15.8% to an actual 29.5% once joined correctly.
//
// Every stack_* event carries stack_job_id precisely so one attempt can be
// reassembled. Coverage over the same window: stack_finished / stack_failed /
// stack_cancelled / stack_reader_fallback all 0.00% null, stack_start 0.14%
// null (a known bug where processing-started fires before startNewStackJob).
// So joining on it is safe; it is not trading one bias for another.
//
// USAGE
// Each helper returns a SQL fragment. The caller's `starts` CTE must expose the
// session id and the job id under the names passed in:
//
//   WITH starts AS (
//     SELECT e.session_id AS sid, e.ts AS start_ts,
//            json_extract(e.props_json,'$.stack_job_id') AS job_id, ...
//   )
//   SELECT st.d, ${terminalSql()} AS terminal, ${fellBackSql()} AS fell_back
//   FROM starts st
//
// The ts >= start_ts guard is kept alongside the job-id match. It is redundant
// when the id is present, and it is what keeps the 0.14% of starts with a null
// id from matching every terminal event in the session.

// stack_abandoned was missing from every outcome query that predates
// 2026-12-10. The client fires it when the page is hidden or unloaded mid-run,
// carrying last_step, ms_since_start, visibility, memory headroom and a log
// tail. Leaving it out made ~1135 explained outcomes over 21 days look like
// unexplained silence, which was most of the "silent" figure.
//
// It is resolved with LOWER precedence than the decisive three, not merged into
// them. abandoned_at is often 'hidden', which a user can cause by switching
// tabs for a moment while the job keeps running and finishes normally. Taking
// the earliest of all four would score those as abandoned and quietly delete
// real successes from the numerator.
const DECISIVE = `'stack_finished','stack_failed','stack_cancelled'`;

/** What happened to THIS attempt, or NULL if nothing was ever reported. */
export function terminalSql(alias = 'st', tsCol = 'start_ts') {
	const scope = `x.session_id = ${alias}.sid AND x.ts >= ${alias}.${tsCol}
        AND json_extract(x.props_json,'$.stack_job_id') = ${alias}.job_id`;
	return `COALESCE(
      (SELECT x.event_name FROM events x
        WHERE ${scope} AND x.event_name IN (${DECISIVE})
        ORDER BY x.ts ASC LIMIT 1),
      (SELECT x.event_name FROM events x
        WHERE ${scope} AND x.event_name = 'stack_abandoned'
        ORDER BY x.ts ASC LIMIT 1))`;
}

/** Did THIS attempt fall back to another reader (e.g. mediabunny -> ffmpeg)? */
export function fellBackSql(alias = 'st', tsCol = 'start_ts') {
	return `EXISTS(SELECT 1 FROM events x
      WHERE x.session_id = ${alias}.sid AND x.ts >= ${alias}.${tsCol}
        AND x.event_name = 'stack_reader_fallback'
        AND json_extract(x.props_json,'$.stack_job_id') = ${alias}.job_id)`;
}

/** A prop off THIS attempt's first matching event (reason, last_step, ...). */
export function propOfSql(prop, eventNames, alias = 'st', tsCol = 'start_ts') {
	const list = eventNames.map(n => `'${n}'`).join(',');
	return `(SELECT json_extract(x.props_json,'$.${prop}') FROM events x
      WHERE x.session_id = ${alias}.sid AND x.ts >= ${alias}.${tsCol}
        AND x.event_name IN (${list})
        AND json_extract(x.props_json,'$.stack_job_id') = ${alias}.job_id
      ORDER BY x.ts ASC LIMIT 1)`;
}

/** The job-id column every caller's `starts` CTE needs. */
export const JOB_ID_COL = `json_extract(e.props_json,'$.stack_job_id') AS job_id`;
