# Jarvis Inbox: switch-on and acceptance

Dan approved capture and automatic follow-ups. Production parameters enable both. Ordinary follow-up delivery is **not accepted on device**.

## What each switch turns on

| Switch | Where | Turns on |
| --- | --- | --- |
| `inboxEnabled` | `infra/main.bicep` parameter (sets `JARVIS_INBOX_ENABLED=true`) | Chat and voice tools (`inbox_capture`, `inbox_items`, `inbox_close`, `inbox_capture_credential`, `inbox_nudge_style`), `GET /inbox/items`, `POST /inbox/capture`, the credential routes, `/inbox/mcp`, `/inbox/status` |
| `inboxNudgesEnabled` | same (sets `JARVIS_INBOX_NUDGES_ENABLED=true`) | Enables Inbox review in the PI slots and after a successful Check now, the daily missed-capture audit and the weekly nudge-style review. |

Production overrides both template defaults in `infra/main.parameters.json`. Reviews require Background PI, an enabled Notes source and available budget. An admitted change digest sees a short sample of the live Inbox index when Notes is enabled. It can verify relevant items via the existing Inbox tools. When an event covers a scheduled slot, its Inbox review still runs once, even if that event used the last daily PI turn. The review has its own spending checks.

## Deployment and acceptance

1. **SQL cutover:** Inbox reads and writes fail with `Operational storage has not been activated.` until the one-time Vault-to-SQL import has run. Follow [Operational document cutover](../agent-context.md#operational-document-cutover) and confirm `--verify` passes.
2. **Switch-on:** read the deployed revision and `GET /inbox/status`. Confirm both flags before testing.
3. **External assistants:** Use a client that can supply an Inbox bearer credential; see the [MCP contract](mcp.md).
4. **Device acceptance:** Run the checklist after approved switch-on.

The owner-only `GET /inbox/items` route powers a separate Inbox section in Proactive on iPhone, Windows desktop and web. All includes old unscoped items; Work and Personal show only items with that explicit classification.

## Acceptance checklist (owner, on a real device)

Use one test idea and its normal 07:00 or 18:00 Copenhagen review. An item receives a nudge only when it warrants one.

- [ ] Say an idea in chat ("we should do a padel night before Christmas"). Open Proactive → Inbox on another signed-in client and verify the same item and your original words.
- [ ] Say the same by voice. Ask "what is in my inbox?" and see it listed.
- [ ] Say "bin it". Check that the item disappears from open items and remains available by its original ID with a closing entry in its history.
- [ ] Ask Jarvis for an inbox credential, run the [Shortcut](shortcut.md) on iPhone and Watch, then verify the revoked credential no longer works.
- [ ] Connect one [MCP assistant](mcp.md) and capture from it.
- [ ] Open `GET /inbox/status` (owner token): live items, nudges, spend today and over 30 days by kind.
- [ ] With nudges on: wait for 07:00 or 18:00 (or use the manual proactive check). When follow-up is warranted, verify the linked card and the change in `/inbox/status`. Check any eligible push on the device separately.
- [ ] If Proactive is enabled on web, choose **Useful** or **Wrong** on the linked card. After the next eligible Inbox review, check the rating in `/inbox/status` and look for the best-effort update to the note's trail.
- [ ] After a day, check `lastAuditDay`; after a Sunday, `lastWeeklyReviewDay` and "what is my nudge style?" in chat.
- [ ] Use the private status view to verify ledger entries by day and kind. Do not publish spend or owner limits.

## Known gaps

- Push notifications have no Inbox rating actions. On iPhone, **Show me fewer like this** and **Undo** affect similar suggestions, not the Inbox rating.
- A native "Add to inbox" action in the Jarvis Watch app is not built; the Shortcut runs on the watch.
- Inbox spend is visible only in `/inbox/status`, not on the Proactive page.
- First import or index rebuild starts a 48-hour cooldown for existing notes. The seven-day count is of live notes with a recent linked follow-up card, not imports, pushes or confirmed deliveries.
