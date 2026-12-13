---
name: syncing-upstream
description: Use when JLK's MailFlow fork has to catch up with upstream maathimself/mailflow — the weekly scheduled sync, or by hand: tags what JLK merged into feat/archive-by-year, fast-forwards the fork's main, merges upstream into a sync PR, and replaces one of JLK's features only together with a migration of his data.
---

# Syncing the fork with upstream

JLK runs MailFlow from his fork. This skill keeps the fork's code current with upstream. It does
no changelog research: the StorageBaby image run (Mondays 03:00) reads upstream's changelog and
bumps the host to the newest fork image. Nobody watches a scheduled run: do not ask questions,
decide by the rules below, and put anything undecided into the PR body and the final report.

JLK approved (2026-12-13) that this skill pushes tags and branches to `janlucaklees/mailflow` and
opens PRs there unattended, and that **his merge into `feat/archive-by-year` is his approval to
tag it**.

## The fork

| Thing                  | Where                                                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| clone                  | `/home/jlk/Projects/mailflow` (the scheduled task's folder), remotes `origin` = `janlucaklees/mailflow`, `upstream` = `maathimself/mailflow` |
| JLK's changes          | `feat/archive-by-year`; the list is always `git log --no-merges upstream/main..origin/feat/archive-by-year`                              |
| fork's `main`          | a mirror of `upstream/main`, fast-forward only                                                                                          |
| this skill             | `fork-tooling` (no MailFlow code), changed only through a PR against it                                                                  |
| design notes           | `/home/jlk/Projects/mailflow-notes/`, read only, never copied into the fork                                                             |
| checks                 | `mise` tasks in the untracked `mise.toml` of the clone; everything runs in Docker (node:22, postgres:16-alpine)                          |
| images                 | a tag `v<upstream version>-archive.<N>` makes `publish.yml` build `ghcr.io/janlucaklees/mailflow-{backend,frontend}:<version>-archive.<N>` |

Upstream comes in by **merge**, never rebase. Nothing is ever force-pushed.

## Only these commands

The clone's `.claude/settings.local.json` (git-ignored, section "The allowlist" below is its
source) permits exactly these; anything else stops a scheduled run. No helper scripts, no temp
folders, no curl or web fetches, never read a `.env`, never call docker or npm yourself.

- In `/home/jlk/Projects/mailflow`: `git fetch --multiple --tags origin upstream`,
  `git worktree add .sync-worktree <ref>`, `git worktree remove .sync-worktree --force`,
  `git worktree list`, `git push origin upstream/main:refs/heads/main`,
  `git tag v<base>-archive.<N> origin/feat/archive-by-year`, `git push origin v<base>-archive.<N>`,
  `cp /home/jlk/Projects/mailflow/mise.toml /home/jlk/Projects/mailflow/.sync-worktree/mise.toml`,
  `git show origin/fork-tooling:<path>`, `git worktree add .skill-worktree origin/fork-tooling`,
  `git worktree remove .skill-worktree --force`.
- `cd /home/jlk/Projects/mailflow/.sync-worktree`, `cd /home/jlk/Projects/mailflow/.skill-worktree`
  and `cd /home/jlk/Projects/mailflow`, one per call, never chained.
- In `.skill-worktree`: `git switch -c tooling/skill-feedback-<YYYY-MM-DD>`,
  `git switch tooling/skill-feedback-<date>`, `git add -f .claude/skills/syncing-upstream/SKILL.md`,
  `git commit …`, `git push -u origin tooling/skill-feedback-<date>`,
  `git push origin tooling/skill-feedback-<date>`.
- In the worktree: `git status`, `git log …`, `git diff …`, `git show …`, `git merge-base …`,
  `git rev-parse …`, `git tag -l …`, `git tag --contains …`,
  `git switch --detach origin/feat/archive-by-year`, `git switch -c sync/<name>`,
  `git switch sync/<name>`, `git merge upstream/main …`, `git add …`, `git commit …`,
  `git push -u origin sync/<name>`, `git push origin sync/<name>`, `mise trust`,
  `mise run install`, `mise run check`, `mise run db-down`.
- GitHub, always with `-R`: `gh pr list -R janlucaklees/mailflow …`,
  `gh pr view <n> -R janlucaklees/mailflow …`, `gh pr create -R janlucaklees/mailflow …`,
  `gh pr edit <n> -R janlucaklees/mailflow …`, `gh run list -R janlucaklees/mailflow …`,
  `gh run watch <id> -R janlucaklees/mailflow --exit-status`, and for upstream information only
  `gh api repos/maathimself/mailflow/…` (releases, commits, pulls).
- Read and Edit only inside `/home/jlk/Projects/mailflow/.sync-worktree/` and
  `/home/jlk/Projects/mailflow/.skill-worktree/`; Read in `/home/jlk/Projects/mailflow-notes/`.

## When a command fails

Do not check the commands in advance. Only when a listed command fails because something it
relies on moved (an upstream API path, a mise task, a workflow name), find what replaced it, but
**do not use the replacement in this run**: stop that step and record the old command, the error
and the proposed replacement as skill feedback (below). Everything that does not depend on the
failed step still runs.

## Skill feedback

Anything this run learned that should change this skill is skill feedback: a failed command and
its replacement, a step that was unclear or wrong, a rule that did not fit what happened. Only
concrete changes, no impressions.

- Every report ends with a section `Skill feedback`: one line per change, or `None.`
- When there is any, step 7 opens **one separate PR** that makes those changes to this file,
  apart from the sync PR so JLK can merge updates and skill changes independently: worktree
  `.skill-worktree` from `origin/fork-tooling`, branch `tooling/skill-feedback-<YYYY-MM-DD>`,
  base `fork-tooling`, title `docs: syncing-upstream feedback <YYYY-MM-DD>`. The PR body's
  `## For you` names each change and what in this run caused it. If an open PR on a
  `tooling/skill-feedback-*` branch exists, add to that one instead.
- A change to the command list changes the allowlist block at the end of this file in the same
  PR, and the PR's `## For you` then says: after merging, copy the block into
  `/home/jlk/Projects/mailflow/.claude/settings.local.json`. The run never writes that file.
- The feedback PR changes only this skill, never the run's own behaviour in the same run.

## Rules

- Never work in the clone's own working tree; all work happens in `.sync-worktree` (and
  `.skill-worktree` for skill feedback). Remove both at the end, also when a step failed.
- Never push to `feat/archive-by-year`, `fork-tooling` or a tag that exists; never merge a PR,
  never enable auto-merge, never open anything against `maathimself/mailflow`.
- Everything this skill writes is in English: commits, PR texts, the report. Every PR body starts with a short section
  `## For you`: what JLK has to look at. Commit messages end with
  `Co-Authored-By: Claude <noreply@anthropic.com>`; PR bodies end with
  `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

## Does JLK need to act?

The one question that decides how a change is delivered. Everything the agent can do by itself is
ordinary work and goes into the normal sync PR, even when it is technically breaking: a conflict
resolved with confidence, an adapted call site, a renamed setting carried along, a migration
upstream ships itself. JLK is only called in when he has to do or decide something:

- removing one of his own changes, which always comes with a migration of his data (step 5);
- a conflict you cannot resolve with confidence;
- a red check;
- a feature decision: upstream changes or drops behaviour his changes or his use rely on;
- a step with no way back that the merge does not already cover.

`## For you` lists exactly these cases, one line each. When there are none it says
`Nothing to do: merge when you like.` and nothing else; resolved conflicts and mechanical
adaptations go into the body below it, not into `## For you`.

## Steps

### 0. Prepare

`git fetch --multiple --tags origin upstream`. A leftover `.sync-worktree` in `git worktree list`
is removed. `git worktree add .sync-worktree origin/feat/archive-by-year`, copy `mise.toml` in,
`cd` into the worktree, `mise trust`.

### 1. Tag what JLK merged

Find the newest tag matching `v*-archive.*` (version order). If `origin/feat/archive-by-year`
holds commits that tag does not:

- base = `version` in `backend/package.json` at `origin/feat/archive-by-year`; N = 1 + the
  highest N among existing `v<base>-archive.*` tags, else 1.
- In the worktree (it is at that commit): `mise run install`, `mise run check`,
  `mise run db-down`. Red → no tag, report why.
- Green → tag and push it from `/home/jlk/Projects/mailflow`, then
  `gh run list -R janlucaklees/mailflow --workflow publish.yml --limit 3` and
  `gh run watch <id> -R janlucaklees/mailflow --exit-status`. Report whether it published. A tag
  is never deleted or moved, even a failed one: a fix gets the next N.

Nothing new → skip.

### 2. Keep the fork's main current

`git push origin upstream/main:refs/heads/main`. It is a fast-forward; if refused, leave it and
report it.

### 3. Anything new upstream?

`upstream/main` already an ancestor of `origin/feat/archive-by-year` → go to step 7.
An open PR from an earlier run (head `sync/upstream-*`, base `feat/archive-by-year`) → `git switch`
to it and continue there, updating its title and body later. Otherwise
`git switch -c sync/upstream-<YYYY-MM-DD>`.

### 4. Merge upstream

`git merge upstream/main`, a normal merge commit. Resolve conflicts so that both upstream's change
and JLK's behaviour survive. Record every conflicted file, what each side did and how it was
resolved. A conflict you cannot resolve with confidence: finish the merge as best you can and make
the PR a draft (step 6).

Migrations: both sides number files in `backend/migrations/`. Two files with the same number are
how the fork already lives (`0081_*` twice); never renumber an applied migration of either side,
because the host has run it.

### 5. Did upstream build one of JLK's features itself?

For each of JLK's changes, read the new upstream commits (`git log`/`git show` since the previous
merge base, `gh api repos/maathimself/mailflow/releases`) and decide whether upstream now offers
the same user-facing capability in its own way, even if named or stored differently.

If yes, JLK's version goes, but **without a cut**: his settings and stored data must carry over
seamlessly into upstream's implementation.

- The sync PR keeps JLK's implementation in place; it keeps working as before.
- A **separate draft PR**, branch `sync/replace-<feature>-<YYYY-MM-DD>` from the pushed sync
  branch, base `feat/archive-by-year` (its body says: merge after the sync PR), removes JLK's
  implementation and adds a migration in `backend/migrations/` that converts his data into
  upstream's form: per-account settings, folder mappings, rule and GTD targets, anything his
  feature wrote. Every value is mapped; a value with no upstream equivalent is named, never dropped
  silently. Old columns or tables are dropped only in a migration that copied their data first.
- Its `## For you` leads with: which feature upstream replaced (upstream commit/PR links), what
  upstream does differently, the exact old → new mapping of every setting, and what behaves
  differently afterwards.
- No faithful migration possible, or upstream covers only part of the feature → no removal PR.
  The finding goes into the sync PR's `## For you`, and JLK's implementation stays.

### 6. Check and open the PR(s)

`mise run install`, `mise run check`, `mise run db-down` on each branch.

- Sync PR, base `feat/archive-by-year`, title `chore: merge upstream <upstream version>`. A
  regular PR unless the check is red or a conflict is unsure; then a draft whose `## For you` leads
  with the reason.
- Body: `## For you` (only the cases of "Does JLK need to act?", with the link to any removal PR),
  then what came in from upstream in one or two lines, every conflict and how it was resolved,
  every mechanical adaptation, the upstream versions covered and the upstream commits/PRs merged.
- `git push -u origin <branch>`, network errors retried up to 4 times.

### 7. Clean up and report

If there is skill feedback, open or update its PR (section "Skill feedback"). Then
`cd /home/jlk/Projects/mailflow`, `git worktree remove .sync-worktree --force` and, if created,
`git worktree remove .skill-worktree --force`. Final message in English, short: what was tagged
and whether its image published, whether `main` moved, the sync PR link and state (regular or
draft and why), any replaced feature and its removal PR, anything blocked, and the section
`Skill feedback` with the link to its PR.

## The allowlist

Source of `/home/jlk/Projects/mailflow/.claude/settings.local.json` (git-ignored via
`.git/info/exclude`). A change to the command list above changes this block and that file
together.

```json
{
  "permissions": {
    "allow": [
      "Bash(git fetch --multiple --tags origin upstream)",
      "Bash(git worktree add .sync-worktree *)",
      "Bash(git worktree remove .sync-worktree*)",
      "Bash(git worktree list)",
      "Bash(git worktree add .skill-worktree origin/fork-tooling)",
      "Bash(git worktree remove .skill-worktree*)",
      "Bash(cd /home/jlk/Projects/mailflow/.skill-worktree)",
      "Bash(git switch -c tooling/skill-feedback-*)",
      "Bash(git switch tooling/skill-feedback-*)",
      "Bash(git add -f .claude/skills/syncing-upstream/SKILL.md)",
      "Bash(git push -u origin tooling/skill-feedback-*)",
      "Bash(git push origin tooling/skill-feedback-*)",
      "Bash(git show origin/fork-tooling:*)",
      "Bash(cd /home/jlk/Projects/mailflow/.sync-worktree)",
      "Bash(cd /home/jlk/Projects/mailflow)",
      "Bash(cp /home/jlk/Projects/mailflow/mise.toml /home/jlk/Projects/mailflow/.sync-worktree/mise.toml)",
      "Bash(git status*)",
      "Bash(git log *)",
      "Bash(git diff *)",
      "Bash(git show *)",
      "Bash(git merge-base *)",
      "Bash(git rev-parse *)",
      "Bash(git tag -l *)",
      "Bash(git tag --contains *)",
      "Bash(git switch -c sync/*)",
      "Bash(git switch sync/*)",
      "Bash(git switch --detach origin/feat/archive-by-year)",
      "Bash(git merge upstream/main*)",
      "Bash(git add *)",
      "Bash(git commit *)",
      "Bash(git tag v*-archive.* origin/feat/archive-by-year)",
      "Bash(git push origin v*-archive.*)",
      "Bash(git push -u origin sync/*)",
      "Bash(git push origin sync/*)",
      "Bash(git push origin upstream/main:refs/heads/main)",
      "Bash(mise trust)",
      "Bash(mise run install)",
      "Bash(mise run check)",
      "Bash(mise run db-down)",
      "Bash(gh pr list -R janlucaklees/mailflow *)",
      "Bash(gh pr view * -R janlucaklees/mailflow*)",
      "Bash(gh pr create -R janlucaklees/mailflow *)",
      "Bash(gh pr edit * -R janlucaklees/mailflow *)",
      "Bash(gh run list -R janlucaklees/mailflow *)",
      "Bash(gh run watch * -R janlucaklees/mailflow --exit-status)",
      "Bash(gh api repos/maathimself/mailflow/*)",
      "Read(//home/jlk/Projects/mailflow/.sync-worktree/**)",
      "Edit(//home/jlk/Projects/mailflow/.sync-worktree/**)",
      "Read(//home/jlk/Projects/mailflow/.skill-worktree/**)",
      "Edit(//home/jlk/Projects/mailflow/.skill-worktree/**)",
      "Read(//home/jlk/Projects/mailflow-notes/**)"
    ],
    "deny": [
      "Read(**/.env)",
      "Read(**/.env.*)",
      "Read(**/*.sops.yaml)",
      "Bash(sops *)",
      "Bash(docker *)",
      "Bash(npm *)",
      "Bash(npx *)",
      "Bash(git push *--force*)",
      "Bash(git push * -f*)",
      "Bash(git push *+*)",
      "Bash(git push origin feat/*)",
      "Bash(git push origin fork-tooling*)",
      "Bash(git push origin --delete*)",
      "Bash(git tag -d*)",
      "Bash(git tag -f*)",
      "Bash(git rebase*)",
      "Bash(git reset --hard*)",
      "Bash(gh pr merge*)",
      "Bash(gh * -R maathimself/*)",
      "Bash(gh repo *)",
      "Bash(gh release *)"
    ]
  }
}
```
