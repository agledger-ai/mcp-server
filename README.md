# @agledger/mcp-server

The official [MCP](https://modelcontextprotocol.io) server for the [AGLedger](https://agledger.ai) API: change control for AI agents. Agent memory, approvals, notifications, and audit trail: one API, one signed ledger, self-hosted.

Requires an AGLedger Server 2.0 or later for API-key use. OIDC cert exchange needs Server 4.0.0 or later; against an older Server, keep the previous major release for cert exchange. For a 1.x Server, use `@agledger/mcp-server@2.11.0`, the last release that supports it.

Connects any MCP-compatible AI agent (Claude, Cursor, Windsurf, etc.) to the AGLedger API with one tool that reaches every API route, a discovery tool, and an offline audit verifier. No SDK code required: point your agent at this server.

**Learn more**

- [agledger.ai](https://agledger.ai): what AGLedger is and who needs it
- [How it works](https://agledger.ai/how-it-works) walks the lifecycle: record, completion, verdict
- [Glossary](https://agledger.ai/glossary): canonical definitions of Record, Completion, SCITT Receipt, Verdict, Settlement Signal
- [MCP Server guide](https://agledger.ai/docs/guides/mcp-server): installation and agent workflow

## Install

```bash
npm install -g @agledger/mcp-server
```

## Quick Start

Add to your MCP client configuration (e.g. `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "agledger": {
      "command": "agledger-mcp",
      "args": ["--api-url", "https://your-agledger-instance"],
      "env": { "AGLEDGER_API_KEY": "your-api-key" }
    }
  }
}
```

The API URL and the API key are both required, unless an OIDC token source
stands in for the key (see
[below](#authenticating-with-oidc-instead-of-an-api-key)). The key can also be
passed as `--api-key`, but the `env` form keeps it out of the process list. AGLedger is
self-hosted, so there is no default server to call: without `--api-url`, or
with one that is not an absolute `http` or `https` URL, the server exits before
it accepts a connection.

Or run directly:

```bash
agledger-mcp --api-key <key> --api-url <url>
```

Exit codes: `0` clean, `1` runtime failure, `2` usage or configuration error
(missing flag, unknown flag, an API URL that is not an `http(s)` URL), so a launcher can tell a misconfiguration from a
crash.

## Authenticating with OIDC instead of an API key

When the operator of your AGLedger Server has registered your identity
provider as a trusted issuer for agents, the MCP server can run with no API key
at all. Give it a source of OIDC tokens instead. It exchanges a token for a
short-lived cert signed by the Server (`POST /v1/auth/oidc/cert`), presents the
cert as its bearer, and signs each request body with an ECDSA P-384 key that exists
only in its own memory. The Server verifies that signature and seals it into
every chain entry the agent writes (`predicate.on_behalf_of.agent_signature`).
No token, cert or private key is written to disk; only the cert's public key goes to `AGLEDGER_AGENT_KEYS_FILE`, when you set it.

| Env var | Description |
|---------|-------------|
| `AGLEDGER_OIDC_TOKEN_FILE` | A file holding an OIDC JWT, such as a Kubernetes projected service-account token. Read on every exchange, so a token rotated on disk is picked up. |
| `AGLEDGER_OIDC_TOKEN_CMD` | A shell command whose stdout is an OIDC JWT. Run on every exchange. |
| `AGLEDGER_AGENT_KEYS_FILE` | Optional. A JWK Set file the server's cert public key is added to on each exchange, before the cert is used. The key re-verifies the agent signatures the server seals, offline: pass the file as `agentKeys` to `agledger_verify` or `--agent-keys` to a verifier. One key per server process; `agledger_discover` also shows it as `agentKey`. Server processes and agledger CLI commands can share one file: each takes `<file>.lock` while it adds its key. Public keys only. |
| `AGLEDGER_OIDC_AGENT_ID` | Optional. An assertion of the agent id the token binds to, sent on the exchange. It never chooses the agent: when it names a different one, or the token binds none, the Server refuses the exchange with 403 `CERT_AGENT_BINDING_MISMATCH` rather than issue a cert for an agent you did not expect. Leave it unset unless you want that check. |

An API key wins when one is set, then the command, then the file.

**The token decides which agent the cert binds to**, never the MCP server's
configuration. An administrator binds an agent to the token's identity in one
of two ways: `PATCH /v1/agents/{id}` with `oidcIss` and `oidcSub` (the token's
issuer and subject), or a `claimMapping` of `agent_id` on the trusted issuer,
which reads the agent id from a claim in the token. An issuer that
auto-provisions agents creates one for an unbound subject instead. A token that
binds no agent is refused, and the Server's `recoveryHint` says which binding is
missing. A token bound to a federation shadow agent (one listed at
`GET /v1/peer-agents`) is refused with 403 `SHADOW_AGENT_CERT_FORBIDDEN`: that
agent authenticates on its own Server.

```bash
AGLEDGER_OIDC_TOKEN_FILE=/var/run/secrets/agledger/token \
  agledger-mcp --api-url https://your-agledger-instance
```

In an MCP client configuration, the token source goes in `env`:

```json
{
  "mcpServers": {
    "agledger": {
      "command": "agledger-mcp",
      "args": ["--api-url", "https://your-agledger-instance"],
      "env": { "AGLEDGER_OIDC_TOKEN_FILE": "/var/run/secrets/agledger/token" }
    }
  }
}
```

The cert is re-exchanged once half its lifetime has passed, and once more if
the Server answers 401 (a revoked cert), after which the request is retried a
single time. A refresh that fails while the current cert is still valid keeps
the current cert and prints one warning on stderr. When the exchange itself is
refused, the tool result carries `code: OIDC_EXCHANGE_FAILED`, the Server's
status and error body, and its `recoveryHint` as the result's `suggestion`.

The Server exchanges a token id (`jti`) only once, so every exchange needs a
new token. A command runs on every exchange; a file is read on every exchange,
and while it still holds the token already exchanged, the server keeps using
the current cert rather than asking. The kubelet rewrites a projected token at
80% of `expirationSeconds`, so keep that interval shorter than the trusted
issuer's `maxCredentialTtlSeconds`, or the cert expires before a new token
appears:

```yaml
volumes:
  - name: agledger-token
    projected:
      sources:
        - serviceAccountToken:
            audience: agledger
            expirationSeconds: 600
            path: token
```

## Acting on behalf of someone

When the agent does work for a person or another party rather than for
itself, the operator can give the server an RFC 8693 delegation token: the
token-exchange result your IdP issues, whose `act` claim names the agent. The
server sends it as the `AGLedger-On-Behalf-Of` header on each write the Server
seals a delegation on (record create, bulk create and PATCH, transition,
cancel, revision, accept, reject, decline, performer response, a permit's
approve, deny, revoke and redeem, references, completions, verdict, the
dispute writes, compliance records, AI impact assessments and A2A), and the
Server validates it against a trusted issuer registered with
`appliesTo: principal` and seals it into the chain entry as
`predicate.on_behalf_of`. The token comes from the process, never from a tool
argument, so the model can neither read nor choose it; `agledger_discover`
reports only whether a delegation is configured and where it comes from.

| Env var | Description |
|---------|-------------|
| `AGLEDGER_ON_BEHALF_OF_CMD` | A shell command whose stdout is the delegation token. Wins over the file. |
| `AGLEDGER_ON_BEHALF_OF_FILE` | A file holding the delegation token. |

```bash
AGLEDGER_OIDC_TOKEN_FILE=/var/run/secrets/agledger/token \
AGLEDGER_ON_BEHALF_OF_FILE=/var/run/secrets/agledger/on-behalf-of \
  agledger-mcp --api-url https://your-agledger-instance
```

A delegation token is not single use, so it is kept until its `exp` and read
again after that, or when the Server refuses it with a 401 that names the
delegation (the request is then retried once). With the OIDC cert credential
the delegation is recorded `bound`: the token's `act.sub` and actor issuer must
be the cert's own subject and issuer, or the Server answers 403
`ACTOR_BINDING_MISMATCH`. With an API key there is no validated caller identity
to compare, and it is recorded `unbound`.

## Tools

| Tool | Description |
|------|-------------|
| `agledger_discover` | Returns API health, your identity, available scopes, and a quickstart workflow. Call this first. |
| `agledger_api` | Make any AGLedger API call (method, path, params). Every POST carries a generated `Idempotency-Key`; pass `idempotencyKey` to reuse the first attempt's key when retrying a call that may already have landed. Most responses carry `nextSteps` for self-guided workflow discovery; listing pages, `GET /v1/schemas` and `GET /v1/admin/orgs` carry none. It reaches the request fields and filters a Server offers from 3.0.0 as they are: `producedBy` on a record or completion, `traceId`, `originRecordId`, `producedBy[key]` and the numeric `criteriaGt/Gte/Lt/Lte` and `metadataGt/Gte/Lt/Lte` bounds on search (nested objects in `params`, sent as `criteriaGte[amount]=500`), `GET /v1/records/counts` with `groupBy`, `signatureMeaning` on a verdict (taken only on an ephemeral OIDC cert; the Server refuses it with 422 on an API key), and `format=html` on an audit export, which comes back as the page text exactly as the Server sent it. |
| `agledger_verify` | Verify a record audit export, or a walk of the bulk or schema-chain export, offline (COSE_Sign1 envelopes per RFC 9052, hash chain + envelope signatures, ML-DSA, ES384, ES256 or Ed25519). No network calls. Pass the export as `export`, the response body of `GET /v1/records/{id}/audit-export` (a JSON string or the object itself). Returns the verifier's result as one JSON text block (the same object as `structuredContent`), with `summary` stating the verdict and the next step. Pass `trustAnchors` (`["sha256:<digest>"]`, the SPKI digest of a vault key the operator took out of band; the installer prints the first one) so the export's signed key statements are walked from a key you trust: an entry under a key the walk does not reach fails `CHAIN_SIGNING_KEY_UNANCHORED`, and a statement that does not hold fails `KEY_STATEMENT_INVALID`, `KEY_CLOSURE_INVALID` or `CHAIN_KEY_WINDOW_DRIFT`. The result carries `verdict`: `trusted` (text `Verdict: PASS`) only when the chain is valid and the walk reached a signature, `failed` (`Verdict: FAIL`), or `unanchored` (`Verdict: VERIFIED, NOT ANCHORED`), which is not a trusted verdict. A run is unanchored without `trustAnchors` (`keyTrust.status` `no_anchor`, the keys taken on the export's word) and when the pin was walked but no signature verified under a key it anchors (`no_anchored_signature`, as for an export of unsigned entries). A pinned run whose `trustAnchors` reach none of the export's keys, on an export that verifies without them, is `unanchored` with `valid: false` (`Verdict: NOT ANCHORED`): that is another Server's pin, or an export re-signed under keys of its own. A pin held since before the Server moved to ML-DSA reads the same way when the export verifies with the ML-DSA key that pin handed over to pinned as well: `keyTrust.successorPins` names the key, `summary` says what happened (verify-core's `pinPredatesDetail`), lists the findings as following from the old pin, and says to confirm the Server's current pin with its operator and call again with it. Anything else wrong beside the old pin is still `failed`. A run in which this host refused signature checks under an algorithm the verifier supports (`CHAIN_UNSUPPORTED_ALGORITHM`, such as Ed25519 on a host whose OpenSSL FIPS provider is active), and which would be valid if the checks this host refused had verified, is `unverifiable` (`Verdict: COULD NOT VERIFY`) with `valid: false`: the signatures this host refused were not verified, so this is not a verified result, `uncomputable` names the algorithms, in `consequences` the other findings, and in `assumed` what was taken as verified. Under a `trustAnchors` entry this host computes, a key is trusted only through signatures this host computed (`assumed: "data"`): a succession with one refused half carries only the edge whose own half this host computed, so the Ed25519 history of a Server that moved to ES384 reads `unverifiable` under the ES384 pin, while an export re-signed under another key with a forged succession whose Ed25519 half this host cannot check reads `failed`; `summary` then says to verify the same export where the algorithm can be computed. With no such pin (none, or only one of an algorithm this host refused, such as the Ed25519 pin of a Server that moved to ES384), the key statements this host could not check are assumed too (`assumed: "data-and-key-statements"`, with `anchorAlgorithms`): `summary` names the pin given or that none was, lists the other findings as resting on key statements this host could not check, and names the two ways out, pinning the Server's current key of an algorithm this host computes or verifying where the algorithm can be computed. The verdict is reserved for a refusal the verifier establishes on this host by its own known-answer test, which nothing in the export can change, so on a host that computes every algorithm the verifier supports no export reads `unverifiable`. Anything else failing is `failed`, and so is a check under a key of a type the verifier cannot compute, which the export alone asserts. On `failed`, `brokenAt` and the summary name the first failure that is not a check this host could not compute, and the summary sums those up on their own line. `isError` is set only for `failed`. `distrustedKeys` takes the operator's `VAULT_DISTRUSTED_KEYS` entries and needs `trustAnchors`, and a key both pinned and distrusted is refused (`INVALID_ARGUMENT`), as the Server refuses to start with it; a key statement a distrusted key signed counts for nothing at any instant, because the write times an export carries are not signed. Where an export lists a key retired at the instant the Server distrusts it from (`distrustedFrom`), earlier than its signed retirement, a pinned call without the same `distrustedKeys` entry fails on that key's window (`CHAIN_KEY_WINDOW_DRIFT`, or `KEY_CLOSURE_INVALID` where no closure retires it), and the finding names the entry (`distrustedKeys sha256:<hex>@<distrustedFrom>`), the listing's unsigned word, to confirm with the operator before passing it. `publicKeys` supplies keys (the `GET /v1/verification-keys` response works as is), `requireSuppliedKeys` refuses the export's embedded keys, `requireKeyId` holds every entry to one signing key id (`CHAIN_KEY_POLICY_VIOLATION` for an entry under another), `agentKeys` (the agents' cert public keys: an array of JWKs, one JWK, or the `{"keys":[...]}` set `AGLEDGER_AGENT_KEYS_FILE` collects, where an entry may wrap its key as `{"publicKeyJwk":{...}}` beside its `certId`) re-verifies the agent signatures sealed in the chain, and `federationKeys` (`{"<hubId>": "<key>"}`, each peer Server's federation key as its operator gives it) re-verifies the peer messages a receiving Server sealed on its `FEDERATION_*` entries, which fail `CHAIN_FEDERATION_WIRE_INVALID` when they do not hold. After a peer changes its federation key, give an array entry `history`, the JSON the peer serves at `GET /.well-known/agledger-federation-keys.json`, so the entries sealed under its earlier keys verify too. Federation key histories need a Server 2.2 or later on the peer. A peer message signed more than 300 seconds after its key's retirement fails unless `allowAfterRetirement` is true. `expectedEntryCount` holds the export to an entry count taken out of band, since the counts it states are unsigned: a different number of entries fails `CHAIN_POSITION_GAP`. Input verify-core refuses, such as a supplied key window that is not RFC 3339, is `INVALID_ARGUMENT`. Built on the shared `@agledger/verify-core`. See [Verifying a walk, anchors and compliance records](#verifying-a-walk-anchors-and-compliance-records) for the rest of what it takes. |

### Verifying a walk, anchors and compliance records

`agledger_verify` takes more inputs than the export.

**A walk of the bulk or schema-chain export.** Pass as `export` the array of
the pages of a walk of `GET /v1/audit-vault/export` (admin or platform key) or
`GET /v1/audit-vault/schema-chain/export`, the last with a `nextCursor` of null:
fetch each with `agledger_api`, sending the `nextCursor` of the page before as
`params` `{"cursor":"..."}`, and on a page with `heldBack: true` wait its
`retryAfterSeconds` (1 to 300) and send its `nextCursor` again; its `heldBy`
names the database session holding the read back.
Each page is the response body as fetched, or the NDJSON text of a
`?format=ndjson` page; one page alone is a walk of one page. The pages may come
in any order: verify-core puts them in walk order, by the `exportMetadata.cursor`
each page of a Server 4.0.0 walk states, else by what the pages hold
(`walk.cursors` says which). Each chain is verified as a record export
of its entries would be, through verify-core's `verifyBulkExport` and
`verifySchemaChainExport`, and the result is theirs, verdict first:
`chains` gives each chain's `extent` (`whole`, or `slice` when the walk holds it
only in part: a `from` or `to` filter, or a walk that stops early), `walk` says
whether the walk `endsAtNullCursor` and lists in `incomplete` each reason it
shows a page missing, `chainSet` says whether a checkpoint listing or anchor
documents held the set of chains the walk should contain, and `findings` holds
the findings on the pages (`EXPORT_PAGE_CONFLICT` when bytes differ between
pages under one id). A slice reads `unanchored` at best, and so does a walk
that does not end at a null `nextCursor` or shows a page missing. Each reason a
result that would read `trusted` reads `unanchored` is in `capped`, with its
sentence (`walk_not_read_to_end`, `chain_set_undecided`, `read_time_not_given`),
and the summary's `Not anchored because:` lines repeat them. The `summary` leads
with the verdict, says plainly when the walk is not complete and how many
chains it holds only in part, names each chain that did not read trusted with
why (up to 20), and ends with the next step. A schema-chain walk is also held
to the org id its entries sign (`orgId`, `checkpointKey`) and takes
`expectedEntryCount`. Each list in a walk's result holds at most 100 items, with
the chains that failed or could not be verified first: `listsShortened` gives
`total` and `listed` for each list that was cut, and the summary says so. The
verdict and every count cover the whole walk. For every chain of a larger walk,
run `agledger verify --json` or `agledger-verify --report-format json` on its
page files. Each page states when the Server read it
(`exportMetadata.exportDate`), and a batched entry served on a page without its
inclusion proof is judged against that page's own read time: written within
300 seconds before it, the entry reads as waiting for its batch head; written
earlier, it fails `BATCH_UNATTESTED`. `exportDate` (RFC 3339) is when the last
page was read, for pages that state no read time (a Server before 4.0.0 serves
those); with neither, each such entry fails `BATCH_UNATTESTED`. The summary's
`Read time:` line, and `readTime.source`, say which source dated the walk. A
schema-chain walk holds each row's payload to its signed statement: a payload
key that is neither signed nor one the Server writes beside it fails
`CHAIN_PAYLOAD_BINDING_MISMATCH`, and the ones the Server writes unsigned are
listed as `payload.<key>` in `unsignedProjectionFields` and noted in the
summary. A walk that holds no entries reaches no verdict: the
result is `EMPTY_WALK` with `isError`. `complianceRecords` and, on a bulk walk,
`expectedEntryCount` are refused on a walk (`INVALID_ARGUMENT`), as
`checkpoints` is on an audit export, and an array that is not
one walk (pages of both exports, or an item that is no page) is
`INVALID_EXPORT`.

**What holds each chain's end.** A walk verifies each chain through the last
position it holds, and `chains[].heldTo` says what holds it there: the page
content, or a signed checkpoint. Pass `checkpoints`, a page of
`GET /v1/audit-vault/checkpoints` as the Server returned it or an array of its
pages: each signed checkpoint filed under a chain the walk holds is verified
and held to the entry at its position, so a different `payloadHash` fails
`CHECKPOINT_HASH_MISMATCH`, and one signed before the walk's read time above the
last entry of a chain the walk holds to its tip fails `CHECKPOINT_ROW_MISSING`.
A listed checkpoint of a chain the walk holds no entry of, inside the walk's
query and verifying under a trusted key, fails `CHECKPOINT_ROW_MISSING` too; one
outside the query is not compared, and one the walk cannot place holds the
verdict at `unanchored` (`chainSet`). A
chain held from position 1 to a position a checkpoint signs is whole through
it. The summary's `Chain ends:` line says how many chain ends a signed
checkpoint holds. On a bulk walk `query` (and the `Query:` line) says which
filter the pages establish, from the walk's cursors or a page's
`bulkExport.queryHash`; when none is established every chain is a slice.
`anchorDocuments` on a walk compares each document with the chain it signs,
judged through `exportDate` less one second when you give it, else the latest
page read time less one second (a schema-chain walk through its checkpoint
block when it applies one). Where more than one failure applies to a chain, an
acknowledgement that does not verify is named first, then a fork, then a cut
or a rewrite. An anchor outside the run of a chain held in part reads
`chain_held_in_part`, and `anchors.verdicts` carry each `chainKey`. Documents of
chains the walk does not hold are counted on one summary line, and are in
`anchors.verdicts`. Acknowledgements of lost history come from the platform-ops chain
when the walk holds it whole, from the `exportMetadata.acknowledgedRewinds` each
page of a Server 4.0.0 walk carries, and from `acknowledgements`.

**Anchor documents.** On a record's audit export, `anchorDocuments` holds the
chain to the Server's anchor bucket: a JSON array of the objects under
`vault-anchors/`, each the document as stored or
`{"source":"<bucket path>","document":{...}}`, whose bucket key is then read
from the path (or give `objectKey`). Each document whose checkpoint verifies
under the export's keys, signed at or before the time you read the export, is
compared with the chain: one above the last entry fails `ANCHOR_CHAIN_CUT`, one whose tip is not the entry at its position
`ANCHOR_CHAIN_REWRITTEN`, and two at one position over different tips
`ANCHOR_FORK`, unless a verified acknowledgement of lost history the export
carries or that you pass as `acknowledgements` accounts for it
(`acknowledgedRewinds`, `suppliedAcknowledgements`; one that does not verify
fails `REWIND_ACKNOWLEDGEMENT_INVALID`). `acknowledgements` takes a JSON array
whose items are a record's audit export, a page of a bulk export walk under a
platform key, or an array of `acknowledgedRewinds` items; a response of
`GET /v1/admin/vault/rewind` carries no signed entry and is refused. Every other
document is listed as not comparable, with its reason. `anchors` holds each
verdict and the counts.

**The time you read the export.** An export's own read time is unsigned. Give
`exportDate` (RFC 3339), the time you read the export or the last page of the
walk, to judge anchors and listed checkpoints against it: one signed after it is
set aside as written since, and one signed before it above the last entry fails.
Without it, an anchor above the last entry that the artifact's own time sets
aside holds the verdict at `unanchored` (`read_time_not_given`). A time earlier
than a signed time the artifact holds is `EXPORT_READ_TIME_INVALID` (or an
`INVALID_ARGUMENT` naming the entry, when you give it).

**Message size.** A call carries the whole export in one message, and the server
accepts a message up to 256 MiB (`--max-message-mib` or
`AGLEDGER_MAX_MESSAGE_MIB`, at most 1024). A larger message closes the server
with one line on stderr naming the limit and the setting, and exit code 1. For a
walk too large to send as one message, verify its page files with
`agledger-verify` or `agledger verify`.

**Compliance records.** `complianceRecords` takes what
`GET /v1/records/{id}/compliance-records/{complianceRecordId}` returns, an array
of them, or the list response, and holds each body to the
`COMPLIANCE_ATTESTATION` entry that names it: its attestation must hash
(SHA-256 over RFC 8785) to the signed `contentHash` (`CONTENT_HASH_MISMATCH`)
and its fields must be the signed ones (`CONTENT_FIELD_DRIFT`); one of this
record that no entry names fails `CONTENT_ROW_UNSIGNED`, and a malformed
binding `CONTENT_BINDING_MALFORMED`. `attestations` lists each content-bound
entry with the Server's own unsigned `contentBinding` answer beside it,
outside the verdict.

The export's checkpoint coverage fields are held to its entries and checkpoint
on every call (`checkpointCoverage`; `CHECKPOINT_COVERAGE_MISMATCH`), and the
`summary` gains `Coverage:`, `Lost history:`, `Anchors:` and `Attestations:`
lines for what each showed.

### Verifying the org-read log

Every read an org admin makes of another party's record is a leaf of a per-org
Merkle tree (RFC 9162), and the Server signs tree heads over it.
`agledger_verify` takes those documents in `export`, with `publicKeys` (the
`GET /v1/verification-keys` response, required: a tree head carries no key of
its own) and `trustAnchors`.

- **One tree head**, an item of `GET /v1/audit/org-reads/checkpoints` (or the
  cosign response). Its signed claim is held to its fields
  (`TENANT_CHECKPOINT_CLAIM_MISMATCH`), and its signature to a key in its
  window (`TENANT_CHECKPOINT_SIGNATURE_INVALID`). `result.kind` is
  `org-read-checkpoint`.
- **A read in a tree head**: add `proof`, the response of
  `GET /v1/audit/org-reads/checkpoints/{id}/proof` with params
  `{"leaf":<leafIndex>}`, and `leaf`, the row of `GET /v1/audit/org-reads` (or
  its page). The audit path is walked from the leaf to the signed root
  (`TENANT_READ_PROOF_INVALID`). The listing serves no envelope, so a listing
  row binds its leaf hash only (`result.leaf.fieldsBound` false); a dump's
  `org_admin_reads` row as `leaf` has its hash recomputed from its envelope and
  its columns held to its signed claim. `result.kind` is `org-read-proof`.
- **The listings**: an array of pages of `GET /v1/audit/org-reads` and of
  `GET /v1/audit/org-reads/checkpoints`, in any order. Every tree head the
  leaves reach from index 0 has its root recomputed from them
  (`TENANT_CHECKPOINT_ROOT_MISMATCH`), and `result.heldTo` names the one that
  holds them. `result.kind` is `org-read-log`.

`cosignerKeys` (`{"<witnessKeyId>":"<base64 SPKI>"}`; Ed25519, ECDSA P-256 or
P-384, or ML-DSA) verifies a witness co-signature over the tree head's envelope
bytes (`TENANT_CHECKPOINT_COSIGNATURE_INVALID`), and `requireCosignature` fails
a tree head without one. The verdicts and `summary` are the ones above: it
leads with `Verdict:` and ends with `Next:`.

## Resources

Both are fetched live from the running instance on every read.

| Resource | Description |
|------|-------------|
| `agledger://llms.txt` | The API's agent-oriented documentation narrative (the llms.txt convention): what the product does, the vocabulary, and how records, completions, gates and webhooks fit together. Read this first if you are new to the API. |
| `agledger://openapi` | The OpenAPI 3.0 specification, for exact routes and request/response shapes. |

### Agent workflow

The `agledger_discover` tool returns a quickstart workflow that guides agents through the accountability flow:

1. `GET /v1/schemas`: list available Record types
2. `GET /v1/schemas/{type}`: get required fields and examples
3. `POST /v1/records`: create a record
4. `POST /v1/records/{id}/completions`: submit a completion (evidence) when done

An action that needs approval first is a permit, a Record of a Type whose lifecycle is `permit`, and it goes through the same tool (permits need AGLedger Server 4.2.0 or later):

1. `POST /v1/records` with `requestedBy: {"subject": ...}` and the action as `criteria`: the permit is `PENDING_APPROVAL` and carries its `actionDigest`
2. `GET /v1/records/search?awaitingActor=approver`: the approver's queue
3. `POST /v1/records/{id}/approve` or `/deny`: the decision, by an approver that is neither the creator nor the party that asked
4. `POST /v1/records/{id}/redeem` with `actionDigest` and a `requestId` for this use, just before the action runs
5. `GET /v1/records/{id}/permit-evidence`: the action, who asked, who decided, every use, and named checks over the signed chain. It takes a key with scope `audit:read` (an admin key, or an agent key granted it)

`agledger_verify` on the permit's audit export runs those checks offline and returns them as `permit`. A permit's export is judged as a permit: a failed check makes the verdict `failed` (`valid: false`, `isError` set) on a chain whose signatures verify under your pin too, and a pin that is not met stays `unanchored` with `permit.overall: "unproven"`. `permit.status` is set when the export's end is held, by an `expectedEntryCount` the export meets (the number of entries the Server reports for the record), or when an entry ended the permit (a denial, a revocation, an expiry or its last redemption); a signed checkpoint shows the chain was at least that long, not that it ends there. A status is read from a chain that verifies: on one that does not, `permit.status` and `permit.lastEntryStatus` are `null`. Otherwise it is `null`, `permit.lastEntryStatus` carries the last status the export holds, and `summary` says a later entry, such as a revocation, is not ruled out.

An error from the Server is passed through as sent, with its `recoveryHint` naming the fix where it gives one, so an agent can correct itself without a human. The result adds `httpStatus`, and `retryAfter` (seconds) when the Server sent a `Retry-After` header. Errors raised by the MCP server itself (an argument the tool does not declare, a timeout, a credential failure) carry a `code` and a `suggestion` instead.

## Configuration

| Flag | Env Var | Description |
|------|---------|-------------|
| `--api-key` | `AGLEDGER_API_KEY` | AGLedger API key. Required unless an OIDC token source is set (see above). |
| `--api-url` | `AGLEDGER_API_URL` | API base URL of your instance (required), which may carry a path prefix such as a gateway mount point. AGLedger is self-hosted, so there is no default; the server refuses to start without it. |
| `--timeout` | `AGLEDGER_TIMEOUT` | Seconds to wait for each API response (default 30). A number from 0.001 to 2147483; anything else exits 2. |
| `--max-message-mib` | `AGLEDGER_MAX_MESSAGE_MIB` | The largest message accepted from the MCP client, in MiB (default 256, at most 1024). A message past it closes the server with exit 1; anything else that is not a number from 1 to 1024 exits 2. |

A call that times out may still have been applied. On a POST, the `TIMEOUT` error carries the `idempotencyKey` that was sent: retry with exactly that key and the Server returns the original result instead of creating a second record. Reads and other methods carry no key.

## What is AGLedger?

AGLedger is change control for AI agents, delivered as a signed ledger for agentic work. Agents notarize what they intended and what they did, principals approve the work that needs a decision, and every entry is signed, hash-chained and verifiable offline.

- **Records**: structured commitments with acceptance criteria and tolerance bands
- **Completions**: performer evidence recording what was reported to be done
- **Verdicts**: principal accept/reject decisions on a Completion (the Gate), with settlement signals
- **Audit chain**: notarized records as COSE_Sign1 envelopes, hash-chained, signed (ML-DSA-87 by default, ES384 on a FIPS host), tamper-evident, verifiable offline

Learn more at [agledger.ai](https://www.agledger.ai) | [API docs](https://www.agledger.ai/docs/)

Each self-hosted AGLedger instance serves its OpenAPI document at `{AGLEDGER_API_URL}/openapi.json`, and an interactive API UI at `{AGLEDGER_API_URL}/docs` when the operator enables it.

## Requirements

- Node.js >= 24.6.0, the first release that computes ML-DSA, the Server's default signing algorithm. On an older Node.js `agledger_verify` leads its summary with that fact and returns `runtime: { belowFloor: true, nodeVersion, floor }`
- A running self-hosted AGLedger API instance, and an API key or a trusted OIDC issuer (see the self-hosted install guide at [agledger.ai](https://www.agledger.ai))

## License

Proprietary. See [LICENSE](./LICENSE).

AGLedger is a trademark of AGLedger LLC. All other trademarks are the property of their respective owners. Patent pending.
