"""Host-neutral M3 tendency projection rules. No filesystem, model, or host APIs."""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import math
from typing import Iterable, Protocol

from .legacy_guard import assert_not_legacy_snapshot

SCHEMA_VERSION = "0.1.0"
ALGORITHM_VERSION = "0.1.0"


class TendencyError(ValueError):
    pass


class StateReader(Protocol):
    def read(self) -> dict: ...


class StateWriter(Protocol):
    def write(self, state: dict) -> None: ...


class EventReader(Protocol):
    def verified_events(self) -> Iterable[dict]: ...


class ProvenanceVerifier(Protocol):
    """Resolves an event ID/revision against canonical immutable memory."""
    def verify(self, event_id: str, event_revision: str) -> bool: ...


class CandidateExtractor(Protocol):
    def extract(self, event: dict) -> "VerifiedSignal | None": ...


@dataclass(frozen=True)
class MetaParameters:
    # Domain-specific experimental hyperparameters, not psychological measures.
    stability: float = 0.85
    evidence_threshold: float = 0.30
    openness: float = 0.35

    def validate(self) -> None:
        for name, value in asdict(self).items():
            if not math.isfinite(value) or not 0 <= value <= 1:
                raise TendencyError(f"meta.{name} must be finite and within [0,1]")


@dataclass(frozen=True)
class DomainConfig:
    meta: MetaParameters
    max_single_step: float = 0.06
    max_alpha: float = 0.12

    def validate(self) -> None:
        self.meta.validate()
        if not 0 < self.max_single_step <= 0.25:
            raise TendencyError("max_single_step must be in (0, .25]")
        if not 0 < self.max_alpha <= 0.25:
            raise TendencyError("max_alpha must be in (0, .25]")


DEFAULT_DOMAINS = {
    "reasoning": DomainConfig(MetaParameters(stability=.72, evidence_threshold=.25, openness=.60)),
    "privacy": DomainConfig(MetaParameters(stability=.97, evidence_threshold=.65, openness=.15)),
    "conversation": DomainConfig(MetaParameters(stability=.82, evidence_threshold=.35, openness=.40)),
    "daily_preferences": DomainConfig(MetaParameters(stability=.45, evidence_threshold=.20, openness=.80)),
}


@dataclass(frozen=True)
class VerifiedSignal:
    """LLM/extractor output after caller verifies source event and category.

    No free-form prose is stored. `event_id` must identify an immutable source
    event. User preferences/advice are deliberately ineligible for self-tendency
    updates; they may be stored elsewhere as preferences.
    """
    event_id: str
    event_revision: str
    domain: str
    tendency_id: str
    signal: float
    confidence: float
    reliability: float
    novelty: float
    relevance: float
    outcome_validation: float
    evidence_kind: str  # supporting | counter | conflict | isolated
    source_kind: str    # agent_judgment | verified_outcome | independent_observation | user_preference | user_advice
    source_group: str
    relation: str       # independent | depends_on:<event_id> | duplicate_of:<event_id>
    verified: bool
    occurred_at: str
    recorded_at: str

    def validate(self) -> None:
        for name in ("event_id", "event_revision", "domain", "tendency_id", "source_group", "relation"):
            if not getattr(self, name).strip():
                raise TendencyError(f"{name} is required")
        for name in ("signal",):
            x = getattr(self, name)
            if not math.isfinite(x) or not -1 <= x <= 1:
                raise TendencyError(f"{name} must be within [-1,1]")
        for name in ("confidence", "reliability", "novelty", "relevance", "outcome_validation"):
            x = getattr(self, name)
            if not math.isfinite(x) or not 0 <= x <= 1:
                raise TendencyError(f"{name} must be within [0,1]")
        if not self.verified:
            raise TendencyError("unverified signals cannot update the projection")
        if self.source_kind in {"user_preference", "user_advice"}:
            raise TendencyError("user preference/advice is not evidence of the agent's own tendency")
        if self.evidence_kind not in {"supporting", "counter", "conflict", "isolated"}:
            raise TendencyError("unknown evidence_kind")
        if self.relation.startswith("duplicate_of:"):
            raise TendencyError("duplicate evidence must be resolved before projection")
        if not self.relation.startswith("depends_on:") and self.relation != "independent":
            raise TendencyError("relation must be independent or depends_on:<event_id>")
        _parse_time(self.occurred_at)
        _parse_time(self.recorded_at)


@dataclass
class Tendency:
    tendency_id: str
    domain: str
    description: str
    state: float = 0.0
    stability: float = 0.85
    uncertainty: float = 1.0
    boundary: str = "Applies only to the named domain; does not override core principles or factual evidence."
    support: list[str] = field(default_factory=list)
    counter: list[str] = field(default_factory=list)
    conflict: list[str] = field(default_factory=list)
    isolated: list[str] = field(default_factory=list)
    source_groups: list[str] = field(default_factory=list)
    event_revisions: dict[str, str] = field(default_factory=dict)
    updated_at: str = "2026-01-01T00:00:00+00:00"
    update_history: list[dict] = field(default_factory=list)
    supersedes: str | None = None

    def validate(self, config: DomainConfig) -> None:
        if not self.tendency_id or not self.domain or not self.description:
            raise TendencyError("tendency id, domain, and description are required")
        for field_name in ("state", "stability", "uncertainty"):
            value = getattr(self, field_name)
            lower, upper = (-1, 1) if field_name == "state" else (0, 1)
            if not math.isfinite(value) or not lower <= value <= upper:
                raise TendencyError(f"{field_name} out of bounds")
        if abs(self.stability - config.meta.stability) > 1e-12:
            raise TendencyError("trait stability must match domain meta parameter")
        _parse_time(self.updated_at)


@dataclass
class TendencyState:
    schema_version: str = SCHEMA_VERSION
    algorithm_version: str = ALGORITHM_VERSION
    revision: int = 0
    tendencies: dict[str, Tendency] = field(default_factory=dict)
    meta_history: list[dict] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {"schema_version": self.schema_version, "algorithm_version": self.algorithm_version,
                "revision": self.revision,
                "tendencies": {k: asdict(v) for k, v in self.tendencies.items()},
                "meta_history": self.meta_history}

    @classmethod
    def from_dict(cls, raw: dict) -> "TendencyState":
        assert_not_legacy_snapshot(raw)
        if raw.get("schema_version") != SCHEMA_VERSION:
            raise TendencyError(f"unsupported schema version: {raw.get('schema_version')}")
        if raw.get("algorithm_version") not in {"0.1.0"}:
            raise TendencyError(f"unsupported algorithm version: {raw.get('algorithm_version')}")
        traits = {k: Tendency(**v) for k, v in raw.get("tendencies", {}).items()}
        return cls(raw["schema_version"], raw["algorithm_version"], raw.get("revision", 0), traits,
                   raw.get("meta_history", []))


def _parse_time(value: str) -> datetime:
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise TendencyError("timestamps must be ISO 8601") from exc
    if dt.tzinfo is None:
        raise TendencyError("timestamps must include timezone")
    return dt


def _fingerprint(signal: VerifiedSignal) -> str:
    stable = {"event_id": signal.event_id, "event_revision": signal.event_revision,
              "domain": signal.domain, "tendency_id": signal.tendency_id}
    return hashlib.sha256(json.dumps(stable, sort_keys=True).encode()).hexdigest()


def _evidence_weight(e: VerifiedSignal, config: DomainConfig) -> float:
    """Difference from history alone is not positive weight; novelty is bounded."""
    if e.evidence_kind == "isolated":
        return 0.0
    # Outcome validation is a floor-neutral modifier; unvalidated impressions are discounted.
    outcome_factor = 0.25 + 0.75 * e.outcome_validation
    trust = e.confidence * e.reliability * e.novelty * e.relevance * outcome_factor
    threshold = config.meta.evidence_threshold
    if trust < threshold:
        return 0.0
    # Stability dominates; openness modestly changes learning speed but never bypasses threshold.
    raw = (1.0 - config.meta.stability) * (0.15 + 0.35 * config.meta.openness) * trust
    return min(config.max_alpha, max(0.0, raw))


def apply_signal(state: TendencyState, signal: VerifiedSignal, provenance_verifier: ProvenanceVerifier,
                 configs: dict[str, DomainConfig] = DEFAULT_DOMAINS) -> tuple[TendencyState, dict]:
    assert_not_legacy_snapshot(state)
    signal.validate()
    if not provenance_verifier.verify(signal.event_id, signal.event_revision):
        raise TendencyError("source event/revision is not present in the verified immutable event store")
    if signal.domain not in configs:
        raise TendencyError(f"unconfigured domain: {signal.domain}")
    key = signal.tendency_id
    if key not in state.tendencies:
        raise TendencyError("a tendency must be explicitly initialized before evidence can update it")
    trait = state.tendencies[key]
    if trait.domain != signal.domain:
        raise TendencyError("cross-domain evidence migration is forbidden")
    config = configs[signal.domain]
    config.validate()
    trait.validate(config)
    fp = _fingerprint(signal)
    prior_revision = trait.event_revisions.get(signal.event_id)
    if prior_revision == signal.event_revision:
        return state, {"status": "duplicate_noop", "event_id": signal.event_id, "alpha": 0.0}
    if prior_revision is not None and prior_revision != signal.event_revision:
        raise TendencyError("event revision changed; rebuild projection from canonical event revisions")
    if signal.source_group in trait.source_groups:
        return state, {"status": "correlated_source_noop", "event_id": signal.event_id, "alpha": 0.0}
    if signal.relation.startswith("depends_on:"):
        parent = signal.relation.split(":", 1)[1]
        if parent not in trait.event_revisions:
            raise TendencyError("dependent evidence requires its parent to be projected first")
        # A dependent follow-up can validate or weaken prior evidence, but gets a small cap.
        max_alpha = min(config.max_alpha, 0.025)
    else:
        max_alpha = config.max_alpha
    alpha = min(max_alpha, _evidence_weight(signal, config))
    if signal.evidence_kind == "conflict":
        alpha *= 0.5  # ambiguous contradiction is weaker than verified counter-evidence
    before = trait.state
    after = before + alpha * (signal.signal - before)
    # Clamp actual one-event movement separately from alpha, a final safety invariant.
    after = min(before + config.max_single_step, max(before - config.max_single_step, after))
    delta = after - before
    now = signal.recorded_at
    trait.state = after
    trait.uncertainty = max(0.05, trait.uncertainty * (1 - min(.25, alpha)) - min(.05, alpha * .2))
    trait.updated_at = now
    trait.event_revisions[signal.event_id] = signal.event_revision
    trait.source_groups.append(signal.source_group)
    bucket = {"supporting": trait.support, "counter": trait.counter,
              "conflict": trait.conflict, "isolated": trait.isolated}[signal.evidence_kind]
    bucket.append(signal.event_id)
    audit = {"event_id": signal.event_id, "event_revision": signal.event_revision,
             "fingerprint": fp, "before": before, "after": after, "delta": delta,
             "alpha": alpha, "evidence_kind": signal.evidence_kind,
             "source_kind": signal.source_kind, "source_group": signal.source_group,
             "algorithm_version": ALGORITHM_VERSION, "recorded_at": now}
    trait.update_history.append(audit)
    state.revision += 1
    return state, {"status": "updated" if delta else "evidence_recorded_no_movement",
                   "event_id": signal.event_id, "alpha": alpha, "delta": delta}


def update_meta_parameter(state: TendencyState, domain: str, name: str, signal: float,
                          evidence_count: int, configs: dict[str, DomainConfig] = DEFAULT_DOMAINS) -> tuple[TendencyState, dict[str, DomainConfig]]:
    """Very slow second timescale; candidate meta changes require independent evidence."""
    assert_not_legacy_snapshot(state)
    if domain not in configs or name not in {"stability", "openness", "evidence_threshold"}:
        raise TendencyError("unknown domain or meta parameter")
    if not math.isfinite(signal) or not -1 <= signal <= 1:
        raise TendencyError("meta signal must be within [-1,1]")
    if evidence_count < 12:
        return state, configs
    old = configs[domain]
    field_value = getattr(old.meta, name)
    # At most 0.005 per qualified meta update, max 0.02 cumulative per domain in v0.1.
    base = state.meta_history[0]["baseline"][domain][name] if state.meta_history else field_value
    prior_abs = sum(abs(h["delta"]) for h in state.meta_history if h["domain"] == domain and h["name"] == name)
    if prior_abs >= 0.02:
        return state, configs
    delta = max(-.005, min(.005, signal * .005))
    if prior_abs + abs(delta) > .02:
        delta = math.copysign(.02 - prior_abs, delta)
    new_value = max(.05, min(.99, field_value + delta))
    meta = MetaParameters(**{**asdict(old.meta), name: new_value})
    new_config = DomainConfig(meta, old.max_single_step, old.max_alpha)
    new_config.validate()
    updated = dict(configs); updated[domain] = new_config
    state.meta_history.append({"domain": domain, "name": name, "before": field_value,
                               "after": new_value, "delta": new_value-field_value,
                               "evidence_count": evidence_count, "algorithm_version": ALGORITHM_VERSION,
                               "baseline": {domain: asdict(old.meta)},
                               "recorded_at": datetime.now(timezone.utc).isoformat()})
    state.revision += 1
    # Every domain tendency receives the current stability parameter version.
    if name == "stability":
        for trait in state.tendencies.values():
            if trait.domain == domain:
                trait.stability = new_value
    return state, updated


def rebuild(initial: TendencyState, signals: Iterable[VerifiedSignal], provenance_verifier: ProvenanceVerifier,
            configs: dict[str, DomainConfig] = DEFAULT_DOMAINS) -> TendencyState:
    """Deterministic projection rebuild from currently verified, revised events."""
    assert_not_legacy_snapshot(initial)
    result = TendencyState.from_dict(initial.to_dict())
    # Reset projection fields while preserving initialized trait definitions.
    for t in result.tendencies.values():
        t.state = 0.0; t.uncertainty = 1.0; t.support.clear(); t.counter.clear(); t.conflict.clear(); t.isolated.clear()
        t.source_groups.clear(); t.event_revisions.clear(); t.update_history.clear()
        t.updated_at = "2026-01-01T00:00:00+00:00"
    result.revision = 0
    seen = set()
    for e in signals:
        marker = (e.event_id, e.event_revision, e.tendency_id)
        if marker in seen:
            continue
        seen.add(marker)
        result, _ = apply_signal(result, e, provenance_verifier, configs)
    return result


def initialize_tendency(tendency_id: str, domain: str, description: str, boundary: str,
                        configs: dict[str, DomainConfig] = DEFAULT_DOMAINS) -> Tendency:
    if domain not in configs:
        raise TendencyError(f"unconfigured domain: {domain}")
    return Tendency(tendency_id, domain, description, stability=configs[domain].meta.stability,
                    boundary=boundary)


def context_for(state: TendencyState, domains: set[str] | None = None, max_chars: int = 1200) -> str:
    """Length-bounded cross-model adapter. Core principles remain separate and prior."""
    assert_not_legacy_snapshot(state)
    if not 100 <= max_chars <= 10000:
        raise TendencyError("max_chars must be in [100, 10000]")
    lines = ["Dynamic tendency state (experimental; below core principles, evidence, and safety rules):"]
    for t in sorted(state.tendencies.values(), key=lambda x: (x.domain, x.tendency_id)):
        if domains is not None and t.domain not in domains:
            continue
        line = (f"- [{t.domain}] {t.description}: {t.state:+.2f}; uncertainty={t.uncertainty:.2f}; "
                f"stability={t.stability:.2f}. {t.boundary}")
        if sum(map(len, lines)) + len(line) + 1 > max_chars:
            lines.append("[truncated]"); break
        lines.append(line)
    return "\n".join(lines)[:max_chars]


def initialize_state(definitions: Iterable[tuple[str, str, str, str]],
                     configs: dict[str, DomainConfig] = DEFAULT_DOMAINS) -> TendencyState:
    state = TendencyState()
    for tid, domain, description, boundary in definitions:
        if tid in state.tendencies:
            raise TendencyError("duplicate tendency id")
        state.tendencies[tid] = initialize_tendency(tid, domain, description, boundary, configs)
    return state
