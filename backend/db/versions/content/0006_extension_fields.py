"""content: the fields a build's own schema adds to a project (ext)"""
from alembic import op
from db.lib.run_sql import run_sql

revision = "content_0006"
down_revision = "content_0005"
branch_labels = None
depends_on = None
older_code_compatible = "adds a column with a constant default, which older code never names (its inserts take the default)"


def upgrade():
    run_sql(__file__)


def downgrade():
    op.execute("ALTER TABLE content.projects DROP COLUMN ext")
