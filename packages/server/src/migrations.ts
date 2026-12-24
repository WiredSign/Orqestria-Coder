/**
 * Schema migrations, applied in order and recorded in schema_migrations. Never edit an applied
 * migration; add a new one. Table shapes follow ENGINEERING.md "Logical data model".
 * `foreignKeysOff` runs the migration with foreign keys switched off and checked before commit,
 * which SQLite needs for rebuilding a table that other tables reference.
 * `replaces` names the ids the same migration was recorded under before it was renumbered: a
 * database that recorded one of them already has its tables, so the runner records the new id
 * without running the SQL again.
 */
export interface Migration {
  id: string;
  sql: string;
  foreignKeysOff?: boolean;
  replaces?: string[];
}

export const migrations: Migration[] = [
  {
    id: '0001_core',
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL UNIQUE,
        default_branch TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        settings TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        persona TEXT NOT NULL DEFAULT '{}',
        avatar_url TEXT,
        provider TEXT NOT NULL CHECK (provider IN ('claude-code', 'codex', 'antigravity')),
        preferred_model TEXT,
        fallback_models TEXT NOT NULL DEFAULT '[]',
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE work_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        parent_id TEXT REFERENCES work_items(id),
        type TEXT NOT NULL CHECK (type IN ('epic', 'task', 'subtask', 'bug', 'spike')),
        title TEXT NOT NULL,
        priority TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
        state TEXT NOT NULL CHECK (state IN ('backlog', 'ready', 'running', 'validating', 'done',
          'blocked', 'waiting_approval', 'paused', 'failed', 'cancelled')),
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX work_items_project_state ON work_items(project_id, state);

      CREATE TABLE worktrees (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        work_item_id TEXT NOT NULL UNIQUE REFERENCES work_items(id),
        path TEXT NOT NULL UNIQUE,
        branch TEXT NOT NULL,
        base_ref TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'removed', 'missing')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Durable, append-only event log. id is the global sequence; project_seq is gap-free per project.
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT REFERENCES projects(id),
        project_seq INTEGER,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        actor TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        causation_id INTEGER REFERENCES events(id),
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX events_project_seq ON events(project_id, project_seq) WHERE project_id IS NOT NULL;
      CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
      CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

      -- Replay store for HTTP Idempotency-Key headers.
      CREATE TABLE http_idempotency (
        key TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        status INTEGER NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    id: '0002_workflow',
    sql: `
      ALTER TABLE work_items ADD COLUMN description TEXT NOT NULL DEFAULT '';
      ALTER TABLE work_items ADD COLUMN acceptance TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE work_items ADD COLUMN template TEXT;
      ALTER TABLE work_items ADD COLUMN preferred_lead_agent_id TEXT REFERENCES agents(id);
      ALTER TABLE work_items ADD COLUMN approval_phases TEXT NOT NULL DEFAULT '[]';

      CREATE TABLE work_item_dependencies (
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        depends_on_id TEXT NOT NULL REFERENCES work_items(id),
        PRIMARY KEY (work_item_id, depends_on_id),
        CHECK (work_item_id <> depends_on_id)
      );

      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        template TEXT NOT NULL,
        phases TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'waiting_approval', 'paused', 'blocked', 'failed', 'cancelled', 'completed')),
        current_phase_index INTEGER NOT NULL DEFAULT 0,
        lead_agent_id TEXT REFERENCES agents(id),
        budget TEXT NOT NULL DEFAULT '{}',
        execution_count INTEGER NOT NULL DEFAULT 0,
        blocked_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX runs_one_open_per_item ON runs(work_item_id) WHERE state IN ('active', 'waiting_approval', 'paused');

      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        run_id TEXT NOT NULL REFERENCES runs(id),
        phase TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('document', 'change', 'test_report', 'plan')),
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        commit_sha TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE phase_attempts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id),
        phase TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'preparing', 'executing', 'reviewing', 'revision_requested',
          'approved', 'waiting_approval', 'transitioning', 'complete', 'failed', 'cancelled')),
        lead_agent_id TEXT REFERENCES agents(id),
        reviewer_agent_ids TEXT NOT NULL DEFAULT '[]',
        selection TEXT NOT NULL DEFAULT '{}',
        artifact_id TEXT REFERENCES artifacts(id),
        context_refs TEXT NOT NULL DEFAULT '[]',
        findings TEXT NOT NULL DEFAULT '[]',
        outcome TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (run_id, phase, attempt)
      );

      CREATE TABLE executions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        run_id TEXT NOT NULL REFERENCES runs(id),
        attempt_id TEXT NOT NULL REFERENCES phase_attempts(id),
        agent_id TEXT NOT NULL REFERENCES agents(id),
        role TEXT NOT NULL CHECK (role IN ('lead', 'reviewer')),
        provider TEXT NOT NULL,
        model TEXT,
        mode TEXT NOT NULL CHECK (mode IN ('read_only', 'workspace_write')),
        step_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed', 'cancelled', 'interrupted')),
        session_id TEXT,
        exit_code INTEGER,
        error_class TEXT,
        answer TEXT,
        usage TEXT,
        quota TEXT NOT NULL DEFAULT '[]',
        log TEXT NOT NULL DEFAULT '',
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX executions_step ON executions(step_key);

      CREATE TABLE reviews (
        id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL REFERENCES phase_attempts(id),
        execution_id TEXT REFERENCES executions(id),
        reviewer_agent_id TEXT NOT NULL REFERENCES agents(id),
        provider TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK (verdict IN ('approved', 'changes_requested', 'rejected', 'invalid')),
        summary TEXT NOT NULL DEFAULT '',
        findings TEXT NOT NULL DEFAULT '[]',
        artifact_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (attempt_id, reviewer_agent_id)
      );

      CREATE TABLE approvals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        run_id TEXT NOT NULL REFERENCES runs(id),
        attempt_id TEXT NOT NULL REFERENCES phase_attempts(id),
        phase TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'changes_requested', 'cancelled')),
        summary TEXT NOT NULL,
        decided_by TEXT,
        comment TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );

      -- Live Knowledge Base (MASTER-PRD "Knowledge Base — live part of the workflow").
      CREATE TABLE knowledge_documents (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        canonical_key TEXT NOT NULL,
        doc_type TEXT NOT NULL CHECK (doc_type IN ('spec', 'architecture', 'impl_plan', 'impl_note', 'bug', 'spike', 'plan')),
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('approved', 'superseded')),
        current_version INTEGER NOT NULL,
        human_protected INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, canonical_key)
      );
      CREATE TABLE knowledge_revisions (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES knowledge_documents(id),
        version INTEGER NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        provenance TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (document_id, version)
      );
    `,
  },
  {
    id: '0003_conversation_integration',
    sql: `
      -- Task conversation (MASTER-PRD "Kanban and controls"): informational comments, change
      -- requests that invalidate the current phase, and urgent stop instructions.
      CREATE TABLE comments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        author TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('comment', 'change_request', 'stop')),
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX comments_work_item ON comments(work_item_id, created_at);

      -- Integration of finished task branches into the project's default branch.
      CREATE TABLE integrations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        state TEXT NOT NULL CHECK (state IN ('completed', 'conflict', 'tests_failed', 'checkout_dirty', 'nothing_to_integrate')),
        target_branch TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        branch_sha TEXT NOT NULL,
        merge_sha TEXT,
        details TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    id: '0004_knowledge_skills_sentry',
    foreignKeysOff: true,
    sql: `
      -- Knowledge Base, phase 4: ADRs, UX notes and human notes; drafts; the owning work item;
      -- agent proposals against human-protected documents; FTS5 search; stale flags.
      CREATE TABLE knowledge_documents_new (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        canonical_key TEXT NOT NULL,
        doc_type TEXT NOT NULL CHECK (doc_type IN ('spec', 'architecture', 'adr', 'ux', 'impl_plan', 'impl_note', 'bug', 'spike', 'plan', 'note')),
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'superseded')),
        current_version INTEGER NOT NULL,
        human_protected INTEGER NOT NULL DEFAULT 0,
        work_item_id TEXT REFERENCES work_items(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, canonical_key)
      );
      INSERT INTO knowledge_documents_new (id, project_id, canonical_key, doc_type, title, status, current_version, human_protected, work_item_id, created_at, updated_at)
        SELECT d.id, d.project_id, d.canonical_key, d.doc_type, d.title, d.status, d.current_version, d.human_protected,
          (SELECT w.id FROM work_items w WHERE w.id = substr(d.canonical_key, instr(d.canonical_key, ':') + 1)),
          d.created_at, d.updated_at
        FROM knowledge_documents d;
      DROP TABLE knowledge_documents;
      ALTER TABLE knowledge_documents_new RENAME TO knowledge_documents;
      CREATE INDEX knowledge_documents_item ON knowledge_documents(work_item_id);

      CREATE TABLE knowledge_proposals (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES knowledge_documents(id),
        base_version INTEGER NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        provenance TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'rejected')),
        decided_by TEXT,
        decided_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE knowledge_fts USING fts5(
        title, content, document_id UNINDEXED, project_id UNINDEXED, doc_type UNINDEXED,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      INSERT INTO knowledge_fts (title, content, document_id, project_id, doc_type)
        SELECT d.title, r.content, d.id, d.project_id, d.doc_type
        FROM knowledge_documents d JOIN knowledge_revisions r ON r.document_id = d.id AND r.version = d.current_version;

      -- MASTER-PRD change rule: work that used an older revision is stale until re-validated.
      CREATE TABLE knowledge_stale (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        document_id TEXT NOT NULL REFERENCES knowledge_documents(id),
        used_version INTEGER NOT NULL,
        current_version INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('stale', 'revalidated')),
        flagged_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by TEXT,
        UNIQUE (work_item_id, document_id, current_version)
      );

      -- Where a work item came from; Sentry and agent-written text is fenced as data in prompts.
      ALTER TABLE work_items ADD COLUMN source TEXT NOT NULL DEFAULT 'user';

      -- Reviewers can flag competencies the lead lacked (MASTER-PRD "Skills").
      ALTER TABLE reviews ADD COLUMN missing_skills TEXT NOT NULL DEFAULT '[]';

      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Skills catalog (CONTENTTRAIL-AUDIT.md item 15): discovered SKILL.md files and manual skills.
      CREATE TABLE skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL CHECK (source IN ('discovered', 'manual', 'agent')),
        origin TEXT NOT NULL,
        origin_path TEXT UNIQUE,
        project_id TEXT REFERENCES projects(id),
        version TEXT,
        content_hash TEXT NOT NULL,
        body TEXT NOT NULL,
        frontmatter TEXT NOT NULL DEFAULT '{}',
        executable TEXT NOT NULL DEFAULT '[]',
        trust TEXT NOT NULL CHECK (trust IN ('untrusted', 'trusted', 'blocked')),
        trusted_hash TEXT,
        status TEXT NOT NULL CHECK (status IN ('available', 'missing')),
        reviewed_by TEXT,
        reviewed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE skill_assignments (
        id TEXT PRIMARY KEY,
        skill_id TEXT NOT NULL REFERENCES skills(id),
        agent_id TEXT REFERENCES agents(id),
        phase TEXT,
        project_id TEXT REFERENCES projects(id),
        mode TEXT NOT NULL CHECK (mode IN ('mandatory', 'dynamic', 'disabled')),
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX skill_assignments_scope ON skill_assignments(skill_id, COALESCE(agent_id, ''), COALESCE(phase, ''), COALESCE(project_id, ''));

      -- Sentry (MASTER-PRD "Sentry"). Credentials are stored as references, never in this table.
      CREATE TABLE sentry_integrations (
        project_id TEXT PRIMARY KEY REFERENCES projects(id),
        base_url TEXT NOT NULL,
        organization TEXT NOT NULL,
        sentry_project TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('monitor', 'auto_investigate', 'auto_fix')),
        environments TEXT NOT NULL DEFAULT '[]',
        min_level TEXT NOT NULL CHECK (min_level IN ('debug', 'info', 'warning', 'error', 'fatal')),
        webhook_secret_ref TEXT,
        api_token_ref TEXT,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        last_reconciled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE sentry_issues (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        sentry_issue_id TEXT NOT NULL,
        short_id TEXT,
        title TEXT NOT NULL,
        culprit TEXT,
        level TEXT,
        status TEXT NOT NULL,
        first_seen TEXT,
        last_seen TEXT,
        event_count INTEGER NOT NULL DEFAULT 0,
        user_count INTEGER,
        permalink TEXT,
        release TEXT,
        environment TEXT,
        latest_event TEXT NOT NULL DEFAULT '{}',
        suspect_commits TEXT NOT NULL DEFAULT '[]',
        work_item_id TEXT REFERENCES work_items(id),
        recurrences INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, sentry_issue_id)
      );
      CREATE TABLE sentry_deliveries (
        request_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        resource TEXT NOT NULL,
        action TEXT,
        sentry_issue_id TEXT,
        outcome TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
    `,
  },
  {
    id: '0005_provider_telemetry',
    sql: `
      -- Quota values exactly as the CLIs reported them (ENGINEERING.md ProviderQuotaObservation).
      CREATE TABLE provider_quota_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        window TEXT NOT NULL,
        used_percent REAL,
        status TEXT,
        resets_at TEXT,
        source TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        execution_id TEXT REFERENCES executions(id)
      );
      CREATE INDEX provider_quota_latest ON provider_quota_observations(provider, window, id);
      INSERT INTO provider_quota_observations (provider, window, used_percent, status, resets_at, source, observed_at)
        SELECT json_extract(o.value, '$.provider'), json_extract(o.value, '$.window'), json_extract(o.value, '$.usedPercent'),
          json_extract(o.value, '$.status'), json_extract(o.value, '$.resetsAt'), json_extract(o.value, '$.source'), json_extract(o.value, '$.observedAt')
        FROM events e, json_each(json_extract(e.payload, '$.observations')) o
        WHERE e.type = 'provider.quota_observed' AND json_extract(o.value, '$.provider') IS NOT NULL
        ORDER BY e.id;
      CREATE INDEX executions_provider_time ON executions(provider, started_at);
    `,
  },
  {
    id: '0006_execution_process_group',
    sql: `
      -- Process group of the agent CLI, so recovery after a crash can stop a CLI that outlived the runtime.
      ALTER TABLE executions ADD COLUMN pgid INTEGER;
    `,
  },
  {
    id: '0007_worktree_merge_state',
    sql: `
      -- Merges of dependency branches into a task worktree: the one in progress (with its
      -- conflicted files), those still to merge, and those done. Conflicts are resolved by an agent.
      ALTER TABLE worktrees ADD COLUMN merge_state TEXT NOT NULL DEFAULT '{}';
    `,
  },
  {
    id: '0008_skill_agent_scope',
    sql: `
      -- ContentTrail's "Assigned AI agents" on a skill: everyone ('all'), or only the agents with an
      -- agent-level rule ('assigned').
      ALTER TABLE skills ADD COLUMN agent_scope TEXT NOT NULL DEFAULT 'all' CHECK (agent_scope IN ('all', 'assigned'));
    `,
  },
  {
    id: '0009_work_item_allocation',
    sql: `
      -- MASTER-PRD allocation modes: auto (default; the orchestrator picks lead and reviewers by its
      -- rules), preferred (this lead when available), manual (this lead and these reviewers).
      ALTER TABLE work_items ADD COLUMN allocation_mode TEXT NOT NULL DEFAULT 'auto' CHECK (allocation_mode IN ('auto', 'preferred', 'manual'));
      ALTER TABLE work_items ADD COLUMN manual_reviewer_ids TEXT NOT NULL DEFAULT '[]';
      UPDATE work_items SET allocation_mode = 'preferred' WHERE preferred_lead_agent_id IS NOT NULL;
    `,
  },
  {
    id: '0010_work_item_archive',
    sql: `
      -- ContentTrail's archive and trash drop zones. An archived work item leaves the board and can
      -- be restored from the Archive view; a deleted one leaves every list for good. Both keep their
      -- row, runs and events, so the audit trail stays complete (events are append-only).
      ALTER TABLE work_items ADD COLUMN archived_at TEXT;
      ALTER TABLE work_items ADD COLUMN deleted_at TEXT;
    `,
  },
  {
    id: '0011_work_item_pins',
    sql: `
      -- Skills and Knowledge Base documents a person pins to a work item: the lead and the reviewers
      -- get them in every phase, on top of the skill rules and the automatic context selection.
      ALTER TABLE work_items ADD COLUMN pinned_skill_ids TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE work_items ADD COLUMN pinned_document_ids TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    id: '0012_run_agent_exchanges',
    sql: `
      -- Board settings "Agent exchange rounds" (ContentTrail's agent_exchange_count): reviewer-to-lead
      -- rounds in a run since a person last took part. At the limit the run is blocked for a person.
      ALTER TABLE runs ADD COLUMN agent_exchange_count INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: '0013_agent_hub',
    sql: `
      -- ContentTrail's Agent Hub (ai-chat): a person chats with Cortex or one agent of the team,
      -- per project. agent_id NULL is Cortex, which runs on the first available CLI. A reply may
      -- carry work item proposals; creating one records the work item it became.
      CREATE TABLE chat_conversations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        agent_id TEXT REFERENCES agents(id),
        title TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX chat_conversations_project ON chat_conversations(project_id, updated_at);

      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        author TEXT NOT NULL,
        agent_id TEXT REFERENCES agents(id),
        content TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed', 'cancelled')),
        error TEXT,
        provider TEXT,
        model TEXT,
        skill_id TEXT,
        proposals TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX chat_messages_conversation ON chat_messages(conversation_id, created_at);
    `,
  },
  {
    id: '0014_chat_guests',
    sql: `
      -- ContentTrail's @-mentions: a reply written by a guest expert records who brought it in,
      -- 'person' when the person @-mentioned the agent, or the name of the agent (or Cortex) whose
      -- reply mentioned it. NULL is a reply by the conversation's own speaker.
      ALTER TABLE chat_messages ADD COLUMN invited_by TEXT;
    `,
  },
  {
    id: '0015_chat_effort',
    sql: `
      -- The effort level a Cortex reply ran with (Claude Code --effort, Codex model_reasoning_effort);
      -- NULL when the CLI picked. Antigravity carries the effort in the model name instead.
      ALTER TABLE chat_messages ADD COLUMN effort TEXT;
    `,
  },
  {
    id: '0016_task_policy',
    sql: `
      -- Cortex as a lead or reviewer of a work item: a system agent, never part of the team lists
      -- and never picked by the automatic allocation. Its CLI and model come from the item's policy.
      ALTER TABLE agents ADD COLUMN system TEXT;

      -- A work item's run policy from the Agent Hub task settings: review rounds, automatic
      -- restarts after a block, reviewer strictness, and a CLI/model/effort per lead or reviewer.
      ALTER TABLE work_items ADD COLUMN run_policy TEXT NOT NULL DEFAULT '{}';
      -- The Agent Hub conversation a work item came from ("chat" items on the board).
      ALTER TABLE work_items ADD COLUMN chat_conversation_id TEXT REFERENCES chat_conversations(id) ON DELETE SET NULL;
    `,
  },
  {
    id: '0017_chat_tasks',
    sql: `
      -- A task given in the Agent Hub: the choice (board or chat), the planning views, the
      -- specification pinned at the top of the chat, the work items it became and the open question.
      CREATE TABLE chat_tasks (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id),
        speaker_agent_id TEXT REFERENCES agents(id),
        origin_message_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        consult TEXT NOT NULL DEFAULT '[]',
        path TEXT CHECK (path IN ('chat', 'board')),
        autonomy TEXT NOT NULL DEFAULT 'auto' CHECK (autonomy IN ('auto', 'autonomous', 'approval')),
        status TEXT NOT NULL,
        spec TEXT,
        work_item_ids TEXT NOT NULL DEFAULT '[]',
        question TEXT,
        settings TEXT NOT NULL DEFAULT '{}',
        error TEXT,
        dismissed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX chat_tasks_conversation ON chat_tasks(conversation_id, created_at);

      -- Agent Hub messages that are not a speaker's reply: a task note ("Leo started…"); and the
      -- task a message belongs to (planning views, the specification, notes).
      ALTER TABLE chat_messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'note'));
      ALTER TABLE chat_messages ADD COLUMN task_id TEXT;
    `,
  },
  {
    id: '0018_attachments',
    sql: `
      -- Files a person attaches in the Agent Hub or to a work item (ContentTrail's attachments).
      -- The bytes live under <home>/attachments/<id>/; text read out of a PDF, Word or text file
      -- for the agents sits next to them. text_chars is its length (0: none could be read).
      CREATE TABLE attachments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('image', 'pdf', 'document', 'text', 'file')),
        text_chars INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX attachments_project ON attachments(project_id, created_at);

      -- Where a file is attached: the person's chat message it was sent with, and the work items
      -- it was given to (a work item made from a conversation keeps the conversation's files).
      CREATE TABLE attachment_links (
        attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
        owner_type TEXT NOT NULL CHECK (owner_type IN ('chat_message', 'work_item')),
        owner_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (attachment_id, owner_type, owner_id)
      );
      CREATE INDEX attachment_links_owner ON attachment_links(owner_type, owner_id, created_at);
    `,
  },
  {
    id: '0019_previews',
    sql: `
      -- Screenshots the orchestrator takes of a work item's dev server (preview.ts). The pictures
      -- are attachments owned by the preview's report artifact (owner type 'preview'), so the
      -- links table is rebuilt for the new owner type; preview_shots says what each one shows.
      CREATE TABLE attachment_links_new (
        attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
        owner_type TEXT NOT NULL CHECK (owner_type IN ('chat_message', 'work_item', 'preview')),
        owner_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (attachment_id, owner_type, owner_id)
      );
      INSERT INTO attachment_links_new (attachment_id, owner_type, owner_id, created_at)
        SELECT attachment_id, owner_type, owner_id, created_at FROM attachment_links;
      DROP TABLE attachment_links;
      ALTER TABLE attachment_links_new RENAME TO attachment_links;
      CREATE INDEX attachment_links_owner ON attachment_links(owner_type, owner_id, created_at);

      CREATE TABLE preview_shots (
        attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
        artifact_id TEXT NOT NULL REFERENCES artifacts(id),
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        position INTEGER NOT NULL,
        title TEXT NOT NULL,
        path TEXT NOT NULL,
        viewport TEXT NOT NULL CHECK (viewport IN ('desktop', 'mobile')),
        url TEXT NOT NULL,
        status INTEGER,
        error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX preview_shots_work_item ON preview_shots(work_item_id, artifact_id, position);
    `,
  },
  {
    id: '0020_project_skills',
    sql: `
      -- The skills on in each project (skills.ts "skills per project"): agents of a project get
      -- only these. Shipped defaults and the project's own repository skills are on without a row;
      -- a row with enabled = 0 turns one of them off. via is the template a skill was installed from.
      CREATE TABLE project_skills (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        via TEXT,
        added_by TEXT NOT NULL,
        added_at TEXT NOT NULL,
        PRIMARY KEY (project_id, skill_id)
      );
      -- Skills someone already gave a rule (mandatory, dynamic, an agent) stay on where it applies.
      INSERT OR IGNORE INTO project_skills (project_id, skill_id, enabled, via, added_by, added_at)
        SELECT DISTINCT p.id, a.skill_id, 1, NULL, 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM skill_assignments a JOIN projects p ON a.project_id IS NULL OR a.project_id = p.id
        WHERE a.mode <> 'disabled';
    `,
  },
  {
    id: '0021_mcp',
    sql: `
      -- The MCP servers each CLI listed for a project the last time someone asked (mcp.ts): the
      -- Integrations page reads these rows and starts no CLI. servers is a JSON list of rows (name,
      -- kind, transport, host, status and where the server applies), never a command or a token.
      -- checked_at is the last attempt; after a failed one, servers is still the last good list.
      CREATE TABLE mcp_snapshots (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        servers TEXT NOT NULL,
        error TEXT,
        PRIMARY KEY (project_id, provider)
      );

      -- A server given to a team agent, with what the agent may do with it (mcp.ts). The instruction
      -- is the person's own text: it reaches the agent's run, never an event or a log.
      CREATE TABLE mcp_assignments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        server_name TEXT NOT NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        instruction TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, provider, server_name, agent_id)
      );
    `,
  },
  {
    id: '0022_text_kinds',
    sql: `
      -- Orqestria's own texts that the UI shows later, as a kind with its fields (JSON), so the UI
      -- says them in its language: a task note (chat_messages.note), why a task failed
      -- (chat_tasks.failure) and why a run is blocked (runs.blocked_detail, blockReasons.ts). The
      -- English stays in content, error and blocked_reason for every other reader and for the rows
      -- written before, which have no kind.
      ALTER TABLE chat_messages ADD COLUMN note TEXT;
      ALTER TABLE chat_tasks ADD COLUMN failure TEXT;
      ALTER TABLE runs ADD COLUMN blocked_detail TEXT;
    `,
  },
  {
    id: '0023_mcp_install',
    sql: `
      -- The MCP servers Orqestria installed through a CLI's own "mcp add" command (mcpInstall.ts), and only
      -- those: a remove is refused for any other. A row says which server it was, never how it was
      -- set up: no URL, command, argument, header or environment value is kept. project_id is set
      -- only for Claude's local scope, which belongs to one project; everything else is shared.
      CREATE TABLE mcp_installs (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        scope TEXT CHECK (scope IN ('user', 'local')),
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        description TEXT,
        source TEXT NOT NULL CHECK (source IN ('form', 'registry', 'readme')),
        registry_id TEXT,
        installed_by TEXT NOT NULL,
        installed_at TEXT NOT NULL
      );
      -- SQLite has no expressions in a table UNIQUE: an index keys a shared server (project_id NULL) by ''.
      CREATE UNIQUE INDEX mcp_installs_key ON mcp_installs(provider, name, COALESCE(project_id, ''));

      -- Which tools of a server a run may call. No row means all of them. mode is all, read_only or
      -- choose; allowed and tools are JSON lists; grants_written lists the Antigravity grants
      -- Orqestria wrote for the server (and so may take back). Keyed like mcp_installs.
      CREATE TABLE mcp_tool_policies (
        provider TEXT NOT NULL,
        server_name TEXT NOT NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        mode TEXT NOT NULL DEFAULT 'all' CHECK (mode IN ('all', 'read_only', 'choose')),
        allowed TEXT NOT NULL DEFAULT '[]',
        tools TEXT NOT NULL DEFAULT '[]',
        grants_written TEXT NOT NULL DEFAULT '[]',
        listed_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX mcp_tool_policies_key ON mcp_tool_policies(provider, server_name, COALESCE(project_id, ''));
    `,
  },
  {
    id: '0024_launch',
    sql: `
      -- "Open project" (launch/): one environment per target, that is per project with no work item
      -- (main mode, the project folder itself) and per work item (task mode, its worktree). The JSON
      -- columns hold what a start prepared (ports, the database copy, files placed into the folder,
      -- the folder's baseline, install stamps, and the strays: untracked files a launch step left in
      -- a task's worktree apart from what Orqestria placed there on purpose, which Stop all removes
      -- because a merge refuses untracked files, while the placed files stay for the next start);
      -- launch_processes holds the process groups a start spawned, so a restarted Orqestria can stop
      -- the ones left behind.
      CREATE TABLE launch_environments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        work_item_id TEXT REFERENCES work_items(id),
        mode TEXT NOT NULL CHECK (mode IN ('task', 'main')),
        cwd TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'stopped' CHECK (state IN ('stopped', 'preparing', 'running', 'failed')),
        ports TEXT NOT NULL DEFAULT '{}',
        url TEXT,
        db_copy TEXT,
        placed TEXT NOT NULL DEFAULT '[]',
        baseline TEXT NOT NULL DEFAULT '[]',
        install_stamps TEXT NOT NULL DEFAULT '{}',
        strays TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX launch_env_target ON launch_environments(project_id, COALESCE(work_item_id, ''));

      CREATE TABLE launch_processes (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES launch_environments(id),
        service_id TEXT NOT NULL,
        pgid INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        stopped_at TEXT
      );
      CREATE INDEX launch_processes_environment ON launch_processes(environment_id, stopped_at);
    `,
  },
  {
    // Two ids share the 0022 prefix: main's 0022_text_kinds and this one were numbered on separate
    // branches, and the runner keys on the full id, so renaming this one would re-run ADD COLUMN usage.
    id: '0022_chat_usage',
    sql: `
      -- The tokens (and cost) the CLI reported for an Agent Hub reply, as a JSON UsageObservation like
      -- executions.usage. NULL: none reported. Replies written before this migration stay NULL; nothing
      -- is estimated for them.
      ALTER TABLE chat_messages ADD COLUMN usage TEXT;
    `,
  },
  {
    id: '0025_workflows',
    // Renumbered each time main took the number first; a database that ran it under an older id
    // (the live one recorded 0023_workflows) is not migrated twice.
    replaces: ['0021_workflows', '0022_workflows', '0023_workflows', '0024_workflows'],
    sql: `
      -- Stored, editable workflows (workflow/store.ts). The five built-ins are seeded at start-up from
      -- the templates, so a database that is only migrated has none. default_for, steps, automatic and
      -- layout are JSON; the keys of the built-ins are the old template names.
      CREATE TABLE workflows (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        built_in INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1)),
        default_for TEXT NOT NULL DEFAULT '[]',
        steps TEXT NOT NULL,
        automatic TEXT NOT NULL DEFAULT '{}',
        layout TEXT NOT NULL DEFAULT '{}',
        budget INTEGER,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      );
      -- What each model level means on each provider; the seeds come from the store.
      CREATE TABLE model_levels (
        provider TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('light', 'balanced', 'strong')),
        model TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider, level)
      );
      -- A run keeps the workflow version it started with, and the settings of its steps at that time.
      ALTER TABLE runs ADD COLUMN workflow_id TEXT;
      ALTER TABLE runs ADD COLUMN workflow_version INTEGER;
      ALTER TABLE runs ADD COLUMN steps TEXT;
      -- Every work item names its workflow; older ones get the template they would have used.
      UPDATE work_items SET template = CASE type WHEN 'epic' THEN 'epic' WHEN 'bug' THEN 'bug' WHEN 'spike' THEN 'spike' WHEN 'subtask' THEN 'small' ELSE 'task' END WHERE template IS NULL;
    `,
  },
  {
    id: '0026_knowledge_outdated',
    sql: `
      -- Documents that look out of date (docs/superpowers/specs/2026-10-19-knowledge-steps-design.md):
      -- raised by a Knowledge review or update, at most one open flag per document and work item. A new
      -- revision of the document closes them ('revised'), a Knowledge update that checked the document
      -- ('revalidated'), or a person ('dismissed'). Unlike knowledge_stale, a flag is about the document.
      CREATE TABLE IF NOT EXISTS knowledge_outdated (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        document_id TEXT NOT NULL REFERENCES knowledge_documents(id),
        version INTEGER NOT NULL,
        reason TEXT NOT NULL,
        work_item_id TEXT REFERENCES work_items(id),
        run_id TEXT,
        step TEXT CHECK (step IS NULL OR step IN ('knowledge_review', 'knowledge_update')),
        state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
        closed_reason TEXT CHECK (closed_reason IS NULL OR closed_reason IN ('revised', 'revalidated', 'dismissed')),
        flagged_at TEXT NOT NULL,
        closed_at TEXT,
        closed_by TEXT
      );
      CREATE INDEX IF NOT EXISTS knowledge_outdated_document ON knowledge_outdated (document_id, state);
      CREATE INDEX IF NOT EXISTS knowledge_outdated_project ON knowledge_outdated (project_id, state);
    `,
  },
  {
    id: '0027_agent_effort',
    sql: `
      -- The effort level an agent runs at on its own models (Claude Code --effort, Codex
      -- model_reasoning_effort); NULL leaves it to the CLI. A work item's choice for the agent wins.
      -- Antigravity carries the effort in the model name, so its agents keep NULL.
      ALTER TABLE agents ADD COLUMN preferred_effort TEXT;
    `,
  },
  {
    id: '0028_workflow_description',
    sql: `
      -- When to use this workflow: shown on the Start card in the workflow editor and given to
      -- agents when they choose or propose a workflow for a work item.
      ALTER TABLE workflows ADD COLUMN description TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    // Numbered after main's 0027_agent_effort and 0028_workflow_description; a database that ran it as
    // 0027_knowledge_devlog (before main took 0027) already has the rebuilt table and is not rebuilt again.
    id: '0029_knowledge_devlog',
    replaces: ['0027_knowledge_devlog'],
    foreignKeysOff: true,
    sql: `
      -- The development log (devlog.ts): one document per integrated work item. doc_type has a CHECK,
      -- so the table is rebuilt as 0004 built it, with every row, the index and the uniqueness kept.
      -- Revisions, proposals, stale and outdated flags and the FTS rows refer to documents by id and stay as they are.
      CREATE TABLE knowledge_documents_new (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        canonical_key TEXT NOT NULL,
        doc_type TEXT NOT NULL CHECK (doc_type IN ('spec', 'architecture', 'adr', 'ux', 'impl_plan', 'impl_note', 'bug', 'spike', 'plan', 'note', 'devlog')),
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'superseded')),
        current_version INTEGER NOT NULL,
        human_protected INTEGER NOT NULL DEFAULT 0,
        work_item_id TEXT REFERENCES work_items(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, canonical_key)
      );
      INSERT INTO knowledge_documents_new (rowid, id, project_id, canonical_key, doc_type, title, status, current_version, human_protected, work_item_id, created_at, updated_at)
        SELECT rowid, id, project_id, canonical_key, doc_type, title, status, current_version, human_protected, work_item_id, created_at, updated_at
        FROM knowledge_documents;
      DROP TABLE knowledge_documents;
      ALTER TABLE knowledge_documents_new RENAME TO knowledge_documents;
      CREATE INDEX knowledge_documents_item ON knowledge_documents(work_item_id);
    `,
  },
  {
    id: '0030_context7',
    sql: `
      -- Orqestria's own bookkeeping for the built-in Context7 server (context7.ts): the reference of the
      -- API key in the secret store, and what it set up in Antigravity. The person's choices (the switch
      -- and the CLIs) are the context7.* booleans in settings. A value never holds the key itself.
      CREATE TABLE context7_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    // Numbered after main's 0029_knowledge_devlog and 0030_context7 (the next free id).
    id: '0031_hub_suggestions',
    sql: `
      -- Agent Hub ideas (hubSuggestions.ts): each agent's pool per project and language, the pools'
      -- bookkeeping, and per project the last hub open and the overview scan.
      CREATE TABLE hub_suggestions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        agent_id TEXT NOT NULL REFERENCES agents(id),
        locale TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        icon TEXT NOT NULL,
        title TEXT NOT NULL,
        why TEXT NOT NULL,
        prompt TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('ready', 'used', 'replaced')),
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX hub_suggestions_pool ON hub_suggestions (project_id, agent_id, locale, state);
      CREATE TABLE hub_suggestion_pools (
        project_id TEXT NOT NULL REFERENCES projects(id),
        agent_id TEXT NOT NULL REFERENCES agents(id),
        locale TEXT NOT NULL,
        made_at TEXT,
        head_sha TEXT,
        overview_version INTEGER,
        brief_version INTEGER,
        fingerprint TEXT,
        failures INTEGER NOT NULL DEFAULT 0,
        retry_at TEXT,
        bypassed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (project_id, agent_id, locale)
      );
      CREATE TABLE hub_projects (
        project_id TEXT PRIMARY KEY REFERENCES projects(id),
        opened_at TEXT,
        locale TEXT,
        scanned_sha TEXT,
        scanned_at TEXT,
        scan_failures INTEGER NOT NULL DEFAULT 0,
        scan_retry_at TEXT
      );
    `,
  },
  {
    id: '0032_message_failure',
    sql: `
      -- Why a reply failed, as a kind with its fields (JSON, chat.ts ReplyFailure), so the UI says it
      -- in its language and offers the way out (a sign-in for 'auth'). error keeps the English for
      -- every other reader and for the replies that failed before, which have no kind.
      ALTER TABLE chat_messages ADD COLUMN failure TEXT;
      -- A reply that failed before because its CLI was not signed in is told by its English (chat.ts
      -- failureText); its content was only the CLI's own line about it ("Not logged in · Please run /login").
      UPDATE chat_messages SET failure = '{"kind":"auth"}', content = ''
        WHERE status = 'failed' AND error LIKE '% is not signed in. Sign in with the CLI, then try again.';
    `,
  },
  {
    // Numbered after main's 0031_hub_suggestions and 0032_message_failure. Only scratch databases (tests and
    // trial runs of this branch) ever recorded it as 0031_agent_engines, so a database with that id has the
    // column and records the new id without running the SQL again; no person's database has the former id.
    id: '0033_agent_engines',
    replaces: ['0031_agent_engines'],
    sql: `
      -- The engines an agent falls back to on other CLIs, in order (engines.ts): JSON
      -- [{ provider, model, effort }]. The primary engine stays in provider / preferred_model / preferred_effort.
      ALTER TABLE agents ADD COLUMN fallback_engines TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    // Numbered after main's 0032_message_failure, whose failure column it keeps. As with 0033, only scratch
    // databases ever recorded it as 0032_chat_waiting; their table is rebuilt already and stays as it is.
    id: '0034_chat_waiting',
    replaces: ['0032_chat_waiting'],
    foreignKeysOff: true,
    sql: `
      -- A reply whose agent's CLIs are all out of quota waits (chat.ts park): status 'waiting', when it
      -- continues (the earliest CLI back), the CLIs it waits for (JSON WaitingProvider[]) and what runs it
      -- again (JSON). status has a CHECK, so the table is rebuilt with every column the migrations before
      -- it gave it (0032's failure included, where 0032 put it), every row under its rowid, and its index.
      -- Attachments refer to messages by id.
      CREATE TABLE chat_messages_new (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        author TEXT NOT NULL,
        agent_id TEXT REFERENCES agents(id),
        content TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('running', 'waiting', 'done', 'failed', 'cancelled')),
        error TEXT,
        provider TEXT,
        model TEXT,
        skill_id TEXT,
        proposals TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        completed_at TEXT,
        invited_by TEXT,
        effort TEXT,
        kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'note')),
        task_id TEXT,
        note TEXT,
        usage TEXT,
        failure TEXT,
        wait_until TEXT,
        wait_providers TEXT,
        wait_job TEXT
      );
      INSERT INTO chat_messages_new (rowid, id, conversation_id, role, author, agent_id, content, status, error, provider, model, skill_id, proposals, created_at, completed_at, invited_by, effort, kind, task_id, note, usage, failure)
        SELECT rowid, id, conversation_id, role, author, agent_id, content, status, error, provider, model, skill_id, proposals, created_at, completed_at, invited_by, effort, kind, task_id, note, usage, failure
        FROM chat_messages;
      DROP TABLE chat_messages;
      ALTER TABLE chat_messages_new RENAME TO chat_messages;
      CREATE INDEX chat_messages_conversation ON chat_messages(conversation_id, created_at);
    `,
  },
  {
    id: '0035_message_skills',
    sql: `
      -- The skills a reply announced with ContentTrail's [SKILL_ACTIVE: name] tag (JSON array of
      -- names, chat.ts extractSkillTags); the tags themselves are taken out of content.
      ALTER TABLE chat_messages ADD COLUMN active_skills TEXT;
    `,
  },
  {
    id: '0036_chat_summary',
    sql: `
      -- A conversation's rolling summary (chat.ts summarize): the messages older than those its
      -- replies carry word for word, condensed by a CLI's cheap model. summary_through is the id of
      -- the newest message the summary covers.
      ALTER TABLE chat_conversations ADD COLUMN summary TEXT;
      ALTER TABLE chat_conversations ADD COLUMN summary_through TEXT;
    `,
  },
  {
    id: '0037_chat_rounds',
    sql: `
      -- A message's part in an Agent Hub consult round (chatRound.ts): the speaker's draft with whom
      -- it asked, a teammate's view of it, or the speaker's final answer, as JSON; NULL otherwise.
      ALTER TABLE chat_messages ADD COLUMN round TEXT;
      -- The titles of the work items a reply proposed past its limit, as a JSON array: the person
      -- sees them, so none is dropped without a trace. NULL when nothing was left out.
      ALTER TABLE chat_messages ADD COLUMN proposal_overflow TEXT;
    `,
  },
  {
    id: '0038_task_unblock',
    sql: `
      -- An Agent Hub task's stuck work item round (chatTasks.ts TaskUnblockState): the work item, the
      -- round's stage and whom the speaker asked, and the work items it already decided for, as JSON.
      ALTER TABLE chat_tasks ADD COLUMN unblock TEXT;
    `,
  },
  {
    // Numbered after main's 0037_chat_rounds and 0038_task_unblock; a database that ran it as
    // 0037_generated_images (before main took 0037) already has the table and is not built again.
    id: '0039_generated_images',
    replaces: ['0037_generated_images'],
    sql: `
      -- The pictures an agent made with the built-in Images (images/service.ts): ordinary attachments
      -- of the work item or the Hub reply they were made for, marked here with who made them and from
      -- which prompt. The owner's ids are kept as they were when the picture was made.
      CREATE TABLE generated_images (
        attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        work_item_id TEXT,
        conversation_id TEXT,
        message_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX generated_images_work_item ON generated_images(work_item_id);
      CREATE INDEX generated_images_message ON generated_images(message_id);
    `,
  },
  {
    id: '0040_images_state',
    sql: `
      -- Orqestria's own bookkeeping for Images in Antigravity (images/agy.ts): whether it added the
      -- orqestria_images server to agy and with which command, the grant rules it wrote, and what the last
      -- setup came to. The person's choice (the switch) is images.enabled in settings.
      CREATE TABLE images_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    // Numbered after main's 0033_agent_engines … 0040_images_state. Only scratch databases (tests and trial
    // runs of this branch) ever recorded it as 0033_publish_core, so a database with that id has the tables and
    // records the new id without running the SQL again; no person's database has the former id.
    id: '0041_publish_core',
    replaces: ['0033_publish_core'],
    sql: `
      -- Publish (publish/store.ts): where a project is published (targets), what a commit looks like
      -- to a host (analyses), what would be done (plans), who allowed it (approvals, rules), what was
      -- done (runs, steps) and what is live (releases). JSON lives in TEXT columns; the lists in the
      -- CHECKs are the ones in publish/types.ts. The domain tables come with a later migration.
      CREATE TABLE deployment_analyses (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        commit_sha TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed')),
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, commit_sha)
      );
      CREATE TABLE deployment_targets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        environment TEXT NOT NULL CHECK (environment IN ('test', 'live')),
        component TEXT NOT NULL DEFAULT 'app',
        provider TEXT NOT NULL CHECK (provider IN ('vercel', 'do_app', 'ssh_docker', 'sftp')),
        state TEXT NOT NULL CHECK (state IN ('draft', 'analyzing', 'needs_input', 'ready', 'archived')),
        account_ref TEXT NOT NULL,
        remote_resource_id TEXT,
        region TEXT,
        configuration TEXT NOT NULL,
        secret_refs TEXT NOT NULL,
        capability_snapshot TEXT NOT NULL,
        wizard TEXT NOT NULL,
        analysis_id TEXT REFERENCES deployment_analyses(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- One target per project, environment and component; an archived one makes room for the next.
      CREATE UNIQUE INDEX deployment_targets_one_per_slot
        ON deployment_targets (project_id, environment, component) WHERE state != 'archived';
      CREATE TABLE deployment_plans (
        id TEXT PRIMARY KEY,
        target_id TEXT NOT NULL REFERENCES deployment_targets(id),
        kind TEXT NOT NULL CHECK (kind IN ('publish', 'rollback', 'bootstrap', 'dns', 'settings')),
        source_revision TEXT NOT NULL,
        artifact_hash TEXT NOT NULL,
        steps TEXT NOT NULL,
        resource_diff TEXT NOT NULL,
        dns_diff TEXT NOT NULL,
        quote_refs TEXT NOT NULL,
        migration_plan TEXT,
        rollback_plan TEXT NOT NULL,
        cost TEXT NOT NULL,
        risks TEXT NOT NULL,
        plan_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('awaiting_approval', 'approved', 'used', 'superseded', 'expired')),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX deployment_plans_target ON deployment_plans (target_id, created_at);
      CREATE TABLE deployment_rules (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        target_id TEXT NOT NULL REFERENCES deployment_targets(id),
        environment TEXT NOT NULL CHECK (environment IN ('test', 'live')),
        allowed TEXT NOT NULL,
        cost_limit TEXT NOT NULL,
        require_test_first INTEGER NOT NULL CHECK (require_test_first IN (0, 1)),
        created_by TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX deployment_rules_target ON deployment_rules (target_id, created_at);
      CREATE TABLE deployment_approvals (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES deployment_plans(id),
        plan_hash TEXT NOT NULL,
        actor TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('plan', 'rule')),
        rule_id TEXT REFERENCES deployment_rules(id),
        approved_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX deployment_approvals_plan ON deployment_approvals (plan_id, approved_at);
      -- previous_release_id and release_id name releases but are no foreign keys: a release belongs to
      -- its run, so the run exists first.
      CREATE TABLE deployment_runs (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES deployment_plans(id),
        target_id TEXT NOT NULL REFERENCES deployment_targets(id),
        state TEXT NOT NULL CHECK (state IN ('running', 'verifying', 'needs_decision', 'succeeded', 'partially_succeeded',
          'failed', 'cancel_requested', 'cancelled', 'rolling_back', 'rolled_back')),
        current_step TEXT,
        provider_operation_ids TEXT NOT NULL,
        previous_release_id TEXT,
        release_id TEXT,
        verification TEXT NOT NULL,
        left_behind TEXT NOT NULL,
        -- What the run says beside its state (a stop that came too late, Ruling 98): a JSON list of notices.
        notices TEXT NOT NULL DEFAULT '[]',
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      -- One run at a time per target: the states of ACTIVE_RUN_STATES (publish/types.ts).
      CREATE UNIQUE INDEX deployment_runs_one_active_per_target
        ON deployment_runs (target_id) WHERE state IN ('running', 'verifying', 'needs_decision', 'cancel_requested', 'rolling_back');
      CREATE INDEX deployment_runs_state ON deployment_runs (state);
      CREATE TABLE deployment_steps (
        run_id TEXT NOT NULL REFERENCES deployment_runs(id),
        key TEXT NOT NULL,
        position INTEGER NOT NULL,
        kind TEXT NOT NULL,
        effect TEXT NOT NULL,
        retry TEXT NOT NULL,
        abortable INTEGER NOT NULL CHECK (abortable IN (0, 1)),
        input TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'waiting_user', 'waiting_provider', 'succeeded',
          'failed', 'skipped', 'outcome_unknown')),
        attempt INTEGER NOT NULL,
        idempotency_key TEXT,
        provider_operation_id TEXT,
        operation_attempt INTEGER,
        checkpoint TEXT NOT NULL,
        sanitized_error TEXT,
        started_at TEXT,
        finished_at TEXT,
        process_group INTEGER,
        process_started_at TEXT,
        PRIMARY KEY (run_id, key)
      );
      CREATE TABLE deployment_releases (
        id TEXT PRIMARY KEY,
        target_id TEXT NOT NULL REFERENCES deployment_targets(id),
        run_id TEXT NOT NULL REFERENCES deployment_runs(id),
        revision TEXT NOT NULL,
        provider_release_id TEXT,
        url TEXT,
        state TEXT NOT NULL CHECK (state IN ('live', 'previous', 'failed', 'retired')),
        created_at TEXT NOT NULL
      );
      -- One live release per target.
      CREATE UNIQUE INDEX deployment_releases_one_live ON deployment_releases (target_id) WHERE state = 'live';
      CREATE INDEX deployment_releases_target ON deployment_releases (target_id, created_at);
    `,
  },
  {
    id: '0042_publish_domains',
    sql: `
      -- The domains of Publish (publish/store.ts): a name a Live target answers at, and how far it is from
      -- working (attached to the host, DNS right, certificate issued). Facts, wanted records and the last
      -- check are JSON in TEXT columns; the lists in the CHECKs are the ones in publish/types.ts. host and zone
      -- are ASCII (punycode), lower case, without a trailing dot. "primary" is a key word in SQL, so the
      -- column is is_primary.
      CREATE TABLE domain_bindings (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        target_id TEXT NOT NULL REFERENCES deployment_targets(id),
        host TEXT NOT NULL,
        zone TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('apex', 'subdomain')),
        www_mode TEXT NOT NULL CHECK (www_mode IN ('none', 'to_apex', 'to_www')),
        is_primary INTEGER NOT NULL CHECK (is_primary IN (0, 1)),
        facts TEXT,
        wanted TEXT NOT NULL,
        ownership TEXT,
        attach_state TEXT NOT NULL CHECK (attach_state IN ('not_attached', 'attached', 'failed')),
        dns_state TEXT NOT NULL CHECK (dns_state IN ('unknown', 'missing', 'wrong', 'propagating', 'ok')),
        tls_state TEXT NOT NULL CHECK (tls_state IN ('unknown', 'pending', 'ok', 'failed')),
        last_check TEXT,
        last_checked_at TEXT,
        next_check_at TEXT,
        watching_since TEXT,
        detached_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- One active binding per host, whatever target or project: a detached one makes room for the next.
      CREATE UNIQUE INDEX domain_bindings_one_active_per_host ON domain_bindings (host) WHERE detached_at IS NULL;
      -- One primary per target, among the bindings that are not detached.
      CREATE UNIQUE INDEX domain_bindings_one_primary_per_target
        ON domain_bindings (target_id) WHERE is_primary = 1 AND detached_at IS NULL;
      CREATE INDEX domain_bindings_target ON domain_bindings (target_id, created_at);
      -- The check loop asks for what is due.
      CREATE INDEX domain_bindings_due ON domain_bindings (next_check_at) WHERE next_check_at IS NOT NULL AND detached_at IS NULL;
    `,
  },
  {
    id: '0043_golive',
    sql: `
      -- Go-live (golive/store.ts): merged work going live by the project's rules. golive_items holds where
      -- each merged work item stands: held (the person merged it only), waiting (for the person, with the
      -- reason as JSON) or live (in the release release_id names). golive_entries are what a task's timeline
      -- shows of it; payload is JSON. golive_grants are the person's "merge and publish" clicks: once the work
      -- they name (work_item_ids) is merged, the next publish of the project goes without a decision by the
      -- rules, within expires_at; rule_ids are the standing rules made for it when automatic go-live is off,
      -- revoked after it.
      CREATE TABLE golive_items (
        work_item_id TEXT PRIMARY KEY REFERENCES work_items(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        state TEXT NOT NULL CHECK (state IN ('held', 'waiting', 'live')),
        reason TEXT,
        release_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX golive_items_project ON golive_items (project_id, state);
      CREATE TABLE golive_entries (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        kind TEXT NOT NULL CHECK (kind IN ('published', 'waiting', 'failed', 'other_branch')),
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX golive_entries_item ON golive_entries (work_item_id, created_at);
      CREATE TABLE golive_grants (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        actor TEXT NOT NULL,
        work_item_ids TEXT NOT NULL,
        rule_ids TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );
      CREATE INDEX golive_grants_project ON golive_grants (project_id, created_at);
    `,
  },
  {
    id: '0044_roadmap',
    sql: `
      -- The Roadmap (roadmap/store.ts): the project's plan as a tree. roadmap_plans holds the goal, who it is for
      -- and the first version's goal; version counts every Roadmap change. roadmap_items are the parts (kind group,
      -- page or capability, at most four levels); committed = in the release, else an idea. sources is JSON: where
      -- an item came from. roadmap_notes are notes on a part. roadmap_proposals are what agents propose (M1: ideas
      -- from Hub replies, with title, description and reason); payload keeps a larger proposal's operations.
      CREATE TABLE roadmap_plans (
        project_id TEXT PRIMARY KEY REFERENCES projects(id),
        goal TEXT NOT NULL DEFAULT '',
        audience TEXT NOT NULL DEFAULT '',
        release_goal TEXT NOT NULL DEFAULT '',
        release INTEGER NOT NULL DEFAULT 1,
        version INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE roadmap_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        parent_id TEXT REFERENCES roadmap_items(id),
        position INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'capability' CHECK (kind IN ('group', 'page', 'capability')),
        route TEXT,
        committed INTEGER NOT NULL DEFAULT 0 CHECK (committed IN (0, 1)),
        origin TEXT NOT NULL DEFAULT 'person' CHECK (origin IN ('person', 'agent', 'compose')),
        sources TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        -- An idea kept as a note on its parent ("Jegyzetként megtartom"): archived, but not one of the archived parts.
        became_note_id TEXT
      );
      -- The live children of a parent, in order.
      CREATE INDEX roadmap_items_parent ON roadmap_items (project_id, parent_id, position) WHERE archived_at IS NULL;
      CREATE TABLE roadmap_notes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        item_id TEXT NOT NULL REFERENCES roadmap_items(id),
        text TEXT NOT NULL,
        author TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      );
      CREATE INDEX roadmap_notes_item ON roadmap_notes (item_id);
      CREATE TABLE roadmap_proposals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        kind TEXT NOT NULL CHECK (kind IN ('compose', 'elaborate', 'idea')),
        anchor_item_id TEXT REFERENCES roadmap_items(id),
        base_version INTEGER NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        payload TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL CHECK (status IN ('running', 'pending', 'applied', 'dismissed', 'stale', 'failed')),
        chat_message_id TEXT,
        applied_item_id TEXT REFERENCES roadmap_items(id),
        created_by TEXT NOT NULL,
        decided_by TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX roadmap_proposals_project ON roadmap_proposals (project_id, status);
      CREATE INDEX roadmap_proposals_message ON roadmap_proposals (chat_message_id);
    `,
  },
  {
    id: '0045_roadmap_criteria_links',
    sql: `
      -- The Roadmap's "Akkor kész, ha…" criteria and its links to work items (roadmap/store.ts). A criterion's
      -- version goes up when its text or weight changes, so proof of an older version stops counting (design C9).
      -- weight_reason is required when the weight is not 1. roadmap_links join parts and work items, many to many.
      -- roadmap_proposals.error is why a composition or elaboration failed.
      CREATE TABLE roadmap_criteria (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        item_id TEXT NOT NULL REFERENCES roadmap_items(id),
        position INTEGER NOT NULL,
        text TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1 CHECK (weight > 0),
        weight_reason TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      );
      CREATE INDEX roadmap_criteria_item ON roadmap_criteria (item_id, position) WHERE archived_at IS NULL;
      CREATE TABLE roadmap_links (
        item_id TEXT NOT NULL REFERENCES roadmap_items(id),
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (item_id, work_item_id)
      );
      CREATE INDEX roadmap_links_work_item ON roadmap_links (work_item_id);
      ALTER TABLE roadmap_proposals ADD COLUMN error TEXT;
    `,
  },
  {
    id: '0046_roadmap_evidence',
    sql: `
      -- What proves a Roadmap criterion (roadmap/evidence.ts, design §7): the checks agents wrote (one current per
      -- criterion; an older one is superseded), and the verifications the runtime or the person recorded. A
      -- verification proves the criterion version it names (design C9); stage 'branch' passed in a task's Preview and
      -- waits for the merge, 'default' ran on the default branch (design C22). roadmap_login_recipes is how a check run
      -- makes a test user in a database copy and logs in (design §7.5); its values are never stored.
      CREATE TABLE roadmap_checks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        criterion_id TEXT NOT NULL REFERENCES roadmap_criteria(id),
        kind TEXT NOT NULL CHECK (kind IN ('browser', 'api', 'test')),
        definition TEXT NOT NULL,
        written_by TEXT NOT NULL,
        work_item_id TEXT REFERENCES work_items(id),
        created_at TEXT NOT NULL,
        superseded_at TEXT
      );
      CREATE INDEX roadmap_checks_criterion ON roadmap_checks (criterion_id) WHERE superseded_at IS NULL;
      CREATE TABLE roadmap_verifications (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        criterion_id TEXT NOT NULL REFERENCES roadmap_criteria(id),
        criterion_version INTEGER NOT NULL,
        check_id TEXT REFERENCES roadmap_checks(id),
        kind TEXT NOT NULL CHECK (kind IN ('browser', 'api', 'test', 'person')),
        result TEXT NOT NULL CHECK (result IN ('passed', 'failed')),
        stage TEXT NOT NULL CHECK (stage IN ('branch', 'default')),
        evidence TEXT NOT NULL DEFAULT '{}',
        by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        invalidated_at TEXT,
        invalidated_reason TEXT
      );
      CREATE INDEX roadmap_verifications_criterion ON roadmap_verifications (criterion_id, created_at);
      CREATE TABLE roadmap_login_recipes (
        project_id TEXT PRIMARY KEY REFERENCES projects(id),
        create_command TEXT NOT NULL,
        login_steps TEXT NOT NULL,
        written_by TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        last_error TEXT
      );
      -- The archived work item Open project keeps a project's check runs under (an environment belongs to a work item).
      ALTER TABLE roadmap_plans ADD COLUMN check_work_item_id TEXT REFERENCES work_items(id);
    `,
  },
  {
    id: '0047_roadmap_tasks',
    sql: `
      -- "Elkészíttetem" (Roadmap design C26): the Roadmap part a Hub task was started for (chat.ts startRoadmapTask).
      -- One open task per part: pressing it again opens the running one.
      ALTER TABLE chat_tasks ADD COLUMN roadmap_item_id TEXT REFERENCES roadmap_items(id);
      CREATE UNIQUE INDEX chat_tasks_roadmap_open ON chat_tasks (roadmap_item_id)
        WHERE roadmap_item_id IS NOT NULL AND status NOT IN ('done', 'failed', 'cancelled');
    `,
  },
  {
    id: '0048_roadmap_check_versions',
    sql: `
      -- A check belongs to the criterion version its author saw, and a task's check stays pending
      -- until that task's code is merged. Old checks did not retain that provenance: retire them
      -- without guessing, and keep personal confirmations and the historical rows intact.
      ALTER TABLE roadmap_checks ADD COLUMN criterion_version INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE roadmap_checks ADD COLUMN scope TEXT NOT NULL DEFAULT 'branch' CHECK (scope IN ('branch', 'default'));
      ALTER TABLE roadmap_checks ADD COLUMN source_run_id TEXT REFERENCES runs(id);
      ALTER TABLE roadmap_checks ADD COLUMN source_commit TEXT;
      ALTER TABLE roadmap_checks ADD COLUMN integration_id TEXT REFERENCES integrations(id);
      UPDATE roadmap_checks SET superseded_at = COALESCE(superseded_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
      UPDATE roadmap_verifications SET invalidated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), invalidated_reason = 'unversioned_check'
        WHERE kind != 'person' AND invalidated_at IS NULL;
      CREATE UNIQUE INDEX roadmap_checks_current_default ON roadmap_checks (criterion_id)
        WHERE superseded_at IS NULL AND scope = 'default';
    `,
  },
  {
    id: '0049_roadmap_agent_maintenance',
    sql: `
      CREATE TABLE roadmap_classifications (
        work_item_id TEXT PRIMARY KEY REFERENCES work_items(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        decision TEXT NOT NULL, item_ids TEXT NOT NULL DEFAULT '[]', scope_fingerprint TEXT NOT NULL DEFAULT '',
        classified_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX roadmap_classifications_project ON roadmap_classifications(project_id);
      CREATE TABLE roadmap_changesets (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        work_item_id TEXT NOT NULL REFERENCES work_items(id), run_id TEXT NOT NULL REFERENCES runs(id),
        attempt_id TEXT NOT NULL REFERENCES phase_attempts(id), agent_id TEXT NOT NULL,
        request_id TEXT NOT NULL, base_version INTEGER NOT NULL, payload TEXT NOT NULL,
        basis TEXT NOT NULL DEFAULT '{}', artifact_id TEXT REFERENCES artifacts(id), commit_sha TEXT, sealed_hash TEXT,
        state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','applied','conflict','superseded')),
        integration_id TEXT REFERENCES integrations(id), result TEXT, created_at TEXT NOT NULL,
        UNIQUE(run_id, attempt_id, request_id)
      );
      CREATE INDEX roadmap_changesets_run ON roadmap_changesets(work_item_id, run_id, state);
      CREATE TABLE roadmap_proof_freshness (
        project_id TEXT NOT NULL REFERENCES projects(id), criterion_id TEXT NOT NULL REFERENCES roadmap_criteria(id),
        expected_commit TEXT, criterion_version INTEGER NOT NULL, reason TEXT NOT NULL,
        attempted_commit TEXT, token TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(project_id, criterion_id)
      );
      CREATE TABLE roadmap_source_heads (
        project_id TEXT PRIMARY KEY REFERENCES projects(id), commit_sha TEXT NOT NULL, tree_sha TEXT NOT NULL
      );
    `,
  },

  {
    id: '0050_hub_suggestion_failures',
    replaces: ['0049_hub_suggestion_failures'],
    sql: `
      -- Safe categories only: provider logs and project content never enter the UI failure state.
      ALTER TABLE hub_suggestion_pools ADD COLUMN error TEXT
        CHECK (error IN ('generation_failed', 'timeout', 'invalid_output', 'provider_unavailable', 'repository_unavailable'));
      UPDATE hub_suggestion_pools SET error = 'generation_failed' WHERE failures > 0;
    `,
  },
  {
    id: '0051_project_moodboard',
    sql: `
      CREATE TABLE moodboard_references (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        title TEXT NOT NULL, source_url TEXT, attachment_id TEXT REFERENCES attachments(id), note TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL CHECK(state IN ('candidate', 'liked', 'approved-design')),
        version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL, updated_by TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
        CHECK(source_url IS NOT NULL OR attachment_id IS NOT NULL)
      );
      CREATE INDEX moodboard_references_project ON moodboard_references(project_id, archived_at, created_at);
      CREATE INDEX moodboard_references_attachment ON moodboard_references(attachment_id);
      CREATE TABLE moodboard_reference_versions (
        reference_id TEXT NOT NULL REFERENCES moodboard_references(id), version INTEGER NOT NULL,
        snapshot TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(reference_id, version)
      );
      CREATE TABLE moodboard_requests (
        project_id TEXT NOT NULL REFERENCES projects(id), actor TEXT NOT NULL, request_id TEXT NOT NULL,
        operation TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(project_id, actor, request_id)
      );
      CREATE TABLE moodboard_working_copies (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), actor TEXT NOT NULL, scope_id TEXT NOT NULL,
        base_version INTEGER NOT NULL, directory TEXT NOT NULL, cwd TEXT NOT NULL, reference_ids TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },

  {
    id: '0052_moodboard_jobs',
    sql: `
      CREATE TABLE moodboard_jobs (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), request_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('search','distill')),
        status TEXT NOT NULL CHECK(status IN ('running','waiting','completed','failed','cancelled','stale')),
        agent_id TEXT NOT NULL REFERENCES agents(id), actor TEXT NOT NULL, input TEXT NOT NULL,
        handoff TEXT NOT NULL DEFAULT '[]', attempts INTEGER NOT NULL DEFAULT 0, elapsed_ms INTEGER NOT NULL DEFAULT 0,
        answer TEXT, proposal_id TEXT, error TEXT, pgid INTEGER, process_started_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id,request_id)
      );
      CREATE UNIQUE INDEX moodboard_jobs_active ON moodboard_jobs(project_id) WHERE status IN ('running','waiting');
      CREATE TABLE moodboard_job_attempts (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES moodboard_jobs(id), provider TEXT NOT NULL, model TEXT,
        state TEXT NOT NULL, usage TEXT, error_class TEXT, duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, finished_at TEXT
      );
    `,
  },

  {
    id: '0053_security_intelligence',
    sql: `
      CREATE TABLE security_sources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('orqestria', 'osv', 'kev', 'ghsa', 'custom')),
        url TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        builtin INTEGER NOT NULL DEFAULT 0,
        last_synced_at TEXT,
        last_error TEXT,
        advisory_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO security_sources (id, name, kind, url, enabled, builtin, advisory_count, created_at, updated_at) VALUES
        ('orqestria-feed', 'Orqestria Security Feed (orqestria.com)', 'orqestria', 'https://orqestria.com/api/security/feed.json', 1, 1, 0, '2026-10-27T00:00:00.000Z', '2026-10-27T00:00:00.000Z'),
        ('osv', 'OSV.dev (Open Source Vulnerabilities)', 'osv', 'https://api.osv.dev/v1/querybatch', 1, 1, 0, '2026-10-27T00:00:00.000Z', '2026-10-27T00:00:00.000Z'),
        ('cisa-kev', 'CISA KEV (Known Exploited Vulnerabilities)', 'kev', 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json', 1, 1, 0, '2026-10-27T00:00:00.000Z', '2026-10-27T00:00:00.000Z'),
        ('github-advisories', 'GitHub Security Advisories (GHSA)', 'ghsa', 'https://api.github.com/advisories?per_page=30', 1, 1, 0, '2026-10-27T00:00:00.000Z', '2026-10-27T00:00:00.000Z');

      CREATE TABLE security_advisories (
        id TEXT PRIMARY KEY,
        aliases TEXT NOT NULL DEFAULT '[]',
        source_id TEXT NOT NULL,
        ecosystem TEXT NOT NULL,
        package_name TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        severity TEXT NOT NULL CHECK(severity IN ('critical', 'high', 'medium', 'low')),
        vulnerable_range TEXT NOT NULL,
        fixed_version TEXT,
        exploited_kev INTEGER NOT NULL DEFAULT 0,
        published_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_security_advisories_pkg ON security_advisories(ecosystem, package_name);

      CREATE TABLE security_project_scans (
        project_id TEXT PRIMARY KEY REFERENCES projects(id),
        commit_sha TEXT,
        components_json TEXT NOT NULL DEFAULT '[]',
        scanned_at TEXT NOT NULL
      );

      CREATE TABLE security_findings (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        advisory_id TEXT NOT NULL,
        ecosystem TEXT NOT NULL,
        package_name TEXT NOT NULL,
        installed_version TEXT NOT NULL,
        fixed_version TEXT,
        severity TEXT NOT NULL CHECK(severity IN ('critical', 'high', 'medium', 'low')),
        exploited_kev INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('open', 'investigating', 'waiting_approval', 'fixing', 'resolved', 'dismissed')),
        reachability TEXT NOT NULL DEFAULT 'unknown' CHECK(reachability IN ('unknown', 'reachable', 'not_reachable', 'verified_safe')),
        evidence TEXT,
        work_item_id TEXT REFERENCES work_items(id),
        detected_commit TEXT,
        resolved_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, advisory_id, package_name)
      );
      CREATE INDEX idx_security_findings_project ON security_findings(project_id, status);
    `,
  },

  {
    id: '0054_error_tracking',
    sql: `
      CREATE TABLE error_tracking_settings (
        project_id TEXT PRIMARY KEY REFERENCES projects(id),
        enabled INTEGER NOT NULL DEFAULT 1,
        mode TEXT NOT NULL DEFAULT 'auto_investigate' CHECK(mode IN ('monitor', 'auto_investigate', 'auto_fix')),
        min_level TEXT NOT NULL DEFAULT 'error' CHECK(min_level IN ('warning', 'error', 'fatal')),
        environments TEXT NOT NULL DEFAULT '["local","production"]',
        browser INTEGER NOT NULL DEFAULT 1,
        reporter_task_id TEXT REFERENCES work_items(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE error_tickets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        number INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('server', 'browser')),
        level TEXT NOT NULL CHECK(level IN ('warning', 'error', 'fatal')),
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        route TEXT,
        method TEXT,
        http_status INTEGER,
        environment TEXT,
        release TEXT,
        frames TEXT NOT NULL DEFAULT '[]',
        event_count INTEGER NOT NULL DEFAULT 1,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        work_item_id TEXT REFERENCES work_items(id),
        ignored INTEGER NOT NULL DEFAULT 0,
        recurrences INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, fingerprint),
        UNIQUE(project_id, number)
      );
      CREATE INDEX idx_error_tickets_seen ON error_tickets(project_id, last_seen);
    `,
  },
  {
    id: '0055_error_ticket_resolve',
    sql: `
      ALTER TABLE error_tickets ADD COLUMN resolved_at TEXT;
      ALTER TABLE error_tickets ADD COLUMN resolved_release TEXT;
    `,
  },
  {
    // The production environment in security monitoring: runtimes the code declares, what the live servers report.
    id: '0056_security_environment',
    sql: `
      CREATE TABLE security_environments (
        project_id TEXT PRIMARY KEY REFERENCES projects(id),
        declared_json TEXT NOT NULL DEFAULT '[]',
        servers_json TEXT NOT NULL DEFAULT '[]',
        checked_at TEXT NOT NULL
      );
      -- What an environment finding says, as parameters: it reads in the language of whoever opens it.
      ALTER TABLE security_findings ADD COLUMN message_json TEXT;
    `,
  },
  {
    // The seat an execution filled (a reviewer's mode, or plan/implement for the lead), the work
    // item's weight and the model level it ran on, so the measurements of
    // docs/superpowers/specs/2026-10-29-roles-modes-decisions-design.md (E) can compare them.
    id: '0057_execution_seat',
    sql: `
      ALTER TABLE executions ADD COLUMN seat_mode TEXT;
      ALTER TABLE executions ADD COLUMN weight TEXT;
      ALTER TABLE executions ADD COLUMN level TEXT;
    `,
  },
  {
    id: '0058_work_item_evidence',
    sql: `
      ALTER TABLE work_items ADD COLUMN evidence TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE reviews ADD COLUMN verified TEXT;
    `,
  },
  {
    id: '0059_run_progress',
    sql: `
      ALTER TABLE runs ADD COLUMN progress TEXT;
    `,
  },
  {
    // Project keys (projectKeys.ts): a name per project and the secret store reference of its value.
    id: '0060_project_keys',
    sql: `
      CREATE TABLE project_keys (
        project_id TEXT NOT NULL REFERENCES projects(id),
        name TEXT NOT NULL,
        secret_ref TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, name)
      );
    `,
  },
  {
    // Additive only: old agents keep their configured engines, with no implicit policy change.
    id: '0061_agent_model_selection',
    sql: `ALTER TABLE agents ADD COLUMN model_selection TEXT CHECK (model_selection IS NULL OR model_selection IN ('auto', 'light', 'balanced', 'strong', 'manual'));`,
  },
  {
    id: '0062_dynamic_workflow',
    sql: `
      ALTER TABLE work_items ADD COLUMN acceptance_checks TEXT;
      ALTER TABLE work_items ADD COLUMN dynamic_contract TEXT;
      ALTER TABLE work_items ADD COLUMN dynamic_state TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE runs ADD COLUMN dynamic_contract TEXT;
    `,
  },
  {
    id: '0063_dbhub_connections',
    sql: `CREATE TABLE dbhub_connections (
      project_id TEXT PRIMARY KEY REFERENCES projects(id),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      secret_ref TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      check_state TEXT NOT NULL DEFAULT 'untested' CHECK(check_state IN ('untested','passed','failed')),
      checked_at TEXT
    );`,
  },
  {
    id: '0064_cloudflare_integration',
    sql: `CREATE TABLE cloudflare_integrations (
      project_id TEXT PRIMARY KEY REFERENCES projects(id),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1))
    );`,
  },
  {
    // Additive: keep the legacy category usable by older versions and retain all existing ideas.
    id: '0065_hub_suggestion_provider_error',
    sql: `
      ALTER TABLE hub_suggestion_pools ADD COLUMN provider_error TEXT
        CHECK (provider_error IN ('auth', 'quota_exhausted', 'rate_limited', 'not_installed', 'licence'));
    `,
  },
  {
    // Retain historical foreign keys; recovery can clear the marker without reconstructing data.
    id: '0066_agent_deletion',
    sql: `ALTER TABLE agents ADD COLUMN deleted_at TEXT;`,
  },
  {
    // Additive snapshot; code rollback can ignore this column without losing inventory/history.
    id: '0067_application_topology',
    sql: `ALTER TABLE security_project_scans ADD COLUMN topology_json TEXT;`,
  },
  {
    // Additive and reversible by code rollback; archival retains templates and generated tasks.
    id: '0068_scheduled_tasks',
    sql: `
      CREATE TABLE scheduled_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        definition TEXT NOT NULL,
        create_definition TEXT NOT NULL,
        create_key TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        next_run_at TEXT NOT NULL,
        last_generated_at TEXT,
        last_error TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, create_key)
      );
      CREATE INDEX scheduled_tasks_due ON scheduled_tasks(next_run_at) WHERE archived_at IS NULL;
      ALTER TABLE work_items ADD COLUMN scheduled_task_id TEXT REFERENCES scheduled_tasks(id);
      ALTER TABLE work_items ADD COLUMN due_at TEXT;
      CREATE TABLE scheduled_task_runs (
        schedule_id TEXT NOT NULL REFERENCES scheduled_tasks(id),
        occurrence_key TEXT NOT NULL,
        work_item_id TEXT NOT NULL UNIQUE REFERENCES work_items(id),
        scheduled_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(schedule_id, occurrence_key)
      );
    `,
  },
  {
    // Additive; a code rollback preserves every document, source and attachment.
    id: '0068_document_studio',
    sql: `
      CREATE TABLE studio_documents (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, title TEXT NOT NULL,
        revision INTEGER NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX studio_documents_owner ON studio_documents(project_id, owner_type, owner_id);
      CREATE TABLE studio_revisions (
        document_id TEXT NOT NULL REFERENCES studio_documents(id), revision INTEGER NOT NULL,
        manifest TEXT NOT NULL, folder TEXT NOT NULL, PRIMARY KEY(document_id, revision)
      );
      CREATE TABLE studio_assets (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), owner_type TEXT NOT NULL,
        owner_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, hash TEXT NOT NULL, origin TEXT NOT NULL
      );
      CREATE TABLE studio_deliveries (
        document_id TEXT NOT NULL, revision INTEGER NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
        stage TEXT NOT NULL, pdf_id TEXT NOT NULL REFERENCES attachments(id), source_id TEXT NOT NULL REFERENCES attachments(id),
        review TEXT, PRIMARY KEY(document_id, revision, target_type, target_id, stage),
        FOREIGN KEY(document_id, revision) REFERENCES studio_revisions(document_id, revision)
      );
    `,
  },
  {
    // Additive: retain the PDF independently of its chat/task links, without changing their owners.
    id: '0069_knowledge_attachments',
    sql: `
      CREATE TABLE knowledge_attachments (
        document_id TEXT NOT NULL REFERENCES knowledge_documents(id),
        attachment_id TEXT NOT NULL REFERENCES attachments(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY(document_id, attachment_id)
      );
      CREATE INDEX knowledge_attachments_file ON knowledge_attachments(attachment_id);
      CREATE TABLE studio_pdf_imports (
        project_id TEXT NOT NULL REFERENCES projects(id), owner_type TEXT NOT NULL, owner_id TEXT NOT NULL,
        hash TEXT NOT NULL, name TEXT NOT NULL,
        attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
        PRIMARY KEY(project_id, owner_type, owner_id, hash, name)
      );
    `,
  },
  {
    id: '0070_run_recovery',
    sql: `ALTER TABLE runs ADD COLUMN recovery_state TEXT;
      CREATE INDEX runs_recovery_wait ON runs(id)
        WHERE state = 'blocked' AND json_extract(recovery_state, '$.wait') IS NOT NULL;`,
  },
  {
    // Levels still on the pinned seeds now name families, so a run takes the newest version.
    // A model someone chose stays. Undo: set the old seed ids again on the System page.
    id: '0071_model_levels_follow_latest',
    sql: `UPDATE model_levels SET model = CASE provider || ':' || level || ':' || model
        WHEN 'codex:light:gpt-5.6-luna' THEN 'luna'
        WHEN 'codex:balanced:gpt-5.6-terra' THEN 'terra'
        WHEN 'codex:strong:gpt-6-sol' THEN 'sol'
        WHEN 'antigravity:light:gemini-3.8-flash-low' THEN 'flash-low'
        WHEN 'antigravity:balanced:gemini-3.8-flash-high' THEN 'flash-high'
        WHEN 'antigravity:strong:gemini-4-argon-high' THEN 'argon-high'
        ELSE model END`,
  },
  {
    id: '0072_telegram',
    // Recorded as 0071_telegram on a branch before 0071 was taken by the model-level work.
    replaces: ['0071_telegram'],
    sql: `
      -- Cortex on Telegram (telegram.ts): the bot token's secret reference, the bot, the linked chat,
      -- the link code, the update offset and the chosen project. A value never holds the token itself.
      CREATE TABLE telegram_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- The bot's messages, so a reply to one continues its Agent Hub conversation (the newest are kept).
      CREATE TABLE telegram_messages (
        message_id INTEGER PRIMARY KEY,
        project_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      -- Agent Hub conversations the person spoke in from Telegram: their replies go back there.
      CREATE TABLE telegram_conversations (
        conversation_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    id: '0073_telegram_project_bots',
    sql: `
      -- A project can have a bot of its own beside Cortex (telegram.ts). The bot that sent a message, or
      -- that a conversation was spoken in, is named by bot: '' for Cortex, else the project's id. The
      -- tables are rebuilt with it in their keys (message ids are per bot); every row is kept as Cortex's.
      CREATE TABLE telegram_messages_new (
        bot TEXT NOT NULL DEFAULT '',
        message_id INTEGER NOT NULL,
        project_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (bot, message_id)
      );
      INSERT INTO telegram_messages_new (bot, message_id, project_id, conversation_id, created_at)
        SELECT '', message_id, project_id, conversation_id, created_at FROM telegram_messages;
      DROP TABLE telegram_messages;
      ALTER TABLE telegram_messages_new RENAME TO telegram_messages;
      CREATE TABLE telegram_conversations_new (
        bot TEXT NOT NULL DEFAULT '',
        conversation_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (bot, conversation_id)
      );
      INSERT INTO telegram_conversations_new (bot, conversation_id, project_id, created_at)
        SELECT '', conversation_id, project_id, created_at FROM telegram_conversations;
      DROP TABLE telegram_conversations;
      ALTER TABLE telegram_conversations_new RENAME TO telegram_conversations;
    `,
  },
  {
    id: '0074_notices',
    sql: `
      -- The notification center (noticeInbox.ts): every notice the runtime posted, under its
      -- notice.posted event's id, and when the person read it. The events stay append-only; the read
      -- state lives here. Notices posted before the inbox existed arrive already read.
      CREATE TABLE notices (
        id INTEGER PRIMARY KEY REFERENCES events(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        notice TEXT NOT NULL,
        created_at TEXT NOT NULL,
        read_at TEXT
      );
      CREATE INDEX notices_unread ON notices(id) WHERE read_at IS NULL;
      INSERT INTO notices (id, project_id, notice, created_at, read_at)
        SELECT id, project_id, json_extract(payload, '$.notice'), created_at, created_at
        FROM events WHERE type = 'notice.posted' AND project_id IS NOT NULL AND json_extract(payload, '$.notice') IS NOT NULL;
    `,
  },
  {
    id: '0075_roadmap_command_checks',
    foreignKeysOff: true,
    sql: `
      -- A Roadmap check may run a command in the repository (roadmap/checks.ts runCommandCheck), so a
      -- check and its proof may be of kind 'command'. SQLite cannot change a CHECK constraint: both
      -- tables are rebuilt with every row, rowid and index kept.
      CREATE TABLE roadmap_checks_new (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        criterion_id TEXT NOT NULL REFERENCES roadmap_criteria(id),
        kind TEXT NOT NULL CHECK (kind IN ('browser', 'api', 'test', 'command')),
        definition TEXT NOT NULL,
        written_by TEXT NOT NULL,
        work_item_id TEXT REFERENCES work_items(id),
        created_at TEXT NOT NULL,
        superseded_at TEXT,
        criterion_version INTEGER NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT 'branch' CHECK (scope IN ('branch', 'default')),
        source_run_id TEXT REFERENCES runs(id),
        source_commit TEXT,
        integration_id TEXT REFERENCES integrations(id)
      );
      INSERT INTO roadmap_checks_new (rowid, id, project_id, criterion_id, kind, definition, written_by, work_item_id, created_at, superseded_at, criterion_version, scope, source_run_id, source_commit, integration_id)
        SELECT rowid, id, project_id, criterion_id, kind, definition, written_by, work_item_id, created_at, superseded_at, criterion_version, scope, source_run_id, source_commit, integration_id FROM roadmap_checks;
      CREATE TABLE roadmap_verifications_new (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        criterion_id TEXT NOT NULL REFERENCES roadmap_criteria(id),
        criterion_version INTEGER NOT NULL,
        check_id TEXT REFERENCES roadmap_checks(id),
        kind TEXT NOT NULL CHECK (kind IN ('browser', 'api', 'test', 'command', 'person')),
        result TEXT NOT NULL CHECK (result IN ('passed', 'failed')),
        stage TEXT NOT NULL CHECK (stage IN ('branch', 'default')),
        evidence TEXT NOT NULL DEFAULT '{}',
        by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        invalidated_at TEXT,
        invalidated_reason TEXT
      );
      INSERT INTO roadmap_verifications_new (rowid, id, project_id, criterion_id, criterion_version, check_id, kind, result, stage, evidence, by, created_at, invalidated_at, invalidated_reason)
        SELECT rowid, id, project_id, criterion_id, criterion_version, check_id, kind, result, stage, evidence, by, created_at, invalidated_at, invalidated_reason FROM roadmap_verifications;
      DROP TABLE roadmap_verifications;
      DROP TABLE roadmap_checks;
      ALTER TABLE roadmap_checks_new RENAME TO roadmap_checks;
      ALTER TABLE roadmap_verifications_new RENAME TO roadmap_verifications;
      CREATE INDEX roadmap_checks_criterion ON roadmap_checks (criterion_id) WHERE superseded_at IS NULL;
      CREATE UNIQUE INDEX roadmap_checks_current_default ON roadmap_checks (criterion_id)
        WHERE superseded_at IS NULL AND scope = 'default';
      CREATE INDEX roadmap_verifications_criterion ON roadmap_verifications (criterion_id, created_at);
    `,
  },
  {
    id: '0076_agent_role_kinds',
    // The kinds of work an agent covers (workflow/templates.ts ROLE_KINDS), set by whoever made or
    // edited it, as a JSON list. NULL: the shipped role's kinds (roleKinds.ts), so no agent changes.
    sql: `ALTER TABLE agents ADD COLUMN role_kinds TEXT;`,
  },
  {
    id: '0077_brief_author',
    // Who wrote a work item's brief (learning/briefAuthor.ts): the agent id that wrote the accepted
    // specification or proposal, 'cortex' for Cortex, NULL for what a person wrote. A comment the
    // program composed (a try-out send-back) is marked generated: it is no signal from the person.
    sql: `
      ALTER TABLE work_items ADD COLUMN brief_author TEXT;
      ALTER TABLE comments ADD COLUMN generated INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: '0078_knowledge_evidence',
    sql: `
      CREATE TABLE knowledge_revision_metadata (
        document_id TEXT NOT NULL REFERENCES knowledge_documents(id),
        version INTEGER NOT NULL,
        metadata TEXT NOT NULL,
        verified_at TEXT,
        verified_by TEXT,
        PRIMARY KEY(document_id,version),
        FOREIGN KEY(document_id,version) REFERENCES knowledge_revisions(document_id,version)
      );
      CREATE TABLE knowledge_reads (
        id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL REFERENCES phase_attempts(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        manifest TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX knowledge_reads_attempt ON knowledge_reads(attempt_id);
    `,
  },
  {
    id: '0079_knowledge_decisions',
    sql: `
      CREATE TABLE knowledge_decisions (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        document_id TEXT NOT NULL REFERENCES knowledge_documents(id), document_version INTEGER NOT NULL,
        question_id TEXT NOT NULL, work_item_id TEXT REFERENCES work_items(id),
        decision_class TEXT NOT NULL, basis TEXT NOT NULL, choice TEXT NOT NULL, why TEXT NOT NULL,
        authority TEXT NOT NULL CHECK(authority IN ('person','agent')),
        lifecycle TEXT NOT NULL CHECK(lifecycle IN ('proposed','current','superseded','withdrawn')),
        supersedes TEXT REFERENCES knowledge_decisions(id), version INTEGER NOT NULL, created_at TEXT NOT NULL,
        FOREIGN KEY(document_id,document_version) REFERENCES knowledge_revisions(document_id,version)
      );
      CREATE INDEX knowledge_decisions_project ON knowledge_decisions(project_id,lifecycle);
      CREATE TABLE knowledge_decision_states (
        decision_id TEXT NOT NULL REFERENCES knowledge_decisions(id), version INTEGER NOT NULL,
        lifecycle TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(decision_id,version)
      );
    `,
  },
  { id: '0080_knowledge_proposal_evidence', sql: 'ALTER TABLE knowledge_proposals ADD COLUMN evidence TEXT;' },
  {
    id: '0081_project_lead_memory',
    sql: `
      CREATE TABLE project_lead_memory (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        summary TEXT NOT NULL DEFAULT '',
        summary_through_seq INTEGER NOT NULL DEFAULT 0,
        compacted_episodes INTEGER NOT NULL DEFAULT 0,
        last_provider TEXT,
        last_model TEXT,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    id: '0082_chat_message_sessions',
    sql: `ALTER TABLE chat_messages ADD COLUMN session_id TEXT;`,
  },
  {
    id: '0083_project_brain',
    sql: `
      CREATE TABLE semantic_embeddings (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        entity_kind TEXT NOT NULL CHECK(entity_kind IN ('knowledge_document', 'roadmap_item')),
        entity_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        vector BLOB NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(project_id, entity_kind, entity_id)
      );
      CREATE INDEX semantic_embeddings_project_kind ON semantic_embeddings(project_id, entity_kind);

      CREATE TABLE coupling_graph_cache (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        head_sha TEXT NOT NULL,
        co_change_json TEXT NOT NULL,
        import_edges_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(project_id, head_sha)
      );
      CREATE INDEX coupling_graph_cache_project ON coupling_graph_cache(project_id, created_at DESC);
    `,
  },
  {
    id: '0084_roadmap_check_batches',
    sql: `
      -- A criterion can require several checks in one current batch. Preserve every check and
      -- verification row; saveChecks replaces the previous batch in one transaction.
      DROP INDEX roadmap_checks_current_default;
      CREATE INDEX roadmap_checks_current_default ON roadmap_checks (criterion_id)
        WHERE superseded_at IS NULL AND scope = 'default';
    `,
  },
  {
    id: '0085_run_shape',
    sql: `
      -- The measured shape of a Dynamic run (single-loop bench); every existing run is today's shape.
      ALTER TABLE runs ADD COLUMN run_shape TEXT NOT NULL DEFAULT 'standard';
    `,
  },
  {
    // Antigravity levels still on the seeded families its CLI stopped listing (agy 1.5.27) move to the
    // new seeds, so they resolve again. A model someone chose stays. Undo: choose on the System page.
    id: '0086_antigravity_levels_listed_families',
    sql: `UPDATE model_levels SET model = CASE level || ':' || model
        WHEN 'light:flash-low' THEN 'hydrogen-low'
        WHEN 'balanced:flash-high' THEN 'hydrogen-high'
        WHEN 'strong:argon-high' THEN 'carbon-high'
        ELSE model END
      WHERE provider = 'antigravity'`,
  },
  {
    // Phone access on the Orqestria Legal model: pairings (code hash only) and paired phones with their
    // passkey. Sessions stay in memory. Undo: the phones stop working; the tables can be dropped.
    id: '0087_phone_access',
    sql: `
      CREATE TABLE phone_pairings (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK (state IN ('waiting','claimed','confirmed','rejected','done')),
        claim_hash TEXT UNIQUE,
        device_name TEXT,
        device_key TEXT,
        device_id TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE phone_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        device_key TEXT NOT NULL,
        credential_id TEXT UNIQUE,
        credential_key TEXT,
        credential_counter INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );
    `,
  },
  {
    // How many errors from one Sentry connection may start a bug run each day; null keeps every one starting.
    // Undo: set it empty on the Integrations page; the column can stay.
    id: '0088_sentry_daily_run_limit',
    sql: 'ALTER TABLE sentry_integrations ADD COLUMN daily_run_limit INTEGER',
  },
  {
    // The Codex seeds named `terra`, a family a current CLI may not list, so that level ran on the CLI's own
    // default. Only an install whose three levels are all still the seeds moves. Undo: set them on the System page.
    id: '0089_codex_levels_listed_families',
    sql: `UPDATE model_levels SET model = CASE level WHEN 'balanced' THEN 'sol' ELSE 'astra' END
      WHERE provider = 'codex' AND level IN ('balanced', 'strong')
        AND (SELECT COUNT(*) FROM model_levels WHERE provider = 'codex'
          AND level || ':' || model IN ('light:luna', 'balanced:terra', 'strong:sol')) = 3`,
  },
  {
    // A notice may belong to no project: a CLI that was put back or fails its check (cliUpdate/service.ts).
    // SQLite cannot drop NOT NULL, so the table is rebuilt; every row, id and read state is copied, and the
    // unread index comes back. It only loosens a constraint; the runtime's pre-migration backup is the restore path.
    id: '0090_notices_without_project',
    foreignKeysOff: true,
    sql: `
      CREATE TABLE notices_new (
        id INTEGER PRIMARY KEY REFERENCES events(id),
        project_id TEXT REFERENCES projects(id),
        notice TEXT NOT NULL,
        created_at TEXT NOT NULL,
        read_at TEXT
      );
      INSERT INTO notices_new (id, project_id, notice, created_at, read_at)
        SELECT id, project_id, notice, created_at, read_at FROM notices;
      DROP TABLE notices;
      ALTER TABLE notices_new RENAME TO notices;
      CREATE INDEX notices_unread ON notices(id) WHERE read_at IS NULL;
    `,
  },
  {
    // Codex reports a resumed session's usage as the session's total, and every row stored it whole, so sums
    // counted the earlier turns again. Each row now holds its own share; `sessionTotal` keeps what the CLI said.
    // Undo: put `$.sessionTotal` back into `usage`.
    id: '0091_session_usage',
    sql: `
      CREATE TABLE session_usage (provider TEXT NOT NULL, session_id TEXT NOT NULL, usage TEXT NOT NULL, PRIMARY KEY (provider, session_id));
      CREATE TEMP TABLE session_turns AS
        SELECT source, id, lag(json_extract(usage, '$.inputTokens')) OVER turns AS inputTokens, lag(json_extract(usage, '$.outputTokens')) OVER turns AS outputTokens, lag(json_extract(usage, '$.cacheReadTokens')) OVER turns AS cacheReadTokens
        FROM (
        SELECT 'executions' AS source, id, session_id, usage, started_at AS at FROM executions
          WHERE provider = 'codex' AND session_id IS NOT NULL AND json_valid(usage)
        UNION ALL SELECT 'chat_messages' AS source, id, session_id, usage, created_at AS at FROM chat_messages
          WHERE provider = 'codex' AND session_id IS NOT NULL AND json_valid(usage)
        ) WINDOW turns AS (PARTITION BY session_id ORDER BY at);
      INSERT INTO session_usage (provider, session_id, usage)
        SELECT 'codex', session_id, usage FROM (
          SELECT session_id, usage, row_number() OVER (PARTITION BY session_id ORDER BY at DESC) AS newest FROM (
        SELECT 'executions' AS source, id, session_id, usage, started_at AS at FROM executions
          WHERE provider = 'codex' AND session_id IS NOT NULL AND json_valid(usage)
        UNION ALL SELECT 'chat_messages' AS source, id, session_id, usage, created_at AS at FROM chat_messages
          WHERE provider = 'codex' AND session_id IS NOT NULL AND json_valid(usage)
          )
        ) WHERE newest = 1;
      UPDATE executions AS t SET usage = json_set(t.usage, '$.sessionTotal', json(t.usage),
          '$.inputTokens', json_extract(t.usage, '$.inputTokens') - coalesce(p.inputTokens, 0),
          '$.outputTokens', json_extract(t.usage, '$.outputTokens') - coalesce(p.outputTokens, 0),
          '$.cacheReadTokens', json_extract(t.usage, '$.cacheReadTokens') - coalesce(p.cacheReadTokens, 0))
        FROM session_turns p WHERE p.source = 'executions' AND p.id = t.id AND coalesce(json_extract(t.usage, '$.inputTokens'), 0) >= coalesce(p.inputTokens, 0) AND coalesce(json_extract(t.usage, '$.outputTokens'), 0) >= coalesce(p.outputTokens, 0) AND coalesce(json_extract(t.usage, '$.cacheReadTokens'), 0) >= coalesce(p.cacheReadTokens, 0);
      UPDATE chat_messages AS t SET usage = json_set(t.usage, '$.sessionTotal', json(t.usage),
          '$.inputTokens', json_extract(t.usage, '$.inputTokens') - coalesce(p.inputTokens, 0),
          '$.outputTokens', json_extract(t.usage, '$.outputTokens') - coalesce(p.outputTokens, 0),
          '$.cacheReadTokens', json_extract(t.usage, '$.cacheReadTokens') - coalesce(p.cacheReadTokens, 0))
        FROM session_turns p WHERE p.source = 'chat_messages' AND p.id = t.id AND coalesce(json_extract(t.usage, '$.inputTokens'), 0) >= coalesce(p.inputTokens, 0) AND coalesce(json_extract(t.usage, '$.outputTokens'), 0) >= coalesce(p.outputTokens, 0) AND coalesce(json_extract(t.usage, '$.cacheReadTokens'), 0) >= coalesce(p.cacheReadTokens, 0);
      DROP TABLE session_turns;
    `,
  },
  {
    // Codex counts cached input inside its input tokens, Claude does not: sums mixed the two, and a Codex task read as
    // hundreds of millions of tokens that were mostly its cache read again each turn. Input now means fresh input on
    // every CLI (the Codex adapter subtracts its cache); recorded Codex rows are put the same way.
    // Undo: set `$.inputTokens` back to `$.inputWithCache`.
    id: '0092_codex_fresh_input',
    sql: `
      UPDATE executions SET usage = json_set(usage, '$.inputWithCache', json_extract(usage, '$.inputTokens'),
          '$.inputTokens', json_extract(usage, '$.inputTokens') - json_extract(usage, '$.cacheReadTokens'))
        WHERE provider = 'codex' AND json_valid(usage) AND json_extract(usage, '$.inputWithCache') IS NULL
          AND json_extract(usage, '$.cacheReadTokens') IS NOT NULL AND json_extract(usage, '$.inputTokens') >= json_extract(usage, '$.cacheReadTokens');
      UPDATE chat_messages SET usage = json_set(usage, '$.inputWithCache', json_extract(usage, '$.inputTokens'),
          '$.inputTokens', json_extract(usage, '$.inputTokens') - json_extract(usage, '$.cacheReadTokens'))
        WHERE provider = 'codex' AND json_valid(usage) AND json_extract(usage, '$.inputWithCache') IS NULL
          AND json_extract(usage, '$.cacheReadTokens') IS NOT NULL AND json_extract(usage, '$.inputTokens') >= json_extract(usage, '$.cacheReadTokens');
      UPDATE session_usage SET usage = json_set(usage, '$.inputWithCache', json_extract(usage, '$.inputTokens'),
          '$.inputTokens', json_extract(usage, '$.inputTokens') - json_extract(usage, '$.cacheReadTokens'))
        WHERE provider = 'codex' AND json_valid(usage) AND json_extract(usage, '$.inputWithCache') IS NULL
          AND json_extract(usage, '$.cacheReadTokens') IS NOT NULL AND json_extract(usage, '$.inputTokens') >= json_extract(usage, '$.cacheReadTokens');
    `,
  },
  {
    // A go-live job owed to a project (golive/service.ts): set by a merge, cleared when the job has run. A merge that
    // landed while Orqestria was off, or whose job was still waiting when it stopped, is published at the next start.
    // Undo: DROP TABLE golive_pending.
    id: '0093_golive_pending',
    sql: `
      CREATE TABLE golive_pending (
        project_id TEXT PRIMARY KEY REFERENCES projects(id),
        since TEXT NOT NULL
      );
    `,
  },
  {
    // A login recipe whose sign-in the app keeps in its settings (a password hash in `.env`): its command prints those
    // settings before the app starts, and the launch writes them into that start's copy only (roadmap/login.ts).
    // Undo: ALTER TABLE roadmap_login_recipes DROP COLUMN before_start.
    id: '0094_login_recipe_before_start',
    sql: 'ALTER TABLE roadmap_login_recipes ADD COLUMN before_start INTEGER NOT NULL DEFAULT 0;',
  },
  {
    // The kinds of signed-in user a login recipe makes one test user each of (a JSON list of the app's own role
    // names, roadmap/login.ts); NULL: one user for every check.
    // Undo: ALTER TABLE roadmap_login_recipes DROP COLUMN roles.
    id: '0095_login_recipe_roles',
    sql: 'ALTER TABLE roadmap_login_recipes ADD COLUMN roles TEXT;',
  },
  {
    // The skill a learned project skill is a revision of (learning/trajectorySkills.ts): once trusted it stands in for
    // that skill in its project (skills.ts select), and steps aside when muted or turned off. NULL: a skill of its own.
    // Undo: ALTER TABLE skills DROP COLUMN revises_skill_id.
    id: '0096_skill_revises',
    sql: 'ALTER TABLE skills ADD COLUMN revises_skill_id TEXT;',
  },
  {
    // What a Hub idea is for the product (hubSuggestionPrompts.ts IDEA_KINDS) and the feature it extends. NULL kind: an
    // idea from before, which is no longer shown.
    // Undo: ALTER TABLE hub_suggestions DROP COLUMN kind; ALTER TABLE hub_suggestions DROP COLUMN feature.
    id: '0097_hub_idea_kind',
    sql: `
      ALTER TABLE hub_suggestions ADD COLUMN kind TEXT CHECK (kind IN ('new_feature', 'extends_feature'));
      ALTER TABLE hub_suggestions ADD COLUMN feature TEXT;
    `,
  },
  {
    // The project lead's periodic review of the whole project (projectReview/): the review, its findings and what it
    // decided about the team's Hub ideas. Undo: DROP TABLE project_review_ideas; DROP TABLE project_review_findings; DROP TABLE project_reviews.
    id: '0098_project_reviews',
    sql: `
      CREATE TABLE project_reviews (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
        commit_sha TEXT NOT NULL,
        tree TEXT NOT NULL,
        verdict TEXT CHECK (verdict IN ('on_track', 'at_risk', 'off_track')),
        summary TEXT NOT NULL DEFAULT '',
        error TEXT,
        journeys TEXT NOT NULL DEFAULT '[]',
        started_by TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX project_reviews_project ON project_reviews (project_id, started_at);
      CREATE UNIQUE INDEX project_reviews_running ON project_reviews (project_id) WHERE status = 'running';
      CREATE TABLE project_review_findings (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        review_id TEXT NOT NULL REFERENCES project_reviews(id),
        kind TEXT NOT NULL CHECK (kind IN ('missing', 'drifted', 'unusable', 'heading_wrong')),
        impact TEXT NOT NULL CHECK (impact IN ('blocks_goal', 'hurts_goal')),
        certainty TEXT NOT NULL CHECK (certainty IN ('certain', 'unsure')),
        next TEXT NOT NULL CHECK (next IN ('fix', 'add_part', 'ask_owner')),
        owner_field TEXT NOT NULL,
        title TEXT NOT NULL,
        what TEXT NOT NULL,
        consequence TEXT NOT NULL,
        evidence TEXT NOT NULL,
        evidence_hash TEXT NOT NULL,
        roadmap_item_id TEXT,
        question TEXT,
        options TEXT NOT NULL DEFAULT '[]',
        as_is INTEGER,
        journey TEXT,
        proven INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL CHECK (state IN ('open', 'in_work', 'resolved', 'dismissed')),
        dismiss_reason TEXT,
        task_id TEXT,
        conversation_id TEXT,
        idea_id TEXT,
        auto_tried INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX project_review_findings_project ON project_review_findings (project_id, state);
      CREATE INDEX project_review_findings_task ON project_review_findings (task_id) WHERE task_id IS NOT NULL;
      CREATE TABLE project_review_ideas (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        review_id TEXT NOT NULL REFERENCES project_reviews(id),
        suggestion_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        kind TEXT NOT NULL,
        feature TEXT,
        title TEXT NOT NULL,
        why TEXT NOT NULL,
        prompt TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('build', 'later', 'reject', 'ask')),
        value INTEGER NOT NULL,
        effort TEXT NOT NULL CHECK (effort IN ('small', 'medium', 'large')),
        confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
        reason TEXT NOT NULL,
        against TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('open', 'building', 'dismissed')),
        roadmap_item_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX project_review_ideas_project ON project_review_ideas (project_id, review_id);
    `,
  },
  {
    // Files given in the New Project discussion, before any project exists. The bytes are already where a project's
    // attachments are (attachments.ts); creating the project moves the row into attachments.
    // Undo: DROP TABLE intake_attachments.
    id: '0099_intake_attachments',
    sql: `
      CREATE TABLE intake_attachments (
        id TEXT PRIMARY KEY,
        intake_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('image', 'pdf', 'document', 'text', 'file')),
        text_chars INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX intake_attachments_intake ON intake_attachments (intake_id);
    `,
  },
  {
    // Separate passkeys: an older build must never treat an invited person as the owner.
    // Keep this table on rollback. Close pending invites before running an older host.
    id: '0100_workspace_members',
    sql: `
      CREATE TABLE workspace_members (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        name TEXT NOT NULL,
        project_ids TEXT NOT NULL,
        device_key TEXT,
        credential_id TEXT UNIQUE,
        credential_key TEXT,
        credential_counter INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX workspace_members_active ON workspace_members(workspace, revoked_at);
      CREATE TRIGGER workspace_pairing_guard BEFORE UPDATE OF state ON phone_pairings
        WHEN NEW.state = 'done' AND NEW.id LIKE 'member:%' AND NEW.device_id IS NOT NEW.id
        BEGIN SELECT RAISE(ABORT, 'member_pairing'); END;
    `,
  },
  {
    // `take_down` joins the plan kinds; SQLite changes a CHECK only by making the table again. Every row is kept.
    // Recovery: an older build reads these rows too, and has no plan kind of that name to make.
    id: '0101_take_down_plans',
    foreignKeysOff: true,
    sql: `
      CREATE TABLE deployment_plans_new (
        id TEXT PRIMARY KEY,
        target_id TEXT NOT NULL REFERENCES deployment_targets(id),
        kind TEXT NOT NULL CHECK (kind IN ('publish', 'rollback', 'bootstrap', 'dns', 'settings', 'take_down')),
        source_revision TEXT NOT NULL,
        artifact_hash TEXT NOT NULL,
        steps TEXT NOT NULL,
        resource_diff TEXT NOT NULL,
        dns_diff TEXT NOT NULL,
        quote_refs TEXT NOT NULL,
        migration_plan TEXT,
        rollback_plan TEXT NOT NULL,
        cost TEXT NOT NULL,
        risks TEXT NOT NULL,
        plan_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('awaiting_approval', 'approved', 'used', 'superseded', 'expired')),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO deployment_plans_new (id, target_id, kind, source_revision, artifact_hash, steps, resource_diff, dns_diff, quote_refs,
          migration_plan, rollback_plan, cost, risks, plan_hash, state, expires_at, created_at)
        SELECT id, target_id, kind, source_revision, artifact_hash, steps, resource_diff, dns_diff, quote_refs,
          migration_plan, rollback_plan, cost, risks, plan_hash, state, expires_at, created_at FROM deployment_plans ORDER BY rowid;
      DROP TABLE deployment_plans;
      ALTER TABLE deployment_plans_new RENAME TO deployment_plans;
      CREATE INDEX deployment_plans_target ON deployment_plans (target_id, created_at);
    `,
  },
  {
    // Reviewers of one task each run its app at the same time: slot 0 is the target's own environment, the
    // others are previews beside it. Recovery: an older build reads and writes slot 0 rows as before.
    id: '0102_launch_slots',
    sql: `
      ALTER TABLE launch_environments ADD COLUMN slot INTEGER NOT NULL DEFAULT 0;
      DROP INDEX launch_env_target;
      CREATE UNIQUE INDEX launch_env_target ON launch_environments(project_id, COALESCE(work_item_id, ''), slot);
    `,
  },
];
