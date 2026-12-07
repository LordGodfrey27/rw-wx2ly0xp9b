-- India News vs International News: foreign outlets' reports form their own stories, never merged with Indian ones.
ALTER TABLE feed_source ADD COLUMN scope TEXT NOT NULL DEFAULT 'india';
ALTER TABLE news_event ADD COLUMN scope TEXT NOT NULL DEFAULT 'india';
CREATE INDEX IF NOT EXISTS news_event_scope ON news_event(scope, last_article_at);
