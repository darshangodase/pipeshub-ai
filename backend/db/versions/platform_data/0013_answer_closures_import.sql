-- docstore-migrate copies the answer closures (conversation_0007) with the import login, as platform_data_0002 lets it copy every other
-- document-store table: the row policy for that role and the privileges a copy, a catch-up and a rollback need on this one table.
SELECT kernel.grant_import_access('conversation.answer_closures');
GRANT SELECT, INSERT, UPDATE, DELETE ON conversation.answer_closures TO pipeshub_import;
