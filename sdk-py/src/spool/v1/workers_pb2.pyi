from google.protobuf import struct_pb2 as _struct_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class ConnectRequest(_message.Message):
    __slots__ = ("hello", "pull", "step", "completion", "heartbeat", "step_failure", "sleep", "wait_for_event", "throttle", "llm_tokens")
    HELLO_FIELD_NUMBER: _ClassVar[int]
    PULL_FIELD_NUMBER: _ClassVar[int]
    STEP_FIELD_NUMBER: _ClassVar[int]
    COMPLETION_FIELD_NUMBER: _ClassVar[int]
    HEARTBEAT_FIELD_NUMBER: _ClassVar[int]
    STEP_FAILURE_FIELD_NUMBER: _ClassVar[int]
    SLEEP_FIELD_NUMBER: _ClassVar[int]
    WAIT_FOR_EVENT_FIELD_NUMBER: _ClassVar[int]
    THROTTLE_FIELD_NUMBER: _ClassVar[int]
    LLM_TOKENS_FIELD_NUMBER: _ClassVar[int]
    hello: Hello
    pull: Pull
    step: StepReport
    completion: Completion
    heartbeat: Heartbeat
    step_failure: StepFailure
    sleep: Sleep
    wait_for_event: WaitForEvent
    throttle: Throttle
    llm_tokens: LlmTokens
    def __init__(self, hello: _Optional[_Union[Hello, _Mapping]] = ..., pull: _Optional[_Union[Pull, _Mapping]] = ..., step: _Optional[_Union[StepReport, _Mapping]] = ..., completion: _Optional[_Union[Completion, _Mapping]] = ..., heartbeat: _Optional[_Union[Heartbeat, _Mapping]] = ..., step_failure: _Optional[_Union[StepFailure, _Mapping]] = ..., sleep: _Optional[_Union[Sleep, _Mapping]] = ..., wait_for_event: _Optional[_Union[WaitForEvent, _Mapping]] = ..., throttle: _Optional[_Union[Throttle, _Mapping]] = ..., llm_tokens: _Optional[_Union[LlmTokens, _Mapping]] = ...) -> None: ...

class LlmTokens(_message.Message):
    __slots__ = ("task_id", "attempt", "seq", "text")
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    TEXT_FIELD_NUMBER: _ClassVar[int]
    task_id: int
    attempt: int
    seq: int
    text: str
    def __init__(self, task_id: _Optional[int] = ..., attempt: _Optional[int] = ..., seq: _Optional[int] = ..., text: _Optional[str] = ...) -> None: ...

class Hello(_message.Message):
    __slots__ = ("worker_id", "workflows", "queue", "pull")
    WORKER_ID_FIELD_NUMBER: _ClassVar[int]
    WORKFLOWS_FIELD_NUMBER: _ClassVar[int]
    QUEUE_FIELD_NUMBER: _ClassVar[int]
    PULL_FIELD_NUMBER: _ClassVar[int]
    worker_id: str
    workflows: _containers.RepeatedScalarFieldContainer[str]
    queue: str
    pull: int
    def __init__(self, worker_id: _Optional[str] = ..., workflows: _Optional[_Iterable[str]] = ..., queue: _Optional[str] = ..., pull: _Optional[int] = ...) -> None: ...

class Pull(_message.Message):
    __slots__ = ("count",)
    COUNT_FIELD_NUMBER: _ClassVar[int]
    count: int
    def __init__(self, count: _Optional[int] = ...) -> None: ...

class StepReport(_message.Message):
    __slots__ = ("request_id", "task_id", "attempt", "seq", "name", "output", "duration_ms", "llm")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    OUTPUT_FIELD_NUMBER: _ClassVar[int]
    DURATION_MS_FIELD_NUMBER: _ClassVar[int]
    LLM_FIELD_NUMBER: _ClassVar[int]
    request_id: int
    task_id: int
    attempt: int
    seq: int
    name: str
    output: _struct_pb2.Value
    duration_ms: int
    llm: LlmUsage
    def __init__(self, request_id: _Optional[int] = ..., task_id: _Optional[int] = ..., attempt: _Optional[int] = ..., seq: _Optional[int] = ..., name: _Optional[str] = ..., output: _Optional[_Union[_struct_pb2.Value, _Mapping]] = ..., duration_ms: _Optional[int] = ..., llm: _Optional[_Union[LlmUsage, _Mapping]] = ...) -> None: ...

class LlmUsage(_message.Message):
    __slots__ = ("model", "input_tokens", "output_tokens")
    MODEL_FIELD_NUMBER: _ClassVar[int]
    INPUT_TOKENS_FIELD_NUMBER: _ClassVar[int]
    OUTPUT_TOKENS_FIELD_NUMBER: _ClassVar[int]
    model: str
    input_tokens: int
    output_tokens: int
    def __init__(self, model: _Optional[str] = ..., input_tokens: _Optional[int] = ..., output_tokens: _Optional[int] = ...) -> None: ...

class StepFailure(_message.Message):
    __slots__ = ("request_id", "task_id", "attempt", "seq", "name", "error", "retryable", "max_attempts", "duration_ms")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    ERROR_FIELD_NUMBER: _ClassVar[int]
    RETRYABLE_FIELD_NUMBER: _ClassVar[int]
    MAX_ATTEMPTS_FIELD_NUMBER: _ClassVar[int]
    DURATION_MS_FIELD_NUMBER: _ClassVar[int]
    request_id: int
    task_id: int
    attempt: int
    seq: int
    name: str
    error: StepError
    retryable: bool
    max_attempts: int
    duration_ms: int
    def __init__(self, request_id: _Optional[int] = ..., task_id: _Optional[int] = ..., attempt: _Optional[int] = ..., seq: _Optional[int] = ..., name: _Optional[str] = ..., error: _Optional[_Union[StepError, _Mapping]] = ..., retryable: _Optional[bool] = ..., max_attempts: _Optional[int] = ..., duration_ms: _Optional[int] = ...) -> None: ...

class Sleep(_message.Message):
    __slots__ = ("request_id", "task_id", "attempt", "seq", "name", "duration_ms")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    DURATION_MS_FIELD_NUMBER: _ClassVar[int]
    request_id: int
    task_id: int
    attempt: int
    seq: int
    name: str
    duration_ms: int
    def __init__(self, request_id: _Optional[int] = ..., task_id: _Optional[int] = ..., attempt: _Optional[int] = ..., seq: _Optional[int] = ..., name: _Optional[str] = ..., duration_ms: _Optional[int] = ...) -> None: ...

class WaitForEvent(_message.Message):
    __slots__ = ("request_id", "task_id", "attempt", "seq", "name", "event_name", "match", "timeout_ms")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    EVENT_NAME_FIELD_NUMBER: _ClassVar[int]
    MATCH_FIELD_NUMBER: _ClassVar[int]
    TIMEOUT_MS_FIELD_NUMBER: _ClassVar[int]
    request_id: int
    task_id: int
    attempt: int
    seq: int
    name: str
    event_name: str
    match: _struct_pb2.Struct
    timeout_ms: int
    def __init__(self, request_id: _Optional[int] = ..., task_id: _Optional[int] = ..., attempt: _Optional[int] = ..., seq: _Optional[int] = ..., name: _Optional[str] = ..., event_name: _Optional[str] = ..., match: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., timeout_ms: _Optional[int] = ...) -> None: ...

class Throttle(_message.Message):
    __slots__ = ("request_id", "task_id", "attempt", "seq", "name", "key", "cost")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    KEY_FIELD_NUMBER: _ClassVar[int]
    COST_FIELD_NUMBER: _ClassVar[int]
    request_id: int
    task_id: int
    attempt: int
    seq: int
    name: str
    key: str
    cost: int
    def __init__(self, request_id: _Optional[int] = ..., task_id: _Optional[int] = ..., attempt: _Optional[int] = ..., seq: _Optional[int] = ..., name: _Optional[str] = ..., key: _Optional[str] = ..., cost: _Optional[int] = ...) -> None: ...

class StepError(_message.Message):
    __slots__ = ("type", "message")
    TYPE_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_FIELD_NUMBER: _ClassVar[int]
    type: str
    message: str
    def __init__(self, type: _Optional[str] = ..., message: _Optional[str] = ...) -> None: ...

class Completion(_message.Message):
    __slots__ = ("request_id", "task_id", "attempt", "output")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    OUTPUT_FIELD_NUMBER: _ClassVar[int]
    request_id: int
    task_id: int
    attempt: int
    output: _struct_pb2.Value
    def __init__(self, request_id: _Optional[int] = ..., task_id: _Optional[int] = ..., attempt: _Optional[int] = ..., output: _Optional[_Union[_struct_pb2.Value, _Mapping]] = ...) -> None: ...

class Heartbeat(_message.Message):
    __slots__ = ("request_id", "leases")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    LEASES_FIELD_NUMBER: _ClassVar[int]
    request_id: int
    leases: _containers.RepeatedCompositeFieldContainer[LeaseRef]
    def __init__(self, request_id: _Optional[int] = ..., leases: _Optional[_Iterable[_Union[LeaseRef, _Mapping]]] = ...) -> None: ...

class LeaseRef(_message.Message):
    __slots__ = ("task_id", "attempt")
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    task_id: int
    attempt: int
    def __init__(self, task_id: _Optional[int] = ..., attempt: _Optional[int] = ...) -> None: ...

class ConnectResponse(_message.Message):
    __slots__ = ("ready", "task", "ack", "failure", "heartbeat_ack")
    READY_FIELD_NUMBER: _ClassVar[int]
    TASK_FIELD_NUMBER: _ClassVar[int]
    ACK_FIELD_NUMBER: _ClassVar[int]
    FAILURE_FIELD_NUMBER: _ClassVar[int]
    HEARTBEAT_ACK_FIELD_NUMBER: _ClassVar[int]
    ready: Ready
    task: ClaimedTask
    ack: Ack
    failure: Failure
    heartbeat_ack: HeartbeatAck
    def __init__(self, ready: _Optional[_Union[Ready, _Mapping]] = ..., task: _Optional[_Union[ClaimedTask, _Mapping]] = ..., ack: _Optional[_Union[Ack, _Mapping]] = ..., failure: _Optional[_Union[Failure, _Mapping]] = ..., heartbeat_ack: _Optional[_Union[HeartbeatAck, _Mapping]] = ...) -> None: ...

class Ready(_message.Message):
    __slots__ = ("lease_ms", "heartbeat_interval_ms")
    LEASE_MS_FIELD_NUMBER: _ClassVar[int]
    HEARTBEAT_INTERVAL_MS_FIELD_NUMBER: _ClassVar[int]
    lease_ms: int
    heartbeat_interval_ms: int
    def __init__(self, lease_ms: _Optional[int] = ..., heartbeat_interval_ms: _Optional[int] = ...) -> None: ...

class ClaimedTask(_message.Message):
    __slots__ = ("task_id", "run_id", "tenant_id", "workflow", "attempt", "input", "journal")
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    WORKFLOW_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    INPUT_FIELD_NUMBER: _ClassVar[int]
    JOURNAL_FIELD_NUMBER: _ClassVar[int]
    task_id: int
    run_id: str
    tenant_id: str
    workflow: str
    attempt: int
    input: _struct_pb2.Value
    journal: _containers.RepeatedCompositeFieldContainer[JournalEntry]
    def __init__(self, task_id: _Optional[int] = ..., run_id: _Optional[str] = ..., tenant_id: _Optional[str] = ..., workflow: _Optional[str] = ..., attempt: _Optional[int] = ..., input: _Optional[_Union[_struct_pb2.Value, _Mapping]] = ..., journal: _Optional[_Iterable[_Union[JournalEntry, _Mapping]]] = ...) -> None: ...

class JournalEntry(_message.Message):
    __slots__ = ("seq", "name", "output")
    SEQ_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    OUTPUT_FIELD_NUMBER: _ClassVar[int]
    seq: int
    name: str
    output: _struct_pb2.Value
    def __init__(self, seq: _Optional[int] = ..., name: _Optional[str] = ..., output: _Optional[_Union[_struct_pb2.Value, _Mapping]] = ...) -> None: ...

class Ack(_message.Message):
    __slots__ = ("request_id", "recorded", "wait_ms")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    RECORDED_FIELD_NUMBER: _ClassVar[int]
    WAIT_MS_FIELD_NUMBER: _ClassVar[int]
    request_id: int
    recorded: bool
    wait_ms: int
    def __init__(self, request_id: _Optional[int] = ..., recorded: _Optional[bool] = ..., wait_ms: _Optional[int] = ...) -> None: ...

class Failure(_message.Message):
    __slots__ = ("request_id", "code", "message", "retryable")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    CODE_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_FIELD_NUMBER: _ClassVar[int]
    RETRYABLE_FIELD_NUMBER: _ClassVar[int]
    request_id: int
    code: str
    message: str
    retryable: bool
    def __init__(self, request_id: _Optional[int] = ..., code: _Optional[str] = ..., message: _Optional[str] = ..., retryable: _Optional[bool] = ...) -> None: ...

class HeartbeatAck(_message.Message):
    __slots__ = ("request_id", "lost")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    LOST_FIELD_NUMBER: _ClassVar[int]
    request_id: int
    lost: _containers.RepeatedCompositeFieldContainer[LeaseRef]
    def __init__(self, request_id: _Optional[int] = ..., lost: _Optional[_Iterable[_Union[LeaseRef, _Mapping]]] = ...) -> None: ...
