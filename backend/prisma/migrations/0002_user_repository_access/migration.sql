-- Per-user repository visibility inside a GitHub App installation.
-- Existing links stay unrestricted until the user next signs in or refreshes.
ALTER TABLE "user_installations"
  ADD COLUMN "restricted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "githubRepoIds" BIGINT[] DEFAULT ARRAY[]::BIGINT[];
