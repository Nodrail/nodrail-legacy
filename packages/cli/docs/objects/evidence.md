# Evidence

Evidence is the declared result of a check about one exact revision of the work: tests passed, a scan found nothing, CI went green on this commit. Unlike a [receipt](receipts.md), which an agent reports about itself, evidence is recorded by something other than the agent: the check runner on this machine (`runtime-observed`), or CI verified by the control plane (`externally-verified`). A [gate](gates.md) can require it, with the least authority it trusts, so an agent can't talk its way past a check.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `evidence:`, with a [shape](shapes.md) for its value (engine level 5).
- **Produced by:** a declared [check](checks.md) run through `nodrail mcp --allow-checks` or a job; `nodrail evidence run <name> -- <command>`; or `nodrail evidence submit <name>` from a GitHub Actions job, checked against a verifier.
- **Kept in:** `.git/nodrail/runs/evidence/<name>.jsonl` on this machine (never committed), or the control plane for externally verified evidence.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/tested.yaml
shapes:
  check-run:
    properties:
      exit_code: { type: integer }
evidence:
  tests:
    shape: check-run
    producers: [{ class: runtime-observed }]
    subject: revision
checks:
  tests:
    command: [pnpm, test]
    subject: commit
```

```yaml policies/tested.yaml
- required_engine_version: 5
- rule: Push branches
  command: { prefix: git push origin }
  effect: allow
- gate: Tested before a push
  command: { prefix: git push }
  requires:
    - {
        evidence: tests,
        authority: runtime-observed,
        subject: revision,
        where: { exit_code: 0 },
      }
```

## Full example

The same gate also accepts CI results that a verifier the admin configured (`github-actions`) has checked, so the gate can hold against an agent that controls its own machine.

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/tested.yaml
shapes:
  ci-result:
    properties:
      status: { values: [passed, failed], report: true }
      tests: { type: integer, min: 0, optional: true, report: true }
evidence:
  ci-tests:
    shape: ci-result
    producers:
      - { class: runtime-observed }
      - { class: externally-verified, verifier: github-actions }
    subject: revision
checks:
  ci-tests:
    command: [pnpm, test]
    subject: commit
    record:
      status: { from: exit_code, map: { "0": passed, "*": failed } }
```

```yaml policies/tested.yaml
- required_engine_version: 5
- rule: Push branches
  command: { prefix: git push origin }
  effect: allow
- gate: Tested before a push
  command: { prefix: git push }
  requires:
    - {
        evidence: ci-tests,
        authority: runtime-observed,
        subject: revision,
        where: { status: passed },
      }
```

## Fields

| Field                                  | Type                                        | Default  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------- | ------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `evidence.<name>`                      | object                                      | none     | One evidence, by name. A declared [check](checks.md) of the same name records it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `evidence.<name>.shape`                | a shape's name                              | required | The [shape](shapes.md) of its value. A value the shape refuses is recorded as invalid evidence, which never meets a requirement.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `evidence.<name>.producers[]`          | list, 1 to 10                               | required | Who may produce it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `evidence.<name>.producers[].class`    | `runtime-observed` or `externally-verified` | required | `runtime-observed`: the check runner or `nodrail evidence run` on this machine. `externally-verified`: CI, checked by a verifier.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `evidence.<name>.producers[].verifier` | a verifier's name                           | none     | With `externally-verified`, and only then: the verifier an admin configured in the console (**Settings → Verifiers**). A provider's name alone proves nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `evidence.<name>.subject`              | `revision`, `none` or `key.<name>`          | `none`   | `revision`: each result is about the exact revision (commit, tracked changes, untracked files git doesn't ignore), and a gate with `subject: revision` reads only the current one. `key.<name>` (level 10): each result is about one value of a declared [key](keys.md), this run's, so a gate with `subject: key.<name>` reads only results for its run's value. A local producer must be pinned: a check of the same name, or a `sources` entry. Evidence only a verifier sends needs no pin, and level 13: the control plane [holds it](../evidence.md#evidence-about-a-key). The check runner and `nodrail evidence run` record the run's value from the locked policy's key declaration, never one an agent passes. |

## How it is enforced

- A requirement is met only by the latest event about **this** revision, or this run's key value. A result recorded while the revision changed is about neither, and never counts. With `max_age` or `count`, a [gate](gates.md) also reads how recent and how many.
- A reader older than engine level 10 skips an event about a key: it is never about a revision.
- `authority` on the gate's requirement is the least trusted producer it accepts: `runtime-observed` accepts both producers, `externally-verified` only CI.
- Local evidence is protected from the agent by the hook's guard, not from the machine's owner. For a gate that must hold against an agent that can run any command, require `externally-verified`.
- A connected host reads externally verified evidence from the control plane; `plan` fails activation when a verifier it needs is missing.

## Commands

- `nodrail evidence run <name> -- <command>`: run a check here and record what it observed.
- `nodrail evidence show <name>`: the events recorded, and whether each gate requirement is met now.
- `nodrail evidence submit <name> --result <file>`: from GitHub Actions, send a result as externally verified evidence.
- `nodrail contracts explain evidence:<name>`: its producers and the gates that read it.

## See also

- [Evidence](../evidence.md): producers, the check runner, verifiers and CI in full.
- [Recipes: a gate backed by evidence](../recipes.md#a-gate-backed-by-evidence).
