-- Product feedback: a setting of the Books, off by default. The Books send
-- nothing to buildplusbooks.com while it is off: the browser app shows no
-- Feedback dialog, and the page CSP allows no connection to the feedback
-- inbox. Only an owner changes it. See src/core.ts and docs/guide.md.
ALTER TABLE books ADD COLUMN product_feedback INTEGER NOT NULL DEFAULT 0 CHECK (product_feedback IN (0, 1));
