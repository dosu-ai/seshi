"""`Trace`'s tool result sizes and the token usage helpers a consumer feeds on."""

from __future__ import annotations

from typing import Any

from seshi import Trace
from seshi.models import TokenUsage, ToolResultRecord

SHA = "0" * 64


def trace(**extra: object) -> Trace:
    body: dict[str, Any] = {
        "schema": "seshi/trace/1",
        "content_hash": SHA,
        "source": "claude-code",
        "format": "claude-code",
        "session_id": "s",
        "started_at": None,
        "ended_at": None,
        "records": [
            {"role": "meta", "source": "claude-code"},
            {"role": "user", "content": "hi", "timestamp": "t0"},
            {"role": "reasoning", "content": "think", "timestamp": "t1", "llm_call": "c1"},
            {
                "role": "assistant",
                "content": None,
                "timestamp": "t1",
                "llm_call": "c1",
                "tool_calls": [
                    {"id": "tu1", "name": "Bash", "args": "{}"},
                    {"id": "tu2", "name": "Read", "args": "{}"},
                ],
            },
            {
                "role": "tool",
                "tool_call_id": "tu1",
                "content": "…",
                "timestamp": "t2",
                "size": {"chars": 40_000},
            },
            {
                "role": "tool",
                "tool_call_id": "tu2",
                "content": "[image]",
                "timestamp": "t2",
                "size": {"chars": 7, "bytes": 512},
            },
            {"role": "assistant", "content": "done", "timestamp": "t3", "llm_call": "c2"},
        ],
        "events": [
            {
                "index": 3,
                "role": "tool_result",
                "text": "…",
                "timestamp": "t2",
                "tool_call_id": "tu1",
                "size": {"chars": 40_000},
            },
        ],
        "metadata": {},
    }
    body.update(extra)
    return Trace.model_validate(body)


CALLS = [
    {
        "id": "c1",
        "model": "claude-x",
        "request_id": "req_1",
        "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 100},
    },
    {
        "id": "c2",
        "model": "claude-x",
        "started_at": "t3-start",
        "usage": {"input_tokens": 3, "output_tokens": 2},
    },
    {"id": "c3", "model": "claude-x"},
]


def test_sizes_are_typed_on_records_and_events() -> None:
    t = trace()
    big, shot = t.records[4], t.records[5]
    assert isinstance(big, ToolResultRecord) and isinstance(shot, ToolResultRecord)
    assert big.size is not None and big.size.chars == 40_000 and big.size.bytes is None
    assert shot.size is not None and shot.size.bytes == 512
    assert t.events[0].size is not None and t.events[0].size.chars == 40_000
    # A consumer dumping records as JSON keeps the size beside the cut text.
    assert big.model_dump(mode="json", exclude_unset=True)["size"] == {"chars": 40_000}


def test_call_usage_ties_each_call_to_its_tool_calls() -> None:
    usage = trace(llm_calls=CALLS).call_usage()
    assert [(u.id, u.timestamp, u.tool_call_ids) for u in usage] == [
        ("req_1", "t1", ["tu1", "tu2"]),
        ("c2", "t3-start", []),
    ]
    assert usage[0].usage.cache_read_input_tokens == 100


def test_usage_totals_sum_the_calls_that_recorded_usage() -> None:
    assert trace(llm_calls=CALLS).usage_totals() == TokenUsage(
        input_tokens=13, output_tokens=7, cache_read_input_tokens=100
    )


def test_no_usage_without_calls() -> None:
    assert trace().call_usage() == []
    assert trace().usage_totals() is None
