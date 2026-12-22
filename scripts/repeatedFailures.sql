-- Which kinds of failure repeat, and in how many projects.
--
--   sqlite3 -readonly ~/.orqestria/orqestria.db < scripts/repeatedFailures.sql
--
-- Read-only. Groups only by fields the runtime or a model wrote as structured data
-- (a block code, an output block name, a finding's severity and cause), never by prose.
-- A kind is a candidate for learning across projects when `projects` is 2 or more and
-- `top_project_pct` is well under 100; a kind seen in one project is that project's own.

.headers on
.mode column

WITH signals AS (
  -- A run stopped: the reason code the runtime recorded.
  SELECT 'run blocked' AS source,
         COALESCE(json_extract(e.payload, '$.detail.code'), '(no code)') AS kind,
         json_extract(e.payload, '$.detail.phase') AS phase,
         e.project_id AS project_id,
         json_extract(e.payload, '$.runId') AS run_id
  FROM events e
  WHERE e.type = 'run.blocked'

  UNION ALL
  -- An agent's structured output block was unusable: asked again, or given up on.
  SELECT CASE e.type WHEN 'phase_attempt.block_retry' THEN 'output block retried' ELSE 'output block given up' END,
         COALESCE(json_extract(e.payload, '$.block'), '(no block)'),
         json_extract(e.payload, '$.phase'),
         e.project_id,
         pa.run_id
  FROM events e
  LEFT JOIN phase_attempts pa ON pa.id = json_extract(e.payload, '$.attemptId')
  WHERE e.type IN ('phase_attempt.block_retry', 'phase_attempt.block_skipped')

  UNION ALL
  -- A reviewer's blocking finding; `repeats` names an earlier finding that came back.
  SELECT CASE WHEN json_extract(f.value, '$.repeats') IS NOT NULL THEN 'finding came back' ELSE 'blocking finding' END,
         json_extract(f.value, '$.severity') || ' / ' || COALESCE(json_extract(f.value, '$.cause'), '(no cause)'),
         pa.phase,
         r.project_id,
         pa.run_id
  FROM phase_attempts pa
  JOIN runs r ON r.id = pa.run_id
  JOIN json_each(pa.findings) f
  WHERE json_valid(pa.findings)
    AND json_type(f.value) = 'object'
    AND json_extract(f.value, '$.severity') IN ('critical', 'major')
),
per_project AS (
  SELECT source, kind, project_id,
         COUNT(*) AS times,
         COUNT(DISTINCT run_id) AS runs,
         group_concat(DISTINCT phase) AS phases
  FROM signals
  GROUP BY source, kind, project_id
)
SELECT pp.source,
       pp.kind,
       SUM(pp.times) AS times,
       SUM(pp.runs) AS runs,
       COUNT(*) AS projects,
       CAST(ROUND(100.0 * MAX(pp.times) / SUM(pp.times)) AS INTEGER) AS top_project_pct,
       group_concat(p.name, ', ') AS seen_in
FROM per_project pp
JOIN projects p ON p.id = pp.project_id
GROUP BY pp.source, pp.kind
ORDER BY projects DESC, times DESC;
