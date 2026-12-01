-- The fields a build's own schema adds to a project, kept as JSON so a build needs no column of its own for them (a date
-- is {"$date": "<ISO>"}, an id its hex string). The default build adds none: its rows hold {}.
ALTER TABLE content.projects ADD COLUMN ext jsonb NOT NULL DEFAULT '{}'::jsonb;
