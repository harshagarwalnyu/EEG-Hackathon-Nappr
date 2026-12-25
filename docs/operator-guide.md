# Nappr Intelligence — operator guide

For anyone on the Nappr workspace allowlist. No developer is needed for anything below.

## Two environments

| | Demo | Private |
|---|---|---|
| Data | Synthetic only (fictional hotels, people and prices). Every record carries a **Synthetic** badge and exports say so. | Nappr's real data. |
| Who can see it | Anyone with the link can read. Changes need sign-in. | Only signed-in people on the allowlist. |
| Research | "fixture" (canned synthetic results) unless live keys are configured. | Live String + Claude only. Never falls back to canned data. |

The banner at the top of every page says which one you are in, and the **Research** chip says whether research is `live configured`, `fixture` or `not configured`.

## Sign in

Open `/login`, enter your email and password. Access is by allowlist: an account that is not a member of the workspace cannot see anything in the private environment. To add a person, a developer runs `npm run member:add -- --email <email> --role owner|member|viewer` (viewers can read but not change anything).

## The daily loop

### 1. Discover hotels in a market
Dashboard → choose a market (Midtown, Penn Station, Financial District, JFK, LaGuardia) → optionally add a focus (e.g. "boutique hotels with day rooms") → **Run discovery**.

- The status line under the button is the real job state. It moves through queued → running → succeeded / partial / failed. You can leave the page; the run keeps going and is listed under **Runs**.
- When it finishes, the hotels it found are linked right there and appear in **Opportunities**.
- One job at a time per person. If you start a second, the app tells you to wait for the first.
- Discovery is open-ended web research. It is never a complete list of a market.

### 2. Review ranked opportunities
**Opportunities** lists one lead per hotel. Filter by market, opportunity type, status, score, evidence coverage and contact state.

- **Score** (0–100) is a prioritization aid, not a conversion probability. It weighs day-use receptiveness (40%), location (35%) and decision-maker access (25%).
- **Coverage** tells you how much of that weight is backed by evidence. "partial · 75% evidence" means one component is unknown and was left out — not counted as zero. Leads under 75% coverage rank below well-evidenced ones. "Unscored" means nothing is known yet.
- Opportunity types:
  - **Not found in supplied inventory** — seen with day-use elsewhere, no match in the partner feed you supplied. That feed is not confirmed complete, so this is a lead to check, not proof the hotel is missing from Nappr.
  - **Potential direct partnership** — in the supplied aggregator feed; direct status is unconfirmed.
  - **Observed platform price difference** — the same hotel, date, room, time block and fee basis is more than $20 cheaper on another platform. Supplied rates are partner-sourced, not Nappr retail prices.
  - **Observed coverage gap** — a time window seen on another platform but not in the supplied feed.
  - **Newly observed competitor listing** — first seen in the latest collection; not proof of new onboarding.

### 3. Open a hotel
Click a hotel to see: score breakdown with the reason and evidence for each component, opportunities with their caveats, which platforms list it, a like-for-like rate/time table (anything not comparable says why), the evidence list with source links, and contacts.

### 4. Fix a wrong match
- **Matches** shows records the system was not sure about (similar name, missing or conflicting address). Compare side by side, then **Match** to the right hotel or **Keep separate**. Hotels are never merged just because they share a brand or are nearby.
- If a listing was attached to the wrong hotel automatically, open the hotel → Platform presence → **Not this hotel**. It goes back to the Matches queue.
- Your decisions are permanent: later imports and refreshes reuse them.

### 5. Research the hotel and its decision-makers
Hotel page → **Research hotel and contacts**. The job searches public sources for the official site, day-use offering, management, GM / Director of Sales / Revenue lead and contact routes.

- A contact detail is kept only if it literally appears in a retrieved source. Emails and LinkedIn URLs are never guessed. Missing fields show "Not found".
- "Sourced" means it was stated on a fetched page. It is not a deliverability check.
- A general inquiry page counts as a **business contact route**, not a named decision-maker.
- You can add a contact you found yourself (**Add a contact you sourced**). Research never overwrites it.

### 6. Draft, edit, approve
Hotel page → **Generate outreach draft** (or **Outreach** in the menu).

- Edit the subject and body, then **Save changes**. Every save creates a new revision.
- **Approve** applies to the revision on screen. Any later edit or regeneration removes the approval, and so does a change to the recipient's contact details — you must approve again.
- **Reject** marks it rejected; it cannot be exported.
- Nothing is ever sent from this tool. There is no email connection.

### 7. Export
Outreach → tick approved drafts → **Export approved CSV**. Only drafts approved at their current revision can be exported; the server refuses anything else. The file contains hotel, market, opportunity types, score and coverage, contact fields, subject, body, evidence URLs, provenance and approval time. Cells are protected against spreadsheet formula injection (a leading `'` may appear before text that starts with `=`, `+`, `-` or `@`).

### 8. Track the lead
On the hotel page or in the Opportunities table: **Mark contacted**, **Dismiss**, or **Reopen** a dismissed lead. These are your assertions; research and refreshes never change them.

### 9. Track the partnership
Each lead has a **partnership stage**: Qualified → Contacted → Responded → Meeting scheduled → Partnership secured, or Closed lost. Set it with the stage menu in the Opportunities table, on a pipeline card, or on the hotel page.

- **Opportunities → Pipeline** shows every hotel in the pipeline, one column per stage.
- **Opportunities → Performance** shows how many hotels reached each stage, conversion between stages, win rate, and the same per market. These numbers come from the recorded stage changes in this workspace. “—” means there is not enough data yet.
- The hotel page’s **Partnership activity** lists every stage change, draft approval and export, with time and who did it.

Every change is recorded permanently. If you pick the wrong stage, pick the right one: the fix is recorded as a correction. **Mark contacted** also moves the hotel to Contacted; **Dismiss** closes a hotel in the pipeline as lost. If you see “stage changed since you loaded it”, reload — someone else moved it.

Whop: if enabled by the administrator, a copy of each stage event (event name, id and time only — no hotel names, contacts or outreach text) is sent to Whop. It is off by default and never sends real hotel records without explicit authorization. If Whop is unavailable, nothing here is affected.

## Keeping market intelligence current

### Import competitor observations (CSV)
Competitors → **Import competitor observations**.

1. **Download CSV template** and fill one row per observed listing (optionally with one offer: date, time block, room, fee basis, price). `observed_at` is required. Leave unknown values empty — never type 0.
2. Choose the source (Dayuse, HotelsByDay, …) and whether the rows are manual observations of public pages or synthetic test data.
3. Tick "complete scan" only if the file really covers the whole source for its scope.
4. **Preview** shows accepted/rejected counts and the reason for each rejected row. **Commit import** stores it.

Importing the same file twice changes nothing. A later file is a new snapshot and is compared with the previous one.

### Refresh
Competitors → **Refresh** is offered only for sources with an authorized automated method. Today that is public research via String, and — in the demo only — a labeled synthetic snapshot sequence used to demonstrate change detection. Automated collection from competitor sites is not enabled; use the CSV import for those.

### Alerts
New listings, price changes over 15%, new time windows and availability changes appear under **Market changes to act on** on the dashboard, each linked to its hotel with a proposed next step. Mark read or dismiss; that state is saved.

A listing that is missing from a later collection is **not** treated as removed. At most it becomes "not observed", and only after two complete scans. Failed or partial collections never raise disappearance alerts.

## When something fails

| What you see | What to do |
|---|---|
| Run is **failed** or **partial** | Open it under Runs: the timeline shows the stage that failed and why. **Retry** creates a new run and keeps the old one for the record. Partial runs keep whatever they stored. |
| "You already have a job in progress" | Wait for your current run to finish (Runs), then try again. |
| "Research is not configured" | The String / Claude keys are missing for this environment. Ask a developer to set them. Imports, review, drafting of existing leads and export still work. |
| "This draft changed" | Someone saved a newer revision. Reload the draft and review it. |
| "Not approved at their current revision" on export | Approve the current revision of each selected draft and export again. |
| A run sits in "running" for a long time | After 12 minutes without finishing it is marked failed automatically and can be retried. |
| Any error with a correlation id | Quote the id to a developer; it identifies the server log line. |

## Fallback if the app is unavailable

The competitor CSV template and the export CSV are plain files. Observations can be collected in the template offline and imported later; nothing depends on a developer preparing data.
