"""conversation: change stamps, authorship, runs and removal markers on a chat's rows, and the answer closures table"""
from alembic import op
from db.lib.run_sql import run_sql

revision = "conversation_0007"
down_revision = "conversation_0006"
branch_labels = None
# The new table's import access and change-log trigger come with platform_data_0013, which depends on this revision (as
# platform_data_0002 and 0003 do for the tables they name), so this branch depends on nothing of platform_data's.
depends_on = None
older_code_compatible = ("adds nullable columns and one with a constant default, and a table older code never names; its inserts and "
                         "updates use the defaults, and a row a newer build removed reads there as an empty message")


def upgrade():
    run_sql(__file__)


def downgrade():
    op.execute("DELETE FROM kernel.rls_registry WHERE rel = 'conversation.answer_closures'::regclass")
    op.execute("DROP TABLE conversation.answer_closures")
    op.execute("ALTER TABLE conversation.chat_messages DROP COLUMN unavailable_tools, "
               "DROP COLUMN answer_match_type, DROP COLUMN in_reply_to, DROP COLUMN requested_by, "
               "DROP COLUMN author_user_id, DROP COLUMN removed_by, DROP COLUMN removed_at, DROP COLUMN change_rev")
    op.execute("ALTER TABLE conversation.chat_sessions DROP COLUMN project_visible_at, DROP COLUMN failed_run_by, DROP COLUMN rev")
