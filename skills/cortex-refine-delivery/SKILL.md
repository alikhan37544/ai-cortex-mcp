---
name: Cortex Refine Delivery
description: Drive a phased repo plan (docs/requirements, PHASE_PLAN) through AI Cortex Refine AI Code into one verified pull request, using only normal/admin-adjacent routes and no settings changes.
---

# Cortex Refine Delivery Orchestrator

Use when a repository carries a written multi-phase plan and the user wants AI Cortex to implement it and hand back **one** pull request. Proven end to end on a phased delivery: nine follow-ups accumulating into one reviewed PR.

## Hard rules

- **No superadmin routes.** `PUT/DELETE /admin/settings/*`, `/patch/targets`, `/refine-code/targets` return 403 for an admin user. Do not call them, and do not try to flip feature flags.
- **Never change settings** (global or journey). Repo/branch preferences are the user's call.
- **Never merge to main.** Target the feature branch the user names.
- **Verify every stage** before queueing the next one.
- **Ask, do not invent.** Business decisions come from `docs/requirements/02-business-questions.md` defaults or the user. Never fabricate master data.

## Entry point

Refine AI Code is the reliable path. ADO work-item Automate is often disabled (`404 not_enabled`), and Patch AI rejects PRs it did not create (`404 not an AI Cortex pull request`). Do not burn time there.

## 1. Discover

- `list_journeys` / `GET /journeys/{id}/sources` for repo URLs and branches.
- `GET /refine-code/repos` and `GET /refine-code/branches?repo=<repo_key>`. `repo_key` is `org/project/repo` (lower-case project).
- Clone/fetch using the repo's own local PAT (e.g. `secrets/ado.env`, Basic auth header). The macOS keychain can lose the credential mid-run; the PAT keeps verification unblocked.

## 2. Session → PRD

- `POST /journeys/{j}/refine/sessions {title}`
- `POST /journeys/{j}/refine/sessions/{s}/chat {message, target_stage:"prd"}` → **SSE**; do not `JSON.parse` the body. Poll `GET /refine/sessions` and read `stage`.
- If the reply is kind `questions`: read the last message `payload`, then `POST /answers {round, answers:[{id, question_id, selected:[<exact label>], option_ids:[<exact label>]}]}`.
- `POST /documents/prd/generate {}` → `POST /documents/prd/approve {}` → stage `solutioning`.

## 3. Solutioning (the actual spec Refine AI Code builds from)

- `POST /documents/solutioning/generate {guidance}` with a tight, explicit brief (files, exact change, acceptance, "no new PR, no main").
- Hand-writing is possible (`PUT /documents/solutioning {content_markdown, title, status:"ready"}`) but approval only succeeds on a generated doc; if approve says `document not ready (status='pending')`, regenerate.
- `POST /documents/solutioning/approve {}` → creates the epics/work-item plan.

## 4. Work item (mandatory for readiness)

- `POST /documents/epics/generate {}`
- `GET /refine/work-item-targets`, then `/metadata/projects?project=…`, `/metadata/areas?project=…`, `/metadata/iterations?project=…`, `/metadata/fields?project=…&work_item_type=…`.
- Single create `POST /journeys/{j}/refine/sessions/{s}/work-items`:

```json
{
  "target_id": "<target id>",
  "node_key": "<plan node key>",
  "work_item_type": "User Story",
  "title": "…",
  "description": "<p>…</p>",
  "fields": {
    "project": "<project>",
    "Custom.Source": "Backend",
    "System.State": "New",
    "Microsoft.VSTS.Common.Priority": 2,
    "Microsoft.VSTS.Common.ValueArea": "Business",
    "System.AreaPath": "<project>",
    "System.IterationPath": "<project>",
    "System.AssignedTo": "<email>",
    "Microsoft.VSTS.Common.AcceptanceCriteria": "<ul>…</ul>"
  },
  "field_types": {
    "project": "string", "Custom.Source": "string",
    "System.State": "string", "Microsoft.VSTS.Common.Priority": "integer",
    "Microsoft.VSTS.Common.ValueArea": "string",
    "System.AreaPath": "treePath", "System.IterationPath": "treePath",
    "System.AssignedTo": "identity",
    "Microsoft.VSTS.Common.AcceptanceCriteria": "html"
  }
}
```

`node_key` is what links the ADO item to the plan; without it, readiness stays `filed: 0`.
The bulk route (`/work-items/bulk`) needs `items[].fields.project`, or it fails "a project is required".
- Poll `GET /journeys/{j}/refine/code/sessions/{s}/readiness` until `ready:true` and `filed >= 1`.

## 5. Start the run

`POST /journeys/{j}/refine/code/sessions/{s}/runs`:

```json
{
  "note": "Implement exactly the approved scope. Base <feature branch>. Do not merge to main.",
  "branches": [{ "repo_key": "org/project/repo", "branch": "<feature branch>" }],
  "executor": "central",
  "tests": true
}
```

`branches` entries **must be objects**; a bare string is 422.

Poll `GET /refine-code/runs/{id}`. Statuses: `queued`, `running`, `waiting_input`, `done`, `failed`, `no_change`.
On `waiting_input`, fetch the run **with curl to a file** (the MCP bridge truncates long responses), read `run.question.questions`, then `POST /refine-code/runs/{id}/answer {answers:[{question, selected:[label], text:""}], skip:false}`.

## 6. Follow-ups = one accumulating PR

`POST /refine-code/runs/{id}/followups` is **multipart/form-data**:

```bash
curl -s -X POST "https://<cortex>/api/refine-code/runs/$RUN/followups" \
  -H "Authorization: Bearer $SESSION_JWT" \
  -F "text=<brief.md" -F "executor=central"
```

It commits to the **same branch**, so the original PR accumulates every phase. One follow-up per task or small group. Each brief should include: the doc sections to read, the `05-reuse-from-existing.md` row, the acceptance criteria, and "same branch, no new PR, do not merge to main".

Stop before deploy/load-test tasks (they touch shared infra) and ask the user.

## 7. Verify every stage

- Reset a **disposable** Oracle schema (never evaluation/legacy), then run the project smoke script; every check must PASS.
- `scripts/test_offline.py`, `ruff check`, web type-check, unit tests, production build.
- Confirm migrations are additive: `git diff --name-status <base>...HEAD -- <migrations>` shows only `A` records.
- Queue the next follow-up only when all of the above is green.

## 8. Hand over one PR

- Update the PR title/description through ADO REST (`PATCH /pullrequests/{id}`) with scope, verification numbers, and deliberate exclusions.
- Abandon scratch PRs so exactly one remains.
- Report pending business items and missing master data; never ship invented data.

## Pitfalls

- SSE endpoints: `/chat`, `/documents/*/generate`, `/answers`. Treat the body as an event stream.
- `GET /refine/sessions/{id}` can be huge and truncate; use the sessions **list** for stage, and curl-to-file for question payloads.
- Admin settings `PUT` = 403 superadmin. Never attempt.
- Cost accumulates across follow-ups (a 9-follow-up run reported ~$668). Check quota before long runs.
