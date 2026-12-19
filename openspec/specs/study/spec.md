# Study - 1-Knowledge-1-Question Endless Learning Specification

## Overview

Study is a Next.js application that transforms knowledge text into interactive 4-choice questions using the Google Gemini API. The app follows an endless learning model (1 knowledge item = 1 generated question) featuring a weighted random question selection algorithm (苦手優先) and continuous answer logging to track overall statistics.

## Data Model

```typescript
// Database tables (Drizzle ORM / Turso) — shapes defined in src/lib/db/schema.ts.
// These are server-side table rows, not client-facing types (client types live
// in src/types/quiz.ts: Question, QuizQuestion, AnswerResult).
interface Knowledge {
  id: number;
  title: string;
  sourceText: string;
  createdAt: Date;
}

interface Question {
  id: number;
  knowledgeId: number; // 1:1 with knowledge
  question: string;
  choices: string[]; // JSON string[]
  correctIndex: number; // Integer index into choices (0..choices.length - 1)
  explanation?: string;
  createdAt: Date;
}

interface AnswerLog {
  id: number;
  questionId: number;
  selectedIndex: number;
  isCorrect: number; // 0 | 1
  answeredAt: Date;
}
```

## Requirements

### R1: Knowledge & Question Generation

**WHEN** user submits knowledge text via form on `/create`
**THEN** `POST /api/questions` triggers Gemini to generate 1 knowledge record and exactly 1 question with 4 choices.

- Title auto-generated from the first 100 characters of input
- JSON validated via Zod schema
- Generated `correctIndex` must be an integer within the four-choice range.
- On parse failure or API error, retry with exponential backoff (max 3 retries)
- All Gemini and parse retries share a 240-second generation time budget. Each Gemini request timeout is capped by the remaining budget; when the deadline expires, generation stops and follows the existing failure response path.
- Generation errors are shown in an alert live region.

### R2: Endless Learning Question Retrieval

**WHEN** user requests a question on `/answer`
**THEN** `GET /api/questions/random` returns a weighted random question favoring incorrectly answered or unanswered questions (苦手優先).

- Excludes the last 10 answered question IDs passed via query parameters (`exclude=1,2,3`)
- Returns choices without `correctIndex` or `explanation`
- Returns 404 if no questions are available in the database

### R3: Answer Submission & Feedback

**WHEN** user selects a choice and clicks submit on `/answer`
**THEN** `POST /api/answers` validates the answer, records an `answerLogs` entry, and returns feedback (`isCorrect`, `correctIndex`, `explanation`). The UI displays a clear 正解! / 不正解 banner, marks the user's selected wrong answer, and highlights the correct answer. A persistent polite live region announces the result and, for an incorrect answer, identifies the correct choice. When a choice is selected, the UI immediately shows a sending state (spinner on the selected choice, other choices disabled) while awaiting server response. Double-submission is structurally prevented.

### R4: Client-Side Choice Shuffle

**WHEN** a question is loaded in the answer view
**THEN** client-side Fisher-Yates shuffle randomizes the choice order and tracks the correct index mapping (`shuffleChoices`).

### R5: Dashboard & Stats

**WHEN** user visits `/` (Home)
**THEN** server component displays today's learning stats (`totalQuestions`, `todayAnswers`, `todayAccuracy`) via direct call to `getStats()` from `answer-repository` (aggregating answer logs from JST day start 00:00 onward via `src/lib/date.ts`), with navigation links to `/create`, `/answer`, and `/questions`.

### R6: Responsive & Accessible Interface

**WHEN** user interacts with any page
**THEN** UI provides mobile-first responsive design (Tailwind v4), touch-friendly buttons (`min-h-12`), and WCAG 2.1 AA compliance (focus rings, contrast). A keyboard-accessible skip link targets the unique `#main-content` landmark on every route and answer state. The answer result is announced through a persistent polite live region. Decorative animation and transitions respect `prefers-reduced-motion`. All buttons and primary navigation links provide immediate tap feedback: a press animation (`motion-safe:active:scale-[0.98]`) on the shared `Button`, inline loading spinners (`loading` prop with `aria-busy` + `disabled`) for asynchronous actions (question generation, next-question, retry, and `router.push` navigation via `useTransition`), pending-navigation feedback on links via `useLinkStatus`, and double-fire guards on `loadNext` / `handleCreate`.

### R7: Question List & Deletion

**WHEN** user visits `/questions` or interacts with question management
**THEN** the application displays a list of created questions (showing question text and creation date formatted in JST via `src/lib/date.ts` (`formatJstDate`)) sorted newest-first (`desc(createdAt), desc(id)`), and provides inline confirmation before deletion.

- Deletion removes the question, its parent `knowledge` record, and all associated `answerLogs` within a single explicit transaction (`src/lib/db/repository/question-repository.ts` `deleteQuestion()`, noting `PRAGMA foreign_keys` is not enabled, so schema-level `onDelete: "cascade"` does not fire).
- When entering the confirmation state, the question text and creation date remain continuously visible, and the row container provides appropriate ARIA labeling (`role="group"` with `aria-labelledby`).
- If deletion fails, the row remains, an error message is displayed with `role="alert"`, and the user can retry.
- After deletion, focus moves to the next remaining row's delete action, or the previous row if there is no next row. When the list becomes empty, focus moves to the create action. Focus is preserved if the user moves elsewhere while deletion is pending.
- If no questions are available, an `EmptyState` component (`src/components/EmptyState.tsx`) is rendered with an action to create questions.

### R8: Difficulty Escalation & Discard

**WHEN** user views a newly generated question on `/create`
**THEN** the application offers "難易度を上げて再作成" (Regenerate at higher difficulty) and "破棄" (Discard) actions.

- **Regenerate:** Submits `POST /api/questions/[id]/regenerate` with `difficulty` (ranging from 2 to 5). The server fetches the source text of the old question, calls Gemini with the corresponding difficulty directive and hard token limit (1024), and atomically replaces the old question, knowledge, and answer logs with the new ones in a single transaction. If LLM generation fails, the old question is preserved untouched. Upon success, the client updates the displayed question and increments the active difficulty (displaying a `難易度 Lv.N` badge). When the maximum difficulty (5) is reached, the button is disabled with an explanatory note.
- **Discard:** Submits `DELETE /api/questions/[id]`, which deletes the question, its parent `knowledge`, and its `answerLogs`. Upon success, the client returns to the input form with the original source text retained in the textarea and difficulty reset to Lv1.
- **Confirmation & Non-Symmetry:** Unlike the question management page (`/questions`), no confirmation dialog is prompted for discard because the question was generated mere seconds ago with zero answer history, and the source text is preserved in the textarea for easy re-creation.
- **Error Handling:** If either action fails, an error message is displayed via `ErrorMessage` and the result screen remains intact. Both buttons are disabled during pending operations.

## API Specification

### 1. `POST /api/questions`

- **Request:** `{ sourceText: string }`
- **Response (201):** `{ id, knowledgeId, question, choices, correctIndex, explanation }`
- **Response (400/500):** `{ error: string }`

### 2. `GET /api/questions/random`

- **Query Param:** `exclude` (comma-separated question IDs, e.g., `?exclude=1,2,3`)
- **Response (200):** `{ id, question, choices }` (No correctIndex or explanation)
- **Response (404):** `{ error: "No questions available" }`

### 3. `POST /api/answers`

- **Request:** `{ questionId: number, selectedIndex: number }`
- **Response (200):** `{ isCorrect: boolean, correctIndex: number, explanation: string }`
- **Response (400/404):** `{ error: string }`

### 4. `DELETE /api/questions/[id]` (`src/app/api/questions/[id]/route.ts`)

- **Path Param:** `id` (positive integer)
- **Response (200):** `{ ok: true }`
- **Response (400):** `{ error: "Invalid question id" }`
- **Response (404):** `{ error: "Question not found" }`
- **Response (500):** `{ error: "Internal server error" }`
- **Note:** 204 No Content cannot be used because the API client (`src/lib/api/client.ts`) always attempts to parse response JSON.

### 5. `POST /api/questions/[id]/regenerate` (`src/app/api/questions/[id]/regenerate/route.ts`)

- **Path Param:** `id` (positive integer)
- **Request:** `{ difficulty: number }` (2 to 5)
- **Response (200):** `{ id, knowledgeId, question, choices, correctIndex, explanation }`
- **Response (400):** `{ error: "Invalid question id" }` or `{ error: "Invalid difficulty" }`
- **Response (404):** `{ error: "Question not found" }`
- **Response (500):** `{ error: string }`
- **Note:** Returns 200 (not 201) because it replaces an existing resource atomically. `maxDuration = 300` to accommodate LLM timeouts.

## Components

### 1. `/` (Home - `src/app/page.tsx`)

- Server component displaying learning statistics (問題数 / 本日の解答数 / 本日の正答率) directly fetched via `getStats()` (using JST day start helper `src/lib/date.ts`)
- Navigation links to `/create`, `/answer`, and `/questions`
- Shared header via `src/app/layout.tsx`

### 2. `/create` (Create - `src/app/create/page.tsx`, `src/app/create/create-form.tsx`)

- Server component shell (`page.tsx`) rendering a `"use client"` form component (`create-form.tsx`) with a labeled, required textarea for knowledge text. The input is submitted through a semantic form and submit button; Enter in the textarea continues to insert a newline.
- Submits text via API client, generates 1 question, displays result with correct answer highlighted, active difficulty badge (`難易度 Lv.N`), live region announcements, "難易度を上げて再作成", "破棄" (danger variant), and demoted `ghost` "続けてもう1問作る" buttons.

### 3. `/answer` (Answer - `src/app/answer/page.tsx`, `use-quiz-session.ts`, `quiz-runner.tsx`, `src/app/answer/choice-state.ts`)

- Thin page wrapper rendering `QuizRunner`
- `use-quiz-session.ts`: State machine hook handling fetching, answering, loading, error states, submitting state, and `mountedRef` guard
- `quiz-runner.tsx`: Display-only component rendering questions, choice buttons, feedback banners, and navigation. A persistent polite live region announces grading feedback, including the correct choice after an incorrect answer.
- `src/app/answer/choice-state.ts`: Pure choice variant logic helper function `choiceVariant()`

### 4. `/questions` (Question List & Deletion - `src/app/questions/page.tsx`, `src/app/questions/question-list.tsx`)

- `page.tsx`: Server component (`dynamic = "force-dynamic"`) fetching questions via `listQuestions()` and formatting creation dates via `src/lib/date.ts` (`formatJstDate`).
- `question-list.tsx`: Client component managing the list and individual row state machine (`idle` → `confirming` → `deleting`), inline confirmation UI, accessibility live regions (`aria-live="polite"` / `role="alert"`), and focus management.

### 5. Common UI Components (`src/components/`)

- `Button.tsx`: Unified button styles with shared `buttonBaseClasses` / `buttonVariants` (including `danger` variant) and `ref` forwarding (`ComponentPropsWithRef<"button">`)
- `NavLink.tsx`: Link wrapper applying the `Button` design system (via `buttonVariants`) plus `useLinkStatus` pending feedback
- `Spinner.tsx`: Shared loading spinner (sizes `sm`/`lg`, colors `current`/`primary`) used by `Button`, `ChoiceButton`, and `LoadingState`; its decorative rotation is disabled when reduced motion is preferred.
- `QuestionCard.tsx`: Display-only question container card (correct answer highlighting via `correctIndex`; no interactive props)
- `StatCard.tsx`: Statistics card with optional linear progress bar (`progress?: number` 0..1) for accuracy visualization; value rendered as text.
- `ProgressBar.tsx`: Shared linear progress bar component used by `StatCard` and answer screen score bar.
- `ResultBanner.tsx`: Correct/incorrect feedback banner
- `ChoiceButton.tsx`: Choice selection button with state highlights
- `EmptyState.tsx`: Empty state display
- `LoadingState.tsx`: Loading spinner/state (renders `Spinner`)
- `ErrorMessage.tsx`: Error display banner
- `src/lib/choice-label.ts`: Choice label formatter (A/B/C/D)
- `src/lib/date.ts`: JST date boundary and formatting helpers (`jstDayStart`, `formatJstDate`)
- `src/lib/cn.ts`: Class name combiner used across UI components
- `src/lib/error-message.ts`: `errorMessage()` helper converting unknown errors to user-facing messages

## LLM Integration

- **Model:** `gemini-3.1-flash-lite`
- **Output:** Exactly 1 question with 4 choices
- **Parameters:** Temperature 0.1, Max Tokens 512 (difficulty 1) / 1024 (difficulty ≥ 2), Timeout 45s
- **Directives:** Level-specific directives (Levels 1–5) and common constraint ("The correct answer MUST be uniquely determinable from the provided text alone. Never require outside knowledge, even at high difficulty."). Lv1 prompt byte-identically matches original base prompt.
- **Resilience:** 3 retries with exponential backoff, 2 parse retries

## Shuffle Algorithm

- Client-side Fisher-Yates shuffle applied to choices only
- Returns `{ choices: string[], choiceIndices: number[] }`

## Weighted Random Selection

- **Unanswered:** Fixed `UNSEEN_WEIGHT = 12`
- **Answered:** `clamp(accuracyTerm × missBonus × masteryDecay × recency × latestMissMult, 0.1, 30)`
  - `accuracyTerm = 1 + 4 * (incorrect / answered)` — ratio axis (legacy)
  - `missBonus = 1 + 0.5 * min(incorrect, 4)` — absolute miss count bonus (1.0–3.0)
  - `masteryDecay = 1 / (1 + 0.35 * min(correct, 5))` — absolute correct count decay (1.0–0.364)
  - `recency = 0.2 → 3.0` linear ramp from `answered_at` elapsed days (caps at 7 days). Floor 1.0 when latest answer was incorrect
  - `latestMissMult = 2` (applied when latest answer was incorrect)
- **Exclusion:** Last 10 answered question IDs (unchanged)
- **Pure logic module:** `src/lib/db/repository/weighting.ts` (`computeWeight(stats, now)` / `pickByWeight()`). `now` is determined once per pick by the caller

## Database

- **Provider:** SQLite via Turso (libSQL)
- **ORM:** Drizzle ORM
- **Tables:** `knowledge`, `questions`, `answerLogs`
- **Repositories:** `src/lib/db/repository/question-repository.ts` (`listQuestions`, `deleteQuestion`, `createKnowledgeWithQuestion`, `getQuestionById`, `pickWeightedRandomQuestion`, `getQuestionSource`, `replaceKnowledgeWithQuestion`), `src/lib/db/repository/answer-repository.ts` (with lazy DB init in `src/lib/db/index.ts`). Cascade policy: explicit child→parent transaction (`answerLogs` → `questions` → `knowledge`), noting that replacement via `replaceKnowledgeWithQuestion()` deletes old `answerLogs` alongside old question/knowledge and creates new ones atomically. `PRAGMA foreign_keys` is not enabled.

## Testing

- **Unit tests:** Vitest (218 tests) covering pure logic (`weighting`, `choice-state`, `shuffle`, `choice-label`, `date`, `llm/parser`, `llm/schemas`, `llm/prompts`), API orchestration (`src/lib/api/client.ts`, `src/app/api/questions/route.ts`, `src/app/api/questions/[id]/route.ts`, `src/app/api/questions/[id]/regenerate/route.ts`, `src/lib/llm/quiz.ts`, `src/app/answer/use-quiz-session.ts`, `src/app/answer/quiz-runner.tsx`, `src/app/answer/page.tsx`), UI components (`Button`, `NavLink`, `ChoiceButton`, `QuestionCard`, `ResultBanner`, `StatCard`, `ProgressBar`, `EmptyState`, `LoadingState`, `ErrorMessage`, `Spinner`), and DB repositories (`src/lib/db/repository/question-repository.ts`, `src/lib/db/repository/answer-repository.ts`). Extended modules include `tests/date.test.ts`, `tests/components/Button.test.tsx`, `tests/api/client.test.ts`, `tests/db/question-repository.test.ts`, `tests/api/questions-id.test.ts`, `tests/api/questions-regenerate.test.ts`, `tests/questions/question-list.test.tsx`, `tests/questions/page.test.tsx`, `tests/create/create-form.test.tsx`, `tests/create/page.test.tsx`, `tests/llm/prompts.test.ts`.
- **Repository tests:** Run against a real, migration-applied libSQL DB via `tests/helpers/db.ts` (`createTestDb()`), with `@/lib/db` mocked to lazily return the current test DB. File-backed temp DB (not `:memory:`) so `db.transaction()` connections share the same database.
- **Coverage gates:** `scripts/check-coverage-tiers.mjs` validates per-tier statement coverage targets from `coverage/coverage-summary.json`. No `INTENTIONALLY_MOCKED` exemptions — all files including repositories are gated. Tiers that match no files are a hard failure. Tier configuration:
  - **Tier 1: Core domain logic** — `src/lib/shuffle.ts`, `src/lib/choice-label.ts`, `src/lib/date.ts`, `src/lib/llm/schemas.ts`, `src/lib/llm/parser.ts`, `src/lib/db/repository/weighting.ts` (also matched by Tier 3 — dual-counted intentionally) — target 90% statements
  - **Tier 2: API / LLM orchestration** — `src/app/api/**`, `src/lib/llm/quiz.ts`, `src/lib/llm/client.ts` — target 80% statements
  - **Tier 2b: API client & utilities** — `src/lib/api/*.ts` — target 85% statements
  - **Tier 3: Data access** — `src/lib/db/repository/*.ts` — target 75% statements
  - **Tier 4: UI state management** — `src/app/answer/**` — target 90% statements + 75% branches
  - **Tier 5: UI components** — `src/components/*.tsx` — target 70% statements
  - **Tier 6: Question management UI** — `src/app/questions/**` — target 85% statements (Note: removing `/questions` requires removing Tier 6 as zero-file-match Tiers are hard errors).
  - **Tier 7: Question creation UI** — `src/app/create/**` — target 85% statements
  - `src/lib/db/schema.ts` and `src/lib/db/migrations/**` are excluded from coverage instrumentation (declarative, zero branches).
- **E2E tests:** Playwright (40 tests across chromium and mobile chrome) covering home, create, answer, and questions (`tests/e2e/questions.spec.ts`) flows. CI runs only the secret-free create and answer specs; the home and questions specs remain in the full local suite because their server pages require Turso.

## Non-Functional Requirements

- Mobile-first responsive design (Tailwind v4)
- Touch-friendly buttons (`min-h-12`)
- WCAG 2.1 AA (focus-visible rings, color contrast)
- Design tokens (surface / surface-2 / muted / on-primary / shadow-card / shadow-raise / animation) centralized in `src/app/globals.css` `@theme`
- Dark mode via `prefers-color-scheme` redefining all color tokens (no manual toggle)
- Animations (`animate-rise` / `animate-pop`) applied only via `motion-safe:` variants to respect `prefers-reduced-motion`
- No result persistence for scores (in-memory analytics via `answerLogs`)
- Destructive operations use inline confirmation, `danger` variant, and `role="alert"` for error messaging.
- **Dependency Updates:** Prefer dependency versions allowed by their declared ranges and preserve the resolved versions in `pnpm-lock.yaml`. When updating package dependencies, include `package.json` and `pnpm-lock.yaml` in the same commit to prevent CI `frozen-lockfile` failures. If a `pnpm-workspace.yaml` setting such as an override must change, synchronize and commit the corresponding lockfile. Keep security overrides temporary and remove them once the upstream dependency ranges include a safe release.
- **Scheduled Dependency Maintenance:** `scripts/dependency-maintenance.sh` operates on an isolated clone of the canonical `origin/main` in a temporary directory under the repository root, directs child-process temporary files into that directory, audits before and after semver-range updates, requires both `package.json` and `pnpm-lock.yaml` to change together, runs the repository security check, then uses normal commit and push commands so all Git hooks execute. It takes an owner-only lock in the repository root to prevent overlapping runs and pushes only to `https://github.com/ponkansh6/study.git`. See `docs/tooling.md` for the local cron schedule and runtime requirements.
- **CI / Git Hooks Invariant:** Three layers — `pre-commit` (seconds, staged scope, auto-fix), `pre-push` (minutes, push-diff scope), `commit-msg` (Conventional Commits format, blocking) — plus `.github/workflows/main.yml` as CI. Pre-push runs against the **committed/HEAD tree** (via `scripts/check-head-typecheck.sh` to prevent partial-commit accidents like uncommitted repository helper modules) in three phases: Phase 1 runs in parallel — preflight (lockfile-sync via `scripts/check-lockfile-sync.sh`, format:check, lint, security via `scripts/check-security.sh`: audit + secretlint, spec-refs via `scripts/check-spec-refs.sh`), unit tests + coverage tiers (`vitest run --coverage`, run once — not duplicated with a plain `vitest run` — only when src/tests/etc. changed), and production build (only when build-relevant paths changed); Phase 2 runs E2E only when UI/API/DB layers changed; Phase 3 checks production schema drift but only as **advisory** (network- and `.env.local`-dependent, does not block push). CI runs `static` (types, lint, format, spec refs, security), `test` (coverage and tiers), and `build-e2e` (production build plus only secret-free create/answer E2E with API mocks). CI excludes the Turso-dependent home/questions E2E and production schema drift, which remains advisory in pre-push. Coverage runs via `pnpm test:coverage` (no separate `pnpm test` step, since it duplicates the coverage run). Pre-commit runs lint-staged (`oxfmt --write` + `vitest related` + secretlint), lint:fast, type-check:fast, spec-update warn, an unstaged src/ changes warn, and a non-blocking lockfile simultaneity warn.

## Deployment

- Runtime: Node.js 24.22.1
- Platform: Vercel / Turso
- Framework: Next.js
- Production build: Webpack (`next build --webpack`), including the pre-push build gate via `pnpm build`.
