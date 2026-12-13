# Hover Glossary for LearnHarness

**Language-agnostic inline concept highlighting, instant hover definitions, rich detail drawers, direct side-chat jump, automatic background extraction, and lookup analytics — engineered with zero runtime dependencies.**

[![Version](https://img.shields.io/badge/version-v1.2.0-blue)](./manifest.json)
[![Tests](https://img.shields.io/badge/tests-87%20passing-brightgreen)](./tests)
[![Dependencies](https://img.shields.io/badge/runtime%20deps-0-success)](./package.json)
[![LearnHarness](https://img.shields.io/badge/LearnHarness-v0.8.0%2B-purple)](https://github.com/amosblomqvist/learnharness)
[![License](https://img.shields.io/badge/license-MPL--2.0-orange)](./LICENSE)

---

## Why Hover Glossary?

Dense technical and scientific study sessions introduce dozens of acronyms, pathways, formulas, and domain terms per hour. Stopping mid-explanation to search previous chats breaks reading flow, while static flashcard lists drift out of sync with what you are actually studying.

**Hover Glossary** (`concept-glossary`) turns every settled LearnHarness conversation into a living, self-updating reference layer:

- **Zero friction while reading:** Hover any underlined term for a crisp, scannable definition — no tab switching, no lost scroll position.
- **One click deeper:** Click to open the full Detail Drawer (course-grouped notes, ordered process steps, clickable source chats) or hit **`Ask about it`** to jump straight into a contextual side-chat.
- **Zero manual upkeep:** Automatically seeds terms from your knowledge graph and extracts new concepts and multi-step processes in the background — in whatever language you study.
- **Spoiler-safe by design:** Highlights only settled prose (`teaching:settled`, `practice:settled`) and never leaks answers during active questions or practice prompts (`teaching:prompt`, `practice:prompt`).

> [!IMPORTANT]
> **Requirements & Localization:** Requires LearnHarness `v0.8.0+` with inline plugin hooks ([PR `#1205`](https://github.com/amosblomqvist/learnharness/pull/1205)). UI labels default to **English**, and automatic extraction stays in the exact language of your study chats. To localize UI labels into any language without rebuilding, drop an optional `<plugin-data-dir>/locale.json` next to `glossary.json` (see [Localization](#localization-optional)).

---

## At a Glance

| Capability | What It Does | Key Engineering Detail |
| :--- | :--- | :--- |
| **Two-Tier Hover & Drawer UI** | Crisp hover tooltip + full Detail Drawer on click | `<= 140` char essence (`<= 180` with acronym expansion), 6-line cap, `320px` auto-height |
| **1-Click Side-Chat Jump** | Quotes the hovered/viewed term directly into side-chat | Works on `/chat/*` routes via **`Ask about it`** / **`Ask in side-chat`** |
| **Language-Agnostic Matcher** | Highlights canonical terms, aliases, codes & inflections | 2-pass Dual Trie (`O(N)`, `< 1ms/msg`), `O(K log K)` segment tree for dense matches (`> 64`), 0 language regexes |
| **Spoiler-Safe Scopes** | Suppresses highlights during active prompts | Matches `teaching:settled` & `practice:settled`; returns zero spans in `*:prompt` |
| **Chunked Background Extraction** | Extracts concepts & processes from chats & side-chats | 3-stage pipeline, watermarked `12,000`-char delta batches (up to 6/run, 3 chunks/oversized turn) |
| **Lossless Detail Merge & Dedup** | Keeps growing course notes & prevents duplicate entries | Monotonic `summaryOrigin` (`seed` < `llm` < `user`), safe 2-tier dedup, lossless paragraph merge |
| **Crash-Safe Storage & Concurrency** | Protects user glossary data against crashes & races | Atomic writes + `.bak` auto-recovery, corrupt quarantine, optimistic concurrency (`expectedUpdatedAt` + 64-bit fingerprint) |
| **Silent Lookup Analytics** | Tracks which terms you keep looking up | Sustained hover (`>= 800ms`), `30-min` per-slug cooldown, no mid-hover re-renders, `"Most looked up"` filter (`>= 3`) |
| **Native Agent Tools** | Lets LearnHarness agents read & update the glossary | Registers `glossary_upsert`, `glossary_search`, `glossary_mute` for `teacher`, `prober`, and `practice` |
| **Zero-Rebuild i18n** | Customizes all 28 UI labels via JSON | `<plugin-data-dir>/locale.json` with fail-closed fallback to English defaults |

---

## Architecture

```mermaid
flowchart LR
    Chat["Study & Side-Chats (Settled Turns)"] --> Ext["3-Stage Chunked Extractor (12k Delta Batches)"]
    Graph["Knowledge Graph & Opening Plan"] --> Ext
    Tools["Agent Tools (teacher / prober / practice)"] --> Store["Crash-Safe Store (glossary.json + .bak)"]
    Ext -->|"Lossless Merge & Safe Dedup"| Store
    Store -->|"glossary.updated"| Index["Frontend Glossary Index"]
    Index --> Matcher["2-Pass Dual Trie Matcher (O(N) + Segment Tree)"]
    Matcher -->|"Settled Scopes Only"| Prose["Inline Concept Highlights"]
    Prose -->|"Hover (>= 800ms)"| Tooltip["Hover Tooltip + Ask About It"]
    Prose -->|"Click"| Drawer["Detail Drawer (Notes, Steps, Sources)"]
    Tooltip -->|"30-min Cooldown"| Store
    Drawer -->|"Optimistic Concurrency Edit"| Store
```

---

## Key Features (`v1.2.0`)

### 1. Inline Concept Highlights, Hover Previews & Detail Drawers
- **Hover Tooltip:** Displays a standalone canonical hover essence (targeting `<= 140` chars on regular terms, up to `180` chars when expanding acronyms/abbreviations) in a clean `320px` auto-height popover with a 6-line clamp. States what the term physically or functionally is and its core role without circular tautologies.
- **Direct Side-Chat Jump & Quick Mute:** Every tooltip footer offers a 1-click **`Ask about it`** button (attaching the quoted term to an empty side-chat composer on `/chat/*` routes) and **`Mute`** to hide terms you already know.
- **Click Detail Drawer:** Clicking any underlined term opens the full Detail Drawer separating:
  - **`Summary`** — canonical quick essence
  - **`Detailed Notes`** — broader domain identity + course-tagged Markdown notes (up to `2,000` chars per course, `20` courses per term)
  - **`Process Steps`** — ordered step sequences (up to `12` steps) for multi-step processes
  - **`Sources`** — clickable backlinks (up to `10` per term) to the originating study chats
  - Inline **Edit** / **Delete** controls plus **`Ask in side-chat`**, and a **`+ Glossary`** selection toolbar action to capture highlighted text manually.

### 2. Language-Agnostic Dual-Trie Matcher (`O(N)`, `< 1ms/msg`)
- **2-Pass Priority Resolution:** Canonical terms always resolve ahead of aliases, preventing an alias from shadowing a dedicated entry.
- **Strict-Code Char Trie:** Exact case-sensitive matching for acronyms, mixed-case codes, chemical/molecular notations, and polarity-signed terms (`ER`, `COPI`, `COPII`, `SNARE`, `v-SNARE`, `NADPH`, `FADH2`, `mRNA`, `cAMP`, `pH`, `p53`, `G1/S`, `Ca2+`, `IL-6`), with upward-only `strictCase` classification and 1:1 Unicode subscript/superscript folding.
- **Separator-Aware Folded Token Trie:** Unicode NFD folding, lowercase/sharp-S normalization, en-dash and hyphen awareness, and bounded prefix-stem matching for inflected languages — with **zero language-specific regular expressions**.
- **Dense-Match Performance (`v1.2.0`):** Uses a coordinate-compressed `O(K log K)` segment tree for non-overlapping interval acceptance whenever candidate density exceeds `64` spans per message.

### 3. Chunked Delta Extraction & Safe Deduplication (`v1.2.0`)
- **3-Stage Background Pipeline:**
  1. **Graph Seeding (`0` LLM):** Extracts atomic concepts directly from the knowledge graph.
  2. **Session Pre-Seeding:** Pre-populates entries from new session opening prompts and plan trees.
  3. **Chunked Watermarked Delta Extraction:** Coalesces settled main-chat turns and side-chat Q&As into `12,000`-character delta batches (up to `6` batches per run, `3` forward-progress chunks per oversized turn, `45s` timeout) while injecting compact existing-glossary context (`2,400` chars) to avoid redundant terms.
- **Identity Disambiguation & Polarity-Safe Slugs:** Deterministic slugification folds diacritics to merge spelling variants while minting collision-free hash-suffixed slugs for non-ASCII scripts (Greek, CJK, Cyrillic) and leading/trailing polarity signs (`+`, `-`, `−`). Safe 2-tier canonical-to-alias deduplication enforces conflict, sub-phase, and `strictCase` guards.
- **Lossless Detail Merge & Monotonic `summaryOrigin`:** Hand-edited (`user`) summaries are never overwritten by background LLM extraction or graph seeding, while `seed` summaries upgrade cleanly when fuller `llm` notes arrive. Repeated extractions under the same course tag merge losslessly (no-op on contained snippets, upgrade on supersets, or paragraph-append new facts instead of overwriting).

### 4. Crash-Safe Persistence, Optimistic Concurrency & Silent Lookup Tracking (`v1.2.0`)
- **Atomic Writes & Auto-Recovery:** Persists `glossary.json` via atomic writes with Windows-safe rename retries (`EPERM`/`EBUSY`/`EACCES`), symlink refusal, and JSON depth caps (`24`). Maintains a rolling `glossary.json.bak` backup; if primary storage is ever corrupted, the corrupt file is quarantined (`glossary.corrupt.<ts>.json`) and state recovers automatically from `.bak`.
- **Optimistic Concurrency Control:** Manual edits from the Detail Drawer carry `expectedUpdatedAt` and a 64-bit `expectedFingerprint` hash so stale UI forms never silently overwrite concurrent background updates.
- **Silent Lookup Analytics:** Records sustained hovers (`>= 800ms`), **`Ask about it`** jumps, and drawer opens under a `30-minute` per-slug cooldown (in-memory + persisted `lastLookedUpAt`) without bumping revision or re-rendering prose mid-hover. Surfaces **`Looked up Nx`** badges (`>= 3`) and a **`Most looked up`** filter in the Overview view.

### 5. Native Agent Tools
Exposes three structured tools to LearnHarness `teacher`, `prober`, and `practice` agents:
- `glossary_upsert` — Create or update a concept or multi-step process entry with summary, detailed course notes, aliases, and steps.
- `glossary_search` — Query concepts by keyword, course tag, muted state, or `lookupCount` analytics (e.g., review terms looked up `>= 3` times).
- `glossary_mute` — Mute or unmute a term by slug or name to control inline highlights.

---

## Quick Start (30 Seconds)

### Prerequisites
- Node.js `22+` and `npm`
- LearnHarness `v0.8.0+` (with inline plugin hooks from [PR `#1205`](https://github.com/amosblomqvist/learnharness/pull/1205))

### Clone, Build & Install

```bash
git clone https://github.com/yepyhun/learnharness-hover-glossary.git
cd learnharness-hover-glossary
npm install
npm run build
node scripts/install-plugin-local.mjs "<path-to-learnharness-plugins-dir>"
```

Restart or reload plugins in LearnHarness, then enable **Hover Glossary** in your plugin settings.

### Verify Locally (Typecheck & Tests)

```bash
npm run typecheck
npm test
```

---

## Localization (Optional)

Create `<plugin-data-dir>/locale.json` next to `glossary.json` with any subset of the 28 supported UI keys. Missing, invalid, or unknown keys fall back silently to English defaults:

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

---

## Engineering Guarantees

- **Zero External Runtime Dependencies:** `package.json` declares `"dependencies": {}`, and `scripts/build.mjs` runs `assertZeroExternalDeps` against esbuild metafiles on every build (allowing only Node built-ins `node:fs`, `node:path`, `node:crypto` in `backend.cjs` and zero external imports in `main.js`).
- **Prototype-Pollution & Path-Traversal Hardening:** Rejects `__proto__`, `constructor`, and `prototype` keys; refuses symlinks in both storage (`glossary.json` / `.bak` / `locale.json`) and local plugin installation (`scripts/install-plugin-local.mjs`).
- **87 Automated Tests Across 6 Suites:** Covers end-to-end flows (`e2e`), chunked extraction (`extractor`), DOM/tooltip/drawer UI (`frontend`), Dual-Trie & dense segment-tree matching (`matcher`), crash recovery/concurrency/dedup (`store`), and agent tool contracts (`tools`).

---

## LearnHarness Community Plugin Suite

| Plugin | Focus | Highlights |
| :--- | :--- | :--- |
| [**Exam Planner**](https://github.com/yepyhun/learnharness-exam-planner) | Study Scheduling & Mock Exams | Adaptive FSRS-6 multi-exam planner, interleaved mock exam studio, live focus ring, study clips flipbook & AI strategist |
| **Hover Glossary** *(this repo)* | Inline Reference & Extraction | Language-agnostic inline concept highlights, hover definitions, detail drawers & side-chat jump |
| [**Image Occlusion**](https://github.com/yepyhun/learnharness-image-occlusion) | Visual Spaced Repetition | FSRS-6 SVG image occlusion decks for diagrams, anatomy & visual recall |
| [**Math Verifier**](https://github.com/yepyhun/learnharness-math-verifier) | Deterministic STEM Checking | Zero-dependency pure AST math & physics verifier with 9D SI/angle unit conversion & CODATA 2022 constants |

---

## License

Licensed under the [Mozilla Public License 2.0 (MPL-2.0)](./LICENSE).
