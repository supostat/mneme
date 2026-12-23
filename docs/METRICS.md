# Mneme proof metrics

The `stats` MCP tool reports proof metrics about the corpus **from the event log
alone** — no note bodies, no LLM, no index: the three proof questions below, the memory-gap
share (n), two corpus
signals (live corpus size by type, and NOOP write-path confirmations), review-friction signals
(staged->resolved latency, review batch sizes, and per-tool errors), human-gate signals
(resolution outcomes, recommendation agreement, menu coverage, active review latency), and the
log footprint. This
document states each, how the `stats` tool computes it, and a hand-reproducible `jq` recipe you
can run yourself.

`jq` is used here for **hand-verification only**. It is **not** a runtime dependency of
mneme; the tool computes every number in `src/stats.ts`, `src/stats-friction.ts` and
`src/stats-footprint.ts`.

## Where the event log lives

The log is **outside the project tree**, per machine, under the corpus home. For a project
whose canonical (real) root is `/Users/you/Projects/mneme`, the events directory is:

```
~/.mneme/-Users-you-Projects-mneme/events/*.jsonl
```

The path segment is the **canonical project root with every `/` replaced by `-`** (the
`mungePath` transform). Resolve your own segment with:

```sh
echo "$(realpath .)" | sed 's#/#-#g'
```

Then set a shell variable used by every recipe below (adjust to your munged segment):

```sh
EVENTS=~/.mneme/-Users-you-Projects-mneme/events
```

Events are newline-delimited JSON split across monthly files (`YYYY-MM.jsonl`). Every recipe
concatenates them and slurps with `jq -s`.

## The accepted population (historical)

Every metric is anchored to the **accepted population**: the distinct `note_id` of a resolution
that kept the note. In schema v1 that is a `note_accepted` event; in schema v2 it is a
`staging_resolve` whose `decision` is `accept` **or** `supersede` (a supersede accepts a new note
while retiring an old one). Every recipe below unions both dialects, so a log spanning the migration
counts identically. This population is **historical** — it includes notes later superseded. Rejected
notes are outside it; NOOP dedups are outside it (v1 `note_deduped` / v2 `remember` with
`dedup.outcome == "noop"`).

```sh
cat "$EVENTS"/*.jsonl | jq -s '[.[] | select(.type=="note_accepted" or (.type=="staging_resolve" and (.decision=="accept" or .decision=="supersede"))) | .note_id] | unique'
```

The **superseded ids** — the set to subtract from the accepted population to get the *live*
corpus — union the v1 `note_superseded.superseded_id` with the v2
`staging_resolve{decision=="supersede"}.superseded_id`:

```sh
cat "$EVENTS"/*.jsonl | jq -s '([.[] | select(.type=="note_superseded") | .superseded_id] + [.[] | select(.type=="staging_resolve" and .decision=="supersede") | .superseded_id]) | unique'
```

`liveAccepted` is then the accepted population minus these ids; the corpus-size recipe below
computes the full difference (`$accepted - $superseded`).

## (a) Are accepted notes reused across sessions?

**Definition.** Denominator = the whole accepted population (the dual-dialect union defined above).
Numerator = accepted notes whose id appears in some `recall.returned_ids` in a session
**different from the note's creation (staging) session**, at a timestamp strictly later than the
staging timestamp. The anchor is the note's **`note_staged`** event (earliest wins), *not* its
acceptance: a note staged in `S1`, accepted in `S2`, and recalled in `S2` crossed a session
boundary at creation and must count. A note reused *before* it was superseded still counts. An
accepted note with no staging anchor cannot be ordered and is not counted. The staging anchor is the
note's `note_staged` (v1) or its `remember` with `dedup.outcome != "noop"` (v2) — a noop never
staged a note, so it is excluded.

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  ([.[] | select(.type=="note_accepted" or (.type=="staging_resolve" and (.decision=="accept" or .decision=="supersede"))) | .note_id] | unique) as $accepted
  | (reduce (.[] | select(.type=="note_staged" or (.type=="remember" and .dedup.outcome!="noop"))) as $e ({};
       .[$e.note_id] as $prev
       | if $prev == null or ($e.ts < $prev.ts)
         then .[$e.note_id] = {session: $e.session_id, ts: $e.ts} else . end)) as $staged
  | [.[] | select(.type=="recall")] as $recalls
  | ([ $accepted[] as $id
       | $staged[$id] as $a
       | select($a != null and $a.session != null and $a.ts != null)
       | select(any($recalls[];
           ((.returned_ids // []) | index($id)) != null
           and .session_id != null and .ts != null
           and .session_id != $a.session
           and .ts > $a.ts)) ] | length) as $numerator
  | {numerator: $numerator, denominator: ($accepted | length)}'
```

## (b) What fraction of accepted notes is never retrieved?

**Definition.** Denominator = the whole accepted population. Numerator = accepted notes never
present in any `recall.returned_ids`. The `stats` tool additionally reports how many of those
never-retrieved notes are superseded, so *dead weight* (accepted, never used, still live) is
distinguished from *lived-updated-not-lifted* (superseded).

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  ([.[] | select(.type=="note_accepted" or (.type=="staging_resolve" and (.decision=="accept" or .decision=="supersede"))) | .note_id] | unique) as $accepted
  | ([.[] | select(.type=="recall") | (.returned_ids // [])[]] | unique) as $retrieved
  | (([.[] | select(.type=="note_superseded") | .superseded_id] + [.[] | select(.type=="staging_resolve" and .decision=="supersede") | .superseded_id]) | unique) as $superseded
  | ([$accepted[] as $id | select(($retrieved | index($id)) == null) | $id]) as $never
  | {numerator: ($never | length),
     denominator: ($accepted | length),
     ofWhichSuperseded: ([$never[] as $id | select(($superseded | index($id)) != null) | $id] | length)}'
```

## (c) How often does recall report degradation?

**Definition.** `recall.degraded === true` over the total number of `recall` events. A recall is
degraded when the cosine channel could not run: the embedder was unavailable, or the index held no
stored vector of either population — notes or map sections. A corpus that so far holds only map
sections is not degraded.

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  ([.[] | select(.type=="recall")]) as $recalls
  | {numerator: ([$recalls[] | select(.degraded == true)] | length),
     denominator: ($recalls | length)}'
```

## Corpus size by type (live)

Live accepted notes joined to the `note_type` of their staging event (`note_staged` or non-noop
`remember`); unmatched notes fall into the
`untyped` bucket. Computed over `liveAccepted`, not the historical population.

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  ([.[] | select(.type=="note_accepted" or (.type=="staging_resolve" and (.decision=="accept" or .decision=="supersede"))) | .note_id] | unique) as $accepted
  | (([.[] | select(.type=="note_superseded") | .superseded_id] + [.[] | select(.type=="staging_resolve" and .decision=="supersede") | .superseded_id]) | unique) as $superseded
  | ([$accepted[] as $id | select(($superseded | index($id)) == null) | $id]) as $live
  | (reduce (.[] | select(.type=="note_staged" or (.type=="remember" and .dedup.outcome!="noop"))) as $e ({};
       if .[$e.note_id] == null then .[$e.note_id] = $e.note_type else . end)) as $types
  | reduce $live[] as $id ({}; ($types[$id] // "untyped") as $t | .[$t] += 1)'
```

## NOOP confirmations

A separate value signal: write-path re-encounters of knowledge the corpus already holds. A NOOP is a
v1 `note_deduped` event or a v2 `remember` whose `dedup.outcome == "noop"`. Not part of (a)/(b).

```sh
cat "$EVENTS"/*.jsonl | jq -s '([.[] | select(.type=="note_deduped")] + [.[] | select(.type=="remember" and .dedup.outcome=="noop")]) | length'
```

Alongside the event count, the `stats` tool reports the count of **distinct re-confirmed notes** —
the v1 `note_deduped.existing_id` unioned with the v2 `remember{dedup.outcome=="noop"}.dedup.nearest_id`.
Ten encounters of one note and ten notes seen once each both yield a count of 10, but the first is one
note re-confirmed ten times and the second is ten notes each re-confirmed once: different corpus
stories.

```sh
cat "$EVENTS"/*.jsonl | jq -s '([.[] | select(.type=="note_deduped") | .existing_id] + [.[] | select(.type=="remember" and .dedup.outcome=="noop") | .dedup.nearest_id]) | unique | length'
```

## (d) How long do staged notes wait before a human resolves them?

**Definition.** For each resolution — v1 `note_accepted` / `note_rejected` / `note_superseded` or v2
`staging_resolve` of any decision — the staged-to-resolved latency. A note re-resolved by a replay
(an accept/supersede replay re-emits `staging_resolve` with a *recomputed, inflated* latency) is
**collapsed to its earliest resolution first** so no note is counted twice, then the median and p90 are
reported by nearest-rank (1-based `ceil(p*n)`). In v2 the latency is logged directly as
`staged_to_resolved_ms`; a v1 resolution derives it from the interval between its own `ts` and its
note's **earliest staging anchor** (`note_staged`, or a non-noop `remember`), counted only when both
timestamps parse and the interval is non-negative. A v1 resolution with no staging anchor contributes
to the batch clustering below but cannot be timed.

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  def secs: sub("\\.[0-9]+Z$";"Z") | fromdateiso8601;                     # ISO ms -> epoch seconds
  (reduce (.[] | select(.type=="note_staged" or (.type=="remember" and .dedup.outcome!="noop"))) as $e ({};
     .[$e.note_id] as $prev | if $prev == null or ($e.ts < $prev) then .[$e.note_id] = $e.ts else . end)) as $staged
  | [.[] | select(.type=="note_accepted" or .type=="note_rejected" or .type=="note_superseded" or .type=="staging_resolve")]
  | group_by(.note_id) | map(min_by(.ts))                                 # D-D: earliest resolve per note
  | map(if (.staged_to_resolved_ms | type) == "number"                    # D-E: v2 logs the latency
          then .staged_to_resolved_ms
          else ($staged[.note_id] as $s | if ($s != null and .ts != null) # v1: derive from the anchor
                  then ((.ts | secs) - ($s | secs)) * 1000 else null end) end)
  | map(select(. != null and . >= 0)) | sort as $d
  | {count: ($d|length),
     median: (if ($d|length)==0 then null else $d[((($d|length)*0.5|ceil)-1)] end),
     p90:    (if ($d|length)==0 then null else $d[((($d|length)*0.9|ceil)-1)] end)}'
```

`fromdateiso8601` cannot parse the millisecond fraction mneme stamps, so `secs` strips it first.
`min_by(.ts)` is a hand-verification shortcut; the `stats` tool additionally drops a null-timestamp
duplicate outright rather than letting it win the collapse.

## (e) How are resolutions batched into review sittings?

**Definition.** Resolutions in **one session** whose successive timestamps stay within
`RESOLVE_BATCH_GAP_MS` (**300000 ms**, five minutes) form one batch; a gap **strictly greater** than
the constant starts a new batch (a gap exactly equal stays in the batch). Cross-dialect: v1 and v2
resolutions cluster together (they are ordered by `ts`, then `note_id`). Resolutions with a null
`session_id` or null `ts` cannot be placed on a timeline and are excluded. The tool reports the
distribution of batch sizes. Duplicates are collapsed (D-D) before clustering, so a replay never
inflates a batch.

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  def ms: sub("\\.[0-9]+Z$";"Z") | fromdateiso8601 * 1000;      # ISO ms -> epoch ms (fraction dropped)
  [.[] | select(.type=="note_accepted" or .type=="note_rejected" or .type=="note_superseded" or .type=="staging_resolve")]
  | group_by(.note_id) | map(min_by(.ts))                       # D-D collapse first
  | map(select(.session_id != null and .ts != null))
  | group_by(.session_id)
  | map(sort_by(.ts, .note_id)                                  # D-C: order within the session
        | reduce .[] as $r ({batches: [], prev: null};
            ($r.ts | ms) as $t
            | if .prev != null and ($t - .prev) > 300000        # D-B: only a strictly larger gap splits
              then {batches: (.batches + [1]), prev: $t}
              else {batches: (.batches[:-1] + [((.batches[-1] // 0) + 1)]), prev: $t} end)
        | .batches)
  | flatten | group_by(.) | map({size: .[0], batches: length})'
```

`fromdateiso8601` cannot read the sub-second fraction, so `ms` drops it and the recipe is
second-accurate; the `stats` tool parses full ISO milliseconds (`Date.parse`) and so respects the
boundary to the millisecond.

## (f) Which tools fail, and how often?

**Definition.** Count of `tool_error` events grouped by `tool` (the sanitized error text is not
aggregated).

```sh
cat "$EVENTS"/*.jsonl | jq -s '[.[] | select(.type=="tool_error")] | group_by(.tool) | map({tool: .[0].tool, count: length})'
```

> From schema v20 a rebuild that fails AFTER a staging decision was committed is not a
> `staging_resolve` tool error: the call succeeds, reports the index as not rebuilt, and the log
> records a `rebuild_failed` event right after the decision's own event. Such failures are not part
> of (f); list them with:
>
> ```sh
> cat "$EVENTS"/*.jsonl | jq -c 'select(.type=="rebuild_failed") | {ts, message}'
> ```

## Метрики человеческого гейта — (g) outcomes, (h) agreement, (i) coverage, (j) active latency

The gate's value is not in rejection counts — a corpus with 197 accepts and 0 rejects says nothing
by itself. These four numbers measure what the gate actually does: how notes are resolved beyond
the binary, whether the human's digit choice agrees with the agent's «← рекомендую» mark, how
completely the calls are instrumented, and how long a review sitting actually takes. They are
computed by `src/stats-gate.ts` from schema-v14 instrumentation: `staging_resolve` and `remember`
events carry an optional `menu {decision_class, options_n, recommended_position, chosen_position}`,
and `staging_resolve` carries `accepted_body_len` / `accepted_anchors_n` stamped at accept time.

**Measurement neutrality.** The `menu` payload and every agreement aggregate are write-only for the
agent: they are never rendered into directives, recall bundles, or any tool response the agent sees
while making a recommendation. An agent that knew its agreement rate would optimize for
coincidence (Goodhart) and destroy the thing being measured. The only outputs are the human-facing
`stats` text and these hand-run recipes.

**Locality.** The engine only counts, locally, on YOUR corpus — nothing is uploaded anywhere.
Publishing any aggregate is a separate human decision. This is also what makes the metric checkable
by anyone: run the recipes below against your own event log.

### (g) Resolution outcomes

**Definition.** Each note's **earliest** resolution (the D-D replay collapse from section (d))
classifies as: `accept` with both measures present → **accepted as-is** (staging `body_len` /
`anchors_n` equal the resolve's `accepted_body_len` / `accepted_anchors_n`) or **accepted after
edit** (either differs); `accept` with a measure missing on either side (pre-v14 records) →
**accepted pre-instrumentation** — honestly unmeasurable, never folded into as-is; `reject`;
`supersede`. **Deferred** = a staged note never resolved whose staging session is over (its
`session_end` appeared, or any later `session_start`). **Silence** = a shown non-empty queue
(`staging_listed{count>0}`) answered by no resolution in the same session before the session
closes; a still-open final session counts as neither deferred nor silence — «ещё думает» is not an
outcome.

> **Оговорка о ложноотрицательных.** Эвристика правки сравнивает только длину тела в code points и
> число якорей, поэтому она **ложноотрицательна**: правка, сохраняющая обе величины (например,
> замена одного якоря другим), невидима. «0 правок» НЕ означает, что человек принимает вслепую —
> это означает лишь, что правок, меняющих длины, не наблюдалось. Читать «accepted after edit» как
> нижнюю границу, никогда как точный счёт.

The accept split:

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  (reduce (.[] | select(.type=="remember" and .dedup.outcome!="noop" and (.body_len|type)=="number")) as $e ({};
     .[$e.note_id] as $prev | if $prev == null or ($e.ts < $prev.ts) then .[$e.note_id] = {ts: $e.ts, bl: $e.body_len, an: $e.anchors_n} else . end)) as $staged
  | [.[] | select(.type=="staging_resolve" or .type=="note_accepted")] | group_by(.note_id) | map(min_by(.ts))
  | map(select(.type=="note_accepted" or .decision=="accept"))
  | map($staged[.note_id] as $s
      | if $s == null or (.accepted_body_len|type) != "number" then "pre-instrumentation"
        elif $s.bl != .accepted_body_len or $s.an != .accepted_anchors_n then "edited"
        else "as-is" end)
  | group_by(.) | map({outcome: .[0], count: length})'
```

Rejected and superseded are plain counts over the same earliest-resolve collapse
(`.decision=="reject"` / `"supersede"`, unioned with the v1 names). Deferred:

```sh
cat "$EVENTS"/*.jsonl | jq -s '. as $all
  | ([.[] | select(.type=="staging_resolve" or .type=="note_accepted" or .type=="note_rejected" or .type=="note_superseded") | .note_id] | unique) as $resolved
  | [.[] | select((.type=="note_staged" or (.type=="remember" and .dedup.outcome!="noop")) and ((.note_id as $id | $resolved | index($id)) | not))]
  | map(select(. as $e | any($all[]; .ts != null and $e.ts != null and .ts > $e.ts
      and (.type=="session_start" or (.type=="session_end" and .session_id == $e.session_id)))))
  | length'
```

Silence episodes (one per session whose last shown queue got no answer before the session closed):

```sh
cat "$EVENTS"/*.jsonl | jq -s '. as $all
  | [.[] | select(.session_id != null and .ts != null)] | group_by(.session_id)
  | map(select(
      ([.[] | select(.type=="staging_listed" and .count > 0)] | length) > 0
      and (([.[] | select(.type=="staging_listed" and .count > 0)] | max_by(.ts).ts) as $shown
           | [.[] | select((.type=="staging_resolve" or .type=="note_accepted" or .type=="note_rejected" or .type=="note_superseded") and .ts > $shown)] | length == 0)
      and ((.[0].session_id) as $sid | ([.[].ts] | max) as $last
           | any($all[]; .ts != null and .ts > $last and (.type=="session_start" or (.type=="session_end" and .session_id == $sid))))))
  | length'
```

### (h) Recommendation agreement

**Definition.** TWO kinds of call carry a `menu`, and their counting disciplines are OPPOSITE, so
they are walked in two separate passes:

- `staging_resolve` (class `curation`) — a batch «прими все» is N calls with the IDENTICAL payload
  inside one sitting, so consecutive same-payload resolves within `RESOLVE_BATCH_GAP_MS`
  (300000 ms) of one session collapse into **one decision**; counting each call would inflate
  agreement by the batch size.
- `remember` (class `plan-fan`) — **one-call-one-decision**: a plan fan stages exactly ONE choice
  note per fan, so every stamped call is a decision of its own and the collapse above is NOT
  applied to this source. The evidence is in a real log: four identical `{options_n 2,
  recommended 1, chosen 1}` payloads 11–12 seconds apart in one session are four genuine fan
  choices — collapsing them would have reported one. A `remember` without a menu (a dev harvest
  artifact, never entitled to one) is not a decision at all.

Each decision agrees when `chosen_position == recommended_position`, sliced by decision class ×
recommended position × options_n — the slices that separate real agreement from «рекомендация
всегда №1, выбор всегда 1» inertia. The tool additionally breaks a RESOLVE batch when an
uninstrumented resolve lands between two identical payloads; the recipe below skips that
refinement (hand-verification, second-accurate).

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  def ms: sub("\\.[0-9]+Z$";"Z") | fromdateiso8601 * 1000;
  def payloadkey: "\(.decision_class)|\(.options_n)|\(.recommended_position)|\(.chosen_position)";
  ([.[] | select(.type=="staging_resolve" and (.menu|type)=="object" and .session_id != null and .ts != null)]
   | group_by(.session_id)
   | map(sort_by(.ts) | reduce .[] as $r ([];
       ($r.menu | payloadkey) as $key
       | ($r.ts | ms) as $t
       | if length > 0 and .[-1].key == $key and ($t - .[-1].t) <= 300000
         then .[:-1] + [{key: $key, t: $t, menu: .[-1].menu}]
         else . + [{key: $key, t: $t, menu: $r.menu}] end))
   | flatten)
  + [.[] | select(.type=="remember" and (.menu|type)=="object")
         | {key: (.menu | payloadkey), t: null, menu: .menu}]
  | group_by(.menu.decision_class, .menu.recommended_position, .menu.options_n)
  | map({class: .[0].menu.decision_class, rec: .[0].menu.recommended_position, options: .[0].menu.options_n,
         decisions: length,
         agreed: ([.[] | select(.menu.chosen_position == .menu.recommended_position)] | length)})'
```

### (i) Menu coverage

**Definition.** The piggyback design has exactly one hole — «вызов есть, поле пустое» — and this
number watches it: the share of **v14+** resolutions that carry a `menu`. Resolutions stamped
before v14 are reported as a separate `pre-instrumentation` line and excluded from the
denominator — otherwise history would misread as 0% coverage. If skills ever stop filling the
field after a refactor, the first `stats` run shows it — not a month of blindness.

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  [.[] | select(.type=="staging_resolve" or .type=="note_accepted" or .type=="note_rejected" or .type=="note_superseded")]
  | {pre_instrumentation: ([.[] | select((.schema_version // 0) < 14)] | length),
     era_resolves: ([.[] | select((.schema_version // 0) >= 14)] | length),
     with_menu: ([.[] | select((.schema_version // 0) >= 14 and (.menu|type)=="object")] | length)}'
```

### (j) Active review latency

**Definition.** Section (d) measures calendar staged→resolved time — in one measurement 74 minutes,
of which nearly all was sleep. This number measures the ACTIVE part: from `staging_listed{count>0}`
(the queue was shown) to the first resolution of the **same session** — the calendar sleep cuts
itself off at the session boundary. One sitting = one sample; median and p90 by nearest-rank. The
existing (d) metric is untouched; the two run side by side.

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  def ms: sub("\\.[0-9]+Z$";"Z") | fromdateiso8601 * 1000;
  [.[] | select(.session_id != null and .ts != null)] | group_by(.session_id)
  | map(sort_by(.ts)
      | reduce .[] as $e ({pending: null, samples: []};
          if $e.type=="staging_listed" and ($e.count // 0) > 0 and .pending == null then .pending = ($e.ts|ms)
          elif ($e.type=="staging_resolve" or $e.type=="note_accepted" or $e.type=="note_rejected" or $e.type=="note_superseded") and .pending != null
          then {pending: null, samples: (.samples + [($e.ts|ms) - .pending])}
          else . end)
      | .samples)
  | flatten | sort as $d
  | {count: ($d|length),
     median: (if ($d|length)==0 then null else $d[((($d|length)*0.5|ceil)-1)] end),
     p90:    (if ($d|length)==0 then null else $d[((($d|length)*0.9|ceil)-1)] end)}'
```

## (k) How large is the event log?

**Definition.** Total bytes across the monthly `*.jsonl` files, plus the count of events per `type`.

```sh
wc -c "$EVENTS"/*.jsonl
cat "$EVENTS"/*.jsonl | jq -s 'group_by(.type) | map({type: .[0].type, count: length})'
```

> **Schema note (v1).** `note_deduped` is emitted **only on the NOOP path** — a same-note
> re-encounter below the supersede threshold — and carries `existing_id` + `similarity`.

> **Schema note (v2).** The write path was renamed and enriched. The rename map is:
> `note_staged -> remember`; `note_accepted` / `note_rejected` / `note_superseded ->
> staging_resolve{decision: accept|reject|supersede}`; `note_deduped -> remember{dedup.outcome:
> "noop"}`. A `remember` carries `note_type`, `body_len`, `anchors_n`, `source` and a `dedup`
> object (`outcome`, `nearest_id`, `similarity`, `supersede_threshold`, `noop_threshold`,
> `degraded`); a `staging_resolve` carries `decision`, `staged_to_resolved_ms`, `commit`,
> `superseded_id` and `suggested` (the last three null when a decision does not use them). Every
> recipe above reads **both dialects** so a log spanning the migration counts identically.
> New v2-only events — `rebuild`, `session_start`, `session_end`, `tool_error` — do not feed the
> metrics above. An **absent `session_end`** means the session was cut off (SIGKILL, kernel panic,
> killed terminal), **not** a data error: Phase-6 duration analysis treats a missing end as normal.

> **Schema note (v3).** The `recall` event is enriched. Alongside `query`, `budget`, `returned_ids`
> and `degraded` it now carries: `mode` (`fused` | `fts_only` | `vector_only` | `none`, from which
> channels ran), `corpus_size` (the full index note count, `SELECT COUNT(*) FROM meta` — **not** the
> candidate union), `timings` (`embed_ms`, `fts_ms`, `fusion_ms`), and `candidates` — up to the
> top **20** notes in fused (pre-budget-cutoff) order. Each candidate records `id`, `type`,
> `fts_rank`, `vector_rank`, `cosine`, `rrf`, `staleness_boost`, `token_est` and the `in_budget`
> decision (`fts_rank` / `vector_rank` / `cosine` / `token_est` / `type` are null when a channel did
> not rank the note or its body was absent). `token_est` estimates the note's own body, without its
> tags; engines before 0.1.27 estimated the body with the tags appended, so a tagged note's
> `token_est` in their events is larger — the event's `mneme_version` tells the two apart, and
> `replay.ts` takes the estimates from the log, so old decisions replay as they were. All other
> events are unchanged from v2.

> **Schema note (v4).** Three workflow-run event types are added — `workflow_run_started` (the run's
> full phase-graph definition + branch anchor + recall config), `workflow_step_applied` (the fold
> source for branch-scoped resume: `result_kind`, `step_id`, `outcome`, `attempt`, an optional `gates`
> report, `harvested_n`), and `workflow_run_marked_stale` (an orphaned run whose branch is gone). All
> carry the project `branch`. None feed the metrics above (the jq recipes filter by specific event
> types); the log-footprint recipe counts them generically by `.type`. Every event now stamps
> `schema_version` 4; the reader normalizes older events and `replay.ts` still refuses only a
> `schema_version` **above** its own. All memory events are unchanged from v3.

> **Schema note (v14).** The human-gate instrumentation. `staging_resolve` and `remember` gain an
> optional `menu {decision_class, options_n, recommended_position, chosen_position}` — the
> digit-menu context the deciding call rode on (`decision_class` is a closed enum: `curation`,
> `plan-fan`); `staging_resolve` additionally carries `accepted_body_len` / `accepted_anchors_n` —
> the accepted note's measures stamped by the producer at accept time (null on reject). Absence of
> `menu` on an older event reads as "not instrumented", never an error; the (i) coverage recipe
> splits its denominator on exactly this version boundary.

## (l) Precision-of-use — did a surfaced note actually get used? · (m) Declaration coverage

**Read this number as biased.** The numerator is the agent's own claim about its own work, so it is
systematically **inflated**. The **trend** across weeks says more than any single level, and levels
are comparable only **inside one generation of the declaring skill** — a reworded instruction
changes the number without anything about the corpus changing.

**Definition.** When a phase opens, its recall bundle is compiled and the notes it surfaced are
recorded on the `workflow_step_applied{result_kind:"recall"}` event as `bundle_notes [{id, type}]` —
this is the **denominator**. When the phase closes, the harvest call MAY carry
`used_notes [{id, evidence}]`: the notes the agent declares it leaned on, each with the place it
influenced the work. Those are the **numerator**. Both sides come from one log and are stitched by
`run_id` + `phase_id`.

```
precision-of-use = |used_notes| / |bundle_notes|      (per note type, and overall)
coverage         = harvests carrying used_notes / all harvests
```

`used_notes` is **three-valued** and the distinction is load-bearing:

| value | meaning | counted in precision | counted in coverage |
|---|---|---|---|
| absent / `null` | the caller was not instrumented | no | denominator only |
| `[]` | the agent looked and declared nothing useful | yes (as 0 used) | yes |
| `[{id, evidence}, …]` | declared uses | yes | yes |

An empty precision population reports **no data**, never `0%`: nobody having declared anything is a
different finding from nothing having helped. Windows are **calendar** windows (30 / 90 days) taken
from the reading moment, so a corpus that slept for a season honestly shows them empty instead of
sliding its horizon onto its own newest event.

**Refusals (fail-closed).** A declaration naming a note the phase never surfaced, or an `evidence`
string that names nothing, refuses the **whole call** — nothing is staged and nothing is logged — so
the populations above never absorb junk.

```sh
# precision-of-use, all time, by note type
cat "$EVENTS"/*.jsonl | jq -s '
  [ .[] | select(.type == "workflow_step_applied") ] as $applied
  | ([ $applied[] | select(.result_kind == "recall" and .bundle_notes != null)
       | { key: (.run_id + " " + .phase_id), value: .bundle_notes } ] | from_entries) as $bundles
  | [ $applied[] | select(.result_kind == "harvest" and .used_notes != null)
      | { used: [ .used_notes[].id ], bundle: ($bundles[.run_id + " " + .phase_id] // []) } ]
  | [ .[] | .bundle[] as $note | { type: $note.type, used: (if (.used | index($note.id)) then 1 else 0 end) } ]
  | group_by(.type)
  | map({ type: .[0].type, bundled: length, used: (map(.used) | add) })'

# declaration coverage
cat "$EVENTS"/*.jsonl | jq -s '
  [ .[] | select(.type == "workflow_step_applied" and .result_kind == "harvest") ]
  | { harvests: length, instrumented: ([ .[] | select(.used_notes != null) ] | length) }'
```

**Write-only for the agent.** These numbers are shown to a **human**, in `stats`, and nowhere else.
They never enter recall ranking — not through `fuseAndFill`, not through a note field, not through a
bundle filter — and they are never rendered into a surface where an agent forms a recommendation. An
agent that can see its own usefulness score starts optimizing for the score (Goodhart) and the
measurement dies; the same neutrality rule already governs (h) agreement.

> **Schema note (v16).** `workflow_step_applied` gains two optional keys: `bundle_notes [{id, type}]`
> on a recall application and `used_notes [{id, evidence}]` on a harvest application. Both are
> optional in the shape (the v4 extend-never-repurpose rule), so pre-v16 events restore unchanged —
> a recall without the key means "the bundle composition is unknown", which is **not** an empty
> bundle, and a harvest without the key stays outside the coverage numerator.

## (n) How often does recall come back with nothing above the threshold?

**Definition.** A `recall` event's `gap` is `true` when neither a note candidate nor a map section
passed the relevance threshold — the agent was shown the memory-gap notice (`RECALL_GAP_NOTICE`, the
last line of that answer). The gap is decided before the budget cut: a note above the threshold that
did not fit the budget closes the gap, because the corpus holds that memory and only the answer was
short of room. The cold-start floor's low-confidence notes do **not** close a gap: they are shown,
but they are not memory above the threshold. Numerator = recalls with `gap == true`; denominator =
recalls that **carry the key** (schema v21 and later). A pre-v21 recall has no `gap` key and says
nothing about the question, so it leaves the denominator — reading its absence as "no gap" would
understate the share on exactly the oldest logs. A log with no instrumented recall reports `n/a`,
never `0%`.

Read it beside (b): a high gap share next to a low never-retrieved share means the questions asked
lie outside what the corpus holds — the signal that something should be recorded, not that recall
is broken. The `stats` tool prints this line right after (c), because it is a recall question; the
letter is (n) because the report numbers its lines in one sequence across every renderer and
(d)–(m) were already taken.

```sh
cat "$EVENTS"/*.jsonl | jq -s '
  ([.[] | select(.type=="recall" and (.gap|type)=="boolean")]) as $instrumented
  | {numerator: ([$instrumented[] | select(.gap == true)] | length),
     denominator: ($instrumented | length)}'
```

> **Schema note (v21).** The `recall` event gains `domains` (the map-domain filter the call rode on,
> `[]` for none), `sections` (the map-section channel's candidates, each with a `returned` flag) and
> `gap`. `returned_ids` and `candidates` stay notes only, so (a), (b) and the offline replay keep
> their meaning. Every new key is optional in the shape: a pre-v21 event reads as "not
> instrumented" for (n), never as a recall without a gap.

> **Schema note (v23).** A producer guarantee, not a payload change (the v19 precedent): from v23 on
> the `recall` candidates are ordered **relevance first** — live anchor class before dead, `rrf`
> descending, `staleness_boost` descending, `id` — so a drifted note never ranks below a less
> relevant fresh one and the boost orders exact relevance ties only. Under v22 and earlier the same
> candidates were ordered by `rrf + staleness_boost`, a formula that no longer exists; the replay
> tool counts those events as pre-rule skips (below). `rrf` and `staleness_boost` keep their meaning
> and remain the two keys; no event shape changed.

> **Schema note (v24).** `remember.dedup` gains `judge` — the System One judge's verdict on the
> staged note against its nearest accepted neighbour: `{model, relation, probabilities, confidence,
> recommended, degraded}`. `null` means no judge was configured (the v14 `menu` discipline: absent
> instrumentation, never "not recommended"); `degraded: true` means the judge was asked and did not
> answer usably, and every answer field is `null`. `recommended` is the producer's verdict under the
> dedup-judge threshold (0.8 over P(supersedes) + P(contradicts)) stamped at write time, so a reader
> never recomputes it with a later threshold; `model` names the model that produced the
> probabilities, because they are not comparable across versions. The neighbour the verdict is about
> is `dedup.nearest_id`, real for an `add` too. `corpus_adopted` gains `judge_flagged_n`: adopted
> notes whose verdict recommended a supersede. The judge never changes `dedup.outcome`, so (a), (b),
> the NOOP confirmations and the human-gate metrics keep their meaning; agreement (h) now also
> measures whether the judge's recommendation was followed wherever the plugin surfaced it.

## Offline replay

The candidate list makes each recall decision **reproducible offline**. `scripts/replay.ts` rebuilds
the ranked, budget-filled decision vector from the logged fusion inputs alone — it never re-runs FTS
or the embedder and **never reads `query`**, so it is safe against a redacted log. With no flags it
**verifies** that the recorded decisions still reproduce (exit 0 when at least one recall reproduces
and all do, else 1); any flag switches to an **alternative** report showing how different parameters
would reshape the decisions (always exit 0). A refusal, I/O failure, corrupt candidate, or usage error
exits 2.

```sh
# Verify the recorded decisions reproduce.
bun scripts/replay.ts "$EVENTS"

# Ask what a different budget or RRF constant would have done.
bun scripts/replay.ts "$EVENTS" --budget 4000 --rrf-k 30
```

Replay refuses any log containing an event whose `schema_version` exceeds the tool's own (it names
both versions), and counts pre-v3 recall events — which carry no candidates — as skipped rather than
failed. Recall events of schema 3 to 22 were decided by the additive formula (`rrf +
staleness_boost`) that v23 replaced; they are counted as **pre-rule** skips — never verified by a
resurrected scorer, never reported as mismatches — and the summary names both skip counts side by
side. Because only the logged **top-20 prefix** is available, a recall whose candidate window is
full while the corpus is larger is marked window-limited: *the corpus exceeds the 20-candidate window
(analysis may be truncated)*. The OK / MISMATCH verdict over that logged prefix is still exact; only
analysis beyond the window is out of reach.
