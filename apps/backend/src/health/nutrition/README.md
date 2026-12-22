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
  - **PI vs deterministic server boundary:** PI performs the single semantic interpretation of
    Dan's Chat or Voice request and supplies structured consumption evidence in `label.basis`
    (`kind`, `basisQuantity`/`basisUnit`, `energy`/`energyUnit`, printed macros, actual
    `consumedQuantity` + `consumedUnit` including `serving` or `package`, optional
    `packageQuantity` + `packageUnit` for package fractions, optional `itemCount` for weighed
    equal items, and optional verbatim `portionQuote` from Dan's own message) plus optional
    `label.attachmentId` to select a specific photo. Both live Chat and Voice PI turns receive
    this contract via `buildPiContext` and the `health_food` schema/description.
  - **Deterministic server validation:** Text/voice labels are verified with positive-evidence
    arithmetic against `label.basis` or verbatim owner-stated totals, binding energy, macros,
    package fraction/size and denominator to one consistent source column and dimension, and
    checking any `portionQuote` verbatim against the target-scoped non-rate owner text (never
    Jarvis replies). Core invariant: absence of portion evidence is distinct from present but
    ambiguous, conflicting, or unbound evidence — only positively accepted evidence marks a span
    consumed, while rejected consumption phrases record their span so no shorter fallback (such
    as standalone `half of this` / `halvdelen af denne`) can re-match a prefix of a rejected
    determiner phrase (`half of this vanilla 500ml bottle`, `half of this water bottle`,
    `halvdelen af denne vanilje 500ml flaske`). Unbound or foreign sub-unit fractions stay
    unconsumed, return a conflict (`needs_estimate`), and never silently default a single-unit
    item to 100%. Non-consumption inquiries, purchase statements, package capacity descriptions,
    and label serving/package definitions (`It's a 500ml bottle`, `The bottle is 500ml`, `Is this
    1kg?`, `Is a serving 250g?`, `Er en portion 250g?`, `Is this 2 servings?`, `Is one tub 1kg?`,
    `Is this 1 tub?`, `What's in this 1kg skyr?`, `I bought 1kg skyr`, `A serving is 250g`, `1
    serving is 250g`, `The serving is 250g`, `Serving size: 250g`, `1 serving = 250g`, `One tub
    is 1kg`) are consistently ignored across masses, serving/package counts, and fractions.
    Container-of-item phrases (`a bowl/pack of biscuits`, `a box of bars`), vague household measures (`a spoonful`, `2 of these`), rate-noun repetition
    (`Log biscuits, 120 kcal per 2 biscuits`), foreign-meal weights and counts in either order or
    comma-delimited appositives (`200g chicken` / `chicken 200g` / `chicken, 200g`, `water
    (500ml)`, `2 eggs` when logging skyr, a shake, or a protein bar) and English prepositional or
    infinitive `to` (`to lunch`, `Add to favorites`, `I had to pack`, `Add to tracker`, `I had to
    enter this`, `Log to pack`) never substantiate a consumed quantity. Polite question requests
    (`Can you log 250ml of this?`, `Kan du logge 250ml af denne?`), natural tails (`250g
    thanks`, `I had 250g from the tub`, `Jeg fik 250g fra bøtten`, `I drank 250ml this morning,
    log it`), fractional package phrases with possessives, verified-product qualifiers or
    parentheses (`half of my 500ml bottle`, `halvdelen af min 500ml flaske`, `half a bottle
    (500ml)`, `half of my 1kg tub`), target comma amounts (`skyr, 200g`), predicate portion
    replies to `needs_portion` (`That's 250g`, `Det er 250g`, `My portion is 250g`) and
    contextual Danish numeric `to` with Danish clause/prefix or Danish plural unit/rate-stem nouns
    (`Log to proteinbarer, 200 kcal per bar`, `To proteinbarer`, `Log to æg, 70 kcal per æg`, `To
    bøtter/flasker/dåser`) work without a closed Danish noun list.
  - **Photo label verification and session binding:** Current and recent fresh owner
    product-label photos (10-minute non-future eligibility window) are verified once through the
    structured [label photo reader](photo-label.ts) (reusing `ImageJsonModel`,
    `chooseMealPhotoModel` and `vision` usage accounting; caching bounded facts for 15 minutes
    and zeroing raw bytes in `finally`). Target meal hints are seeded strictly from `mealName`
    and verified photo product metadata, never from all words in the owner's turn text, so
    foreign-meal clauses stay isolated on current-photo, preceding-photo, explicit-ID, pending,
    and text-only paths. An explicit `attachmentId` selects that image only: turns on or after
    any newer photo (photo B) never supply portions to an older photo A. Genuine single-unit
    photos retain the referencing owner message so prompt-compliant verbatim `portionQuote`
    values (`this bottle`, `Log it`) validate against the target-scoped owner text without
    accepting capacity numbers, foreign clauses, or uncertainty. Unexpired session-scoped
    `needs_portion` continuations require the originating photo and request in bounded history
    with no newer photo, history error, intervening owner turn, or foreign-meal quantity, and
    accept natural replies with ordinary fillers (`I had two servings`, `Jeg fik halvanden
    portion`, `Sorry, I meant 150g`, `Okay, 250g`, `Jeg fik kun 250g`, `I ate all of it`, `Jeg
    spiste en hel bøtte`) without requiring an ID. Missing `servingsPerPackage` or capacity-only
    descriptions return `needs_portion`; uncertain or guessed portions (`about half`, `I guess I
    drank about half`) preserve uncertainty and return `needs_estimate` with zero vision calls.
    Verified label photos keep `photo` (Chat) or `mixed` (Voice + photo) capture method and
    `photo-label` provenance; owner-stated exact numbers keep `user-exact`.
  - **Residual semantic limits:** Deterministic validation cannot resolve implicit multi-sentence
    co-reference across arbitrary unrelated foods without a meal name, pronoun, or active
    `needs_portion` prompt, nor can it prove an unstated package weight that appears neither on
    the verified photo nor in Dan's words. In those ambiguous cases the server fails closed to
    `needs_portion` or `needs_estimate` so Dan either gives the missing amount or gets an
    estimate that shows its assumption rather than silently logging an assumed full package.
  - Unclear `log_exact` calls without `label` return structured `needs_label_or_estimate`, and
    an estimate is saved only on Dan's own words: the request that asks to log it, or a later
    approval of the actual proposal. Relative dates use the original request, and `log_estimate`
    returns `mealDate`/`occurredAt` so revisions across midnight carry forward the proposal's date
    explicitly without matching repeated meals by name.
  A day or clock time stated at the end of a simple log command takes precedence over the tool’s proposed occurrence.
  **An instruction to log is the approval.** An estimate from `log_estimate` or from a
  `health_food` call without exact numbers (including a saved favourite) is staged and then
  checked against Dan's current message by the request interpreter. If the message asks to put
  that food in the diary, it is saved at once and the receipt shows the numbers. A request to
  estimate or for information, an uncertain answer or an unavailable interpreter keeps it a
  proposal with the assumed portion, nutrients and date. So does a reply the interpreter reads
  as a correction, a refusal or a question about a pending or shown estimate. Once saved, a
  later reply to `confirm_estimate` reports the saved meal and adds nothing; changes use
  `correct`.
  Dan can approve a proposal in his own words, revise the portion or decline. Chat and Voice
  can recover an estimate shown in an earlier assistant message. They use its displayed
  nutrient totals and apply a requested meal slot, day or time in the same save. A changed
  portion gets a revised estimate. Approval after midnight keeps the requested meal date
  unless Dan changes it.
  When a newer conversation offer is accepted, it supersedes an unanswered draft for
  an earlier meal. Retrying the same message returns the same meal.
  When the current Chat or Voice turn calls `log_estimate` with an estimate pending, or with
  an energy total Jarvis already showed, the reply interpreter first reads Dan's words. If he
  approves that estimate (same energy and macros), the shown numbers are saved.
  A pending draft is also accepted when the interpreter points to the reply Dan was
  answering or to the question that showed the draft, instead of the draft itself.
  One approval can cover several days: PI passes `mealDates` (1–7 dates) to
  `confirm_estimate` or `log_estimate`, and the approved estimate is logged on each day in one
  transaction, at the same Copenhagen clock time. The receipt lists every day. Each
  extra day has its own stable key, and a deleted entry is never recreated.
  Only the current Chat or Voice PI turn can pass `mealDates`. Before anything is
  written, including the first day, the set must equal the days the reply interpreter
  lists from Dan's words (his reply names none: the estimate's own day). An extra,
  missing or different day asks for clarification and saves nothing. Without a
  configured interpreter, the yes/no decider can save only the estimate's own day.
  Retrying the same reply returns what it saved and lists any other requested day as
  not logged; it never adds days.
  When a reply already states its own calorie figure for the meal, the server does
  not append a Frida reference list, so a partial ingredient subtotal cannot compete
  with the complete estimate Dan approves. Per-100 g/ml reference figures do not
  count as the meal's figure.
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
