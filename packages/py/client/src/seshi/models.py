"""The request and response bodies of the seshi API, as `spec/openapi.yaml` and the JSON Schemas
in `spec/schemas/` define them.

Field names are the JSON names, except `schema` (which would shadow pydantic's own attribute),
written `schema_`, `as` (a Python keyword), written `as_`, and OTLP's camelCase names, written
in snake_case; all are read and written under their JSON names. Times are kept as the RFC 3339
strings the server writes (`2026-11-14T09:00:00.000Z`), so a cursor or a stamp round-trips byte
for byte.

Response models keep fields they do not know (`extra="allow"`), and an enum value they do not
know (`Open`), so a newer server's additions do not break an older client; request models
refuse unknown fields, so a typo fails before it is sent.
`tests/test_spec_drift.py` holds these models to the spec: a property the spec adds, renames or
removes fails it.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal, TypeVar

from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    ValidatorFunctionWrapHandler,
    WrapValidator,
)
from pydantic.alias_generators import to_camel

Format = Literal[
    "antigravity",
    "claude-code",
    "codex",
    "copilot-cli",
    "cursor",
    "devin",
    "droid",
    "grok",
    "opencode",
    "pi",
    "omp",
    "gemini-cli",
    "atif",
    "datadog-trajectory",
    "trajectory",
]
"""A transcript format `POST /v1/sessions` takes, by its trajectory source name: the format the
session is filed under. Sessions other routes file (`otlp-genai`, `cursor-cloud-api`, …) have
formats outside this list."""

Visibility = Literal["org", "owner"]
"""`org`: every member reads it. `owner`: only its owner (admins and services read everything)."""

Scope = Literal[
    "sessions:write",
    "sessions:read",
    "sessions:delete",
    "search",
    "sources:admin",
    "tokens:admin",
    "sql",
]
TokenKind = Literal["org", "admin", "device", "service", "invite"]
OwnerBasis = Literal["verified", "claimed", "service"]
CallerKind = Literal["person", "device", "service", "admin", "static", "local"]
SourceKind = Literal[
    "upload",
    "hook",
    "otlp",
    "datadog",
    "s3",
    "cursor-cloud",
    "devin-cloud",
    "claude-compliance",
]
RenderFormat = Literal["seshi", "letta", "otlp", "atif"]
"""How a trace is returned: `seshi` (`Trace`), `letta` (`LettaTrace`), `otlp` (`OtlpTrace`) or
`atif` (`AtifDocument`)."""
EventRole = Literal[
    "user", "assistant", "tool_call", "tool_result", "system", "observation", "reasoning"
]
RecordKind = Literal["failed", "dropped"]
SearchSort = Literal["relevance", "recent"]
EventsMode = Literal["condensed", "full"]
"""How a session's events are read: `condensed` cuts each tool result to its first 200
characters; `full` gives it as stored."""

_Known = TypeVar("_Known")


def _known_or_new(value: Any, handler: ValidatorFunctionWrapHandler) -> Any:
    try:
        return handler(value)
    except ValidationError:
        if isinstance(value, str | int) and not isinstance(value, bool):
            return value
        raise


Open = Annotated[_Known, WrapValidator(_known_or_new)]
"""An enum the server answers with: one of the values this client knows, or, from a newer
server, one it does not, kept as the string (or number) the server sent."""


class Response(BaseModel):
    """A body the server sends. Unknown fields are kept, under `model_extra`."""

    model_config = ConfigDict(extra="allow", populate_by_name=True, protected_namespaces=())


class Request(BaseModel):
    """A body the client sends. Unknown fields are refused."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)


# --- Auth (X5) -----------------------------------------------------------------------------


class Health(Response):
    """`GET /healthz`."""

    ok: bool
    version: str


class OidcConfig(Response):
    issuer: str
    client_id: str
    client_secret: str | None = None
    """An installed app's secret the IdP wants from the CLI too (Google); not confidential."""
    audience: str
    scopes: list[str]


class GithubConfig(Response):
    client_id: str
    url: str
    """Where to sign in: https://github.com or a GitHub Enterprise Server."""
    scopes: list[str]


class AuthConfig(Response):
    """`GET /v1/auth/config`: which ways in the server takes (X5.7)."""

    version: str
    org_key: bool
    """The org key is accepted (X5.12)."""
    oidc: OidcConfig | None
    """The IdP to sign in through, or None without one."""
    github: GithubConfig | None = None
    """Sign-in with GitHub's device flow, or None without it."""
    session_token_seconds: int
    delete_fresh_seconds: int
    """How recent a session token must be to delete (X5.3)."""
    uploads: list[str] | None = None
    """The bodies `POST /v1/sessions` takes: `json`, and `ndjson` on servers since it; None
    from servers before."""


class Machine(Request):
    id: str
    name: str | None = None


class ExchangeRequest(Request):
    """`POST /v1/auth/exchange`'s body: `id_token`, or `github_token` on a server that signs in
    with GitHub."""

    id_token: str | None = None
    github_token: str | None = None
    nonce: str | None = None
    machine: Machine | None = None
    """The first sign-in from this machine, or a renewal of its device token (X5.2)."""
    visibility: Visibility | None = None
    """The device token's default visibility (X5.10)."""


class DeviceToken(Response):
    token: str
    id: str
    expires_at: str


class ExchangeResult(Response):
    session_token: str
    expires_at: str
    owner: str
    role: Open[Literal["member", "admin"]]
    scopes: list[Open[Scope]]
    device_token: DeviceToken | None = None


class TokenRequest(Request):
    """`POST /v1/tokens`' body (X5.9)."""

    kind: TokenKind
    owner: str | None = None
    """A person's owner id, for `admin` and `device`; for `invite`, the only owner who may
    redeem it (needed on a server without an IdP)."""
    email: str | None = None
    """For `invite` on a server with an IdP: the only email that may redeem it."""
    service: str | None = None
    """For `service`: its name, or the configured source it writes for."""
    scopes: list[Scope] | None = None
    visibility: Visibility | None = None
    expires_at: str | None = None
    """RFC 3339."""
    label: str | None = None


class TokenInfo(Response):
    """A token record without its hash."""

    schema_: Literal["seshi/token/1"] = Field(alias="schema")
    id: str
    kind: Open[TokenKind]
    owner: str
    """The owner id, or `*` for the org key."""
    scopes: list[Open[Scope]]
    visibility: Open[Visibility] | None = None
    owner_basis: Open[OwnerBasis] | None = None
    created_at: str
    expires_at: str | None
    revoked: bool
    revoked_at: str | None = None
    redeemed: dict[str, Any] | None = None
    """An invite's redemption: who used it, on which machine, and when."""
    label: str | None = None
    created_by: dict[str, Any] | None = None
    machine: dict[str, Any] | None = None
    claims: dict[str, Any] | None = None


class CreatedToken(Response):
    """`POST /v1/tokens`: the token, shown once, and its record."""

    token: str
    record: TokenInfo


class TokenList(Response):
    """`GET /v1/tokens`."""

    tokens: list[TokenInfo]


class RevokedToken(Response):
    """`DELETE /v1/tokens/{id}`: the record, revoked."""

    token: TokenInfo


class OwnerRevocation(Request):
    """`POST /v1/tokens/revoke`'s body."""

    owner: str
    kind: TokenKind | None = None


class RevokedTokens(Response):
    """`POST /v1/tokens/revoke`: the tokens revoked."""

    revoked: list[TokenInfo]


# --- Shared object parts (spec/schemas/common.schema.json) -----------------------------------


class Writer(Response):
    kind: Open[CallerKind]
    principal: str
    credential_id: str | None = None
    source_id: str


class Claims(Response):
    """Identity the data asserts (X5.5), from a fixed allowlist. Never decides ownership."""

    email: str | None = None
    name: str | None = None
    username: str | None = None
    git_email: str | None = None
    git_name: str | None = None
    account_ids: dict[str, str] | None = None


class ClaimsInput(Request):
    """`Claims` as an upload sends them."""

    email: str | None = None
    name: str | None = None
    username: str | None = None
    git_email: str | None = None
    git_name: str | None = None
    account_ids: dict[str, str] | None = None


class SourceLocation(Response):
    object_key: str | None = None
    etag: str | None = None
    cursor: str | None = None


class Provenance(Response):
    source: Open[SourceKind]
    source_id: str
    format: str | None = None
    location: SourceLocation | None = None


class Normalizer(Response):
    name: str
    version: str
    format_version: str | None = None


class Continuation(Response):
    """This trace is the tail of a session already stored."""

    from_record: int
    prefix_sha256: str


class RedactionSummary(Response):
    rule_set: str
    counts: dict[str, int]


class StorageView(Response):
    """Where the sessions go, as a reader would need to know it. Never a secret."""

    url: str
    region: str | None = None
    account_id: str | None = None
    account_name: str | None = None
    endpoint: str | None = None


class Identity(Response):
    """`GET /v1/me`: who the credential is, and where sessions go."""

    owner: str
    storage: StorageView
    kind: Open[Literal["person", "device", "service", "admin", "static"]]
    role: Open[Literal["member", "admin", "service"]]
    scopes: list[Open[Scope]]
    owner_basis: Open[OwnerBasis]
    credential_id: str
    visibility: Open[Visibility] | None = None
    expires_at: str | None = None


class OwnersPage(Response):
    owners: list[str]
    cursor: str | None = None
    """Pass as `after` for the next page."""
    truncated: bool


# --- Sessions -------------------------------------------------------------------------------


class Shipped(Request):
    """What the last answer for this session said: `records_total` as `records`, and
    `prefix_sha256`."""

    records: int
    prefix_sha256: str


class Upload(Request):
    """`POST /v1/sessions`' body: a session to store, whole (`offset` 0) or as a chunk from where
    the last answer's `bytes_total` ended. The server's rules for whole uploads, chunks,
    continuations, forks and resends are in docs/http-api-upload.md."""

    format: Format | str
    """The format the session is filed under: one of `Format`, or one a newer server knows (the
    server decides)."""
    session_id: str
    transcript: str
    encoding: Literal["jsonl", "json"] | None = None
    """How the log is encoded; `jsonl` by default."""
    offset: int | None = None
    project: str | None = None
    branch: str | None = None
    repo: str | None = None
    """The repository's origin remote, normalized without credentials (`github.com/acme/app`).
    The session keeps the first one it is sent."""
    commit: str | None = None
    path_in_repo: str | None = None
    """The working folder relative to the repository's root; never absolute."""
    client: str | None = None
    """The program that sent the upload (`seshi/0.15.0 darwin-arm64`)."""
    harness_version: str | None = None
    """A hint for a log that names no harness version; the log's own wins."""
    model: str | None = None
    """A hint for a log that names no model; the log's own wins."""
    labels: dict[str, str] | None = None
    """Keys `[a-z0-9][a-z0-9._-]{0,63}`, values up to 512 characters, at most 32. The session keeps
    the first it is sent; a `replace` may change them."""
    parent_session_id: str | None = None
    fork_of: str | None = None
    shipped: Shipped | None = None
    replace: bool | None = None
    rebuild: bool | None = None
    visibility: Visibility | None = None
    claims: ClaimsInput | None = None
    idempotency_key: str | None = None
    retract_hash: str | None = None


class Stored(Response):
    """A trace was written (`stored`), or that trace was already there (`duplicate`)."""

    status: Literal["stored", "duplicate"]
    archive_id: str
    content_hash: str
    session_id: str
    records: int
    """Records this upload wrote (the tail, for a continuation)."""
    events: int
    records_total: int
    prefix_sha256: str
    bytes_total: int
    """Where the next chunk starts."""


class NotWritten(Response):
    """No trace was written: `unchanged`, `filtered` (send the whole log again once it grows)
    or `dropped` by model review."""

    status: Literal["unchanged", "filtered", "dropped"]
    records_total: int
    prefix_sha256: str
    bytes_total: int


IngestResult = Annotated[Stored | NotWritten, Field(discriminator="status")]
"""What storing a session answered."""


class SessionTraceRef(Response):
    content_hash: str
    created_at: str
    records: int
    continuation: Continuation | None = None
    rule_set: str | None = None


class NormalizedState(Response):
    bytes: int
    records: int
    prefix_sha256: str
    hash_state: str


class DroppedPrefix(Response):
    bytes: int
    records: int
    prefix_sha256: str


class AppliedEnvelope(Response):
    idempotency_key: str
    at: str
    status: Open[Literal["stored", "duplicate", "unchanged", "dropped"]]
    content_hash: str | None = None
    records: int | None = None
    events: int | None = None
    records_total: int
    prefix_sha256: str
    bytes_total: int


class SessionMetadata(Response):
    """`seshi/metadata/1`: one session's live pointer (`metadata.json`)."""

    schema_: Literal["seshi/metadata/1"] = Field(alias="schema")
    owner: str
    archive_id: str
    session_id: str
    format: str = Field(validation_alias=AliasChoices("format", "agent"))
    """The format the session is filed under (`agent` from a server older than 0.16)."""
    source: str | None = None
    """The harness: the meta record's `source`."""
    project: str | None = None
    branch: str | None = None
    repo: str | None = None
    """The repository's normalized remote, fixed by the first write that names one."""
    agent_version: str | None = None
    """The harness's version the session started on (Cursor: at its latest upload)."""
    models: list[str] | None = None
    """Every model the session used."""
    labels: dict[str, str] | None = None
    """Set from config by the first write that carries any (the CLI's `[labels]`, a repo's
    `.seshi/config.toml`, a source's `labels`)."""
    parent_session_id: str | None = None
    status: Open[Literal["stored", "redacted"]]
    head: str | None = None
    traces: list[SessionTraceRef]
    normalized: NormalizedState | None = None
    dropped_prefix: DroppedPrefix | None = None
    withheld_calls: dict[str, Open[Literal["sensitive-file", "secret-output"]]] | None = None
    applied: list[AppliedEnvelope] | None = None
    writer: Writer
    owner_basis: Open[OwnerBasis]
    visibility: Open[Visibility]
    claims: Claims | None = None
    redaction: RedactionSummary | None = None
    provenance: Provenance | None = None
    origin_agent: str | None = None
    native_session_id: str | None = None
    normalizer: Normalizer | None = None
    retract_hash: str | None = None
    active_at: str | None = None
    created_at: str
    updated_at: str


class SessionsPage(Response):
    sessions: list[SessionMetadata]
    cursor: str | None = None
    """Pass as `after` for the next page. Absent when the page is empty."""
    truncated: bool


class StaleSession(Response):
    format: str = Field(validation_alias=AliasChoices("format", "agent"))
    session_id: str
    built_with: str | None = None
    """The format version that built it; absent when none was recorded."""
    current: str
    """The format's current normalizer version."""


class StaleSessionsPage(Response):
    sessions: list[StaleSession]
    cursor: str | None = None
    truncated: bool


class VisibilityChange(Request):
    """`PATCH /v1/sessions/{format}/{session_id}`'s body."""

    visibility: Visibility


class Removed(Response):
    """`DELETE /v1/sessions/{format}/{session_id}`: how many objects were deleted."""

    removed: int


# --- Traces (spec/schemas/trace.schema.json and the renderings) ------------------------------


class ToolCall(Response):
    id: str
    name: str
    args: str
    """The arguments as the agent sent them (usually JSON)."""


class MetaRecord(Response):
    """The first record, and only the first: what the session is."""

    role: Literal["meta"]
    source: str
    cwd: str | None = None
    git_branch: str | None = None
    model: str | None = None
    agent_version: str | None = None


class TextRecord(Response):
    """A user prompt, a system message, an observation, or the model's reasoning."""

    role: Literal["user", "system", "observation", "reasoning"]
    content: str
    timestamp: str
    id: str | None = None
    llm_call: str | None = None
    synthetic: bool | None = None
    omitted: int | None = None
    compaction: bool | None = None
    """User records only: the summary that replaced the conversation before it."""


class AssistantRecord(Response):
    synthetic: bool | None = None
    role: Literal["assistant"]
    content: str | None
    tool_calls: list[ToolCall] | None = None
    timestamp: str
    id: str | None = None
    llm_call: str | None = None


class ToolResultSize(Response):
    """How big a tool's result was before normalization cut it to fit (`content` keeps it whole
    up to the server's `limits.max_tool_chars`, past which its start and end; about 2,500
    characters on older traces): what the agent's context took in."""

    chars: int
    """Its length in Unicode code points before normalization's cut and a capture hook's (Cursor
    keeps 32,000 characters); a binary part counts as its placeholder, `[image]`."""
    bytes: int | None = None
    """The decoded bytes of its binary parts (images, documents), when it had any."""


class ToolResultRecord(Response):
    role: Literal["tool"]
    tool_call_id: str
    content: str
    ok: bool | None = None
    timestamp: str
    id: str | None = None
    withheld: Open[Literal["sensitive-file", "secret-output", "review"]] | None = None
    duration_ms: float | None = None
    size: ToolResultSize | None = None
    """Its size before every cut; absent on a withheld result and on traces normalized before
    seshi recorded it."""


TraceRecord = Annotated[
    MetaRecord | TextRecord | AssistantRecord | ToolResultRecord, Field(discriminator="role")
]


class TraceEvent(Response):
    """One unit of a trace; `index` is stable for the object's lifetime."""

    index: int
    role: Open[EventRole]
    text: str
    timestamp: str | None
    tool_name: str | None = None
    tool_call_id: str | None = None
    ok: bool | None = None
    size: ToolResultSize | None = None
    """On a tool result: its size before the cut."""


class TokenUsage(Response):
    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_input_tokens: int | None = None
    cache_creation_input_tokens: int | None = None
    cache_creation_1h_input_tokens: int | None = None
    reasoning_tokens: int | None = None
    total_tokens: int | None = None


class LlmCall(Response):
    id: str
    model: str | None = None
    provider: str | None = None
    started_at: str | None = None
    ended_at: str | None = None
    duration_ms: float | None = None
    usage: TokenUsage | None = None
    stop_reason: str | None = None
    request_id: str | None = None
    parameters: dict[str, str | float | bool | None] | None = None
    error: str | None = None
    truncated: Literal[True] | None = None
    """Set when the source cut what it sent of this call's content."""
    cost_usd: float | None = None
    """What the call cost in USD as its source reports it (an ATIF step's ``cost_usd``)."""
    input: list[list[int]] | None = None
    """The records the model was sent, as ``[start, end)`` runs of record indexes in the
    session's whole list of records (the meta record is 0), in the order it was sent them."""


class PullRequestLink(Response):
    """A pull request (merge request) a trace's upload showed."""

    repo: str
    """The repository, normalized as a session's ``repo`` is (``github.com/acme/app``)."""
    number: int
    url: str
    relation: Literal["created", "referenced"]
    """``created``: the session opened it. ``referenced``: it appeared in a tool result."""
    source: Literal["agent", "tool_output"]
    """``agent``: a record the agent wrote about it. ``tool_output``: a tool result printed it."""
    tool_call_id: str | None = None
    at: str | None = None


class TraceMetadata(Response):
    cwd: str | None = None
    git_branch: str | None = None
    model: str | None = None
    agent_version: str | None = None
    commit: str | None = None
    path_in_repo: str | None = None
    client: str | None = None
    parent_session_id: str | None = None
    continuation: Continuation | None = None
    normalizer: Normalizer | None = None
    labels: dict[str, str] | None = None
    """The labels the write that stored this trace carried."""
    pull_requests: list[PullRequestLink] | None = None
    """The pull requests the upload that wrote this trace showed, read before redaction."""


class Trace(Response):
    """`seshi/trace/1`: the stored canonical trace (`?format=seshi`, the default)."""

    schema_: Literal["seshi/trace/1"] = Field(alias="schema")
    content_hash: str
    source: str
    format: str = Field(validation_alias=AliasChoices("format", "agent"))
    """The format the session is filed under (`agent` from a server older than 0.16)."""
    project: str | None = None
    branch: str | None = None
    session_id: str | None
    started_at: str | None
    ended_at: str | None
    records: list[TraceRecord]
    events: list[TraceEvent]
    metadata: TraceMetadata
    llm_calls: list[LlmCall] | None = None
    provenance: Provenance | None = None

    def call_usage(self) -> list[CallUsage]:
        """Token usage per model call that recorded any, in `llm_calls` order, each with the
        tool calls its answer made: what to bill and what to tie to the trace's events. `id` is
        the provider's request id when the source names one (Claude Code's: the same in every
        trace of the session that repeats the call, so a session can sum over distinct ids), else
        the call's id in this trace, which another trace of the session need not share (Codex's
        is a byte offset in the rollout). To sum a session whose calls have no request id, sum
        its traces that do not overlap, such as one whole upload and the continuations after it.
        """
        tools: dict[str, list[str]] = {}
        first_seen: dict[str, str] = {}
        for record in self.records:
            if not isinstance(record, AssistantRecord | TextRecord) or record.llm_call is None:
                continue
            first_seen.setdefault(record.llm_call, record.timestamp)
            if isinstance(record, AssistantRecord) and record.tool_calls:
                tools.setdefault(record.llm_call, []).extend(c.id for c in record.tool_calls)
        return [
            CallUsage(
                id=call.request_id or call.id,
                model=call.model,
                timestamp=call.started_at or first_seen.get(call.id),
                usage=call.usage,
                tool_call_ids=tools.get(call.id, []),
            )
            for call in self.llm_calls or []
            if call.usage is not None
        ]

    def usage_totals(self) -> TokenUsage | None:
        """Token counts summed over this trace's model calls; None when none recorded usage.
        Overlapping traces of one session repeat calls: see `call_usage` before summing them."""
        usages = [entry.usage for entry in self.call_usage()]
        if not usages:
            return None
        fields = TokenUsage.model_fields
        return TokenUsage(
            **{
                name: sum(getattr(u, name) or 0 for u in usages)
                for name in fields
                if any(getattr(u, name) is not None for u in usages)
            }
        )


class CallUsage(BaseModel):
    """One model call's token usage, as `Trace.call_usage` gives it."""

    id: str
    """The provider's request id when the source names one, else the call's id in this trace
    (not stable across traces of the session)."""
    model: str | None = None
    timestamp: str | None = None
    """When the call started, else the timestamp of the first record it produced."""
    usage: TokenUsage
    tool_call_ids: list[str] = []
    """The tool calls the call's answer made."""


class LettaTrace(Response):
    """A trace rendered as Letta trajectory-v1 (`?format=letta`)."""

    schema_: Literal["sessionstorage/trace/1"] = Field(alias="schema")
    content_hash: str
    source: str
    agent: str
    project: str | None = None
    branch: str | None = None
    session_id: str | None
    started_at: str | None
    ended_at: str | None
    records: list[TraceRecord]
    events: list[TraceEvent]
    metadata: TraceMetadata


class AtifAgent(Response):
    name: str
    version: str
    model_name: str | None = None


class AtifStep(Response):
    step_id: int
    source: Open[Literal["system", "user", "agent"]]
    message: str


class AtifDocument(Response):
    """A trace rendered as an ATIF-v1.7 document (`?format=atif`)."""

    schema_version: Literal["ATIF-v1.7"]
    session_id: str | None = None
    trajectory_id: str | None = None
    """Set on an embedded subagent: its session id."""
    agent: AtifAgent
    steps: list[AtifStep]
    final_metrics: dict[str, Any] | None = None
    subagent_trajectories: list[AtifDocument] | None = None
    """The subagent sessions its tool results name, embedded."""
    extra: dict[str, Any] | None = None


class _Otlp(Response):
    model_config = ConfigDict(
        extra="allow", populate_by_name=True, protected_namespaces=(), alias_generator=to_camel
    )


class OtlpAnyValue(_Otlp):
    string_value: str | None = None
    bool_value: bool | None = None
    int_value: str | None = None
    double_value: float | None = None


class OtlpKeyValue(_Otlp):
    key: str
    value: OtlpAnyValue


class OtlpSpanStatus(_Otlp):
    code: Open[Literal[0, 1, 2]]
    message: str | None = None


class OtlpSpan(_Otlp):
    trace_id: str
    span_id: str
    parent_span_id: str | None = None
    name: str
    kind: int
    start_time_unix_nano: str
    end_time_unix_nano: str
    attributes: list[OtlpKeyValue]
    status: OtlpSpanStatus


class OtlpScope(_Otlp):
    name: str
    version: str


class OtlpScopeSpans(_Otlp):
    scope: OtlpScope
    spans: list[OtlpSpan]


class OtlpResource(_Otlp):
    attributes: list[OtlpKeyValue]


class OtlpResourceSpans(_Otlp):
    resource: OtlpResource
    scope_spans: list[OtlpScopeSpans]


class OtlpTrace(_Otlp):
    """A trace rendered as OTLP (`?format=otlp`): an OTLP/HTTP JSON `ExportTraceServiceRequest`.
    `model_dump(by_alias=True)` gives a body a collector's `/v1/traces` takes as-is."""

    resource_spans: list[OtlpResourceSpans]


StoredTrace = Trace | LettaTrace | OtlpTrace | AtifDocument
"""A stored trace as it was asked for: the canonical trace, or a rendering of it."""


# --- Change feed ----------------------------------------------------------------------------


class ChangeEntry(Response):
    """`seshi/change/1`: one entry of an owner's change feed."""

    schema_: Literal["seshi/change/1"] = Field(alias="schema")
    kind: Open[Literal["published", "tombstone", "visibility_changed"]]
    at: str
    owner: str
    archive_id: str
    session_id: str
    format: str
    """The format the session is filed under, which the session routes take."""
    content_hash: str | None
    continuation: Continuation | None = None
    replace: bool | None = None
    writer: Writer
    owner_basis: Open[OwnerBasis] | None = None
    reason: Open[Literal["deleted", "retracted", "redacted"]] | None = None
    visibility: Open[Visibility] | None = None


class Change(Response):
    key: str
    """The object key; the cursor for everything up to and including it."""
    entry: ChangeEntry


class ChangesPage(Response):
    entries: list[Change]
    cursor: str | None = None
    """The last key on the page; pass as `after`. Absent when the page is empty."""
    truncated: bool


class OwnedChange(Response):
    owner: str
    key: str
    """The entry's object key; dedupe by it."""
    entry: ChangeEntry


class AllChangesPage(Response):
    entries: list[OwnedChange]
    cursor: str | None = None
    """Opaque; pass as `after`. Absent when the page is empty."""
    truncated: bool
    through: str
    """Every owner's feed had been read up to this time."""


# --- Redaction rules (F2.4) -----------------------------------------------------------------


class RuleTests(Response):
    match: list[str]
    no_match: list[str]


class PackRule(Response):
    id: str
    description: str | None = None
    patterns: list[str]
    replacement: str | None = None
    applies_to: list[Open[Literal["text", "tool_input", "tool_output"]]]
    tests: RuleTests | None = None


class SensitiveFileRule(Response):
    id: str
    description: str | None = None
    globs: list[str]
    tests: RuleTests | None = None


class SecretCommandRule(Response):
    id: str
    description: str | None = None
    patterns: list[str]
    tests: RuleTests | None = None


class RulePack(Response):
    id: str
    version: str | None = None
    description: str | None = None
    disable: list[str]
    rules: list[PackRule]
    sensitive_files: list[SensitiveFileRule]
    secret_commands: list[SecretCommandRule]


class RedactionRules(Response):
    """`seshi/redaction-rules/1`: the operator's rule packs, for redacting before upload."""

    schema_: Literal["seshi/redaction-rules/1"] = Field(alias="schema")
    rule_set: str
    builtin: str
    packs: list[RulePack]


class RedactionRulesAnswer(Response):
    """`redaction_rules_since`: the document and the ETag to send next time."""

    document: RedactionRules
    etag: str | None = None


class CaptureRules(Response):
    """`seshi/capture-rules/1`: the org's exclude list and tool-call redaction list, which laptops
    apply before upload. `redact_tool_calls` is None from a server older than that list."""

    schema_: Literal["seshi/capture-rules/1"] = Field(alias="schema")
    exclude: list[str]
    redact_tool_calls: list[str] | None = None


class CaptureRulesAnswer(Response):
    """`capture_rules_since`: the document and the ETag to send next time."""

    document: CaptureRules
    etag: str | None = None


# --- Model review (F3.8) --------------------------------------------------------------------


class ReviewFinding(Response):
    record: int
    field: str
    category: str
    action: Open[Literal["redact", "withhold"]]


class ReviewFailure(Response):
    step: Open[Literal["decision", "redactor"]]
    code: str
    attempts: int


class ReviewScores(Response):
    """A decision model's scores for one part: the chance something must be removed (`flag`)
    and the chance the part must not be stored (`drop`)."""

    flag: float
    drop: float


class ReviewDecision(Response):
    """One stored write's model review. Callers who are not admins get `schema`, `n`, `at`,
    `content_hash` and `decision` only."""

    schema_: Literal["seshi/review/1"] = Field(alias="schema")
    n: int
    at: str
    content_hash: str
    decision: Open[Literal["allow", "redact", "skipped"]]
    policy: str | None = None
    policy_hash: str | None = None
    decision_model: str | None = None
    redactor_model: str | None = None
    findings: list[ReviewFinding] | None = None
    unmatched: int | None = None
    parts: int | None = None
    scores: list[ReviewScores] | None = None
    failure: ReviewFailure | None = None


class ReviewsPage(Response):
    reviews: list[ReviewDecision]


# --- Search (F10) ---------------------------------------------------------------------------


class SearchRequest(Request):
    """A search: keywords plus filters. Every filter narrows; none widens what the caller may
    read, which the server decides (F10.4)."""

    q: str
    """Words (all in one record), `"a phrase"`, `word*`, `a OR b`, `-word`."""
    owner: str | None = None
    agent: str | None = None
    repo: str | None = None
    """The session's `repo` (its normalized remote), exactly or as its last path segments."""
    branch: str | None = None
    harness: str | None = None
    """The meta record's `source` (`claude-code`, `codex`, `cursor`)."""
    agent_version: str | None = None
    model: str | None = None
    """Any model the session used."""
    label: list[str] | None = None
    """Labels a session must carry, each `key=value` (`SeshiClient.search` takes a dict)."""
    source: str | None = None
    role: str | None = None
    """Only records of these roles, comma-separated (`SeshiClient.search` takes a list)."""
    since: str | None = None
    until: str | None = None
    sort: SearchSort | None = None
    limit: int | None = None
    """Sessions per page: 1 to 100, 20 by default."""
    matches: int | None = None
    """Matching records shown per session: 0 to 20, 3 by default."""
    cursor: str | None = None


class SearchMatch(Response):
    content_hash: str
    event_index: int
    seq: int
    """The record's place in the session, from 0 across its traces."""
    role: Open[EventRole]
    tool_name: str | None = None
    timestamp: str | None = None
    snippet: str
    highlights: list[tuple[int, int]]
    """The matched words in `snippet`: `[start, end)` offsets in UTF-16 code units."""


class SessionSummary(Response):
    """A session as the search index holds it."""

    owner: str
    format: str = Field(validation_alias=AliasChoices("format", "agent"))
    session_id: str
    archive_id: str
    origin_agent: str | None = None
    native_session_id: str | None = None
    project: str | None = None
    branch: str | None = None
    repo: str | None = None
    harness: str | None = None
    agent_version: str | None = None
    models: list[str] | None = None
    labels: dict[str, str] | None = None
    source_id: str | None = None
    visibility: Open[Visibility]
    started_at: str | None = None
    ended_at: str | None = None
    updated_at: str


class SearchResult(SessionSummary):
    """A session with records that match."""

    score: float
    hits: int
    matches: list[SearchMatch]


class SearchIndexState(Response):
    ready_at: str
    caught_up_at: str | None = None
    sessions: int


class SearchResults(Response):
    query: str
    total: int
    capped: bool | None = None
    """True when the index stopped counting at its cap: at least `total` sessions match."""
    partial: bool | None = None
    """True when this page left out the records committed since the index last indexed:
    sessions uploaded or replaced in the last minutes may be missing. It is said for each page
    alone."""
    results: list[SearchResult]
    cursor: str | None = None
    """Pass as `cursor` for the next page; absent on the last. It is an offset into the matches
    as they are when that page is read, so a page can repeat or skip a session when the matches
    change in between."""
    index: SearchIndexState


# --- SQL (docs/seshi/session-tools.md) -------------------------------------------------------

SqlDialect = Literal["sqlite", "duckdb"]


class SqlRequest(Request):
    """One read-only SELECT over the views `sessions`, `events` and `llm_calls`."""

    sql: str
    """At most 16 KiB, in the server's dialect (`SqlSchema.dialect`)."""
    since: str | None = None
    """The window's start: an RFC 3339 time or an age (`30d`); 30 days before `until` by default."""
    until: str | None = None
    """The window's end; now by default. At most 400 days after `since`."""
    max_rows: int | None = None
    """Rows to return at most; the server's `search.sql.max_rows` (1,000) caps it."""
    as_: str | None = Field(default=None, alias="as")
    """Answer as this owner, with what they may read (a service token only)."""
    own_only: bool | None = None
    """With `as_`: that owner's own sessions only, not the org's."""


class SqlScope(Response):
    as_: str = Field(alias="as")
    """The owner the statement was answered as."""
    role: str
    """`admin`, `service` or `member`; `local` on a serverless laptop's own index. A service
    that sent `as` is answered as a `member`."""
    by: str | None = None
    """The service that sent `as`, when it did."""
    own_only: bool | None = None
    """Only `as`'s own sessions, not the org's."""
    since: str
    until: str


class SqlIndexInfo(Response):
    backend: Literal["sqlite", "lance"]
    dialect: SqlDialect
    generation: str | None = None
    updated_at: str | None = None
    """When the index last caught up with the change feed."""


class SqlColumn(Response):
    name: str
    type: str


class SqlTimings(Response):
    """Where a statement's time went, in ms: the server's work before a worker has it, the wait
    for a worker, and on a LanceDB index the worker's setup, check, prepare and execute."""

    server_ms: int
    queue_ms: int | None = None
    setup_ms: int | None = None
    check_ms: int | None = None
    prepare_ms: int | None = None
    execute_ms: int | None = None


SqlTruncatedBy = Literal["rows", "bytes"]


class SqlResultLimits(Response):
    max_rows: int
    """Rows at most: the request's `max_rows`, at most the server's."""
    max_bytes: int
    """Bytes of JSON the rows may take."""
    timeout_ms: int


class SqlResult(Response):
    now: str
    scope: SqlScope
    index: SqlIndexInfo
    columns: list[SqlColumn]
    rows: list[list[Any]]
    """One list per row, in the order of `columns`; a blob as hex."""
    truncated: bool
    """It stopped at `max_rows` or 1 MB of rows: add LIMIT or aggregate."""
    truncated_by: Open[SqlTruncatedBy] | None = None
    """The limit that cut it: `rows` (`limits.max_rows`) or `bytes` (`limits.max_bytes`)."""
    limits: SqlResultLimits | None = None
    """The limits it ran under (None from a server that does not send them)."""
    elapsed_ms: int
    timings: SqlTimings | None = None


class SqlLimits(Response):
    max_rows: int
    max_bytes: int
    timeout_ms: int
    max_sql_bytes: int


class SqlSchema(Response):
    """What a statement may read on this server, in its dialect."""

    dialect: SqlDialect
    hint: str
    """How to write the dialect, in one line."""
    ddl: str
    """The views' `CREATE VIEW`, with each column's type and comment."""
    examples: list[str]
    scope: SqlScope
    index: SqlIndexInfo
    limits: SqlLimits


class SessionListRequest(Request):
    """Sessions by who, where and when (`GET /v1/search/sessions`). Every filter narrows; none
    widens what the caller may read."""

    owner: str | None = None
    agent: str | None = None
    """The format the session is filed under, or the agent that ran it (`origin_agent`)."""
    repo: str | None = None
    branch: str | None = None
    harness: str | None = None
    agent_version: str | None = None
    model: str | None = None
    label: list[str] | None = None
    """Labels a session must carry, each `key=value` (`SeshiClient.search_sessions` takes a
    dict)."""
    source: str | None = None
    since: str | None = None
    """The window's start, as a time or an age back from now (`7d`, `24h`); 7 days ago by
    default."""
    until: str | None = None
    """The window's end, as a time or an age; now by default."""
    limit: int | None = None
    """Sessions per page: 1 to 100, 20 by default."""
    after: str | None = None
    """The previous page's `cursor`."""


class SessionWindow(Response):
    """The window the sessions overlap, as the server read it."""

    since: str
    until: str | None = None


class SessionList(Response):
    """`GET /v1/search/sessions`: the sessions, newest first by `updated_at`."""

    sessions: list[SessionSummary]
    window: SessionWindow
    cursor: str | None = None
    """Pass as `after` for the next page; absent on the last."""
    index: SearchIndexState


# --- Session events -------------------------------------------------------------------------


class SessionEventsRequest(Request):
    """Which of a session's events to read (`GET …/events`). Events are numbered by `seq`, their
    place in the session's current trace chain."""

    from_: int | None = Field(default=None, alias="from")
    """The first `seq` of the range `[from, to)`; 0 by default."""
    to: int | None = None
    """The `seq` after the range's last; the session's end by default."""
    around: int | None = None
    """Or, instead of `from` and `to`, `context` events either side of this one."""
    context: int | None = None
    mode: EventsMode | None = None
    roles: str | None = None
    """Only events of these roles, comma-separated (`SeshiClient.session_events` takes a
    sequence)."""
    max_chars: int | None = None
    event: int | None = None
    """Read this one event's text in pieces, from `offset`."""
    offset: int | None = None
    head: str | None = None
    """Refuse (`ServerError` 409 `head_changed`) when the session's head is no longer this."""


class TokenTotals(Response):
    """Token counts summed over a session's model calls."""

    input_tokens: int
    output_tokens: int
    cache_read_input_tokens: int
    cache_creation_input_tokens: int
    cache_creation_1h_input_tokens: int = 0
    """Absent from servers before this field: 0."""
    reasoning_tokens: int
    total_tokens: int


class SessionHeader(Response):
    """A session's agent, repository, times, number of events, models and token totals."""

    owner: str
    archive_id: str
    format: str
    session_id: str
    origin_agent: str | None = None
    harness: str | None = None
    project: str | None = None
    repo: str | None = None
    branch: str | None = None
    labels: dict[str, str] | None = None
    visibility: Open[Visibility]
    started_at: str | None = None
    ended_at: str | None = None
    updated_at: str
    head: str
    """The head the `seq`s are numbered from; pass it as `head` to keep them."""
    traces: int
    """Traces in the current chain."""
    events: int
    """Events across them."""
    models: list[str]
    llm_calls: int
    tokens: TokenTotals
    cost_usd: float
    """What the priced model calls cost in USD, at the prices in effect when each started."""
    unpriced_calls: int
    """Calls that record tokens but whose model has no price: `cost_usd` leaves them out."""


class SessionEvent(Response):
    seq: int
    """Its place in the session's current trace chain."""
    role: Open[EventRole]
    content_hash: str
    """The trace it is in."""
    event_index: int
    """Its index in that trace's events."""
    timestamp: str | None = None
    tool_name: str | None = None
    tool_call_id: str | None = None
    ok: bool | None = None
    text: str
    chars: int
    """The text's full length, in UTF-16 code units."""
    offset: int | None = None
    """Where `text` starts: only on a read of one event in pieces."""
    cut: int | None = None
    """Characters after `text` left out."""


class SessionEvents(Response):
    """`GET …/events`: the session's header and the events read, `[from, to)`."""

    session: SessionHeader
    mode: Open[EventsMode]
    from_: int = Field(alias="from")
    to: int
    events: list[SessionEvent]
    next: int | None = None
    """The `seq` to read on from; absent at the session's end."""
    next_offset: int | None = None
    """For a read of one event in pieces, the `offset` to read on from; absent at its end."""


# --- Admin (X7.5, X6.4, F1.5) ---------------------------------------------------------------


class Checkpoint(Response):
    updated_at: str
    cursor: dict[str, Any]


class SourceStatus(Response):
    """A source's state: checkpoint, record counts and health over the days asked for."""

    id: str
    type: str
    enabled: bool
    polled: bool
    connector: str | None = None
    interval_ms: int | None = None
    note: str | None = None
    checkpoint: Checkpoint | None
    dropped: int
    failed: int
    health: dict[str, int]


class SourceDetail(SourceStatus):
    """`GET /v1/admin/sources/{id}`: a source's status, and where it is set."""

    managed: Literal["file", "store", "builtin"]
    """The server's files, the bucket (`put_source`), or built in (`upload`)."""
    config: dict[str, Any] | None = None
    """A stored source's settings, each sealed secret as a `SecretView`."""
    etag: str | None = None
    """A stored source's ETag, for `put_source(if_match=…)`."""
    updated_at: str | None = None
    running: bool | None = None
    """A stored source this instance runs."""


class SourceList(Response):
    """`GET /v1/admin/sources`."""

    sources: list[SourceStatus]


class SourceRecord(Response):
    """A drop or failure record: that an envelope arrived and why it was not stored, never its
    content."""

    schema_: Literal["seshi/dropped/1", "seshi/failed/1"] = Field(alias="schema")
    at: str
    source: str
    source_kind: str | None = None
    owner: str | None = None
    session_key: str | None = None
    idempotency_key: str
    provenance: dict[str, Any] | None = None
    code: str | None = None
    message: str | None = None
    reason: Open[Literal["review_drop", "review_failed"]] | None = None
    policy: str | None = None
    policy_hash: str | None = None
    decision_model: str | None = None
    scores: list[ReviewScores] | None = None


class SourceRecordItem(Response):
    key: str
    record: SourceRecord


class RecordsPage(Response):
    source: str
    kind: Open[RecordKind]
    records: list[SourceRecordItem]
    cursor: str | None = None
    """The last key on the page; pass as `after`."""
    truncated: bool


class JobError(Response):
    at: str
    message: str


class JobRecord(Response):
    last_started: str | None = None
    last_finished: str | None = None
    last_outcome: Open[Literal["ok", "error", "discarded"]] | None = None
    last_ok: str | None = None
    last_error: JobError | None = None
    runs: int
    failures: int
    last_summary: dict[str, float] | None = None


class JobStatus(Response):
    name: str
    kind: str
    placement: Open[Literal["worker", "every"]]
    interval_ms: int
    source: str | None = None
    last: JobRecord | None = None
    backlog: dict[str, float] | None = None
    dropped: int | None = None
    failed: int | None = None


class OtherWorker(Response):
    instance: str
    at: str


class WorkerStatus(Response):
    state: Open[Literal["running", "stopped", "never", "several"]]
    instance: str | None = None
    host: str | None = None
    version: str | None = None
    roles: list[str] | None = None
    started_at: str | None = None
    last_heartbeat: str | None = None
    age_ms: int | None = None
    others: list[OtherWorker]


class InstanceInfo(Response):
    id: str
    process: str
    roles: list[Open[Literal["api", "worker"]]]
    version: str


class SqlPoolStatus(Response):
    """A server process's sql workers."""

    workers: int
    busy: int
    queued: int
    restarts: int
    """Workers killed by the watchdog or that exited, since the pool started."""
    queries: int | None = None
    """Statements running across the workers, including any being stopped.

    A DuckDB worker can run several.
    """


class JobsStatus(Response):
    """`GET /v1/admin/jobs`: the worker, its jobs and every source."""

    at: str
    deployment: str
    instance: InstanceInfo
    worker: WorkerStatus
    jobs: list[JobStatus]
    sources: list[SourceStatus]
    warnings: list[str]
    sql: SqlPoolStatus | None = None
    """The answering process's sql workers: None before its first statement, or when it does
    not answer sql."""


class ReloadSources(Response):
    added: list[str]
    removed: list[str]
    changed: list[str]
    unchanged: list[str]


class ReloadReport(Response):
    """One config reload (F1.5)."""

    trigger: Open[Literal["signal", "api", "watch", "manual"]]
    started_at: str
    finished_at: str
    outcome: Open[Literal["applied", "unchanged", "rejected"]]
    generation: int
    config_hash: str
    rule_set: str
    review_set: str | None
    errors: list[str] | None = None
    changed: list[str]
    sources: ReloadSources | None = None
    restart_required: list[str]


class RuntimeHere(Response):
    """With `server.runtime_config = store`: the bucket's runtime config version, the one this
    instance runs, and why they differ when they do."""

    version: str
    applied: str
    applied_at: str
    last_sync: str | None
    problem: str | None = None


class ConfigStatus(Response):
    """`GET /v1/admin/reload`: the running config's generation and hash, and the last reload."""

    generation: int
    config_hash: str
    rule_set: str
    review_set: str | None
    loaded_at: str
    reloadable: bool
    restart_required: list[str]
    last_reload: ReloadReport | None
    live_sections: list[str]
    restart_only_sections: list[str]
    runtime: RuntimeHere | None = None
    """With `server.runtime_config = store`: the bucket's version and the one running here."""


class RuntimeInstance(Response):
    """What one instance last said about the runtime config it runs."""

    schema_: Literal["seshi/runtime-instance/1"] = Field(alias="schema")
    instance: str
    process: str
    seshi: str
    version: str
    applied_at: str
    at: str
    problem: str | None = None
    current: bool
    """It runs the bucket's current version."""


class RuntimeDocFile(Response):
    name: str
    etag: str


class RuntimeDoc(Response):
    etag: str | None = None
    """`config/seshi.toml`'s ETag, for `patch_runtime_config(if_match=…)`; None when the bucket
    has none (create it with `create=True`)."""
    settings: dict[str, Any]
    """`config/seshi.toml` as stored, its paths as written."""
    files: list[RuntimeDocFile]


class RuntimeConfigStatus(Response):
    """`GET /v1/admin/config`: the runtime config in the bucket and which instances run it. On
    a file-only server `runtime_config` is `file` and only `effective` is given."""

    runtime_config: Literal["file", "store"]
    version: str | None = None
    here: RuntimeHere | None = None
    converged: bool | None = None
    instances: list[RuntimeInstance] | None = None
    doc: RuntimeDoc | None = None
    locked: list[str] | None = None
    """Settings the server's files set, which cannot be changed through the API."""
    effective: dict[str, Any]
    """The data policy in effect on the instance that answered (secrets masked)."""


class RuntimeConfigPatch(Request):
    """`PATCH /v1/admin/config`'s body: dotted paths under the runtime sections."""

    set: dict[str, Any] | None = None
    unset: list[str] | None = None


class RuntimeWrite(Response):
    """`PATCH /v1/admin/config`: the new `config/seshi.toml` ETag and the bucket's version."""

    etag: str
    version: str


class RuntimeFileWrite(Response):
    """A file under `config/` written or removed."""

    name: str
    etag: str | None = None
    deleted: bool | None = None
    version: str


class SecretView(Response):
    """What may be said of a stored secret; never its value."""

    set: Literal[True]
    fingerprint: str
    """An HMAC of the value under the sealing key: the same value shows the same fingerprint
    until the next reseal."""
    key_id: str
    updated_at: str


class StoredSourceWrite(Response):
    """`PUT /v1/admin/sources/{id}`: the source as stored (sealed secrets as `SecretView`s)."""

    id: str
    etag: str
    source: dict[str, Any]
    version: str


class SourceDeleted(Response):
    """`DELETE /v1/admin/sources/{id}`."""

    id: str
    deleted: bool
    version: str


class ReviewKeyView(SecretView):
    """A review key stored in the bucket, for a policy's `api_key = { stored = "<name>" }`;
    never its value."""

    name: str
    etag: str
    """For `if_match` when replacing or removing it."""
    used_by: list[str]
    """The review policies of the running config that read it."""


class ReviewKeys(Response):
    """`GET /v1/admin/review/keys`."""

    keys: list[ReviewKeyView]
    version: str


class ReviewKeyWrite(Response):
    """`PUT /v1/admin/review/keys/{name}`: the key as stored."""

    key: ReviewKeyView
    version: str


class ReviewKeyDeleted(Response):
    """`DELETE /v1/admin/review/keys/{name}`."""

    name: str
    deleted: bool
    version: str


class RebuildStart(Response):
    """A rebuild an admin started for one format, at the normalizer version then current."""

    version: str
    at: str
    by: str
    """The admin who started it."""


class FormatRebuild(Response):
    """One format in `GET /v1/admin/rebuilds`."""

    format: str
    current: str
    """The format's current normalizer version."""
    open: bool
    """Whether `GET /v1/sessions/stale` lists its stale sessions: always in automatic mode, and in
    manual mode once an admin started a rebuild for `current`."""
    started: RebuildStart | None = None
    """The last rebuild an admin started for it; None when none was."""


class RebuildsStatus(Response):
    """`GET /v1/admin/rebuilds` and `POST /v1/admin/rebuilds`: how the server has stale sessions
    rebuilt (its `capture.rebuilds`), and every format it reads."""

    mode: Open[Literal["automatic", "manual"]]
    formats: list[FormatRebuild]


class RebuildRequest(Request):
    """`POST /v1/admin/rebuilds`'s body: the formats to rebuild, every one when None."""

    formats: list[str] | None = None


class ResealResult(Response):
    """`POST /v1/admin/secrets/reseal`: which stored sources were sealed again with `key_id`,
    which changed meanwhile and were skipped, and which already were."""

    key_id: str | None
    resealed: list[str]
    changed: list[str]
    current: list[str]


class ReloadResult(Response):
    """`POST /v1/admin/reload`: how the reload went, and the config now running. A rejected
    reload is one of these too (`reload.outcome == "rejected"`, with its `errors`)."""

    reload: ReloadReport
    config: ConfigStatus
