---
name: syncing-upstream
description: Use when JLK's MailFlow fork has to catch up with upstream maathimself/mailflow — the weekly scheduled sync, or by hand: tags what JLK merged into main, merges upstream/main into main through a sync PR, and replaces one of JLK's features only together with a migration of his data. Every run also checks which of JLK's changes could become plugins.
---

# Syncing the fork with upstream

JLK runs MailFlow from his own fork and maintains it himself; nothing is submitted upstream. This
skill keeps the fork's code current with upstream. It does no changelog research: the StorageBaby
image run (Mondays 03:00) reads upstream's changelog. **A tag goes live by itself:** it moves the
images' `latest`, which the host follows in its nightly update.
Nobody watches a scheduled run: do not ask questions, decide by the rules below, and put anything
undecided into the PR body and the final report.

JLK approved (2026-12-13) that this skill pushes tags and branches to `janlucaklees/mailflow` and
opens PRs there unattended, and that **his merge into `main` is his approval to tag it**.

## The fork

| Thing         | Where                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| clone         | `/home/jlk/Projects/mailflow` (the scheduled task's folder), remotes `origin` = `janlucaklees/mailflow`, `upstream` = `maathimself/mailflow` |
| JLK's branch  | `main` — upstream's name, kept for now (his other repositories use `master`). Everything lives here, changes come in through PRs            |
| JLK's changes | `git log --no-merges upstream/main..origin/main`, minus this tooling (`.claude/`, `mise.toml`)                                               |
| this skill    | `.claude/skills/syncing-upstream/SKILL.md` on `main`; the run always reads it from `origin/main`                                             |
| allowlist     | `.claude/settings.json` on `main`; it applies to every Claude session in the clone, so it changes only through a reviewed PR                  |
| checks        | GitHub CI (`ci.yml`, on every PR to `main` and every push to `main`) is the only check this skill uses; it never runs `mise` checks locally  |
| images        | a tag `v<upstream version>-archive.<N>` makes `publish.yml` build `ghcr.io/janlucaklees/mailflow-{backend,frontend}:<version>-archive.<N>` and move `latest` |
| design notes  | `/home/jlk/Projects/mailflow-notes/`, read only, never copied into the fork                                                                   |

Upstream comes in by **merge**, never rebase. Nothing is ever force-pushed.

## Only these commands

`.claude/settings.json` permits exactly these; anything else stops a scheduled run. No helper
scripts, no temp folders, no pipes or output filtering (`| grep`, `| tail`, redirects), no curl or
web fetches, never read a `.env`, never call docker, npm or `mise` yourself: checks are GitHub's.

- In `/home/jlk/Projects/mailflow`: `git fetch --multiple --tags origin upstream`,
  `git worktree add .sync-worktree origin/main`, `git worktree add .skill-worktree origin/main`,
  `git worktree remove .sync-worktree --force`, `git worktree remove .skill-worktree --force`,
  `git worktree list`, `git show origin/main:<path>`, `git tag v<base>-archive.<N> origin/main`,
  `git push origin v<base>-archive.<N>`.
- `cd /home/jlk/Projects/mailflow/.sync-worktree`, `cd /home/jlk/Projects/mailflow/.skill-worktree`
  and `cd /home/jlk/Projects/mailflow`, one per call, never chained.
- In `.sync-worktree`: `git status`, `git log …`, `git diff …`, `git show …`, `git merge-base …`,
  `git rev-parse …`, `git tag -l …`, `git tag --contains …`, `git switch -c sync/<name>`,
  `git switch sync/<name>`, `git merge upstream/main …`, `git add …`, `git commit …`,
  `git push -u origin sync/<name>`, `git push origin sync/<name>`.
- In `.skill-worktree`: `git switch -c tooling/skill-feedback-<YYYY-MM-DD>`,
  `git switch tooling/skill-feedback-<date>`, `git add .claude/skills/syncing-upstream/SKILL.md`,
  `git add .claude/settings.json`, `git commit …`, `git push -u origin tooling/skill-feedback-<date>`,
  `git push origin tooling/skill-feedback-<date>`.
- GitHub, always with `-R`: `gh pr list -R janlucaklees/mailflow …`,
  `gh pr view <n> -R janlucaklees/mailflow …`, `gh pr create -R janlucaklees/mailflow …`,
  `gh pr edit <n> -R janlucaklees/mailflow …`, `gh pr ready <n> -R janlucaklees/mailflow`,
  `gh pr checks <n> -R janlucaklees/mailflow --watch`, `gh run list -R janlucaklees/mailflow …`,
  `gh run watch <id> -R janlucaklees/mailflow --exit-status`,
  `gh run view <id> -R janlucaklees/mailflow --log-failed`, and for upstream information only
  `gh api repos/maathimself/mailflow/…` (releases, commits, pulls).
- Read and Edit only inside `/home/jlk/Projects/mailflow/.sync-worktree/` and
  `/home/jlk/Projects/mailflow/.skill-worktree/`; Read in `/home/jlk/Projects/mailflow-notes/`.

## When a command fails

Do not check the commands in advance. Only when a listed command fails because something it
relies on moved (an upstream API path, a CI workflow or job name), find what replaced it, but
**do not use the replacement in this run**: stop that step and record the old command, the error
and the proposed replacement as skill feedback (below). Everything that does not depend on the
failed step still runs.

## Skill feedback

Anything this run learned that should change this skill is skill feedback: a failed command and
its replacement, a step that was unclear or wrong, a rule that did not fit what happened. Only
concrete changes, no impressions.

- Every report ends with a section `Skill feedback`: one line per change, or `None.`
- When there is any, step 7 opens **one separate PR** that makes those changes, apart from the
  sync PR so JLK can merge updates and skill changes independently: worktree `.skill-worktree`
  from `origin/main`, branch `tooling/skill-feedback-<YYYY-MM-DD>`, base `main`, title
  `docs: syncing-upstream feedback <YYYY-MM-DD>`. Its `## For you` names each change and what in
  this run caused it. If an open PR on a `tooling/skill-feedback-*` branch exists, add to that one.
- A change to the command list changes `.claude/settings.json` in the same PR, rule for rule.
- The feedback PR never changes the run's own behaviour in the same run.

## Rules

- Never work in the clone's own working tree (JLK works there); all work happens in
  `.sync-worktree` and `.skill-worktree`. Remove both at the end, also when a step failed.
- Never push to `main` or to a tag that exists; never merge a PR, never enable auto-merge, never
  open anything against `maathimself/mailflow`.
- **Never push onto the branch of a merged or closed PR.** Before every push to a branch that has
  a PR, check `gh pr view <n> -R janlucaklees/mailflow --json state`; anything but `OPEN` means a
  new branch from `origin/main` and a new PR. GitHub does not reopen a merged PR, so a commit
  pushed there goes nowhere.
- Everything this skill writes is in English: commits, PR texts, the report. Every PR body starts
  with a short section `## For you` (see "Does JLK need to act?"). Commit messages end with
  `Co-Authored-By: Claude <noreply@anthropic.com>`; PR bodies end with
  `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

## Does JLK need to act?

The one question that decides how a change is delivered. Everything the agent can do by itself is
ordinary work and goes into the normal sync PR, even when it is technically breaking: a conflict
resolved with confidence, an adapted call site, a renamed setting carried along, a migration
upstream ships itself. JLK is only called in when he has to do or decide something:

- removing one of his own changes, which always comes with a migration of his data (step 4);
- a conflict you cannot resolve with confidence;
- a red check;
- a feature decision: upstream changes or drops behaviour his changes or his use rely on;
- one of JLK's changes can newly move into a plugin, fully or in part (step 5);
- a step with no way back that the merge does not already cover.

`## For you` lists exactly these cases, one line each. When there are none it says
`Nothing to do: merge when you like.` and nothing else; resolved conflicts and mechanical
adaptations go into the body below it, not into `## For you`.

## Steps

### 0. Prepare

`git fetch --multiple --tags origin upstream`. A leftover `.sync-worktree` or `.skill-worktree` in
`git worktree list` is removed. `git worktree add .sync-worktree origin/main`, `cd` into it.

### 1. Tag what JLK merged

Find the newest tag matching `v*-archive.*` (version order). If `origin/main` holds commits that
tag does not, and they change anything outside this tooling (`.claude/`, `mise.toml`; check with
`git diff --stat <tag> origin/main`), since a tooling-only change builds the same image:

- base = `version` in `backend/package.json` at `origin/main`; N = 1 + the highest N among
  existing `v<base>-archive.*` tags, else 1.
- CI for that commit: `gh run list -R janlucaklees/mailflow --workflow ci.yml --commit <sha of
  origin/main> --json databaseId,status,conclusion`; still running → `gh run watch <id> …`. Not
  `success`, or no run at all → no tag; report why (`gh run view <id> … --log-failed` for the
  failing step).
- Green → tag and push it from `/home/jlk/Projects/mailflow`, then
  `gh run list -R janlucaklees/mailflow --workflow publish.yml --limit 3` and
  `gh run watch <id> -R janlucaklees/mailflow --exit-status`. Report whether it published. A tag
  is never deleted or moved, even a failed one: a fix gets the next N.

Nothing new, or only tooling → skip.

### 2. Anything new upstream?

`upstream/main` already an ancestor of `origin/main` → skip steps 3 and 4,
do step 5 on `origin/main`, then go to step 7.
An open PR from an earlier run (head `sync/upstream-*`, base `main`) → `git switch` to it and
continue there, updating its title and body later. Otherwise
`git switch -c sync/upstream-<YYYY-MM-DD>`.

### 3. Merge upstream

`git merge upstream/main`, a normal merge commit. Resolve conflicts so that both upstream's change
and JLK's behaviour survive. Record every conflicted file, what each side did and how it was
resolved. A conflict you cannot resolve with confidence: finish the merge as best you can and make
the PR a draft (step 6).

Migrations: both sides number files in `backend/migrations/`. Two files with the same number are
how the fork already lives (`0081_*` twice); never renumber an applied migration of either side,
because the host has run it.

### 4. Did upstream build one of JLK's features itself?

For each of JLK's changes, read the new upstream commits (`git log`/`git show` since the previous
merge base, and per new upstream tag
`gh api repos/maathimself/mailflow/releases/tags/<tag> --jq .body`; the full releases list is too
long to read) and decide whether upstream now offers the same user-facing capability in its own
way, even if named or stored differently.

If yes, JLK's version goes, but **without a cut**: his settings and stored data must carry over
seamlessly into upstream's implementation.

- The sync PR keeps JLK's implementation in place; it keeps working as before.
- A **separate draft PR**, branch `sync/replace-<feature>-<YYYY-MM-DD>` from the pushed sync
  branch, base `main` (its body says: merge after the sync PR), removes JLK's implementation and
  adds a migration in `backend/migrations/` that converts his data into upstream's form:
  per-account settings, folder mappings, rule and GTD targets, anything his feature wrote. Every
  value is mapped; a value with no upstream equivalent is named, never dropped silently. Old
  columns or tables are dropped only in a migration that copied their data first.
- Its `## For you` leads with: which feature upstream replaced (upstream commit/PR links), what
  upstream does differently, the exact old → new mapping of every setting, and what behaves
  differently afterwards.
- No faithful migration possible, or upstream covers only part of the feature → no removal PR.
  The finding goes into the sync PR's `## For you`, and JLK's implementation stays.

### 5. Could JLK's changes be plugins by now?

Runs every time, also when upstream brought nothing new. The less the fork changes in core, the
fewer conflicts each merge brings. This step only assesses; it never moves code.

- How far the plugin system is: read `backend/src/plugins/README.md`, `backend/src/plugins/api.js`
  (all a plugin may import), `backend/src/plugins/registry.js`, `backend/src/plugins/gtd/index.js`
  (the reference plugin) and `frontend/src/plugins/registry.js` in the worktree. After a merge,
  `git log` on both `plugins/` folders since the previous merge base shows what is new.
- Go through JLK's changes (see "The fork"), grouped by feature, one verdict each:
  - **yes**: everything it needs is in `api.js`, the hooks and the frontend slots;
  - **partly**: name the part that can move and the part that stays in core;
  - **not yet**: name the exact missing capability, hook or slot;
  - **no**: it changes core behaviour itself, such as the IMAP engine's timing.
- A verdict rests on the code: name the capabilities, hooks and slots the feature would use. A
  plugin that would have to import past `api.js`, or lose behaviour or stored data, is not a
  **yes**. For **yes** and **partly**, add the rough effort and which data would have to migrate.
- Compare with the section `Plugin check` of the newest earlier sync PR that has one
  (`gh pr list -R janlucaklees/mailflow --state all --json number,headRefName,body`). A verdict
  that newly became **yes** or **partly** goes into `## For you` with a recommendation; without an
  earlier section, every **yes** and **partly** counts as new. Known verdicts are not repeated
  there.
- Write the section `Plugin check`: one or two lines on how far the plugin system is and what
  changed in it, then one line per feature. It goes into the sync PR's body and the final report;
  without a sync PR, into the final report only.

### 6. Check and open the PR(s)

Push each branch (`git push -u origin <branch>`, network errors retried up to 4 times) and open
its PR **as a draft**; GitHub's CI then runs the checks. Wait for them with
`gh pr checks <n> -R janlucaklees/mailflow --watch`; right after the PR is opened it can exit with
`no checks reported`, which only means CI has not registered yet: run it again. On a failure read
only the failing step with `gh run view <id> -R janlucaklees/mailflow --log-failed`.

- Sync PR, base `main`, title `chore: merge upstream <upstream version>`. CI green and every
  conflict resolved with confidence → `gh pr ready <n> -R janlucaklees/mailflow`, a regular PR.
  Otherwise it stays a draft whose `## For you` leads with the reason (the failing check, the
  unsure conflict). A removal PR (step 4) always stays a draft; its body states its CI result.
- Body: `## For you` (only the cases of "Does JLK need to act?", with the link to any removal PR),
  then what came in from upstream in one or two lines, every conflict and how it was resolved,
  every mechanical adaptation, the section `Plugin check` (step 5), the CI result, the upstream
  versions covered and the upstream commits/PRs merged.

### 7. Clean up and report

If there is skill feedback, open or update its PR (section "Skill feedback"). Then
`cd /home/jlk/Projects/mailflow`, `git worktree remove .sync-worktree --force` and, if created,
`git worktree remove .skill-worktree --force`. Final message in English, short: what was tagged
and whether its image published, the sync PR link and state (regular or draft and why), any
replaced feature and its removal PR, anything blocked, the section `Plugin check` (step 5), and the
section `Skill feedback` with the link to its PR.
