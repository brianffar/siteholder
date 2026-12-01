-- Run once on a database created before labels existed (Dojostudio support, December 2026).
-- New databases get these columns from schema.sql and don't need this file.
ALTER TABLE campaigns ADD COLUMN label TEXT NOT NULL DEFAULT 'sh';
ALTER TABLE recipients ADD COLUMN dojo_status TEXT NOT NULL DEFAULT '';
ALTER TABLE sheet_writes ADD COLUMN col TEXT NOT NULL DEFAULT 'D';
