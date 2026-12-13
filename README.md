# fork-tooling

Personal tooling for this fork of [MailFlow](https://github.com/maathimself/mailflow). This branch
holds no MailFlow code and is never merged anywhere: it is the base branch for skills and notes
that keep the fork running, the way `master` is in a normal repository.

- `.claude/skills/syncing-upstream/` — the weekly job that brings upstream into
  `feat/archive-by-year`, tags fork releases and keeps `main` current.

Changes come in through a pull request against this branch. A scheduled task reads the skill
from `origin/fork-tooling`, so what is merged here is what runs next.
