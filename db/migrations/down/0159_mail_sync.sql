-- The mirror is a cache of Gmail, so rolling back drops it and the next start rebuilds it from Gmail.
DROP TABLE dbo.mail_files;
DROP SEQUENCE dbo.mail_file_access;
DROP TABLE dbo.mail_changes;
DROP TABLE dbo.mail_search;
DROP TABLE dbo.mail_labels;
DROP TABLE dbo.mail_drafts;
DROP TABLE dbo.mail_messages;
DROP TABLE dbo.mail_thread_labels;
DROP TABLE dbo.mail_threads;
DROP TABLE dbo.mail_sync_state;
