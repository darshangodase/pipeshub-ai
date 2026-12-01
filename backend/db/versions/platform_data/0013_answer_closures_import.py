"""platform data: the import login may copy the answer closures, and a change to one is logged for the reverse follower (docstore-migrate)"""
from alembic import op
from db.lib.run_sql import run_sql

revision = "platform_data_0013"
down_revision = "platform_data_0012"
branch_labels = None
# As platform_data_0002 and 0003 for the tables they name: the table is conversation_0007's, so the conversation branch depends on
# nothing of this one, and a downgrade of every branch takes this revision down before the table's.
depends_on = ("conversation_0007",)
older_code_compatible = ("adds the import role's policy and privileges on one table and the change-log trigger on it; no table, column or "
                         "function changes, and no application role changes")


def upgrade():
    run_sql(__file__)
    # As every copied table (platform_data_0003): the reverse follower writes a changed closure back to MongoDB after a move.
    op.execute("CREATE TRIGGER docstore_change_log AFTER INSERT OR UPDATE OR DELETE ON conversation.answer_closures "
               "FOR EACH ROW EXECUTE FUNCTION platform.docstore_log_change('id', 'conversation.answer_closures')")


def downgrade():
    op.execute("DROP TRIGGER IF EXISTS docstore_change_log ON conversation.answer_closures")
    op.execute("DROP POLICY IF EXISTS import_all ON conversation.answer_closures")
    op.execute("UPDATE kernel.rls_registry SET import_access = false WHERE rel = 'conversation.answer_closures'::regclass")
    op.execute("REVOKE ALL ON conversation.answer_closures FROM pipeshub_import")
