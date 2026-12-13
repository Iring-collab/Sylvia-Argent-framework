"""Binary storage for the derived semantic recall artifact (P1-86 Phase 3).

Layout, next to the historical ``semantic_recall.json`` path:

* ``semantic_recall.meta.json`` - small metadata, source map and slot table.
* ``semantic_recall.f32``       - little-endian float32 matrix, ``count x dimensions``.

The binary files are a derived cache, never authoritative memory.  The legacy
JSON artifact stays readable; a missing/corrupt binary degrades to JSON and
then to lexical BM25.  A flat float32 matrix removes the ~4x JSON text bloat
and the 128 MiB single-JSON parse ceiling, and lets one record be updated in
place without rewriting the whole artifact.
"""
import array
import hashlib
import json
import os
import struct
import sys
import time
from pathlib import Path

BINARY_SCHEMA = "semantic-recall-binary/v1"
META_MAX_BYTES = 64 * 1024 * 1024
LEGACY_MAX_BYTES = 128 * 1024 * 1024
MAX_DIM = 4096


def paths(artifact_file):
    """Return (meta_path, data_path) derived from the legacy JSON path."""
    artifact_file = Path(artifact_file)
    base = artifact_file.with_suffix("") if artifact_file.suffix.lower() == ".json" else artifact_file
    return (base.with_name(base.name + ".meta.json"),
            base.with_name(base.name + ".f32"))


def _pack_vector(vector, dimensions):
    try:
        values = [float(x) for x in vector]
    except (TypeError, ValueError) as exc:
        raise ValueError("Invalid vector values") from exc
    if len(values) != dimensions:
        raise ValueError("Stored embedding dimension mismatch")
    if not all(x == x and abs(x) != float("inf") for x in values):
        raise ValueError("Non-finite embedding")
    packed = array.array("f", values)
    if sys.byteorder != "little":
        packed.byteswap()
    return packed.tobytes()


def _atomic_bytes(path, payload):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp-{os.getpid()}-{time.time_ns()}")
    try:
        with open(tmp, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def _digest_of(mapping):
    digest = hashlib.sha256()
    for record_id in sorted(mapping):
        digest.update(f"{record_id}|{mapping[record_id]}\n".encode())
    return digest.hexdigest()


def write_binary(artifact, artifact_file):
    """Write a full binary artifact.  Keeps the legacy JSON file untouched."""
    meta_path, data_path = paths(artifact_file)
    records = artifact.get("records")
    if not isinstance(records, list) or not records:
        raise ValueError("empty artifact")
    dimensions = artifact.get("dimensions")
    if isinstance(dimensions, bool) or not isinstance(dimensions, int) or \
            not 1 <= dimensions <= MAX_DIM:
        raise ValueError("Invalid artifact dimensions")

    started = time.perf_counter()
    data_path.parent.mkdir(parents=True, exist_ok=True)
    data_tmp = data_path.with_name(f".{data_path.name}.tmp-{os.getpid()}-{time.time_ns()}")
    try:
        digest = hashlib.sha256()
        with open(data_tmp, "wb") as handle:
            for index, record in enumerate(records):
                packed = _pack_vector(artifact_vector(artifact, record), dimensions)
                handle.write(packed)
                digest.update(packed)
            handle.flush()
            os.fsync(handle.fileno())
        data_bytes = data_tmp.stat().st_size
        if data_bytes != len(records) * dimensions * 4:
            raise ValueError("Binary artifact size mismatch")

        meta = {
            "schema": BINARY_SCHEMA,
            "schema_version": artifact.get("schema_version"),
            "model_fingerprint": artifact.get("model_fingerprint"),
            "source_sha256": artifact.get("source_sha256"),
            "source_digest": artifact.get("source_digest"),
            "source_map": artifact.get("source_map") or {},
            "dimensions": dimensions,
            "count": len(records),
            "vectors": {
                "file": data_path.name,
                "dtype": "float32-le",
                "dimensions": dimensions,
                "count": len(records),
                "bytes": data_bytes,
                "sha256": digest.hexdigest(),
            },
            "records": [
                {"record_ids": list(record.get("record_ids") or []),
                 "recorded_at": record.get("recorded_at", ""),
                 "certainty": record.get("certainty", "uncertain"),
                 "offset": index * dimensions}
                for index, record in enumerate(records)
            ],
        }
        meta_payload = json.dumps(meta, ensure_ascii=False,
                                  separators=(",", ":")).encode("utf-8")
        if len(meta_payload) > META_MAX_BYTES:
            raise ValueError("Binary metadata over limit")
        os.replace(data_tmp, data_path)
        _atomic_bytes(meta_path, meta_payload)
    finally:
        try:
            if data_tmp.exists():
                data_tmp.unlink()
        except OSError:
            pass
    return {"meta": str(meta_path), "data": str(data_path),
            "bytes": data_bytes, "meta_bytes": len(meta_payload),
            "write_ms": round((time.perf_counter() - started) * 1000, 1)}


def _read_meta(meta_path):
    meta_path = Path(meta_path)
    if meta_path.is_symlink() or not meta_path.is_file():
        raise FileNotFoundError("binary metadata missing")
    if meta_path.stat().st_size > META_MAX_BYTES:
        raise ValueError("Binary metadata over limit")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    if not isinstance(meta, dict) or meta.get("schema") != BINARY_SCHEMA:
        raise ValueError("Unsupported binary schema")
    dimensions = meta.get("dimensions")
    count = meta.get("count")
    records = meta.get("records")
    if isinstance(dimensions, bool) or not isinstance(dimensions, int) or \
            not 1 <= dimensions <= MAX_DIM:
        raise ValueError("Invalid binary dimensions")
    if isinstance(count, bool) or not isinstance(count, int) or count < 1:
        raise ValueError("Invalid binary count")
    if not isinstance(records, list) or len(records) != count:
        raise ValueError("Binary slot table mismatch")
    return meta


def load_binary(artifact_file):
    """Load the binary artifact.  Raises on any inconsistency."""
    meta_path, data_path = paths(artifact_file)
    meta = _read_meta(meta_path)
    vectors = meta.get("vectors") or {}
    if vectors.get("file") != data_path.name or vectors.get("dtype") != "float32-le":
        raise ValueError("Binary pointer mismatch")
    dimensions, count = meta["dimensions"], meta["count"]
    expected = count * dimensions * 4
    if data_path.is_symlink() or not data_path.is_file():
        raise FileNotFoundError("binary data missing")
    if data_path.stat().st_size != expected or vectors.get("bytes") != expected:
        raise ValueError("Binary data size mismatch")
    raw = data_path.read_bytes()
    if len(raw) != expected:
        raise ValueError("Binary data changed during read")
    if hashlib.sha256(raw).hexdigest() != vectors.get("sha256"):
        raise ValueError("Binary data checksum mismatch")
    flat = array.array("f")
    flat.frombytes(raw)
    if sys.byteorder != "little":
        flat.byteswap()

    artifact = {
        "schema_version": meta.get("schema_version"),
        "model_fingerprint": meta.get("model_fingerprint"),
        "source_sha256": meta.get("source_sha256"),
        "source_digest": meta.get("source_digest"),
        "source_map": meta.get("source_map") or {},
        "dimensions": dimensions,
        "records": [],
        "_vectors": flat,
        "_format": "binary",
    }
    for index, row in enumerate(meta["records"]):
        record = {"record_ids": list(row.get("record_ids") or []),
                  "recorded_at": row.get("recorded_at", ""),
                  "certainty": row.get("certainty", "uncertain"),
                  "offset": row.get("offset", index * dimensions)}
        artifact["records"].append(record)
    return artifact


def load_artifact(artifact_file):
    """Load binary first, then the legacy JSON.  Raises when neither is usable."""
    artifact_file = Path(artifact_file)
    meta_path, _ = paths(artifact_file)
    binary_error = None
    if meta_path.exists():
        try:
            return load_binary(artifact_file)
        except (OSError, ValueError, KeyError, struct.error) as exc:
            binary_error = f"{type(exc).__name__}: {exc}"
    if artifact_file.is_symlink() or not artifact_file.is_file():
        raise ValueError(binary_error or "semantic artifact missing")
    if artifact_file.stat().st_size > LEGACY_MAX_BYTES:
        raise ValueError("Legacy artifact exceeds size limit")
    artifact = json.loads(artifact_file.read_text(encoding="utf-8"))
    artifact["_format"] = "json"
    return artifact


def artifact_vector(artifact, record):
    """Return the vector sequence for one slot, from JSON or the flat matrix."""
    vector = record.get("vector")
    if vector is not None:
        return vector
    flat = artifact.get("_vectors")
    if flat is None:
        raise ValueError("Artifact has no vector storage")
    offset = record.get("offset")
    if not isinstance(offset, int) or offset < 0:
        raise ValueError("Invalid vector offset")
    dimensions = artifact.get("dimensions")
    end = offset + dimensions
    if end > len(flat):
        raise ValueError("Vector offset outside matrix")
    return memoryview(flat)[offset:end]


def _write_meta(meta_path, meta):
    payload = json.dumps(meta, ensure_ascii=False,
                         separators=(",", ":")).encode("utf-8")
    if len(payload) > META_MAX_BYTES:
        raise ValueError("Binary metadata over limit")
    _atomic_bytes(meta_path, payload)


def _file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def put_vector(artifact_file, record_ids, vector, recorded_at=None,
               certainty=None, content_hash=None):
    """Insert or update one record in place (P1-86 Phase 3 single-record path).

    An existing record keeps its slot and only its 768-float row is rewritten;
    a new record is appended to the matrix and the small slot table grows.
    Metadata is replaced atomically.  ``content_hash`` optionally refreshes the
    per-record source fingerprint so freshness checks stay truthful.
    """
    artifact_file = Path(artifact_file)
    meta_path, data_path = paths(artifact_file)
    meta = _read_meta(meta_path)
    dimensions, count = meta["dimensions"], meta["count"]
    if not isinstance(record_ids, (list, tuple)) or not record_ids or \
            any(not isinstance(x, str) or not x for x in record_ids):
        raise ValueError("Invalid record ids")
    packed = _pack_vector(vector, dimensions)

    wanted = set(record_ids)
    slot = None
    for index, row in enumerate(meta["records"]):
        if wanted.intersection(row.get("record_ids") or []):
            slot = index
            break

    started = time.perf_counter()
    if slot is None:
        slot = count
        with open(data_path, "ab") as handle:
            handle.write(packed)
            handle.flush()
            os.fsync(handle.fileno())
        row = {"record_ids": list(record_ids),
               "recorded_at": recorded_at or "",
               "certainty": certainty or "uncertain",
               "offset": slot * dimensions}
        meta["records"].append(row)
        meta["count"] = count + 1
        mode = "appended"
    else:
        with open(data_path, "r+b") as handle:
            handle.seek(slot * dimensions * 4)
            handle.write(packed)
            handle.flush()
            os.fsync(handle.fileno())
        row = meta["records"][slot]
        if recorded_at is not None:
            row["recorded_at"] = recorded_at
        if certainty is not None:
            row["certainty"] = certainty
        mode = "updated"

    size = meta["count"] * dimensions * 4
    if data_path.stat().st_size != size:
        raise ValueError("Binary data size drifted during update")
    meta["vectors"]["count"] = meta["count"]
    meta["vectors"]["bytes"] = size
    meta["vectors"]["sha256"] = _file_sha256(data_path)
    if content_hash is not None:
        source_map = meta.get("source_map") or {}
        source_map[record_ids[0]] = content_hash
        meta["source_map"] = source_map
        meta["source_digest"] = _digest_of(source_map)
    _write_meta(meta_path, meta)
    return {"state": mode, "slot": slot, "count": meta["count"],
            "dimensions": dimensions,
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 1)}


def migrate(artifact_file, backup_dir=None):
    """One-shot JSON -> binary migration; the original JSON is moved to backup."""
    artifact_file = Path(artifact_file)
    meta_path, data_path = paths(artifact_file)
    if meta_path.exists() or data_path.exists():
        raise ValueError("Binary artifact already exists")
    if not artifact_file.is_file():
        raise ValueError("Legacy JSON artifact missing")
    legacy_bytes = artifact_file.stat().st_size
    if legacy_bytes > LEGACY_MAX_BYTES:
        raise ValueError("Legacy artifact exceeds size limit")
    started = time.perf_counter()
    legacy = json.loads(artifact_file.read_text(encoding="utf-8"))
    write_report = write_binary(legacy, artifact_file)
    loaded = load_binary(artifact_file)

    dimensions = legacy.get("dimensions")
    if loaded["dimensions"] != dimensions or \
            len(loaded["records"]) != len(legacy.get("records") or []):
        raise ValueError("Migration round-trip shape mismatch")
    for left, right in zip(legacy.get("records") or [], loaded["records"]):
        expected = _pack_vector(left.get("vector"), dimensions)
        actual = _pack_vector(artifact_vector(loaded, right), dimensions)
        if expected != actual:
            raise ValueError("Migration changed float32 vector bits")
    for key in ("schema_version", "model_fingerprint", "source_sha256",
                "source_digest", "source_map"):
        if loaded.get(key) != legacy.get(key):
            raise ValueError(f"Migration changed {key}")

    backup_dir = Path(backup_dir) if backup_dir else artifact_file.parent / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%dT%H%M%S", time.localtime())
    backup = backup_dir / f"{artifact_file.name}.pre-phase3-{stamp}"
    suffix = 0
    while backup.exists():
        suffix += 1
        backup = backup_dir / f"{artifact_file.name}.pre-phase3-{stamp}-{suffix}"
    os.replace(artifact_file, backup)

    return {"state": "migrated", "records": len(loaded["records"]),
            "dimensions": dimensions,
            "legacy_bytes": legacy_bytes,
            "binary_bytes": write_report["bytes"] + write_report["meta_bytes"],
            "data_bytes": write_report["bytes"],
            "meta_bytes": write_report["meta_bytes"],
            "write_ms": write_report["write_ms"],
            "load_ms": round((time.perf_counter() - started) * 1000 - write_report["write_ms"], 1),
            "backup": str(backup),
            "float32_bits_equal": True}
