# Task Classification and Model Routing

**Code:** `src/workflows/classifier.ts`, `src/models/capability-registry.ts`
**CLI:** `forge classify "<goal>"`, `forge models registry`, `forge models route "<goal>"`

## Classification

`classifyTask(goal)` is deterministic and model-free, so it is reproducible and
testable. It returns a strict, validated record:

```json
{
  "category": "coding",
  "complexity": "moderate",
  "risk": "low",
  "requiresApproval": false,
  "requiresNetwork": false,
  "requiresTools": true,
  "multiStep": false,
  "suggestedHarnesses": ["opencode", "pi"],
  "signals": ["coding keywords: implement, unit test"],
  "confidence": 0.75
}
```

- **Categories:** coding, research, engineering, analysis, business,
  documentation, automation, auditing, other. Keyword rules carry strong (3) and
  weak (1) weights; ties break alphabetically so results never depend on map order.
- **Complexity:** multi-step markers, competing strong categories, or long goals
  make a task `complex`; short single-signal goals are `trivial`.
- **Risk:** destructive, publishing, spending, credential, security-policy and
  physical-actuation patterns set `restricted` and `requiresApproval`. Install,
  container, git-history and network patterns set `guarded`.
- **Harness hints:** coding/engineering → OpenCode; automation → Pi; research →
  OpenCode with local fallback; analysis/documentation → local-first.

The classifier is advisory intake, not authority. A restricted classification
only signals that the mission must pass through the existing grant/escalation
gate; it cannot grant anything itself.

## Model capability registry

The registry describes models with a `provenance` label for every entry
(`measured`, `documented`, `configured`, `declared`). The rules:

- A capability is only treated as present when its evidence says so:
  `needsToolCalling` excludes anything not `verified`.
- Unknown cost cannot satisfy a cost cap; unknown context cannot satisfy a
  context minimum.
- `unavailable` models are never selected.
- Ranking is a transparent weighted score (category strength, availability,
  provenance, local preference, latency, cost efficiency), and every selection
  carries the reasons that produced it.

The CLI builds the registry from the providers configured in FORGE with
`provenance: configured` and `capabilities.unknown` until a measurement is
recorded. Nothing is invented from marketing names.

```bash
forge models registry
forge models route "Research event sourcing and cite sources"
```

## Extending

- New category or signal: edit the rule table in `classifier.ts` and add a test.
- New model metrics: register a `ModelProfile` with `provenance: measured` from a
  benchmark run; the selection logic needs no change.
- Model-assisted classification: layer it on top of `classifyTask` output; the
  contract stays the same.

## Known limitations

- Keyword classification can miss paraphrases; confidence is exposed precisely
  so a low-confidence result can escalate to a model-assisted pass.
- The registry starts with configured metadata only; strengths are absent until
  measured. Absence means "not measured", never "bad".
