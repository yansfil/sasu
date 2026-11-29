# Build provenance and Hide compatibility

`sasu version --json` reports the Sasu package version, the Git commit and dirty state frozen at build time, and the required Hide contract declaration.
`sasu --version` prints the same identity in a readable form.
`sasu --contract-version` retains its existing plain package-version response for installer probes.
Moving the build, changing the source checkout's HEAD, or running from another project's checkout does not change its build provenance.
Builds outside Git and missing or damaged build metadata report provenance as unavailable and make the version command exit unsuccessfully.

`sasu doctor --json` includes the frozen build identity and the installed Hide version, commit, contract digest and compatibility result in its `contract` section.
It performs only bounded `hide version --json` and `hide contract --json` queries.
Missing executables, invalid responses, mismatched contract digests, unsupported formats and incompatible command or answer structures fail explicitly.
External stderr and credential values are not copied into the report.

The required surface lives in `cli/src/hide-compatibility.ts` beside its structural comparison.
Compatibility checks consumed arguments, options, native argument forwarding, response envelopes, guaranteed answer fields and declared command-specific refusals.
Compatible additional commands, optional options, answer fields and refusal codes are accepted.
A minimum version number or a match against one whole-contract digest does not establish compatibility.
The digest connects the two installed-binary responses; the structural comparison determines compatibility.

Sasu reads two contract formats.
Format 1 is Hide up to 1.2.x: the device an agent runs on is the field `machine`, and the letter topics `request` and `inbox` answer under `result` and `reason`.
Format 2 is Hide 1.3.0: the field is `device_id`, every topic answers `{"ok", "value"}` or `{"ok":false, "error":{"code"}}`, and the `bot` section that replaces `access` is never read.
Any other format fails as `HIDE_CONTRACT_UNSUPPORTED`.
The runtime (`cli/src/implement/hide.ts`) reads the format 2 name first and the 1.2.x name second, for the agent's device and for a refusal's code, so one Sasu runs against both.
`hide agent list` lists every agent, ended ones too, in Hide 1.2.x and only live agents (running, asleep or closed) in format 2; Sasu keeps only registered, running agents either way, and reads the runtime `closed` as well as `running`, `asleep` and `ended`.

The consumed caller command is `hide agent show here`, with no positional arguments, which answers `agent_show`.
Its published contract guarantees the participant fields consumed by Sasu, including nullable `parent` and `project`, and the runtime enum, which holds `running`, `asleep`, `closed` and `ended`.
`hide request send` answers `letter` and `queued`, and `hide inbox` an object whose `letters` is a list.
The required refusal codes cover a caller outside an agent pane, conflicting caller identity, unavailable or ended participants, changed sessions and ambiguous participants.
Removing or renaming a required code fails compatibility.
Hide commit `3245fec3` renamed `pane_capability_required` to `agent_pane_required` when it began refusing checkout-bound callers for delivery and agent commands, so Sasu requires the new code and builds that predate it report `HIDE_CONTRACT_UNSUPPORTED`.
The published refusal list is not exhaustive, and Sasu rejects every failed response, so additional refusal codes remain compatible.

The regression fixtures retain the older public export at commit `72c2113f29b74d60897e62c33031f32a977c6118`, which fails compatibility, and projections of the real `contracts/hide-cli.json` of Hide 1.2.13 (format 1) and of the 1.3.0 candidate (format 2), which pass.
`cli/scripts/project-hide-contract.mjs` makes a projection from a contract file, and `cli/test/fixtures/hide-contract/provenance.json` records each one's source commit, file hash, contract digest and projection hash.
`cli/test/fixtures/hide-answers/` holds real `hide agent list` and `hide agent show here` answers of the same two Hides, which the runtime tests replay; `provenance.json` there says where each came from.
Native runtime acceptance still requires running the actual merged candidate; a passing comparison of the exported contract alone does not establish it.
