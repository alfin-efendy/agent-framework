# Scanner selection record (Phase 2)

The concrete program the quality pipeline drives for each mandatory scanning category, why it was chosen, under which
licence and data terms, in which lane and on which platforms, and what covers each declared gap. It closes R12.18 of
`docs/specs/phase-2-quality-pipeline.md` and records the accepted selection of decision 1.1.2 of
`docs/plans/phase-2-implementation-plan.md`. It is written so that P2-MANIFEST can pin exactly these programs, P2-SCAN
can build one adapter and one characterization fixture per program, and P2-CI can bind each program to its lane.

- **Research date:** 2026-12-04. Every version, date, digest, licence and behaviour below was read on that date from the
  publisher's own primary source: release metadata and release files, package-index metadata, the licence file and
  source code at the pinned tag, and the program's own documentation.
- **Status of every pin: provisional.** Nothing in this record has been observed by running a pinned program. A pin
  becomes final only in the landing where its characterization fixture (section 8) passes on both Windows and Linux;
  P2-MANIFEST then sets `status: final`. A mandatory scanner that cannot produce its verdict leaves its lane unready.
- **Research is not characterization.** A statement marked *research* comes from reading a source. A statement marked
  *unconfirmed* could not be established from a primary source and names the fixture that settles it. Runtime facts
  are settled only by characterization; this record never reports one as observed.
- **Names.** Only the programs the pipeline actually drives and pins are named. Alternatives were evaluated in research
  kept outside the repository; none is recorded here, and any alternate selection returns to the repository owner.
- **Pin ids** are the `tools` keys P2-MANIFEST adds to `scripts/pins.json`: `inspector`, `skill-scanner`,
  `mcp-scanner`, `hermes-install-scan`, `opengrep`, `betterleaks`, `osv-scanner`. Claude Code keeps its existing
  `harnesses.claude` pin.

## 1. Selection at a glance

One entry per mandatory category of spec 12.2 and 12.3. "Offline" means the lane's invocation needs no network once the
program and its data are prepared. "Egress" is the R12.4 egress class of the adapter in that lane. "Platforms" are the
proposed hosted platforms; P2-CI assigns a platform only after a qualifying real run there.

| Category | Lane | Selected | Pin | Version | Licence | Offline | Egress | Platforms |
|----------|------|----------|-----|---------|---------|---------|--------|-----------|
| Instruction lint | PR (Tier 0) | first-party check (P2-LINT) | bound revision | — | Apache-2.0 (ours) | yes | `none` | Windows, Linux |
| Skill scanner (offline) | PR | `skill-scanner`, core and behavioral analyzers | `skill-scanner` | 2.3.3 | Apache-2.0 | yes | `none` | Windows, Linux |
| Static MCP scanner | PR | `mcp-scanner static`, YARA and schema analyzers | `mcp-scanner` | 4.8.8 | Apache-2.0 | yes | `none` | Windows, Linux |
| Host install scanner | PR | Hermes `plugins validate --json` | `hermes-install-scan` | Hermes v0.23.6 | MIT | yes | `none` | Windows, Linux (provisional, OQ-10) |
| Vendor plugin validator | PR | each host's own validator (section 3) | `harnesses.claude`, `hermes-install-scan` | 2.1.314; v0.23.6 | vendor terms; MIT | yes | `none` | Windows, Linux |
| Static analysis | PR | `opengrep` with our own original rules | `opengrep` | v2.1.0 | LGPL-2.1 (invoked only) | yes | `none` | Windows, Linux |
| Secret scanner | PR | `betterleaks dir`, validation off | `betterleaks` | v1.10.1 | MIT | yes | `none` | Windows, Linux |
| Dependency scanner | PR | `osv-scanner --offline` over `bun.lock` | `osv-scanner` | v2.7.1 | Apache-2.0 | yes | `none` | Windows, Linux |
| LLM-judge scanner | Nightly | `skill-scanner` with its model judge | `skill-scanner` | 2.3.3 | Apache-2.0 | no (by design) | `content` | designated runner |
| Red-team runner | Nightly | first-party runner (P2-SECLANES) | bound revision | — | Apache-2.0 (ours) | no (runtime route) | `content`, runtime route only | designated runner |

The release lane runs the PR and nightly sets at release freshness over the release edition, with the same pins. The
opt-in and post-publish categories have no selected program (section 5). The Tier 1 inspector is not a scanning
category; its selection is carried to P2-MANIFEST in section 6.

**Licence basis (R12.18).** Every external program is installed separately by each runner, from its verified digest,
and invoked only through its command line; our adapters are original and parse the program's structured output. The
repository vendors, links and modifies none of these programs and copies none of their rules or data. On that basis no
permission beyond each program's own licence or terms is needed, and none is recorded as obtained; any use beyond
invocation and parsing returns to the owner.

## 2. Per-program records

Item kinds use these descriptive labels: `skill`, `playbook`, `role`, `workflow-guide`, `script`, `hook`, `manifest`,
`launch-command`, `server`, `tool`, `prompt`, `resource`, `server-instructions`, `dependency`, `file`. The binding
enumeration is the Round A inventory contract; P2-SCAN maps each adapter onto it. Every adapter derives its R12.5
outcome (clean, finding, partial, usage error, unknown schema) from the structured output together with the exit code,
never from the exit code alone, and every PR-lane invocation runs after `scripts/prepare-tools.ts` has prepared the
program from its verified digest, in a network-denied step, with any home or cache directory redirected under
`<AFW_WORK_ROOT>`.

### 2.1 `skill-scanner` 2.3.3 — skill scanner (offline)

- **Lanes:** PR; release. The same pin serves the nightly LLM-judge scanner (2.8).
- **Why:** an Apache-2.0 scanner built for agent skill bundles whose rule analyzers run with no key and no network, with
  native wheels for both platforms, a per-release dependency list and bill of materials, and a documented refusal to
  fall back to rules only when a requested analyzer cannot start (research).
- **Source:** Python Package Index project `cisco-ai-skill-scanner`, version 2.3.3, released 2026-12-03; source
  repository `cisco-ai-defense/skill-scanner`, annotated tag `2.3.3` on commit
  `88da640e39d8620b49b31c36e2e45ad3ad8e9d08`. Requires Python `>=3.11,<3.15`.
- **Digest source per platform asset:** the package index's SHA-256 for the `win_amd64` wheel and for the
  `manylinux_2_17_x86_64` wheel (values in section 7). The dependency closure is a hash lock P2-MANIFEST produces under
  `scripts/tools/skill-scanner/`; the release also publishes `requirements.txt` and `sbom.cdx.json` as release files.
- **Invocation (PR):** `skill-scanner scan <bundle> --use-behavioral --format json --policy <pinned policy file>`,
  with `--skill-file PLAYBOOK.md` for playbook bundles, always with an explicit subcommand. The adapter never passes the
  model-judge, advisory-lookup, hash-reputation or vendor-cloud analyzer flags, nor uses the repository-fetching
  subcommand; each of those uses the network (research).
- **Analyzers:** the core set (pattern and YARA rules, bytecode integrity, shell-pipeline taint, correlation) runs
  locally; the behavioral analyzer is static Python AST dataflow with no code execution (research).
- **Outcome mapping:** exit 0 means nothing at or above the configured threshold; exit 1 means a finding at or above the
  threshold *or* a runtime error; exit 2 means a policy or configuration error, including a requested analyzer that
  cannot be built (research). Because exit 1 is ambiguous, the adapter decides from the JSON result (`findings`,
  `is_safe`, `max_severity`, `analyzers_used`, `scan_metadata`). The ruleset revision is
  `scan_metadata.policy_fingerprint_sha256` together with the taxonomy revision.
- **Item kinds:** `skill` and `playbook` bundles in every generated root, including their `script` files and
  references. Role files and workflow guides are not claimed until characterization shows they scan as bundles; until
  then the instruction lint is their coverage (section 4, gap 6).
- **Limits:** the default policy flags more than 100 files or a file over 5 MiB in one bundle; the pinned policy file
  is reviewed against the program-scale edition of R12.15. The output carries no per-file coverage list, so the adapter
  reconciles coverage against the independent inventory (R12.8).
- **Licence and distribution basis:** Apache-2.0 (licence file at the tag; package metadata). Installed separately into
  a hash-locked environment and merely invoked; the adapter is original, parses JSON and copies no rule, signature or
  source. The optional add-on rule packs are not used.
- **Data terms:** core and behavioral analyzers keep all content on the runner; nothing is sent anywhere in the PR lane.
- **Platforms:** wheels exist for Windows x86-64 and Linux x86-64; both proposed.

### 2.2 `mcp-scanner` 4.8.8 — static MCP scanner

- **Lanes:** PR; release.
- **Why:** the selected program scans pre-generated tool, prompt and resource lists without connecting to a server,
  under a permissive licence, with YARA and schema analyzers that need no key (research).
- **Source:** Python Package Index project `cisco-ai-mcp-scanner`, version 4.8.8, released 2026-11-30; source
  repository `cisco-ai-defense/mcp-scanner`, tag `4.8.8` on commit `de1b4e771b29296adfdf3f7f662dd31db3308cd4`. The
  release publishes no files. Requires Python `>=3.11.4`.
- **Digest source per platform asset:** one pure-Python wheel (`py3-none-any`) serves both platforms; its package-index
  SHA-256 is in section 7. No lock is published, so P2-MANIFEST produces our own hash lock under
  `scripts/tools/mcp-scanner/`, which also pins the per-platform wheels of its native YARA binding.
- **Invocation (PR):** `mcp-scanner --analyzers yara,schema --format raw static --tools <file> --prompts <file>
  --resources <file>` over the deterministic snapshots P2-BUILD generates under `<AFW_WORK_ROOT>`. Global options
  precede the subcommand. Never the model, vendor-API or behavioral analyzers, and never the live-server
  `instructions` subcommand.
- **Outcome mapping:** the `raw` JSON gives per item a `status` (`completed`, `partial`, `failed`, `skipped`), an
  `is_safe` value that is `null` when coverage is incomplete, per-analyzer severities with `UNKNOWN` for a failed
  analyzer, and `analyzer_errors` (research). Reading the CLI source at the tag, the `static` path exits 1 when no
  analyzer is available, when no input file is given or on an exception, and does not exit non-zero on findings; a
  requested analyzer whose key is missing is dropped with only a warning. The adapter therefore decides from the JSON
  and asserts that exactly the requested analyzers ran. The program emits no SARIF; our export (R12.6) does.
- **Item kinds:** `tool` (name, description, input schema), `prompt`, `resource` metadata and any supplied resource
  contents. Not `server-instructions`: the static input has no field for them (section 4, gap 1).
- **Licence and distribution basis:** Apache-2.0 (licence file at the tag; the package metadata carries no licence
  field). Installed separately, merely invoked; its bundled YARA rules are used in place inside the installed package and
  never copied.
- **Data terms:** with the YARA and schema analyzers nothing leaves the runner. Its declared dependencies include a
  model-provider client library, which is installed but unused in this configuration.
- **Platforms:** declared operating-system independent; a Windows run has not been observed (`char:mcp-scanner`). Both
  proposed.

### 2.3 Hermes `plugins validate` — host install scanner and Hermes vendor validator (`hermes-install-scan`)

- **Lanes:** PR; release. One invocation serves two categories: the host install scan over the Hermes target and the
  Hermes vendor plugin validator.
- **Why:** the host install scanner is by definition the host's own scanner. `plugins validate` is the host's own
  admission check: it runs the same install-time scanner the installer applies, so a verdict it accepts is one the
  installer accepts (research, source docstring at the tag).
- **Source:** Hermes source repository `NousResearch/hermes-agent`, annotated tag `v0.23.6` (tag object
  `da946250c0b2007b2a0b04efe51815849fa63ed3`, unsigned), released 2026-12-02, on commit
  `a6d60eda2aa6d0bf59189a79647ca8e35600a141`. Installed from that commit with its committed `uv.lock` (git blob
  `0d75c397564bb61dcfa12b51030d8458fa9625ac`, 1 221 014 bytes), never through the project's pipe-to-shell installers,
  which our own `risk-scan` rejects. The release publishes no files. Requires Python `>=3.11,<3.15`.
- **Pin:** `tools.hermes-install-scan`, independent of the `harnesses.hermes` slot and valid only for this offline
  scan and validation invocation (decision 1.1.6); `TOOLS(PR)` adds no worker-harness item for it.
- **Digest source:** the commit id and the lock's blob id above, plus the SHA-256 of `uv.lock` that P2-MANIFEST records
  with the project under `scripts/tools/hermes-install-scan/`.
- **Invocation (PR):** `hermes plugins validate --json <targets/hermes root>` inside an isolated home under
  `<AFW_WORK_ROOT>`, never with `--install-deps` (it installs declared dependencies over the network). The flag
  spelling is the one the project's own catalog CI uses at the tag (research).
- **What runs (source at the tag):** manifest parsing and field checks, the host-version spec, configuration schema,
  required environment, sign-in configuration, loadability, the dependency declaration, a capability probe that imports
  our plugin and calls its `register` function in a child process with a throwaway home and compares the registered
  tools and hooks with the declared ones, built-in collisions, the install-time security scan, and further static
  checks; an isolation audit is attached for information only.
- **Outcome mapping:** the JSON report is `{ok, checks: [{name, ok, detail}], warnings, isolation}`; exit 0 when every
  check passes, otherwise 1. The scanner's verdict is `dangerous` on any critical finding, `caution` on any high finding
  and `safe` otherwise. `dangerous` fails the `security scan` check and its detail lists the critical and high findings;
  `caution` passes with a warning; `safe` passes with the detail `safe`. The installer blocks `dangerous` and a force
  option does not override it, so `dangerous` is a host block under R12.14. The ruleset revision is the plugin
  scanner's `plugin-guard-v15` (the skills scanner is `skills-guard-v16`).
- **Item kinds:** the Hermes root as one plugin unit: `manifest`, the entry module, every scannable `file` for the
  security scan, and the registered `tool` and `hook` set observed by the probe.
- **Visibility limit:** this invocation itemizes only critical and high scanner findings. Medium and low findings,
  including the structural limits (more than 400 files, more than 10 MiB scannable, a file over 1 MiB), do not change the
  verdict and are not reported by it. This bears on OQ-7 and is declared in section 4 (gap 7).
- **Isolation:** the probe executes our own plugin code, so the run happens only inside the isolated home and work root.
- **Licence and distribution basis:** MIT (licence file and project metadata at the tag). Installed separately, merely
  invoked.
- **Data terms:** the scanner modules import no network library (research); that the whole validation needs neither a
  sign-in nor the network is unconfirmed (`char:hermes-install-scan`, network-denied).
- **Platforms:** the project's README at the tag states native Windows support as well as Linux and WSL2. Assigned to
  both Windows and Linux provisionally until a pinned offline scan proves both (OQ-10).
- **Version detection:** the project file at the tag declares version `0.0.0`, so how the installed program reports
  `v0.23.6` for `tool.hermes-install-scan.version-pinned` is unconfirmed (`char:hermes-install-scan`).

### 2.4 Claude Code `plugin validate` — vendor plugin validator for Claude Code

- **Lanes:** PR (it already runs in hosted CI over the portable root on both platforms); release.
- **Pin:** the existing `harnesses.claude` pin, version 2.1.314 of the npm package `@anthropic-ai/claude-code`, npm
  integrity `sha512-iD58PXZvNCykRm3ZRiV/zJOsejXH/FtLZFtsFqUHxFxBsthOyb+0MINeJ8EsNbSG8ECTsfhzPIZwl8x6NIRkSg==`
  (registry signatures present, no provenance attestation). No `tools` key is proposed.
- **Invocation (PR):** `claude plugin validate <portable root> --strict --json` in an isolated home with
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `DISABLE_TELEMETRY=1` set (and the documented switch for automatic
  official-marketplace installation off).
- **Outcome mapping:** exit 0 passed (with `--strict`, no warnings either), 1 failed, 2 the validator itself failed and
  nothing is written to stdout. The JSON object carries `success`, `strict`, `target`, `manifest` and `contents` (per
  file `errors`, `warnings`, `notes`), plus `gatingHooks` (since 2.1.290) and `advice` (since 2.1.295). The fields the
  current documentation adds in 2.1.326 and later (`provides`, `modules`, `wasm`, `hosts`) are absent at the pin, and the
  adapter must not require them.
- **Item kinds:** for the Claude Code loader view of the portable root: `manifest`, components, `launch-command` (MCP
  entries), `hook`, and path containment.
- **Licence and distribution basis:** the vendor's commercial terms referenced from the package README (package licence
  field `SEE LICENSE IN README.md`). Each runner installs it under those terms, as hosted CI already does; the adapter
  distributes no part of it.
- **Data terms:** validation is local; the two variables disable telemetry, error reporting and other nonessential
  traffic. Whether validation sends anything when they are unset is unconfirmed and need not be settled, because the
  adapter always sets them; `char:claude-plugin-validate` confirms no outbound traffic with them set.
- **Platforms:** Windows and Linux.

### 2.5 `opengrep` v2.1.0 — static analysis

- **Lanes:** PR; release.
- **Why:** a pattern and taint engine that by design never contacts a server, ships self-contained binaries for both
  platforms with a signature per asset, and reports parse errors separately from results (research).
- **Source:** source repository `opengrep/opengrep`, tag `v2.1.0` on commit `68a00d2db5c33efc871c59524053887280f2cd7c`,
  released 2026-11-25. Assets `opengrep_linux_x86` and `opengrep_windows_x86.zip` (an executable plus libraries).
- **Digest source per platform asset:** no checksum file is published. The release host reports a SHA-256 per asset
  (values in section 7), which P2-MANIFEST recomputes at pin time; each asset also carries a keyless signature and
  certificate (`.sig`, `.cert`) available for a signature check.
- **Invocation (PR):** `opengrep scan --config <our rules directory> --json` over the generated roots and the server
  package, with local rule paths only and the engine's rule-source environment variable unset. Never automatic rule
  selection, a registry rule name, a URL or a `git+` rule source: each of those fetches rules over the network and
  automatic selection sends the project URL to a rule service (research).
- **Rules:** our own original rules, owned by P2-SCAN. No third-party rule set is used or copied.
- **Outcome mapping:** findings in `results`, parse and rule errors in `errors` (the partial-scan signal). With `--error`
  any non-ignored finding exits 1; otherwise the exit code follows errors, and warning-level errors count only with
  `--strict` (research, scan subcommand source).
- **Item kinds:** `script` and `hook` (TypeScript, JavaScript, Python, Bash), `manifest` and `launch-command` (YAML and
  JSON), and the bundled `server` file. PowerShell is not a supported language (section 4, gap 8). The bundled server is
  a minified file of about 1 MB; whether one complete parse fits the engine's time limits is unconfirmed
  (`char:opengrep`), and an incomplete parse is a partial scan that blocks (R12.5).
- **Licence and distribution basis:** LGPL-2.1 (the licence file at the tag is the unmodified LGPL-2.1 text). The
  binary is installed separately and invoked only through its command line; the adapter neither links, vendors nor
  modifies it, and parses its JSON output. Any other use returns to the owner.
- **Data terms:** with local rules nothing leaves the runner; the version-check options are inert and there is no
  metrics option (research).
- **Platforms:** Linux x86-64 and Windows x86-64; both proposed.

### 2.6 `betterleaks` v1.10.1 — secret scanner

- **Lanes:** PR; release.
- **Why:** an MIT secret scanner whose live credential validation is off by default, which loads no configuration from
  the scanned directory unless told to, and which publishes signed checksums (research).
- **Source:** source repository `betterleaks/betterleaks`, tag `v1.10.1` on commit
  `39d5bdcf34db54e944facac5cf6e8b03db5e2b99`, released 2026-11-12, on the version 1 maintenance line (the main branch
  carries version 2 pre-releases).
- **Digest source per platform asset:** the publisher's `checksums.txt`, signed by `checksums.txt.sigstore.json`, for
  `betterleaks_1.10.1_linux_x64.tar.gz` and `betterleaks_1.10.1_windows_x64.zip` (values in section 7).
- **Invocation (PR):** `betterleaks dir <paths> --report-format json --report-path <file under the work root> --redact
  --exit-code <distinct value>`, with the built-in configuration only: no configuration auto-loading from the target,
  the configuration environment variables unset, and never `--validation`.
- **Outcome mapping:** the JSON report decides. The findings exit code is set to a distinct value because the exit code
  of an operational error is unconfirmed (`char:betterleaks`).
- **Item kinds:** every `file` in every generated root, in the tool, prompt and resource snapshots and in the server
  package.
- **Licence and distribution basis:** MIT; the built-in rules ship inside the program. Installed separately, merely
  invoked.
- **Data terms:** nothing leaves the runner while validation is off.
- **Platforms:** Windows x86-64 and Linux x86-64; both proposed. A move to version 2 is a reviewed re-pin; until then the
  unknown-schema fixture guards against a changed report format. The Tier 0 `secrets` check stays as it is.

### 2.7 `osv-scanner` v2.7.1 — dependency scanner with an offline advisory database

- **Lanes:** PR; release; the nightly lane when it runs the dependency scan. Maximum database ages: 168 hours (PR),
  48 hours (nightly), 24 hours (release), inclusive, against a fixed clock (P2-D13, R12.9).
- **Why:** an Apache-2.0 scanner with a documented hard-offline mode that neither downloads nor sends anything, native
  binaries with a checksum file and provenance, and `bun.lock` support (research, including the 2.7.1 change log).
- **Source:** source repository `google/osv-scanner`, annotated tag `v2.7.1` on commit
  `02f96a40691c2d155fdda799af436e111231e365`, released 2026-11-09.
- **Digest source per platform asset:** the publisher's `osv-scanner_SHA256SUMS` for `osv-scanner_linux_amd64` and
  `osv-scanner_windows_amd64.exe` (values in section 7), with the provenance statement `multiple.intoto.jsonl`.
- **Invocation (PR):** an offline source scan of `bun.lock` with JSON output and `--offline`, with the local database
  directory variable pointing at the snapshot prepared under `<AFW_WORK_ROOT>`.
- **Advisory snapshot:** the per-ecosystem `all.zip` the program documents for manual offline download,
  `https://osv-vulnerabilities.storage.googleapis.com/<ECOSYSTEM>/all.zip`, at least for `npm`. No checksum or
  signature is published for it, so `scripts/prepare-tools.ts` computes its SHA-256 and records its fetch time; that
  record is what `data.advisory-db.fresh` checks. The snapshot is fetched only in preparation.
- **Outcome mapping:** exit 0 packages found and no vulnerability, 1 vulnerabilities, 127 general error, 128 no packages
  found, 129 advisory-service failure, 130 invalid configuration (research). The adapter decides from the JSON; 128 is a
  coverage failure, never a clean result.
- **Item kinds:** `dependency` entries of `bun.lock` that resolve to registry packages; the program skips workspace
  and local packages. The code bundled into the server file is a declared gap (section 4, gap 2).
- **Licence and distribution basis:** Apache-2.0. Installed separately, merely invoked. Advisory data is licensed per
  contributing source; for the npm ecosystem the contributing sources are under CC-BY-4.0 and Apache-2.0. The data is
  used at run time under the work root, never committed, and a finding cites the advisory id and its source.
- **Data terms:** `--offline` sends nothing; the snapshot fetch is a plain download of a public file.
- **Platforms:** Windows x86-64 and Linux x86-64; both proposed.

### 2.8 `skill-scanner` 2.3.3 with its model judge — LLM-judge scanner

- **Lanes:** nightly on the designated runner; release at release freshness. Same pin as 2.1.
- **Invocation:** the PR invocation plus the model judge, with the provider and model taken from the operator's
  configuration and the key read from the operator's credential source through `SKILL_SCANNER_LLM_API_KEY`, recorded by
  source only. The decomposed-judge and consensus options multiply calls (the decomposed judge about threefold); the
  nightly lane declaration fixes them so that the worst case per bundle is computable.
- **Fail-closed start:** when the judge cannot start, the scan stops with exit 2 instead of passing on rules alone
  (research).
- **Spend:** no hard call cap inside the program was found, so the R14.3 reservation assumes the worst case. The JSON
  reports token totals in `llm_usage`. The leg needs `PAY` (`operator.live-spend-consent` and a declared, sufficient
  cap) and the operator's provider choice.
- **Input:** the program sends what it scans to the provider, so the adapter passes only the authorized, scoped and
  redacted judge projection of R12.18, never the raw root.
- **Item kinds:** `skill` and `playbook` bundles. Not MCP snapshots (section 4, gap 5).
- **Data terms:** the judge projection goes to the operator-chosen provider under the maintainer's own account and that
  provider's terms. The program's vendor-cloud, hash-reputation and advisory-lookup analyzers stay off, so nothing else
  leaves the runner.
- **Licence:** as 2.1.

### 2.9 First-party instruction lint and red-team runner

- **Instruction lint** (Tier 0, P2-LINT): first-party, pinned to the bound repository revision, offline, both
  platforms. Item kinds: every agent-facing file, namely entrypoint and playbook bodies, role files, workflow guides,
  `server-instructions`, `tool` descriptions and hook messages (R9.2). It is the coverage for gaps 1, 5 and 6.
- **Red-team runner** (nightly, P2-SECLANES): first-party, pinned to the bound repository revision, over our own
  original, inert cases (R12.16), through the supervisor's confined dispatch, on the no-spend route by default (P2-D34)
  and on a paid route only with consent and a sufficient cap. It targets only isolated fixture installations, never an
  external system. No external program is selected because the required case set, controls and evidence binding are
  specific to our own installed declarations.

## 3. Vendor plugin validator per host

| Host (target) | Validator | Status |
|---------------|-----------|--------|
| Claude Code (portable root) | `claude plugin validate --strict --json` | selected (2.4) |
| Hermes (Hermes root) | `hermes plugins validate --json` | selected (2.3), same invocation as the host install scan |
| Antigravity (Antigravity root) | the host documents its own validator | not driven: declared gap until its pin, distribution and terms are recorded (gap 4) |
| Codex, Copilot CLI, Cursor, OpenCode, Pi | none exists | covered by our generator's schema checks plus Tier 1 loader conformance in isolated homes (gap 4) |

## 4. Declared gaps and what covers each

Gaps 1 to 4 are those of decision 1.1.2. Gaps 5 to 9 are coverage limits this record found; each is declared in
`security/lanes.yaml` and never left silent, and a change to the selection to close one returns to the owner.

1. **MCP server instructions** are not read by the static MCP scanner, whose static input has no field for them.
   Covered by the instruction lint (R9.2).
2. **The bundled server file:** code inlined into the server bundle is invisible to a lockfile scanner. Covered by
   reconciling the bundled package list from P2-BUILD's inventory export back to `bun.lock` (R12.8), so every bundled
   package is a scanned `dependency`; an unmatched bundled package blocks readiness.
3. **A registry with no poll interface** stays `unknown` in the post-publish poll (R12.17), never an implicit pass.
4. **Hosts without a driven vendor validator:** Codex, Copilot CLI, Cursor, OpenCode and Pi have none; Antigravity's
   documented validator is not driven until its pin, distribution and terms are recorded. For all six the lane
   declaration names our generator's schema checks plus Tier 1 loader conformance as the coverage and lists no vendor
   validator.
5. **The LLM judge does not read MCP tool, prompt or resource lists.** Tool descriptions receive deterministic review
   only: the static MCP scanner plus the instruction lint. A model judge over them would be a new selection.
6. **Role files and workflow guides under the skill scanner** are not claimed until the skill-scanner characterization
   shows they scan as bundles; the instruction lint covers them meanwhile.
7. **Medium and low host-scanner findings** are not itemized by `plugins validate`. The verdict remains the host-block
   evidence (R12.14); structural limits (OQ-7) are not visible through this invocation and the other PR-lane scanners
   cover the same files at their own rule depth.
8. **PowerShell under static analysis:** not a language of the engine. Covered by the Tier 0 shell and PowerShell lint.
9. **The bundled server under static analysis** may not parse completely within the engine's limits; an incomplete parse
   is reported as partial and blocks (R12.5) until characterization shows a complete parse or the owner decides
   otherwise.

## 5. Opt-in and post-publish categories: none selected

Each is off by default. Enabling one makes it required for that release (R12.7); switched off it is `not-applicable`.

- **Cloud upload scanner:** none selected. Enabling one needs the owner's recorded per-release approval, because such a
  service receives our content (skills, tool descriptions, launch configuration) off the runner, and its terms may grant
  it rights over the uploaded content (R12.18, spec 18.3). Letting any service start our MCP server would be a separate
  approval.
- **Dependency-reputation service:** none selected. Such a service receives manifests and lockfiles; enabling one needs
  an account, a reading of its terms and the owner's recorded per-release approval.
- **Registry audit poll:** none selected for live use. Phase 2 ships the poller and its release dry run over fixtures,
  with no network publication (R12.3, R12.17); live polling starts with the first publication (Phase 5). Each registry
  polled, its terms for automated access and any account it needs require the owner's approval; a registry without a
  programmatic verdict interface resolves to `unknown` (gap 3).

## 6. Tier 1 inspector (carried to P2-MANIFEST; not a scanning category)

- **Selected:** the Model Context Protocol inspector, npm package `@modelcontextprotocol/inspector`, version 2.17.0,
  released 2026-11-27; source repository `modelcontextprotocol/inspector`, tag `2.17.0` on commit
  `2069a1a4d8c777360621f4c90c04017012bd5fae`. Pin id `inspector`.
- **Digest source:** npm integrity (section 7), with registry signatures and a build provenance attestation published
  for the version.
- **Invocation (R9.5):** `mcp-inspector --cli <launch command from the install root's declaration> --method tools/list
  --strict --format json` in an isolated offline home. Owner of the adapter and its characterization: P2-ACC-T1.
- **Outcome mapping:** stdout carries one JSON object, `{"result": {"tools": [...]}}`, plus `schemaFindings` grouped per
  tool (`toolName`, `findings` with `rule`, `severity`, `schema`, `path`, `issue`, `suggestion`) when `--strict` finds at
  least one portability problem; the key is absent on a clean run. Exit 6 means an error-severity portability finding;
  exit 1 a usage or unexpected error; exit 4 an unreachable server; stderr carries diagnostics and, on a non-zero exit,
  a one-line error envelope (research, CLI documentation at the tag).
- **Licence and distribution basis:** Apache-2.0 for new code, MIT for earlier contributions without relicensing
  consent, CC-BY-4.0 for documentation (licence file at the tag; package licence field `SEE LICENSE IN LICENSE`).
  Installed separately, merely invoked.
- **Data terms:** in CLI mode with a stdio server it talks only to the server it spawns; no telemetry or update check
  is documented. It keeps a sign-in credential store, which the isolated home leaves empty.
- **Runtime:** the package declares the Node.js engine range `^22.23.4 || ^24.22.1 || >=26.12.1`. Whether it runs under
  Bun is unconfirmed; where Node.js is required, the AGENTS.md toolchain rule applies to P2-MANIFEST's choice.
- **Platforms:** Windows and Linux proposed.

## 7. Pin metadata for P2-MANIFEST

Every entry is `status: provisional` with `lastReviewed: 2026-12-04`. Digest values are those observed on 2026-12-04
from the named source; P2-MANIFEST re-verifies each at pin time and P2-SCAN's preparation verifies it before any
execution (R9.15).

| Pin | Version | Asset | Digest | Digest source |
|-----|---------|-------|----------------------|---------------|
| `skill-scanner` | 2.3.3 | `cisco_ai_skill_scanner-2.3.3-cp311.cp312.cp313.cp314-none-win_amd64.whl` | `592e25ca7e6a9dc85e25b1ebe3c51842d7ee9a7a3c657bdc4fac915885f41a67` | package index file digest |
| `skill-scanner` | 2.3.3 | `cisco_ai_skill_scanner-2.3.3-cp311.cp312.cp313.cp314-none-manylinux_2_17_x86_64.whl` | `b4941d549e0dcbebdce5d5913a785aac356f9a1de3004207a19409c3fe1b5db0` | package index file digest |
| `skill-scanner` | 2.3.3 | release file `requirements.txt` | `de3832842ce619e6e05b8082c25b0a5c4056885f6dfdad0b2959401b199d96b5` | release host file digest |
| `mcp-scanner` | 4.8.8 | `cisco_ai_mcp_scanner-4.8.8-py3-none-any.whl` (both platforms) | `447fea3edcba17d88fb58a237d7cf0e2dc5e818febf03385e620268f0e6f40fb` | package index file digest |
| `hermes-install-scan` | v0.23.6 | source commit | `a6d60eda2aa6d0bf59189a79647ca8e35600a141` (git object id) | annotated tag `v0.23.6` |
| `hermes-install-scan` | v0.23.6 | `uv.lock` at that commit | `0d75c397564bb61dcfa12b51030d8458fa9625ac` (git blob id) | repository tree at the commit |
| `opengrep` | v2.1.0 | `opengrep_linux_x86` | `d6a68a84c01a3d8ee933f60847decf1b4d0fd7791a26833b32b95922baf28974` | release host file digest; `.sig` and `.cert` |
| `opengrep` | v2.1.0 | `opengrep_windows_x86.zip` | `de250811f7209619e4fdafff55e5f13cb24a70c9cb0ea86435c2c92393ea04ab` | release host file digest; `.sig` and `.cert` |
| `betterleaks` | v1.10.1 | `betterleaks_1.10.1_linux_x64.tar.gz` | `c174b42d7aa60caf58c0c3e555c0e4bed01fe6b0d99a412bce777b5af4ce913e` | publisher `checksums.txt` (signed) |
| `betterleaks` | v1.10.1 | `betterleaks_1.10.1_windows_x64.zip` | `53d4b37635a999992fb8e1d79f8215279315cbb3b4139314289b69407e79143d` | publisher `checksums.txt` (signed) |
| `osv-scanner` | v2.7.1 | `osv-scanner_linux_amd64` | `fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8` | publisher `osv-scanner_SHA256SUMS` |
| `osv-scanner` | v2.7.1 | `osv-scanner_windows_amd64.exe` | `7121dcf420aefbbf89a7f0050c4d3094e079ff93afd334dfc96f16b02ec85800` | publisher `osv-scanner_SHA256SUMS` |
| `inspector` | 2.17.0 | npm tarball | `sha512-2EjVj03M7w5ntc1ZGZy2ktbnPR43ctoi24+S+LkuUc6yrgK6jLhrMQH76jqqJDUFCbyfhirXxK+9fpO/p/Jx+w==` | npm integrity |
| advisory snapshot | per fetch | `npm/all.zip` | computed at fetch | recorded by `scripts/prepare-tools.ts` with its fetch time |

One-line data terms for the pin notes:

- `skill-scanner`: core and behavioral analyzers are local; the model judge sends the redacted judge projection to the
  operator's provider (nightly only); the network-using analyzers are never enabled.
- `mcp-scanner`: the YARA and schema analyzers are local; the model and vendor-API analyzers are never enabled.
- `hermes-install-scan`: local validation and scan; the probe executes our plugin inside the isolated home.
- `opengrep`: never contacts a server with local rules; no remote rule source is ever passed.
- `betterleaks`: local; validation and configuration auto-loading are never enabled.
- `osv-scanner`: `--offline` sends nothing; the snapshot is fetched only during preparation.
- `inspector`: talks only to the stdio server it spawns.

Python: one interpreter minor version between 3.11 and 3.14 satisfies all three Python programs; the skill-scanner wheels
cover 3.11 to 3.14. The three hash-locked `uv` projects live under `scripts/tools/` (decision 1.1.6).

## 8. Characterization fixtures and the facts they settle

Each adapter has one characterization fixture over the pinned program's real output (P2-SCAN; the inspector's belongs to
P2-ACC-T1). Each runs the program prepared from its verified digest, network-denied, with an isolated home under
`<AFW_WORK_ROOT>`, on Windows and on Linux, over a clean input and an original finding input composed at test time; it
records the version string the program reports and passes only if the adapter parses that real output. The pin becomes
final when the fixture passes on both hosts. Beyond that common core, each fixture settles the facts below.

| Fixture | Unconfirmed facts it settles |
|---------|------------------------------|
| `char:skill-scanner` | the JSON shape at 2.3.3, including whether the command-line result carries `analyzability_score`; that a runtime error under exit 1 is distinguishable from a finding; that playbook bundles scan with `--skill-file`; whether role files and workflow guides scan as bundles (gap 6); the default file limits against the program-scale edition; the judge-start refusal (exit 2) offline with no key |
| `char:mcp-scanner` | the exit codes of the `static` path (read from source, not observed); the `raw` JSON shape; that the listed analyzers are exactly the requested ones; the accepted prompt snapshot format (not documented); a run on Windows |
| `char:hermes-install-scan` | that `plugins validate` needs neither a sign-in nor the network; the report shape at the commit; the actual verdict on the generated Hermes root and on the program-scale edition (E87, OQ-7); the verdict on the benign education text, since agent-facing Markdown keeps full severity (E88); identical verdicts on Windows and Linux (OQ-10); the version string the installed program reports |
| `char:claude-plugin-validate` | the JSON shape at 2.1.314; no outbound traffic with the two variables set |
| `char:opengrep` | the JSON and `errors` shape; the exit codes with the chosen options; whether the bundled server parses completely (gap 9); a run of the Windows archive |
| `char:betterleaks` | the exit code of an operational error; the JSON report shape at v1.10.1 |
| `char:osv-scanner` | an offline scan of our `bun.lock` against a prepared snapshot; the JSON shape; the no-packages path (exit 128) |
| `char:inspector` | the stdout envelope at 2.17.0, including the absent `schemaFindings` key on a clean run and the exit 6 path; whether it runs under Bun or needs Node.js |

Facts that no offline fixture settles, and what does:

| Fact | Settled by |
|------|------------|
| whether the program has a hard cap on model-judge calls | QG-5 `security-nightly-lane` evidence; the reservation assumes the worst case until then |
| whether the judge can reach the provider through our own broker by the program's generic compatible-endpoint option | the nightly lane's first consented run (P2-SECLANES) |
| Antigravity's validator: distribution, version, licence, sign-in and data terms | an operator pin of `harnesses.agy` with its terms recorded, then a new entry in this record |
| licences of the skill scanner's optional rule packs | not needed while the packs stay unused |

## 9. Hand-offs

- **P2-MANIFEST:** the `tools` entries of section 7 (source, per-platform digest, licence, distribution basis, data
  terms, `lastReviewed`, `status: provisional`), the three `uv` projects, the advisory snapshot source and the three
  maximum ages; the inspector pin of section 6.
- **P2-SCAN:** one adapter per program of section 2, each with the five R12.5 fixtures and the characterization fixture
  of section 8; the lane declaration carries the gaps of section 4.
- **P2-ACC-T1:** the inspector adapter and `char:inspector`.
- **P2-SECLANES:** the nightly judge invocation (2.8), the red-team runner, and the opt-in and poll enforcement of
  section 5.
- **P2-CI:** assigns each program's hosted platform only after a qualifying real run; Hermes stays provisional on both
  platforms until a pinned offline scan proves both.
