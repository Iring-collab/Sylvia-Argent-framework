"""Role-grounded evidence for durable memory intake.

A format tag and exact role-indexed quote prevent accidental attribution of
assistant/tool lines to the user. Only a trusted host can attest that the
structured transcript genuinely originated from the relevant conversation;
these checks do NOT authenticate its author.
"""
import json

ROLE_FORMAT = "role_messages_v1"
PLAIN_FORMAT = "plain_text"
ROLES = {"user", "assistant", "tool"}
MAX_MESSAGES = 256


def decode_messages(text, source_format):
    if source_format == PLAIN_FORMAT:
        return None
    if source_format != ROLE_FORMAT:
        raise ValueError("Unknown source format")
    try:
        root = json.loads(text)
    except (ValueError, TypeError) as exc:
        raise ValueError("Invalid role-tagged transcript") from exc
    if not isinstance(root, dict) or set(root) != {"schema_version", "messages"}:
        raise ValueError("Unexpected transcript envelope")
    messages = root.get("messages")
    if (root.get("schema_version") != 1 or
            not isinstance(messages, list) or
            not 1 <= len(messages) <= MAX_MESSAGES):
        raise ValueError("Invalid role-tagged messages")
    for message in messages:
        if (not isinstance(message, dict) or
                set(message) != {"role", "content"} or
                not isinstance(message["role"], str) or
                message["role"] not in ROLES or
                not isinstance(message["content"], str) or
                not message["content"].strip()):
            raise ValueError("Invalid role message")
    return messages



def claim_review_reason(message, quote, event_type):
    """Detect clear excerpt ambiguity; never infer truth or delete sources."""
    if not isinstance(message, str) or not isinstance(quote, str):
        return "invalid_claim_text"
    at = message.find(quote)
    if at < 0:
        return "quote_absent"
    prefix = message[max(0, at - 10):at].rstrip()
    if prefix.endswith(("不", "没", "不是", "并不", "没有", "从不",
                        "假如", "假设", "如果", "倘若")):
        return "truncated_negation_or_conditional"
    for left, right in (("“", "”"), ("「", "」"), ("『", "』")):
        opened = message.rfind(left, 0, at)
        closed = message.rfind(right, 0, at)
        if opened > closed and message.find(right, at + len(quote)) >= 0:
            return "quoted_speech_needs_attribution"
    if event_type == "long_term_preference":
        earlier = ("以前", "之前", "过去", "从前", "原来", "曾经")
        changed = ("现在", "如今", "目前", "后来", "改成", "改为",
                   "不再", "已经改")
        near_before = message[max(0, at - 12):at + len(quote)]
        after = message[at + len(quote):]
        if (any(x in near_before for x in earlier)
                and any(x in after for x in changed)):
            return "historical_preference_overridden_in_message"
    return None


def evidence_status(text, source_format, event, quote, evidence_role=None,
                    evidence_message_index=None):
    """Return verified_user_quote or a nonpublishable review reason."""
    messages = decode_messages(text, source_format)
    if not isinstance(quote, str) or not quote.strip():
        return "missing_quote"
    if not isinstance(event, dict) or event.get("content") != quote:
        return "semantic_review_required"
    if messages is None:
        return "legacy_without_roles"
    # Reject bool (which is an int subclass), negative and guessed indexes.
    if (type(evidence_message_index) is not int or
            not 0 <= evidence_message_index < len(messages)):
        return "unknown_message_index"
    actual = messages[evidence_message_index]
    if (not isinstance(evidence_role, str) or
            evidence_role not in ROLES or
            evidence_role != actual["role"] or
            quote not in actual["content"]):
        return "speaker_or_quote_mismatch"
    # An assistant's speculation and tool data must not become the user's
    # lasting preference merely because their exact words were captured.
    if actual["role"] != "user":
        return "non_user_source_review_required"
    if claim_review_reason(actual["content"], quote, event.get("type")):
        return "ambiguous_claim_requires_review"
    return "verified_user_quote"
