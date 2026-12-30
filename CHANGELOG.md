# Changelog

All notable changes to the AGLedger MCP Server will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [4.2.0] - 2026-12-30

Built for AGLedger Server 4.2.0. Permits need a 4.2.0 Server; everything else works with the same Servers as 4.1.0.

### Added

- `agledger_verify` on a permit's audit export returns the permit's evidence as `permit`, beside the chain result: the action digest, who asked, who decided and when, each use of the approval, and the named checks `GET /v1/records/{id}/permit-evidence` runs, computed offline from the signed entries. A failed check makes the verdict `failed` (`valid: false`, `isError` set) on a chain whose signatures verify under the pin too, and `summary` names the check. A pin that is not met stays `unanchored` with `permit.overall: "unproven"`. `permit.status` is given when the export meets the `expectedEntryCount` you pass, or an entry ended the permit (a denial, a revocation, an expiry or its last redemption); `permit.lastEntryStatus` is what the last entry held sets. Both are read from a chain that verifies and are `null` on one that does not.
- The `agledger_api` description walks a permit: create, the approver's queue, approve or deny, redeem, and the evidence read.
- `mcpName` in the package metadata, so the MCP Registry can list the server as `io.github.agledger-ai/mcp-server`.

### Changed

- The entry-count line under a signed checkpoint reads the checkpoint as a floor: `at least N, held by the signed checkpoint at position N`, with the entries here newer than it, and says entries written after the last one are not ruled out. When the export's checkpoint failed, the line says so in place of `no signed checkpoint here holds the count`.
- The `agledger_verify` description says that `isError` is also set for a call that reached no verdict, such as an empty walk.

### Fixed

- A configured delegation (`AGLedger-On-Behalf-Of`) is sent on a permit's `approve`, `deny`, `revoke` and `redeem` routes, which the Server seals it on. The header was left off those four, so the entry recorded the agent alone.
- An agent id given in uppercase (`AGLEDGER_OIDC_AGENT_ID`) is sent in lowercase on the cert exchange. A Server that takes a UUID in a JSON body in lowercase only refused the exchange with 400.
- An OIDC cert is refreshed on time against a Server that starts the cert's validity before its mint. The cert's lifetime was measured from `cert.issuedAt`, which such a Server sets 30 seconds before the mint, so a cert could be held up to 30 seconds past its end and cost a 401 and a second exchange. The lifetime is now measured from the `iat` the cert signs.

## [4.1.0] - 2026-12-16

### Changed

- `agledger_verify` on a walk lists at most 100 items of each list in its result (`chains`, `readTime.chains`, `findings` and the rest), with the chains that failed or could not be verified first. `listsShortened` gives the total and the listed count of each list that was cut, and `summary` says so. The verdict and every count still cover the whole walk, and a walk of 100 chains or fewer is returned whole. A 241-page walk of 12,001 chains returned 76 MB, which a client's stdio buffer took about 20 of the call's 27 seconds to read; the full list is in the JSON output of `agledger verify` or `agledger-verify` on the page files.

## [4.0.0] - 2026-12-05

Built for AGLedger Server 4.0.0. API-key use works against a Server 2.0 or later; OIDC cert exchange needs a Server 4.0.0 or later (against an older Server, keep the previous major release for cert exchange).

### Added

- **`agledger_verify` verifies the org-read log.** Pass as `export` a tree head of `GET /v1/audit/org-reads/checkpoints` with `publicKeys` and `trustAnchors`; add `proof` (from `.../checkpoints/{id}/proof`) and `leaf` (the row of `GET /v1/audit/org-reads`) to check that a read is in it, or pass an array of pages of both listings to recompute every signed root the leaves reach. `cosignerKeys` and `requireCosignature` verify a witness co-signature. `result.kind` is `org-read-checkpoint`, `org-read-proof` or `org-read-log`; failures read `TENANT_CHECKPOINT_CLAIM_MISMATCH`, `TENANT_CHECKPOINT_SIGNATURE_INVALID`, `TENANT_CHECKPOINT_ROOT_MISMATCH`, `TENANT_CHECKPOINT_COSIGNATURE_INVALID` or `TENANT_READ_PROOF_INVALID`.
- **`agledger_verify` verifies a walk of `GET /v1/audit-vault/export` or `GET /v1/audit-vault/schema-chain/export`.** Pass as `export` the array of every page of the walk (each the response body, or a page's NDJSON text); one page alone is a walk of one page, and the pages are put in walk order by what they hold (a page with no entry, as a held-back retry can be, where its `nextCursor` resumes). Every chain is verified through verify-core's `verifyBulkExport` and `verifySchemaChainExport`, and the result is theirs, verdict first: each chain's `extent` (`whole`, or `slice`, which reads `unanchored` at best), whether the `walk` is complete and why not, the `findings` on the pages (`EXPORT_PAGE_CONFLICT`), `readTime` and the Server's unsigned `serverStatement`. The `summary` leads with the verdict, says plainly when the walk is not complete and how many chains it holds only in part, names each chain that did not read trusted with why, and ends with the next step. A batched entry served without its proof is judged against its own page's read time (`exportMetadata.exportDate`); `exportDate` dates the pages that state none, the `Read time:` line says which source dated the walk, and `expectedEntryCount` holds a schema-chain walk. A walk with no entries is `EMPTY_WALK`. The tool count is unchanged.
- **`agledger_verify` takes `checkpoints` and `anchorDocuments` on a walk.** `checkpoints` is a page of `GET /v1/audit-vault/checkpoints` or an array of its pages: each signed checkpoint filed under a chain the walk holds is verified and held to the entry at its position (`CHECKPOINT_HASH_MISMATCH`, `CHECKPOINT_ROW_MISSING`), `chains[].heldTo` says whether the page content or a signed checkpoint holds each chain's last position, and the summary's `Chain ends:` line counts the chain ends a signed checkpoint holds. `anchorDocuments` are compared with the chains the walk holds, judged through the latest page read time (or `exportDate` for pages that state none), with an acknowledgement that does not verify named first where several failures apply to a chain, then a fork, then a cut or a rewrite, and `chain_held_in_part` for an anchor outside the run of a chain held in part. A bulk walk's `query` (and the `Query:` line) says which filter the pages establish; when none is established every chain is a slice. `checkpoints` on an audit export is refused.
- **`agledger_verify` takes `anchorDocuments` and `complianceRecords`** on a record's audit export. Anchor documents from the Server's anchor bucket are compared with the chain (`ANCHOR_CHAIN_CUT`, `ANCHOR_CHAIN_REWRITTEN`, `ANCHOR_FORK`, unless a verified acknowledgement of lost history accounts for it), and compliance record bodies are held to the `contentHash` their entry signs (`CONTENT_HASH_MISMATCH`, `CONTENT_FIELD_DRIFT`, `CONTENT_ROW_UNSIGNED`, `CONTENT_BINDING_MALFORMED`). The export's checkpoint coverage fields and acknowledgements of lost history are verified on every call (`CHECKPOINT_COVERAGE_MISMATCH`, `REWIND_ACKNOWLEDGEMENT_INVALID`). The result carries `anchors`, `attestations`, `checkpointCoverage` and `acknowledgedRewinds`, and the summary a line for each.
- The tool description names every code a walk or an export can report, now including the `ANCHOR_*`, `CONTENT_*`, `BATCH_*` and `HISTORY_SEAL_*` codes, `CHECKPOINT_COVERAGE_MISMATCH`, `REWIND_ACKNOWLEDGEMENT_INVALID` and `EXPORT_PAGE_CONFLICT`.
- `agledger_verify` verifies an export from a Server that signs entries in batches. `signatureCoverage` gains `batched` and `pending`, and when an entry was written just before the export and no batch head covers it yet, the result says so and names the next call: export the record again and verify the new export.
- `agledger_verify`'s `federationKeys` takes ML-DSA-87 and ES384 federation keys, the keys a Server from 4.0.0 holds. Ed25519 keys are still taken, for messages an earlier Server sealed.
- ML-DSA and ES384 vault keys verify.
- `agledger_verify` holds the entries an Ed25519, ES256 or ES384 key signed to the history seal an ML-DSA key signed at that key's retirement, when the `trustAnchors` reach an ML-DSA key. The summary counts the sealed entries; an export with a key no seal covers reads VERIFIED, NOT ANCHORED, never PASS, names each such key with what seals it, and names the next call: retire the key on the Server, export the record again and verify the new export. The result carries `historySeal` and `optionalChecks.history_seal`.
- `agledger_verify`'s `agentKeys` takes ML-DSA-87, ML-DSA-65 and P-384 cert keys (`{"kty":"AKP","alg","pub"}` and `{"kty":"EC","crv":"P-384","x","y"}`), the keys a Server from 4.0.0 binds to a cert. Ed25519 cert keys verify as before.
- `agledger_verify` holds an `/audit-export` to the signed checkpoint it embeds and verifies the Receipts of a `?receipts=true` export. The result carries `checkpointEvidence` and `receipts`, the summary names both, and a Receipt that does not prove its entry fails `RECEIPT_INVALID`.
- **`--max-message-mib` / `AGLEDGER_MAX_MESSAGE_MIB`** sets the largest message the server accepts from the MCP client (default 256 MiB, at most 1024). The MCP SDK's stdio transport closed on a message past 10 MiB and the process exited 0 with nothing written, so an `agledger_verify` call carrying a large walk got no response and no error. The default is higher, and a message past the limit now writes one stderr line naming the limit and the setting and exits 1. The tool description and README state the limit and point to `agledger-verify` and `agledger verify` for a walk too large to send as one message.
- `agledger_verify` takes `acknowledgements` (a JSON array of record exports, bulk pages under a platform key, or `acknowledgedRewinds` items) on a record export or a walk, and reports `suppliedAcknowledgements`. Acknowledgements a Server 4.0.0 walk carries on its pages are read without it.
- `agledger_verify` takes `exportDate` on a record export as well as a walk. A read time you give beats the artifact's own unsigned times; a time earlier than a signed time the artifact holds is refused naming the entry, and `EXPORT_READ_TIME_INVALID` is reported for a stated time that is.
- The summary reports `capped` (each reason a result reads `unanchored` that would read `trusted`, with its sentence), `chainSet`, the `endsAtNullCursor` walk line with each incomplete reason, the `payload.<key>` fields a schema-chain row carries unsigned, and the acknowledgement source.
- The tool description names `heldBy`, `retryAfterSeconds` (1 to 300) and the org-read proof route's terminal 409 (`retryable: false`).

### Changed

- **Node.js 24.6.0 is the floor** (`engines.node` is `>=24.6.0`, was `>=24.0.0`): the Server's default signing algorithm is ML-DSA, which Node.js computes from 24.6.0. On an older Node.js `agledger_verify` leads its `summary` with the running version, that 24.6.0 or later is needed and that the result below is neither a pass nor tamper evidence, and the result carries `runtime: { belowFloor: true, nodeVersion, floor }`.
- **`agledger_verify` reads `Verdict: COULD NOT VERIFY` where the export would be valid had the checks this host refused verified.** An Ed25519 export verified by a server on a host whose OpenSSL FIPS provider is active used to read `Verdict: FAIL` with `isError` set, under any pin. When this host refused signature checks under an algorithm the verifier supports and the export would be valid if those checks had verified, `verdict` is now `unverifiable`, `summary` says how many signature checks could not be computed and under which algorithms, that the signatures this host refused were not verified, so this is not a verified result, and the next step, and `isError` is not set. Under a `trustAnchors` entry this host computes, a key is trusted only through signatures this host computed (a succession with one refused half carries only the edge whose own half this host computed, so the Ed25519 history of a Server that moved to ES384 reads `unverifiable` under the ES384 pin), so a forged succession whose Ed25519 half this host cannot check admits nothing and the forgery reads `failed`; the next step is to verify where the algorithm can be computed. With no such pin the key statements this host could not check are assumed too, and `summary` names the pin given (or that none was), lists the other findings as resting on them, and names the two ways out: pin the Server's current key of an algorithm this host computes, or verify where the algorithm can be computed. `valid` stays false, every failure is still listed, and the result carries `uncomputable`, whose `assumed` says which applied. Anything else failing is still `failed`, and so is a check under a key of a type the verifier cannot compute: the verdict is reserved for a refusal the verifier establishes on this host by its own known-answer test, which nothing in the export can change. On `failed`, the summary names the first failure that is not a check this host could not compute, and sums those up on their own line.
- **A pin held since before the Server moved to ML-DSA reads `Verdict: NOT ANCHORED`, not `Verdict: FAIL`**, with `isError` unset. When `trustAnchors` on an Ed25519, ES256 or ES384 key do not reach the ML-DSA key it handed over to, and the export verifies with that key pinned as well, the result is `verdict: "unanchored"` with `keyTrust.successorPins` naming the key; `summary` gives verify-core's `pinPredatesDetail` sentence, lists the findings as following from the old pin, and says to confirm the Server's current pin with its operator and call `agledger_verify` again with it. A key note that names a key to pin adds that the key comes from the export and is confirmed with the operator first. Anything else wrong beside the old pin still reads `Verdict: FAIL`.
- **`export` takes a record's audit export or the pages of a walk**, and its description says so. An input that is neither is `INVALID_EXPORT`, its message naming both, where it used to name the audit export alone.
- `agentKeys` entries wrapped as `{"publicKeyJwk":{...}}` are read by verify-core, which takes that form as well as the bare JWK; the tool's input schema is unchanged. The README says which forms `agentKeys` takes.
- A federation key-history statement that does not verify takes no part: `agledger_verify` leaves it out, with the keys it alone links, and refuses a history only when it admits none of the keys pinned for that hub. It used to refuse a history holding any such statement.
- The OIDC cert key is now ECDSA P-384 (ES384): the proof of possession and `X-Agent-Signature` are its 96-byte `r||s` signature, and the public key sent at exchange, shown as `agentKey` by `agledger_discover` and added to `AGLEDGER_AGENT_KEYS_FILE` is `{"kty":"EC","crv":"P-384","x","y"}`. A Server from 4.0.0 refuses the Ed25519 key earlier releases sent, and a Server before 4.0.0 accepts only an Ed25519 key, so cert exchange needs a Server 4.0.0 or later.
- A configured delegation token (`AGLEDGER_ON_BEHALF_OF_CMD` / `_FILE`) is sent on the writes the Server seals a delegation on, PATCH of a record included, and no longer on other POSTs, which the Server now refuses with 400 when they carry it.
- `agledger-mcp --help` says the delegation token goes on the writes the Server seals a delegation on, as the README does, rather than on every POST. The `publicKeys` examples in `agledger_verify` are ML-DSA-87 keys and say how an ML-DSA-87 and a P-384 key begin, and the README names the `export` argument.
- `LICENSE` section 7 names AGLedger as the only trademark of AGLedger LLC.
- **Pages of a walk may be given in any order.** The server no longer orders them; verify-core does, by `exportMetadata.cursor` where the pages state it.
- A signed checkpoint, not the export's own `expectedEntries` or the stated count, is what the `Entry count:` line says holds the count; an unsigned count is described as unsigned.
- Anchor documents of other chains are counted on one summary line; `anchors.verdicts` still lists each.

### Fixed

- A large `agledger_verify` message (the pages of a long walk) is read in time proportional to its size. The stdio transport re-scanned the whole buffer for each 64 KiB chunk, so a 192 MiB message took about three minutes to arrive; it now arrives in under three seconds.
- **Importing `@agledger/mcp-server` no longer runs the server.** `main`, `types` and `exports["."]` pointed at the file the `agledger-mcp` bin runs, so `import '@agledger/mcp-server'` started the stdio server (and exited 1 without credentials). They now point at a module that only exports `AgledgerMcpServer` and the rest of the library surface; `dist/index.js` remains the bin.
- The `agledger_api` `params` example creates a record with `criteria` `{"summary":"..."}`, which the seeded `notarize-generic-v1` requires. The quickstart's completion step says a completion belongs to a type with a completion phase. `--help` and the README say no token, cert or private key is written to disk, and that the cert's public key goes to `AGLEDGER_AGENT_KEYS_FILE` when it is set.

## [3.2.0] - 2026-11-23

### Added

- `agledger-mcp --version` (`-V`) prints the version and exits `0`, with no credential needed.
- **`agledger_verify` takes `allowAfterRetirement` and `expectedEntryCount`.** A peer message signed more than 300 seconds after its key's retirement now fails `CHAIN_FEDERATION_WIRE_INVALID`; `allowAfterRetirement: true` accepts and counts it. `expectedEntryCount` holds the export to an entry count taken out of band, so an export cut from the end with its own (unsigned) counts deleted fails `CHAIN_POSITION_GAP` instead of verifying.
- **An OIDC-authenticated server can hand over its cert public key.** The cert carries only a thumbprint, so the agent signatures the server sealed could not be re-verified offline. `agledger_discover` now returns `agentKey.publicKeyJwk`, and `AGLEDGER_AGENT_KEYS_FILE` names a JWK Set the key is added to on each exchange, before the cert is used. A file that is not a `{"keys":[...]}` set is left alone and the call fails `AGENT_KEYS_FILE_FAILED` before anything is signed. Server processes and agledger CLI commands can share one file: each adds its key under `<file>.lock`, and one that cannot take the lock within 15 seconds fails `AGENT_KEYS_FILE_FAILED` naming it.
- `agledger_verify` `agentKeys` takes one JWK, an array, or a `{"keys":[...]}` JWK Set whose entries may wrap the key as `{"publicKeyJwk":{...}}`, as the verifier CLIs' `--agent-keys` does. Only an array was accepted.
- `agledger_api` returns a text response as the Server sent it. The `html` audit export of AGLedger Server 3.0.0 (and a `csv` or `ndjson` one) used to come back as a JSON object wrapping an escaped string; the text block is now the page itself, and `structuredContent` keeps `_raw` and `_contentType`.
- The `agledger_api` description and the README say how to reach the request fields and filters of AGLedger Server 3.0.0: `producedBy` on a record or completion, `traceId`, `originRecordId`, `producedBy[key]`, the numeric `criteriaGt/Gte/Lt/Lte` and `metadataGt/Gte/Lt/Lte` bounds on search, `GET /v1/records/counts` with `groupBy`, and `signatureMeaning` on a verdict (accepted only on an ephemeral OIDC cert; an API key gets a 422).

### Changed

- **`agledger_verify` reports an untampered export under another Server's pin as `NOT ANCHORED`.** When the `trustAnchors` reach none of the export's keys and it verifies without them, `verdict` is `unanchored` (with `valid: false`), the summary opens `Verdict: NOT ANCHORED` and says to check the pin, and `isError` is not set. It used to read `Verdict: FAIL` like a tampered export. `isError` is now set only for a `failed` verdict.
- **`agledger_verify` fails an export cut from the end.** The export is held to the two entry counts it states: fewer entries than `exportMetadata.expectedEntries` is `CHECKPOINT_ROW_MISSING`, and fewer than `exportMetadata.totalEntries` is `CHAIN_POSITION_GAP`. The summary has an `Entry count` line saying which count applied, and `result.entryCount` carries both. An export that verified on 3.1.0 with its tail removed now fails.
- `agledger_verify` runs on `@agledger/verify-core` 2.2.0. A sealed federation message is placed in its key's window with 300 seconds allowed at each edge, so a message signed close to a key change now verifies on the key it names. A signed payload string that begins with U+FEFF no longer fails `CHAIN_PAYLOAD_BINDING_MISMATCH`.
- **Built on `@modelcontextprotocol/server` 2.x** in place of `@modelcontextprotocol/sdk` 1.x. The runtime dependency tree drops from 97 packages to 5. Tool names, descriptions, arguments and results are unchanged. `tools/list` now reports each input schema as JSON Schema 2020-12 (was draft-07) and no longer sends the default `execution.taskSupport: "forbidden"` on each tool.
- **`zod` 4 is required.** The dependency is `^4.2.0`, and the `zod` peer dependency is gone. An embedding host that held zod 3 gets zod 4 alongside it.
- **A program that embeds the exported `AgledgerMcpServer` now holds the `@modelcontextprotocol/server` 2.x `McpServer` through its `mcp` property.** Code that registers more tools on `server.mcp` must be written against the 2.x API.
- `agledger-mcp --help` prints to stdout. A fatal error prints its cause as well as its message, and the whole stack when `DEBUG` is set. SIGINT and SIGTERM end a running token command before the process exits. `--timeout` and `AGLEDGER_TIMEOUT` refuse a value under one millisecond.
- The `agledger_api` description says what a 409 `IDEMPOTENCY_KEY_IN_FLIGHT`, a 409 `IDEMPOTENT_WRITE_COMMITTED` and a 503 `SERVER_SHUTTING_DOWN` ask of the caller. The README and `--help` say that most responses carry `nextSteps`, and that listing pages, `GET /v1/schemas` and `GET /v1/admin/orgs` carry none.
- The README says the interactive API docs at `/docs` are available only when the operator enables them. Tool and resource descriptions describe the export a caller holds rather than the Server's storage.

### Fixed

- **`agledger_api` refuses a `params` value nested below the bracket form, and sends nothing.** `{ criteriaGte: { amount: 500 } }` becomes `criteriaGte[amount]=500`; an object one level deeper, or inside an array, used to be sent as `[object Object]`. It now returns `INVALID_ARGUMENT`.
- **`agledger_api` no longer fails a write that succeeded with an empty body.** A 204, or any empty body under a JSON content type, returned `UNKNOWN_ERROR: Unexpected end of JSON input`, which an agent could retry as a failed write. An empty body is now `{}`, and a body that does not parse under a JSON content type comes back as `{ _raw, _contentType }`.
- An error result carries `httpStatus`, and `retryAfter` in seconds when the Server sent a `Retry-After` header. The Server's own fields are forwarded as sent and win over both.
- A failed connection says why. `fetch failed` is followed by the cause (`ECONNREFUSED`, `ENOTFOUND`, a certificate error), with a suggestion for each; a certificate that is not accepted points at `NODE_EXTRA_CA_CERTS`. The same holds for `agledger_discover` and the resources.
- Reading `agledger://openapi` or `agledger://llms.txt` after the Server refused the call includes the Server's `detail` and `recoveryHint`, not only `HTTP 401`.
- `agledger_discover` marks a section the Server refused with `httpStatus` and `error: true` and the Server's body. A failed scope-profiles call used to be omitted, and a refused health or identity call was stored as if it were the answer.
- An API URL with a path prefix keeps it. `https://gateway.example/agledger` used to send `/v1/records` to `https://gateway.example/v1/records`; requests now go to the prefix followed by the path, and are still pinned to the configured origin.

## [3.1.0] - 2026-11-05

### Added

- **`agledger_verify` re-binds inlined evidence.** On an export fetched with `?evidence=true`, each completion's evidence body and each dispute's filed payload is hashed (SHA-256 over RFC 8785) against the hash its entry signs. An edited body fails `CHAIN_EVIDENCE_BINDING_MISMATCH` where it used to pass. `result.evidenceBinding` counts them, and the summary names a failed or encrypted-mode body. Requires `@agledger/verify-core` 2.1.0.
- **`federationKeys` on `agledger_verify`** verifies the peer messages a receiving Server seals from federation, against the keys you supply. `result.federationWire` reports `present`, `verified`, `failed` and `afterRetirement` counts, and a failure is `CHAIN_FEDERATION_WIRE_INVALID`. An entry's `history`, taken from the peer's `GET /.well-known/agledger-federation-keys.json`, lets messages sealed before the peer changed its federation key still verify.

### Fixed

- The `agledger_api` description states that listing pages, `GET /v1/schemas` and `GET /v1/admin/orgs` carry no `nextSteps`, and that the discovery documents and `/a2a` sit at the root rather than under `/v1/`.

### Changed

- The README states that the package needs an AGLedger Server 2.0 or later and names the last release for a 1.x Server.

## [3.0.0] - 2026-10-05

Targets API 2.0 only.

### Breaking

- **`agledger_verify` takes `requireSuppliedKeys`, not `requireOutOfBandKeys`.** Behavior is unchanged, but the old name is refused as an unknown argument. In the result, `keyProvenance.outOfBand` is now `keyProvenance.supplied`, `optionalChecks` carries `key_anchoring`, and every result carries `keyTrust`.
- **`agledger_verify` reports a verdict, as `@agledger/verify` and `agledger verify` do.** `structuredContent` carries `verdict`: `trusted` when the chain is valid and `keyTrust.status` is `walked`, `failed` when it is not valid, and `unanchored` otherwise. The text block mirrors `structuredContent` as JSON and adds a `summary` (`Verdict: PASS`, `Verdict: VERIFIED, NOT ANCHORED` or `Verdict: FAIL`) with the next step. An unanchored result is not a trusted verdict, and `isError` stays false for it. Pass `trustAnchors` to get a trusted verdict.

### Added

- **`trustAnchors` and `distrustedKeys` on `agledger_verify`.** `trustAnchors` takes SPKI digests (`sha256:<hex>`) of vault keys you obtained out of band, and the signed key statements in the export are walked from them. An entry signed by a key the walk does not reach fails `CHAIN_SIGNING_KEY_UNANCHORED`, and a statement that does not hold fails with `KEY_STATEMENT_INVALID`, `KEY_CLOSURE_INVALID` or `CHAIN_KEY_WINDOW_DRIFT`. `distrustedKeys` takes your `VAULT_DISTRUSTED_KEYS` entries and requires `trustAnchors`; a pin may carry a date (`sha256:<hex>@<instant>`) to vouch for what the key signed before that instant. Invalid input is refused with `INVALID_ARGUMENT`. Requires `@agledger/verify-core` 2.0.0.
- When an API 2.0 export lists a distrusted key and your call did not pass the matching `distrustedKeys` entry, the `CHAIN_KEY_WINDOW_DRIFT` or `KEY_CLOSURE_INVALID` finding names the entry to confirm with the Server's operator.
- `agledger_verify` reports an unsigned entry written while the vault was signing as the new `CHAIN_ENTRY_UNSIGNED`, and an entry that names a key but carries an all-zero signature as `CHAIN_SIGNATURE_INVALID`.

### Changed

- **A timeout returns the key to retry with, and `--timeout` exists.** A POST that times out or loses its connection returns the `Idempotency-Key` it sent as `idempotencyKey`; retry with that exact key to avoid creating a second record. `--timeout <seconds>` (or `AGLEDGER_TIMEOUT`) sets the wait for each response, default 30; anything other than a positive number up to 2147483 exits 2.
- **A malformed API URL refuses startup.** An `--api-url` or `AGLEDGER_API_URL` that is not an absolute `http` or `https` URL exits 2 before the server accepts a connection, and names where the URL came from.
- A refused OIDC cert exchange reports the Server's `detail`, which API 2.0 error bodies carry in place of a top-level `message`.
- A key statement that counts for nothing only because its signer is distrusted and dated before the cutoff is reported as a `keyTrust.notes` entry (`Key note:` in the verdict text) rather than a finding.
- The README states that under cert auth the Server verifies the body signature on every authenticated route and seals it into each chain entry the request writes. `X-Agent-Signature` is sent only with the OIDC cert credential and only on a request with a body.
- The README states that `AGLEDGER_OIDC_AGENT_ID` is an assertion, not a choice of agent. A cert is bound to the agent the token names; if `AGLEDGER_OIDC_AGENT_ID` names a different agent, or the token binds none, the exchange is refused with 403 `CERT_AGENT_BINDING_MISMATCH`, and a token bound to a federation shadow agent is refused with 403 `SHADOW_AGENT_CERT_FORBIDDEN`. Bind the agent with `PATCH /v1/agents/{id}` (`oidcIss` and `oidcSub`) or `claimMapping.agent_id` on the trusted issuer.

## [2.11.0] - 2026-09-21

### Added

- **`agledger_verify` refuses a re-attributed export.** The `actorId`, `actorRole` and `actorOwnerId` an export displays are cross-checked against the signed actor claim, and a mismatch fails with the new `CHAIN_ACTOR_ATTRIBUTION_MISMATCH`. Requires `@agledger/verify-core` 1.5.0.
- **The server can authenticate with an OIDC token instead of an API key.** Set `AGLEDGER_OIDC_TOKEN_FILE` (a file holding the token, such as a Kubernetes projected service-account token) or `AGLEDGER_OIDC_TOKEN_CMD` (a shell command that prints one), plus `AGLEDGER_OIDC_AGENT_ID` to bind the cert to a specific agent. The server generates an Ed25519 key pair in memory, exchanges the token for a short-lived cert (`POST /v1/auth/oidc/cert`) and presents the cert as its bearer, so no long-lived secret sits in the MCP client configuration. An API key wins when set, then the command, then the file; a note names any source that is ignored.
  - The token source is read on every exchange, and the cert is re-exchanged once half its lifetime has passed. A 401 on a cert forces one re-exchange and one retry with the same body and `Idempotency-Key`.
  - Every request body is signed with the key bound to the cert (`X-Agent-Signature-Content-Hash` and `X-Agent-Signature`), so the agent's own signature is recorded in the chain entry on routes that accept one.
  - A failed exchange returns `OIDC_EXCHANGE_FAILED` with the Server's status, error body and `recoveryHint`; a token source that cannot produce a token returns `OIDC_TOKEN_SOURCE_FAILED`. Tokens are scrubbed from both.
  - A token command is killed on a 60-second timeout or more than 64 KiB of output. A token file that cannot be read exits 2 at startup.
- **The server can act on behalf of a person or another party.** `AGLEDGER_ON_BEHALF_OF_CMD` (a shell command) or `AGLEDGER_ON_BEHALF_OF_FILE` names an RFC 8693 delegation token, which the server sends as `AGLedger-On-Behalf-Of` on every POST. The token comes from the process, never from a tool argument, and is scrubbed from every error and tool result. `agledger_discover` reports only whether a delegation is configured and its source. With the OIDC cert credential the Server records the delegation as `bound` to the agent's identity; with an API key, as `unbound`.
- **`agledger_verify` takes `agentKeys`**, the Ed25519 public keys (JWKs) of agent certs. An entry whose sealed agent signature names one of them has that signature re-verified offline, and a failure is the new `CHAIN_AGENT_SIGNATURE_INVALID`. Without it, `agentSignatures` counts the signatures without checking them. Requires `@agledger/verify-core` 1.5.0.

### Fixed

- **An argument a tool does not declare is refused.** Each tool answers an undeclared argument with `code: UNKNOWN_ARGUMENT`, naming the argument and the ones it accepts, before anything is sent. For example, `agledger_api` called with `body` instead of `params` now says so.
- The `agledger_api` description and the README name `recoveryHint` as the field to read on Server errors, and `suggestion` for errors the tool raises itself.
- The `agledger_verify` description lists all 19 failure codes an audit export can produce.

## [2.10.1] - 2026-09-10

### Changed

- `LICENSE` section 6 names the ciphers this package line ships: Ed25519 (EdDSA), ECDSA P-256 with SHA-256, HMAC-SHA-256, AES-256-GCM, HKDF-SHA-256 and SHA-256. No other files changed.

## [2.10.0] - 2026-08-21

### Added

- **An `idempotencyKey` argument on `agledger_api`, and a generated key on every POST.** To retry a call that may already have reached the Server, pass the key used the first time and the Server returns the original result instead of creating a second record. The key binds to method, route and body, so a retry with a changed body is rejected.

### Fixed

- Tool argument descriptions are published when the host already has zod 3. The package declares `zod` as a peer dependency, and the server warns on stderr at startup if a dependency tree resolves two different zod versions.
- `agledger_verify` publishes `export` as a required argument.
- Object query parameters are sent correctly. `agledger_api` with `GET /v1/records/search` and a `criteria` or `metadata` filter expands objects into bracket notation (`metadata[state]=blocked`), and a `Date` serializes as ISO-8601.

### Changed

- The `params` description says the body is not type-coerced: identifier fields such as `externalTaskId`, `correlationId`, `platformRef`, `projectRef` and `publisher` are strings, so all-digit values must be written as strings.
- The `agledger_api` description covers supersession: `supersedesRecordId` with `?superseded=false` returns the current state of tracked work, `supersededByCount` above 1 means a fork with several current heads, and signed `criteria` differ from unsigned `metadata` as filters.

## [2.9.0] - 2026-08-07

### Fixed

- A server that refuses to start now exits non-zero. A missing `--api-url` previously printed an error and exited 0.
- The Quick Start and `--help` show `--api-url` as required.
- An unknown flag prints an error, points at `--help`, and exits 2.

### Changed

- **Exit codes are a documented contract:** `0` clean, `1` runtime failure, `2` usage or configuration error. A missing `--api-key` or `--api-url` now exits 2. A launcher that checked for exactly `1` to detect bad configuration should check for 2.

## [2.8.0] - 2026-08-07

### Added

- `agledger://llms.txt` resource, fetched live from `GET /llms.txt`. `agledger_discover` points to it.

### Changed

- **`--api-url` is now required.** The placeholder default is removed, and the server refuses to start without a URL.

## [2.7.0] - 2026-08-05

### Added

- `agledger_verify` handles ES256 chains. Unsupported algorithms still fail closed as `CHAIN_UNSUPPORTED_ALGORITHM`.

## [2.6.0] - 2026-08-05

### Changed

- `agledger_verify` binds algorithm dispatch to the trusted verification key rather than the unverified protected header. Tampered or missing header `alg` values fail as `CHAIN_ALG_MISMATCH`, a key algorithm beyond the build fails as `CHAIN_UNSUPPORTED_ALGORITHM`, the signed kid is cross-checked against `signingKeyId` (`CHAIN_SIGNING_KEY_DRIFT`), and untagged COSE_Sign1 is rejected. Valid Ed25519 exports verify as before.

## [2.5.6] - 2026-08-01

### Security

- Upgraded `@modelcontextprotocol/sdk` to `^1.30.0` and refreshed transitive dependencies, so a fresh install reports no `npm audit` vulnerabilities. No tool-surface or behavior change.

## [2.5.5] - 2026-07-16

### Changed

- The `agledger_discover` tool description and quickstart lead with notarize.

## [2.5.4] - 2026-06-29

- Maintenance release with no user-facing changes.

## [2.5.3] - 2026-06-20

### Changed

- Bumped `@agledger/verify-core` to `^1.0.0`. No tool-surface or behavior changes.

## [2.5.2] - 2026-06-18

### Security

- Replaced a regex-based trailing-slash strip with a linear scan to remove a polynomial-backtracking risk. No tool-surface or behavior change.

## [2.5.1] - 2026-06-10

### Changed

- `LICENSE` updated to the canonical AGLedger SDK license template v1.5.

## [2.5.0] - 2026-06-08

Aligned with AGLedger API v1.0.0 GA. The tool surface is unchanged from 2.4.x.

## [2.4.11] - 2026-06-04

### Security

- `agledger_api` rejects a `path` starting with `//` (returns a `PATH_INVALID` error result), and every request is pinned to the configured API origin, so a crafted path cannot send the API key to another host.

### Changed

- Added `_meta.requiredScopes` to `agledger_verify` and `agledger_discover`, both `[]`. `agledger_api` declares none, since each route enforces its own scope.

## [2.4.10] - 2026-06-04

Published with npm build provenance (verify with `npm audit signatures`) and a CycloneDX SBOM. No functional change.

## [2.4.9] - 2026-06-02

### Security

- `agledger_api` rejects a `path` containing control characters (`\x00` to `\x1f`, `\x7f`) with a `PATH_INVALID` error result.

### Changed

- The `agledger_api` `destructiveHint` annotation is now `true`, because the tool can dispatch `DELETE` and `PATCH` requests.

## [2.4.8] - 2026-05-29

### Fixed

- `agledger_verify` accepts the raw `GET /v1/verification-keys` response envelope (`{data:[...], ...}`) as `publicKeys` and unwraps `.data`. The compact `{keyId: SPKI-DER-base64}` map and the bare `[{keyId, publicKey, ...}]` list are still accepted.

## [2.4.7] - 2026-05-29

### Changed

- A `payload` rewritten while `coseSign1` stays intact fails `CHAIN_PAYLOAD_BINDING_MISMATCH`, and a signature skipped because of an upstream chain break reports `not-checked`.

## [2.4.6] - 2026-05-28

### Changed

- The `publicKeys` argument of `agledger_verify` accepts either the compact `{keyId: SPKI-DER-base64}` map or the array from `GET /v1/verification-keys`, as a JSON-encoded string or a native object or array. Malformed input returns the standard `{code: "INVALID_JSON", suggestion}` error.

## [2.4.5] - 2026-05-28

### Changed

- `agledger_verify` applies the `oidc_actor` and `key_temporal` checks to exports that carry the new fields; older exports still report them as `skipped_no_input`.

## [2.4.4] - 2026-05-27

`agledger_verify` now runs on the shared verification core `@agledger/verify-core`, the same hash-chain, COSE_Sign1 and Ed25519 logic used by the SDK, CLI and `@agledger/verify`.

### Changed

- Offline verifier failure reasons are now `FailureCode` values from `@agledger/verify-core`, in SCREAMING_SNAKE case.
- New `requireOutOfBandKeys` input on `agledger_verify`: fail unless every signature is verified against a caller-supplied key, rejecting keys embedded in the export.
- The result includes `keyProvenance`, showing whether each verified entry's key was caller-supplied or embedded in the export.

## [2.4.3] - 2026-05-27

### Fixed

- `agledger_verify` rejected valid exports. It now reads `chainPosition` (with a `position` fallback for older exports) instead of only the legacy `position` field.

## [2.4.2] - 2026-05-27

Tracks AGLedger API v0.25.5. The renamed routes reach `agledger_api` automatically, and `agledger_verify` is unchanged.

## [2.4.1] - 2026-05-21

Tracks AGLedger API v0.24.0.

### Changed

- `agledger_verify`: `RecordAuditExport.exportMetadata.enterpriseId` is now `orgId`, matching the v0.24.0 export shape.

## [2.4.0] - 2026-05-19

Tracks AGLedger API v0.23.0, which moves the chain to a canonical COSE_Sign1 envelope.

### Changed (breaking)

- `agledger_verify` decodes COSE_Sign1 envelopes (RFC 9052, tag 18, EdDSA) over in-toto v1 Statement payloads with deterministic CBOR (RFC 8949 section 4.2.1), replacing the earlier JCS and detached-Ed25519 verifier. New failure modes are `cose_decode_failed` and `cose_header_mismatch`.
- `structuredContent` carries a `signatureCoverage` object (`{ signed, unsigned, skipped, total }`). Do not conclude "Ed25519-verified" from `valid: true` alone; report `signatureCoverage` or `integrityLevel`.
- New `chainIntegrityReason: "payload_drift"` when the visible `payload` differs from the predicate signed in `coseSign1`.
- Export format 1.0 (`exportFormatVersion: "1.0"`) is rejected with `unsupported_algorithm`. Re-export the chain with `agledger_api method=GET path=/v1/records/{id}/audit-export` from a v0.23.0 or later Server.
- Adds a `cborg` runtime dependency, used only by the offline verifier.

### Changed

- The `agledger_discover` quickstart and the `agledger_api` description now say "submit a completion" with the path `/v1/records/{id}/completions` (was `/v1/records/{id}/receipts`). Update any prompts that target the old path.

## [2.3.3] - 2026-05-06

### Fixed

- Gemini MCP integrations work on non-trivial calls. `agledger_api.params`, `agledger_verify.export` and `agledger_verify.publicKeys` are declared as JSON-encoded strings, which Gemini's function-call grammar accepts. Object-native runtimes can still pass a native object. Malformed JSON returns the `INVALID_JSON` error with a suggestion for retrying.

## [2.3.2] - 2026-05-06

### Fixed

- Tool results are visible to LLM-driven MCP runtimes. All three tools mirror `structuredContent` into a single, compact text content block on every success and error path.
- `serverInfo.version`, `User-Agent` and the `--help` banner read the version from `package.json`, and the banner lists all three tools.

## [2.3.1] - 2026-04-30

Tracks AGLedger API v0.22.13. No tool-surface changes.

## [2.3.0] - 2026-04-27

Tracks AGLedger API v0.21.5. Every `/v1/mandates/*` route is now `/v1/records/*`, and `Contract Type` is `Type`.

### Changed (breaking)

- Offline verifier output fields are renamed: `mandateId` to `recordId` and `contractType` to `type`; `MandateAuditExport` is now `RecordAuditExport`. The signature input `{position}:{payloadHash}:{previousHash}` is unchanged.
- The `agledger_verify` description and `INVALID_EXPORT` suggestion point at `/v1/records/{id}/audit-export`.

### Changed

- The `agledger_discover` quickstart reads: `GET /v1/schemas` to list Record types, `GET /v1/schemas/{type}` for required fields and examples, `POST /v1/records` to create a record, `POST /v1/records/{id}/receipts` to submit evidence when done.
- The `agledger_api` description and the README use the Record and Type vocabulary.

Releases before 2.3.0 are listed on npm (https://www.npmjs.com/package/@agledger/mcp-server?activeTab=versions).
