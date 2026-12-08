# Hover Glossary (`concept-glossary`)

Zero-runtime-dependency community plugin for LearnHarness providing language-agnostic inline concept highlighting, instant hover definitions, detail drawers with course history, side-chat integration, automatic background extraction, and lookup analytics.

## Features

- **Language-Agnostic Token-Level Matcher:** Strict-code Trie for acronyms, mixed-case tokens, and chemical/phase formulas (`ER`, `COPI`, `COPII`, `SNARE`, `v-SNARE`, `NADPH`, `FADH2`, `mRNA`, `cAMP`, `pH`, `p53`, `G1/S`, `Ca2+`, `IL-6`) paired with a Unicode NFD-folded, separator-aware prefix Trie (`O(N)` per message, zero language-specific regexes).
- **Spoiler-Safe Highlighting:** Highlights terms only in settled teaching and practice scopes (`teaching:settled`, `practice:settled`), automatically returning zero spans in active prompt scopes (`teaching:prompt`, `practice:prompt`).
- **Hover Tooltip & Detail Drawer:** Instant portaled tooltip (`180ms` cold / `0ms` warm within `400ms`), 1-click mute, and full detail drawer with process steps, course/semester Markdown history, source links, inline edit/delete, and context-aware "Ask in side-chat".
- **Silent Lookup Tracking:** Tracks sustained hover (`>= 800ms`) and drawer opens with a 30-minute per-slug cooldown without re-rendering settled prose mid-hover; surfaces `"Looked up Nx"` badges (`>= 3`) and a `"Most looked up"` overview filter.
- **3-Stage Background Extraction:** Seeds from the knowledge graph (0 LLM), pre-seeds new sessions from the opening prompt and plan tree, and coalesces settled turns and side-chat Q&As via watermarked background extraction.
- **Agent Tools:** Registers `glossary_upsert`, `glossary_search`, and `glossary_mute` for `teacher`, `prober`, and `practice` agents.

## Requirements

- LearnHarness `v0.8.0+` with inline plugin hooks ([PR `#1205`](https://github.com/amosblomqvist/learnharness/pull/1205)).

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
