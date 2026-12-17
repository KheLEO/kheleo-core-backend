ALTER TABLE "users" ADD COLUMN "github_subject" UUID;
CREATE UNIQUE INDEX "users_github_subject_key" ON "users"("github_subject");
