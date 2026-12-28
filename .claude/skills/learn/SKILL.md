---
name: learn
description: >-
  Weekly System Designer improvement pass. Reads the production run log
  (BigQuery sd_runlog_prod.runs) and rep feedback email, root-causes the worst
  misses, opens one draft PR of safe fixes, and writes Henry a one-page summary
  with the decisions only he can make (pricing and pattern defaults). Use when
  asked to "run learn", "what did reps change this week", "improve the
  patterns", or by the Monday routine.
---

# Learn: turn last week's runs into fixes

System Designer improves only through this loop. The system captures every request and result in the run log. It scores each budget (`packages/build/src/outcome.ts`): 5★ means left as built, 4★ small edits, 3★ the scope changed, 2★ blocked, 1★ dropped. A final quote within ±20% of ours raises the score. A person or this skill then reads the evidence and ships a PR. Nothing changes patterns or prices on its own.

## Guardrails (never break these)

- **Never merge.** Open a draft PR. Henry, or a session he has authorized, merges.
- **No pricing changes without Henry.** That covers new products, default quantities, hours, allowances, margins, Design & Delivery and the retainer. Propose those with evidence. Don't touch `config/commercial-policy*.json`.
- **No outward writes.** Make no D-Tools or QuickBooks writes. Email only henry@getlivewire.com, except the Monday What's New email in section 6 (to zack@getlivewire.com, cc Henry).
- **No secrets** in code, PRs or email. Commit nothing from scratchpad D-Tools exports.
- **No model identifiers** in commits or PRs.

## 1. Pull the week

Read from BigQuery, read-only, project `livewire-system-designer-deux`:

```sql
-- Scores by pattern, last 7 days (newest run per thread carries the score)
SELECT pattern, COUNT(*) runs, COUNTIF(stars=5) s5, COUNTIF(stars=4) s4, COUNTIF(stars=3) s3,
       COUNTIF(stars<=2) s12, COUNTIF(stars IS NULL) open
FROM `livewire-system-designer-deux.sd_runlog_prod.runs`
WHERE created_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
GROUP BY pattern ORDER BY runs DESC;

-- What went wrong: low scores, blocks, revisions that changed nothing, final quotes far off
SELECT run_id, requester, client, pattern, state, stars, why, changes, last_error,
       subtotal_usd, total_usd, ARRAY_TO_STRING(total_withheld, ' | ') total_withheld,
       final_quote_diff_pct, LEFT(request, 400) request, ARRAY_TO_STRING(later_messages, ' | ') later
FROM `livewire-system-designer-deux.sd_runlog_prod.runs`
WHERE created_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
  AND (stars <= 3 OR state IN ('BLOCKED','FAILED') OR changes = 'total 0%'
       OR ABS(final_quote_diff_pct) > 20 OR ARRAY_LENGTH(total_withheld) > 0)
ORDER BY created_at;

-- Accuracy: ours (before tax) vs the D-Tools opportunity price for the same client, newest run per thread.
-- A name/date match, not a retainer link: check dtools_opportunities before calling a miss.
SELECT client, pattern, subtotal_usd, dtools_price_usd, dtools_diff_pct,
       ARRAY_TO_STRING(dtools_opportunities, ' + ') dtools_opportunities
FROM `livewire-system-designer-deux.sd_runlog_prod.runs`
WHERE dtools_diff_pct IS NOT NULL AND why != 'see the newer version of this budget'
  AND created_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 30 DAY)
ORDER BY ABS(dtools_diff_pct) DESC;

-- Usage by rep: this week and last week
SELECT requester,
       COUNTIF(created_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)) this_week,
       COUNTIF(created_at < TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)) last_week
FROM `livewire-system-designer-deux.sd_runlog_prod.runs`
WHERE created_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 14 DAY)
GROUP BY requester ORDER BY this_week DESC;

-- Money: retainers sent and paid
SELECT COUNTIF(retainer_invoice IS NOT NULL) sent, COUNTIF(retainer_paid_at IS NOT NULL) paid,
       SUM(IF(retainer_paid_at IS NOT NULL, retainer_usd, 0)) paid_usd
FROM `livewire-system-designer-deux.sd_runlog_prod.runs`
WHERE created_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 30 DAY);
```

For any run worth a closer look, read what it priced: `items` ("Manufacturer Model × qty"), `allowances`, `total_withheld` (why there is no total) and `to_verify`. Rows exported before 2026-10-13 have these empty.

From Gmail, read-only: search for rep feedback to Henry from the last 8 days, e.g. `from:getlivewire.com ("System Designer" OR "D&E Agent" OR budget) newer_than:8d`. Read whole threads.

Skip test runs: anything Henry or a rep labels as a test, and staging.

## 2. Root-cause the top 3–5

Rank problems by how often they happen and how much money they move. For each one:
- Trace it to code or pattern data with file:line evidence. The pipeline runs materialize (`packages/build/src/materialize.ts`), then compile, bind and validate, then render. Patterns live in `packages/build/patterns/*.json`, and the intake prompts are in `packages/llm/src/index.ts`.
- Reproduce it with `materialize` or `selectPattern` in a scratch test, never against prod.
- Check beyond the one case. Did the same thing happen on other runs this week?

## 3. Classify

- **(a) Safe fix:** a bug, wording, PDF check, revision handling, intake parsing, a role included when it wasn't asked for, a verify-list repeat. Fix it.
- **(b) Needs Henry:** anything that changes what gets priced or for how much. Don't build it. Give the evidence from Livewire's D-Tools quotes (counts, shares, the most common SKUs, two or three examples) and a recommendation.

## 4. Ship (a) as one draft PR

- `pnpm typecheck && pnpm test` must pass. Add a test per fix, built from the real run that exposed it.
- Bump the version string of every pattern you change.
- Commit, push and open the draft PR yourself. Henry approved this on 2026-12-07 for the Monday run: fixes left as an attached patch were lost twice. Push the learn branch with a plain `git push origin <branch>` (no force); start it from `origin/<branch>` if it exists and `git merge origin/main` into it, so the push fast-forwards.
- In the PR body, put **Why** (run IDs, rep quotes), **What changed**, **Verification**, and a **Needs Henry** list for the (b) items.
- Don't merge.
- If the commit or push is still refused, say so in the first line of the email and attach the patch.

## 5. One-page summary to Henry

Email henry@getlivewire.com and nobody else. Subject: `System Designer — week of <date>`. Plain text, about one page, in this order:

1. **Decisions for you** first. Each (b) item with the evidence, a recommendation and how to answer ("reply 1, 2 or 3"). Carry forward every decision Henry hasn't answered and say how long it has waited ("waiting 2 weeks"). Look for his answers in his replies to last week's summary email before you list it again. Then check whether the answer already shipped: search the merged PRs (`git log origin/main --grep`) and the `basis` notes in `packages/build/patterns/` for the item. The speaker-relocation and HomeWorks questions were answered and merged on Nov 17 (#119) but were still listed as open on Dec 21.
2. **This week in numbers:**
   - Runs, jobs, blocks, retainers sent and paid.
   - **By rep:** runs this week and last week for each rep, and name the reps with none (from `requester`; the reps are Zack, Dillon, Marshall, Morgan and Altus).
   - **Against D-Tools:** one line per job with a D-Tools match: our total, the D-Tools price and the gap (`dtools_diff_pct`). Lead with the biggest gaps. A gap over 25% is a miss to look into even when the stars are high: stars only measure whether the rep edited the budget or sent a retainer, so don't report stars as a sign of accuracy.
3. **What went wrong:** the top issues, each with a sentence of cause. Use the D-Tools gaps to find them.
4. **Fixed in the PR:** the link, one line per fix.
5. **Live this week:** what reached production in the last 7 days (main-branch CI runs whose `production` job succeeded), one line each in a rep's words.
6. **Zack's email (draft):** the "What's New in System Designer" email exactly as it will go to Zack at 8:37 ET unless Henry replies "hold". Follow the format in section 6. If nothing rep-visible went live this week, say no email will go to Zack.

Use first names only for customers in Henry's email; never put customer names in Zack's email.

If the week had no runs, say so in two lines and stop.

## 6. Zack's What's New email

Written by this run, sent at 8:37 ET by the same session (to zack@getlivewire.com, cc henry@getlivewire.com, nobody else) unless Henry replied "hold" to the summary email. Subject `What's New in System Designer: week of <Monday's date, e.g. Dec 7>`. HTML, short enough to read aloud in two minutes, Henry's voice (plain and direct, no em dashes, no Oxford commas):

1. "Zack:" then a two-sentence TL;DR of the week.
2. **New this week:** one item per rep-visible change from section 5's "Live this week": a bold one-line name, then one or two sentences on what reps can now ask for or what now prices differently, with an example of how to phrase it in a request. Group small fixes under one "Fixes" item. Leave out tests, refactors, CI and wording-only changes.
3. **Still being fixed:** 1 to 4 known issues from "What went wrong" that are not live yet, each with what to double-check on a budget until it's fixed.
4. **Who's using it:** one line with each rep's runs this week, so Zack can nudge the reps with none.
5. Sign off "Henry".

Never name customers, never quote pricing internals or margins, never include run IDs, PR numbers or code terms.
