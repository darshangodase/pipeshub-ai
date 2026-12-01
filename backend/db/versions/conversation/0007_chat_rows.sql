-- What a chat's rows carry for readers that follow a chat: a change stamp per chat (rev) and per row (change_rev), so a reader
-- holding a stamp can ask for what changed after it; who asked each turn and which question an answer answers (author_user_id, requested_by,
-- in_reply_to); a removed row kept, emptied, as a marker (removed_at, removed_by); who asked the run that left the chat failed
-- (failed_run_by); when a chat last became visible to its project (project_visible_at); and the answer's extras
-- (answer_match_type, unavailable_tools). The run that wrote a row and an error's code stay in `harness` (conversation_0003).
-- Nullable or with a constant default: existing rows read as written before these fields existed, and an older build's
-- inserts and updates keep working.
ALTER TABLE conversation.chat_sessions
  ADD COLUMN rev int NOT NULL DEFAULT 0,
  ADD COLUMN failed_run_by conversation.oid24,
  ADD COLUMN project_visible_at timestamptz;
ALTER TABLE conversation.chat_messages
  ADD COLUMN change_rev int,
  ADD COLUMN removed_at timestamptz,
  ADD COLUMN removed_by conversation.oid24,
  ADD COLUMN author_user_id conversation.oid24,
  ADD COLUMN requested_by conversation.oid24,
  ADD COLUMN in_reply_to conversation.oid24,
  ADD COLUMN answer_match_type text,
  ADD COLUMN unavailable_tools jsonb;

-- The reader check's closure of one answer version, by `rowId@ver` (id): what a reader must pass to see that version as an
-- earlier answer of another. Never returned to a client; removed with its chat.
CREATE TABLE conversation.answer_closures (
  org_id text NOT NULL,
  id text COLLATE "C" NOT NULL,
  session_id conversation.oid24,
  row_id text NOT NULL,
  ver text NOT NULL,
  rev int NOT NULL,
  self jsonb,
  add jsonb,
  chain jsonb,
  folded jsonb,
  size int NOT NULL,
  spans jsonb,
  pub jsonb,
  shares jsonb,
  digest text NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE INDEX answer_closures_by_session ON conversation.answer_closures (org_id, session_id);
SELECT kernel.apply_rls('conversation.answer_closures', 'org', p_jobs => true);
-- The copy of an existing install (docstore-migrate) writes it with the import login: platform_data_0013 grants that.
GRANT SELECT, INSERT, UPDATE, DELETE ON conversation.answer_closures TO pipeshub_node, pipeshub_jobs;
