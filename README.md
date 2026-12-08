# Hover Glossary (`concept-glossary`)

Zero-runtime-dependency community plugin for LearnHarness providing language-agnostic inline concept highlighting, instant hover summaries, full detail drawers, direct side-chat jump, automatic background extraction, and lookup analytics.

> [!IMPORTANT]
> **Requirements & Localization:** Requires LearnHarness `v0.8.0+` with inline plugin hooks ([PR `#1205`](https://github.com/amosblomqvist/learnharness/pull/1205)). UI labels default to **English** and automatic extraction stays in the exact language of your study chats. To localize UI labels into any other language without rebuilding, place an optional `<plugin-data-dir>/locale.json` file alongside `glossary.json` (see [Localization](#localization-optional) below).

## Features

- **Two-Tier Hover + Click Full Detail Drawer:**
  - **Hover Tooltip:** Crisp, scannable hover essence (aiming for `<= 140` chars on regular terms, up to `180` chars when expanding acronyms/abbreviations) in a comfortable `320px` auto-height tooltip with a 6-line cap, stating what the term is and its core role in clear language while keeping essential domain terms. Includes a direct 1-click **`Ask about it`** side-chat jump (attaching the quoted term to an empty composer on `/chat/*` routes) and **`Mute`** right in the tooltip footer.
  - **Click Detail Drawer:** Clicking any underlined term opens the full Detail Drawer, clearly separating the top **`Summary`** card from deeper **`Detailed Notes`** (mechanisms, quantitative facts, distinctions, course history), ordered **`Process Steps`**, and **`Sources`**, plus inline edit/delete and `"Ask in side-chat"`.
- **Deterministic 2-Pass Canonical Matcher (`O(N)`, `< 1ms/msg`):** Resolves canonical terms ahead of aliases across a strict-code Trie (`ER`, `COPI`, `COPII`, `SNARE`, `v-SNARE`, `NADPH`, `FADH2`, `mRNA`, `cAMP`, `pH`, `p53`, `G1/S`, `Ca2+`, `IL-6`) paired with a Unicode NFD-folded, separator-aware prefix Trie (zero language-specific regexes).
- **Spoiler-Safe Highlighting:** Highlights terms only in settled teaching and practice scopes (`teaching:settled`, `practice:settled`), returning zero spans in active prompt scopes (`teaching:prompt`, `practice:prompt`).
- **Monotonic `summaryOrigin` Protection:** Hand-edited (`user`) summaries are never overwritten by background LLM extraction or graph seeding, while `seed` summaries upgrade cleanly when fuller LLM notes arrive.
- **Silent Lookup Tracking:** Tracks sustained hover (`>= 800ms`), `"Ask about it"`, and drawer opens with a 30-minute per-slug cooldown without re-rendering settled prose mid-hover; surfaces `"Looked up Nx"` badges (`>= 3`) and a `"Most looked up"` overview filter.
- **3-Stage Background Extraction:** Seeds atomic terms from the knowledge graph (0 LLM), pre-seeds new sessions from the opening prompt and plan tree, and coalesces settled turns and side-chat Q&As via watermarked background extraction.
- **Agent Tools:** Registers `glossary_upsert`, `glossary_search`, and `glossary_mute` for `teacher`, `prober`, and `practice` agents.
- **Optional `locale.json` Localization:** Zero-rebuild UI label overrides via `<plugin-data-dir>/locale.json`, with fail-closed fallback to English defaults.

## Localization (Optional)

Create `<plugin-data-dir>/locale.json` (next to `glossary.json`) with any subset of supported UI keys. Missing, invalid, or unknown keys fall back silently to English defaults:

```json
{
  "concept": "Concept",
  "process": "Process",
  "askAboutIt": "Ask about it",
  "askInSideChat": "Ask in side-chat",
  "mute": "Mute",
  "unmute": "Unmute",
  "alreadyKnow": "Already know (mute)",
  "muted": "Muted",
  "lookedUpCount": "Looked up {count}x",
  "summaryHeading": "Summary",
  "detailedNotesHeading": "Detailed Notes",
  "processStepsHeading": "Process Steps",
  "sourcesHeading": "Sources",
  "edit": "Edit",
  "delete": "Delete",
  "confirmDelete": "Confirm delete",
  "save": "Save",
  "cancel": "Cancel",
  "addConcept": "+ Add concept",
  "searchPlaceholder": "Search concepts, aliases, or notes...",
  "mostLookedUp": "Most looked up",
  "filterAll": "All",
  "filterMuted": "Muted",
  "allCourses": "All courses",
  "addToGlossary": "+ Glossary",
  "openSourceChat": "Open source chat",
  "openChat": "Open chat",
  "emptyState": "No concepts yet. Study a session or add your first concept."
}
```

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Local Installation

```bash
npm run build
node scripts/install-plugin-local.mjs "<path-to-learnharness-plugins-dir>"
```

## License

MPL-2.0
