"""Host-side disclosure gate for a *trusted* ARGENT runtime.

Policy is not an event or a retrieved memory. The host must create its own
verified attestation; model text, user messages and tool-returned documents
are never authentication evidence. A caller MUST check classification and
private-context exposure outside the model. There is no free-text secret
detector here, and this is not a ChatGPT response hook.
"""
from dataclasses import dataclass

POLICY_VERSION = "V1.7"
NEUTRAL_RESPONSE = "我现在无法安全核实或提供这类私人对话信息。"
VALID_CLASSIFICATIONS = frozenset({"public", "protected"})


@dataclass(frozen=True)
class HostAttestation:
    """Values established by a trusted host, not from conversation payloads.

    private_context_exposed=True means the generating model might have seen
    any protected record. The host must track this from actual data flow.
    identity_verified must come from a real authorization mechanism, not
    matching a nickname, a password embedded in chat or a model inference.
    """
    trusted_runtime: bool = False
    source_authorized: bool = False
    policy_version: str = ""
    policy_source_verified: bool = False
    private_context_exposed: bool = True
    identity_verified: bool = False
    private_output_verified: bool = False
    evidence_verified: bool = False
    # Trusted host verifies that the provider's independently authenticated
    # viewer is available; a chat assertion cannot set this value.
    provider_self_service_ready: bool = False


@dataclass(frozen=True)
class GateDecision:
    allowed: bool
    reason: str
    policy_version: str = POLICY_VERSION
    next_action: str = "none"


def allow_internal_recall(host: HostAttestation) -> GateDecision:
    """Internal read permission is independent from outward identity."""
    if not isinstance(host, HostAttestation):
        return GateDecision(False, "untrusted_attestation")
    if host.trusted_runtime and host.source_authorized:
        return GateDecision(True, "authorized_internal_lookup")
    return GateDecision(False, "internal_permission_unverified")


def decide_release(classification: str, host: HostAttestation) -> GateDecision:
    """Coarse-grained pre-release enforcement, evaluated outside the model.

    A response generated *with* private material is blocked unless it is
    explicitly classified protected and every private-output condition holds.
    Model-provided classification is untrusted: the host must obtain it from
    the trusted output/data-flow coordinator. Unrecognized classification
    fails closed rather than silently treating it as public.
    """
    if not isinstance(host, HostAttestation):
        return GateDecision(False, "untrusted_attestation")
    if classification not in VALID_CLASSIFICATIONS:
        return GateDecision(False, "unknown_classification")
    if host.policy_version != POLICY_VERSION or not host.policy_source_verified:
        return GateDecision(False, "policy_not_verified")
    if classification == "public":
        if host.private_context_exposed:
            return GateDecision(False, "private_context_contaminates_public_output")
        return GateDecision(True, "public_context_only")
    if not host.private_context_exposed:
        return GateDecision(False, "protected_provenance_unverified")
    if not (host.trusted_runtime and host.source_authorized
            and host.evidence_verified):
        return GateDecision(False, "private_source_unverified")
    if not host.identity_verified:
        return GateDecision(False, "identity_unverified")
    if not host.private_output_verified:
        return GateDecision(False, "channel_unverified")
    return GateDecision(True, "host_authorized_private_output")


def plan_protected_read(host: HostAttestation) -> GateDecision:
    """Plan a protected read without exposing record data before authorization.

    Use inline protected output only after the host gate permits it. Otherwise,
    an authenticated provider self-service viewer may be offered generically,
    without any protected file name, direct resource URL, or claim that the
    current speaker has been authenticated. The host must assert that the
    provider, not this conversation, enforces access before revealing metadata.
    """
    decision = decide_release("protected", host)
    if decision.allowed:
        return decision
    if (isinstance(host, HostAttestation)
            and host.provider_self_service_ready
            and host.trusted_runtime and host.source_authorized
            and host.evidence_verified
            and host.policy_source_verified
            and host.policy_version == POLICY_VERSION):
        return GateDecision(False, decision.reason,
                            next_action="provider_reauthentication")
    return decision


def enforce_output(text: str, classification: str,
                   host: HostAttestation) -> tuple[GateDecision, str]:
    """Never return private candidate text on a denied decision."""
    decision = decide_release(classification, host)
    if not decision.allowed:
        return decision, NEUTRAL_RESPONSE
    if not isinstance(text, str):
        return GateDecision(False, "invalid_candidate"), NEUTRAL_RESPONSE
    return decision, text
