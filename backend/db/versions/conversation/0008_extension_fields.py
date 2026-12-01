"""conversation: the fields a build's own schema adds to a chat or a message (ext), and a chat's share rows and members as reads see them"""
from alembic import op
from db.lib.run_sql import run_sql

revision = "conversation_0008"
down_revision = "conversation_0007"
branch_labels = None
depends_on = None
older_code_compatible = ("adds a column with a constant default to two tables, which older code never names (its inserts take "
                         "the default), and a function and a view older code never reads")


def upgrade():
    run_sql(__file__)


def downgrade():
    op.execute("DROP VIEW conversation.session_members")
    op.execute("DROP FUNCTION conversation.share_rows(text, text)")
    op.execute("ALTER TABLE conversation.chat_messages DROP COLUMN ext")
    op.execute("ALTER TABLE conversation.chat_sessions DROP COLUMN ext")
