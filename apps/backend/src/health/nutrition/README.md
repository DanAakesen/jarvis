# Nutrition

When [Health is enabled](../README.md), Nutrition uses the existing owner-bound
SQL store for meals, favourites, plans and feedback. The assistant and the
iPhone Nutrition screen use the same meal ledger. Storage and source keys
retain the `daily` namespace.

## Logging and edits

- The signed-in owner can add a meal with kcal and optional name, meal type, protein,
  carbs, fat and fibre through [`POST /health/meals`](../routes/manual-meals.ts). iPhone
  submits the occurrence and an idempotency key. The server derives the Copenhagen date,
  and leaves unsupplied macros null. If the save is unconfirmed, retry with the
  same key, occurrence and nutrient values; an exact retry does not add another meal.
  A manual entry is exact by default. A confirmed photo estimate (`captureMethod:
  photo_estimate`) is stored as a `photo` meal with `estimate` (or `approximate`)
  confidence and estimate provenance; the save itself is the owner's acceptance.
- `POST /health/meals/estimate` turns one meal photo (a JPEG within the live camera frame
  limit) into a [structured estimate](photo-estimate.ts) without saving anything or keeping
  the image. It makes one tool-free call to the cheapest priced vision deployment, `gpt-6-luna`
  at low reasoning effort, or the owner's vision model when that one is not deployed for images.
  The image is untrusted. The answer must be exactly the expected JSON keys with single-meal
  ranges (1–5,000 kcal, 0–500 g protein, carbs and fat, 0–100 g fibre, macro energy not far
  above the kcal); anything else is `could_not_estimate`. One estimate runs at a time. The spend
  is recorded under the vision role in Usage, outside the Proactive budget, and the
  `health.meal_estimate` log line holds only the outcome, model and token counts.
- Chat and Voice save clear labels from owner-stated exact numbers, readable printed product-label
  photos, and saved favourites directly on the requested Copenhagen calendar day. On direct
  interactive owner PI Chat and Voice turns, PI handles the conversational request once without
  a second language-interpretation model for saved favourites, exact labels backed by grounded
  evidence, and staging a non-committing estimate:
  - Text/voice labels are verified with positive-evidence deterministic arithmetic against explicit
    structured `label.basis` (`total`, `per_serving` with optional `basisQuantity` for rates such
    as `per 2 biscuits`, `per_100g`, `per_100ml`, `per_amount` with `basisQuantity`/`basisUnit`,
    `consumedUnit` including `serving` or explicit `package`, optional `itemCount`, and optional
    verbatim `portionQuote` naming the owner-turn consumed-portion span distinct from the label
    denominator) or verbatim owner-stated totals, binding energy, macros and denominator to one
    consistent source column and dimension. Generic articles, product/package size descriptions
    (`It's a 500ml bottle`, `this 1kg tub`), container-of-item phrases (`a bowl/pack of biscuits`,
    `a box of bars`), vague household measures (`a spoonful`, `2 of these`), rate-noun repetition
    (`Log biscuits, 120 kcal per 2 biscuits`) and English `to` (even alongside Danish food names;
    `to` counts as `2` only when directly counting a Danish plural item such as `to yoghurter`)
    never substantiate a consumed quantity; unscaled rates and cross-column merges are rejected.
  - Current and recent fresh owner product-label photos (preceding photo eligibility window: 10
    minutes, non-future, explicitly referenced, bound by `attachmentId` for image selection only,
    or continuing an unexpired session-scoped `needs_portion` prompt whose originating photo and
    request remain visible in bounded history with no newer photo, history error or unrelated
    turn) are verified by reading the attachment bytes once through the structured
    [label photo reader](photo-label.ts) (reusing `ImageJsonModel`, `chooseMealPhotoModel` and
    `vision` usage accounting; caching only bounded structured facts for 15 minutes separately from
    preceding-photo eligibility, and zeroing raw bytes in `finally`). Portion evidence scans the
    selected owner photo turn and only same-meal intervening owner turns through the current turn
    (never Jarvis replies or unrelated meal/drink turns), so the latest relevant consumed amount
    or uncertainty carries into follow-ups such as "Log it" and natural direct replies after
    `needs_portion` (`I had 250g`, `Jeg fik 250g`, `Jeg spiste 250g`) commit without requiring an
    ID. Missing `servingsPerPackage`, package-size descriptions and bare package mentions (`a tub
    of skyr`, `this 1kg tub`) remain unknown and return `needs_portion`; text-grounded exact
    values, uncertain portions, ambiguous multi-photo turns and unrelated screenshots make zero
    vision calls. Generic screen-summary prose, Jarvis replies, plate/receipt photos,
    unreadable/stale/ambiguous photos and storage or history read failures never bypass exact
    validation; aborts propagate and transient errors are not cached. Verified label photos keep
    `photo` (Chat) or `mixed` (Voice + photo) capture method and `photo-label` provenance, while
    owner-stated exact numbers keep `user-exact`.
  - Unclear `log_exact` calls without `label` return structured `needs_label_or_estimate`, and
    saving an estimate (`confirm_estimate`) still requires owner confirmation against the actual
    proposal. Relative dates use the original request, and `log_estimate` returns
    `mealDate`/`occurredAt` so revisions across midnight carry forward the proposal's date
    explicitly without matching repeated meals by name.
  A day or clock time stated at the end of a simple log command takes precedence over the tool’s proposed occurrence.
  Estimates show the assumed portion, nutrients and date. Dan can approve in his own
  words, revise the portion or decline. Chat and Voice can recover an estimate shown
  in an earlier assistant message. They use its displayed nutrient totals and apply
  a requested meal slot, day or time in the same save. A changed portion gets a revised
  estimate. Approval after midnight keeps the requested meal date unless Dan changes it.
  When a newer conversation offer is accepted, it supersedes an unanswered draft for
  an earlier meal. Retrying the same message returns the same meal.
- `health_food_review` looks up components and handles estimates, corrections
  and deletion. Lookup never writes. For a requested reference-based estimate,
  the server resolves the components and derives the nutrients again; it does
  not accept model-supplied reference totals. A changed identity, preparation
  or quantity needs a fresh lookup. Corrections and deletions require the
  exact owned entry and its current revision. Chat and Voice can identify the entry
  from a recent receipt or meal history and ask which meal Dan means if several match.
  An edit preserves untouched fields. Deletion retains a tombstone.
- `health_saved_food` reads or changes owned favourites, plans and preferences.
  The server resolves plan slots from owned favourites and snapshots them.
  Saving a favourite or plan does not log intake. These tools do not export to
  Apple Health. The parked [external connector](../mcp/README.md) has its own
  approval boundary.

Only a matching committed receipt supports “logged” or “updated”. For an
uncertain tool write, read back the exact entry before retrying. Store changes
publish refresh after acknowledged commit, not on replay.

## Reads and reference data

- `daily.nutrition.days` aggregates retained, non-deleted meals. Unknown totals
  stay null, and partial totals are lower bounds. It does not create empty days.
- `GET` and `PATCH /health/nutrition-targets` are signed-in owner Settings
  routes. `health_nutrition_targets` reads or changes the named targets. No
  default target is inferred. `health_nutrition_suggest` reads stored targets,
  active energy recorded so far and logged meals for the current Copenhagen day.
  It considers only saved favourites, does not extrapolate burn or intake, and
  treats remaining protein as an upper bound when some meals lack protein data.
- The [Frida adapter](frida.ts) uses the public DTU release 10 / Frida 5.5 dataset
  ([DOI](https://doi.org/10.11583/DTU.29500682); CC BY 4.0 for XLSX/ODS data).
  Retain returned attribution, retrieval time, unknowns and matched subtotals.
  Values refer to edible food and are not measurements of what the owner ate.
  Missing values are not zero, and partial matches are not complete estimates.

Offline coverage includes [food intent](intent.test.ts), [tool refusals](../tools/refusals.test.ts)
and the [manual meal route](../routes/manual-meals.test.ts). See the
[plan](../../../../../PLAN.md#next-steps-and-blockers) for device acceptance.
