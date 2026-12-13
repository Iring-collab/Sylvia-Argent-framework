"""Offline, optional semantic candidate retrieval for the private memory index.

No dependency is installed or model downloaded by this module. Canonical
sources stay authoritative: semantic similarity proposes IDs, it cannot
establish facts or permission to disclose the underlying private content.
"""
import argparse
import hashlib
import json
import math
import os
import sys
from pathlib import Path

import semantic_store as store
from recall_v2 import atomic_write, read_source

SCHEMA = 1
MAX_DOCUMENTS = 50000
MAX_DIM = 4096
MAX_ARTIFACT_BYTES = 128 * 1024 * 1024
DEFAULT_THRESHOLD = 0.45


def _hash(raw):
    return hashlib.sha256(raw).hexdigest()


# 允许产物落后于现行源多少条。语义召回只产出候选 id、不做事实断言，因此
# 「少收录了几条新记录」是可以接受且有界的降级；但「收录了已经不存在的记录」或
# 「同一条记录内容变了」属于分歧，不是落后，一律拒绝。
# 2026-12-01 Owner 同意放宽到允许落后并显式标注 partial。
LAG_MIN = 50
LAG_RATIO = 0.05


def source_map(source_bytes):
    """逐条内容指纹：record_id -> 内容 sha256。顺序与序列化形式都不影响。"""
    try:
        doc = json.loads(source_bytes)
    except Exception as exc:
        raise ValueError("Invalid source index") from exc
    active = doc.get("active")
    if not isinstance(active, list):
        raise ValueError("Invalid source index")
    mapping = {}
    for entry in active:
        if not isinstance(entry, dict):
            continue
        ids = entry.get("record_ids") or []
        record_id = ids[0] if ids and isinstance(ids[0], str) else ""
        content = entry.get("content")
        text = content if isinstance(content, str) else ""
        mapping[record_id] = _hash(text.encode("utf-8"))
    return mapping


def _digest_of(mapping):
    digest = hashlib.sha256()
    for record_id in sorted(mapping):
        digest.update(f"{record_id}|{mapping[record_id]}\n".encode())
    return digest.hexdigest()


def lag_limit(total):
    return max(LAG_MIN, int(total * LAG_RATIO))


def source_digest(source_bytes):
    """索引源的语义摘要，不是字节摘要。

    2026-12-01：原先用整份 index.json 的字节哈希判断「索引是否陈旧」。但那份文件
    每 8 分钟就被合并重写一次，序列化细节（键序、空白、时间戳）一变哈希就变，而
    记录集其实没动——命令行查询于是长期报 unavailable，看起来像索引坏了。
    改成按「活跃记录的 id + 内容哈希」做摘要：内容真变了才判陈旧，字节级重写不算，
    记录顺序也不影响结果。
    """
    return _digest_of(source_map(source_bytes))


def model_fingerprint(folder):
    """Local model inventory, not a cryptographic proof of large weight bytes."""
    path = Path(folder).expanduser().resolve()
    if not path.is_dir():
        raise ValueError("Local model directory missing")
    files = sorted(p for p in path.rglob("*") if p.is_file())
    if not files or len(files) > 10000:
        raise ValueError("Local model inventory invalid")
    digest = hashlib.sha256()
    for item in files:
        if item.is_symlink():
            raise ValueError("Symlink in local model")
        info = item.stat()
        rel = item.relative_to(path).as_posix()
        digest.update(f"{rel}|{info.st_size}|{info.st_mtime_ns}\n".encode())
        if info.st_size <= 1024 * 1024:
            digest.update(bytes.fromhex(_hash(item.read_bytes())))
    return digest.hexdigest()


def _normalize_vector(raw):
    if not isinstance(raw, (list, tuple)) or not 1 <= len(raw) <= MAX_DIM:
        raise ValueError("Invalid vector shape")
    values = [float(x) for x in raw]
    if not all(math.isfinite(x) for x in values):
        raise ValueError("Non-finite embedding")
    norm = math.sqrt(sum(x * x for x in values))
    if norm <= 1e-12:
        raise ValueError("Zero-length embedding")
    return [x / norm for x in values]


def build(index, source_bytes, embed, model_id):
    """Embed effective active entries only; keep provenance pointers, no body."""
    entries = index.get("active")
    if not isinstance(entries, list) or len(entries) > MAX_DOCUMENTS:
        raise ValueError("Invalid active memory count")
    if not isinstance(model_id, str) or not model_id:
        raise ValueError("Missing local model fingerprint")
    records = []
    texts = []
    for entry in entries:
        ids, content = entry.get("record_ids"), entry.get("content")
        if (not isinstance(ids, list) or not ids or
                any(not isinstance(x, str) for x in ids) or
                not isinstance(content, str)):
            raise ValueError("Malformed event in semantic source")
        texts.append(content)
        records.append({"record_ids": list(ids),
                        "recorded_at": entry.get("last_recorded_at", ""),
                        "certainty": entry.get("certainty", "uncertain")})
    vectors = embed(texts) if texts else []
    if len(vectors) != len(records):
        raise ValueError("Encoder output count mismatch")
    dimensions = None
    for record, vector in zip(records, vectors):
        vec = _normalize_vector(list(vector))
        dimensions = dimensions or len(vec)
        if dimensions != len(vec):
            raise ValueError("Inconsistent embedding dimension")
        record["vector"] = vec
    return {"schema_version": SCHEMA,
            "model_fingerprint": model_id,
            "source_sha256": _hash(source_bytes),
            "source_digest": source_digest(source_bytes),
            "source_map": source_map(source_bytes),
            "dimensions": dimensions or 0,
            "records": records}


def _reusable_vector(raw, dimensions):
    """旧产物里的向量能否原样复用：维度一致且全是有限数。

    旧向量在 build() 时已经归一化，这里不再重复归一；形状或数值不合法就返回
    None，由调用方当作未命中重新 embedding——一条坏向量不该毁掉整次增量构建。
    """
    if isinstance(raw, (str, bytes, bytearray)) or raw is None:
        return None
    try:
        if len(raw) != dimensions:
            return None
    except TypeError:
        return None
    for value in raw:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        if not math.isfinite(value):
            return None
    return raw


def build_incremental(index, source_bytes, embed, model_id, previous):
    """增量构建：内容没变的条目复用旧向量，只对新增/改动条目做 embedding。

    2026-12-06（P1-80 W2-C.1）：原来每次全量重建都要把 ~4096 条内容重新 embedding，
    在 2 核 Host 上要 17 分钟，新增几条事件就把主机拖到 degraded。语义索引只是候选
    检索，向量只取决于（模型, 文本），所以没改过的条目可以整段复用。

    复用键用**内容哈希**（source_map 的 value），不是 record_id：合并可能给同一条
    记忆换主 id，只要内容没变，向量仍然有效。同一哈希出现多条时取第一条。

    previous 不合规（schema/模型/维度/形状）时返回 None，由调用方回退全量构建；
    这里不抛异常，也不产出半成品。

    返回 (artifact, stats)，artifact 形状与 build() 完全一致，
    stats = {"reused": n, "embedded": m, "total": n + m}。
    """
    if not isinstance(previous, dict):
        return None
    if previous.get("schema_version") != SCHEMA:
        return None
    if previous.get("model_fingerprint") != model_id:
        return None
    previous_dimensions = previous.get("dimensions")
    if isinstance(previous_dimensions, bool) or \
            not isinstance(previous_dimensions, int) or \
            not 1 <= previous_dimensions <= MAX_DIM:
        return None
    previous_records = previous.get("records")
    previous_map = previous.get("source_map")
    if not isinstance(previous_records, list) or not isinstance(previous_map, dict):
        return None

    entries = index.get("active")
    if not isinstance(entries, list) or len(entries) > MAX_DOCUMENTS:
        raise ValueError("Invalid active memory count")
    if not isinstance(model_id, str) or not model_id:
        raise ValueError("Missing local model fingerprint")

    # 内容哈希 -> 旧向量。存的是引用不是副本：67 MB 产物不能再复制一份向量，
    # 否则增量构建的内存反而比全量高。
    cache = {}
    for row in previous_records:
        if not isinstance(row, dict):
            continue
        ids = row.get("record_ids")
        if not isinstance(ids, list) or not ids or not isinstance(ids[0], str):
            continue
        key = previous_map.get(ids[0])
        if not isinstance(key, str) or key in cache:
            continue
        try:
            raw_vector = store.artifact_vector(previous, row)
        except (ValueError, TypeError):
            continue
        vector = _reusable_vector(raw_vector, previous_dimensions)
        if vector is not None:
            cache[key] = vector

    records = []
    missing_texts = []
    missing_rows = []
    reused = 0
    for entry in entries:
        ids, content = entry.get("record_ids"), entry.get("content")
        if (not isinstance(ids, list) or not ids or
                any(not isinstance(x, str) for x in ids) or
                not isinstance(content, str)):
            raise ValueError("Malformed event in semantic source")
        record = {"record_ids": list(ids),
                  "recorded_at": entry.get("last_recorded_at", ""),
                  "certainty": entry.get("certainty", "uncertain")}
        records.append(record)
        vector = cache.get(_hash(content.encode("utf-8")))
        if vector is None:
            missing_rows.append(record)
            missing_texts.append(content)
        else:
            record["vector"] = vector
            reused += 1

    # 只有未命中的文本进编码器，且一次性交出去（onnx_encoder 内部 batch=4）。
    if missing_texts:
        vectors = embed(missing_texts)
        if len(vectors) != len(missing_texts):
            raise ValueError("Encoder output count mismatch")
        for record, vector in zip(missing_rows, vectors):
            record["vector"] = _normalize_vector(list(vector))

    dimensions = None
    for record in records:
        vec = record["vector"]
        dimensions = dimensions or len(vec)
        if dimensions != len(vec):
            raise ValueError("Inconsistent embedding dimension")

    artifact = {"schema_version": SCHEMA,
                "model_fingerprint": model_id,
                "source_sha256": _hash(source_bytes),
                "source_digest": source_digest(source_bytes),
                "source_map": source_map(source_bytes),
                "dimensions": dimensions or 0,
                "records": records}
    return artifact, {"reused": reused, "embedded": len(missing_texts),
                      "total": len(records)}


def load_previous_artifact(path):
    """读上次产物供增量构建；任何异常只当作回退理由，不中断构建。

    Phase 3：先读二进制产物，仍兼容旧的 semantic_recall.json。
    """
    try:
        return store.load_artifact(path), None
    except (OSError, ValueError, KeyError) as exc:
        return None, f"previous artifact unreadable ({type(exc).__name__})"


def check_freshness(artifact, source_bytes):
    """返回 (是否可用, 落后条数)。不可用直接抛错，绝不静默降级。"""
    stored_digest = artifact.get("source_digest")
    current = source_map(source_bytes)
    if stored_digest and stored_digest == _digest_of(current):
        return 0
    stored_map = artifact.get("source_map")
    if not stored_map:
        # 旧产物没有逐条指纹，只能按字节判——会在下次重建后被替换掉。
        if artifact.get("source_sha256") == _hash(source_bytes):
            return 0
        raise ValueError("Semantic index stale or model changed")
    # 产物收录的每一条，现行源里必须还在、且内容没变；否则是分歧不是落后。
    for record_id, content_hash in stored_map.items():
        if current.get(record_id) != content_hash:
            raise ValueError("Semantic index diverged from source")
    lagging = len(current) - len(stored_map)
    if lagging < 0 or lagging > lag_limit(len(current)):
        raise ValueError("Semantic index stale or model changed")
    return lagging


def _load_optional_isotropy_frame(artifact, model_id):
    try:
        lantern_core = Path(__file__).resolve().parent.parent / "argent" / "lantern" / "core"
        if str(lantern_core) not in sys.path:
            sys.path.insert(0, str(lantern_core))
        from isotropy_frame import load_isotropy_frame, parse_isotropy_frame
    except Exception:
        return None
    inline = artifact.get("isotropy_frame") or artifact.get("_isotropy_frame")
    if isinstance(inline, dict):
        try:
            frame = parse_isotropy_frame(inline)
            if frame and frame.dimensions == artifact.get("dimensions") and (
                not frame.model_fingerprint or frame.model_fingerprint == model_id
            ):
                return frame
        except Exception:
            return None
    candidates = []
    if artifact.get("_artifact_dir"):
        candidates.append(Path(artifact["_artifact_dir"]) / "semantic_recall.meta.json")
        candidates.append(Path(artifact["_artifact_dir"]) / "isotropy_frame.json")
    candidates.append(Path(__file__).resolve().parent.parent / "memory" / "merged" / "semantic_recall.meta.json")
    candidates.append(Path(__file__).resolve().parent.parent / "memory" / "merged" / "isotropy_frame.json")
    for cand in candidates:
        if cand.is_file():
            try:
                frame = load_isotropy_frame(cand)
                if frame and frame.dimensions == artifact.get("dimensions") and (
                    not frame.model_fingerprint or frame.model_fingerprint == model_id
                ):
                    return frame
            except Exception:
                continue
    return None


def search(artifact, source_bytes, embed, model_id, query,
           limit=5, threshold=DEFAULT_THRESHOLD, meta=None, min_z=2.4):
    """Similarity-ranked source IDs, never prose or a fabricated answer."""
    if artifact.get("schema_version") != SCHEMA or \
            artifact.get("model_fingerprint") != model_id:
        raise ValueError("Semantic index stale or model changed")
    lagging = check_freshness(artifact, source_bytes)
    if meta is not None:
        meta.update({"partial": lagging > 0, "lagging": lagging,
                     "indexed": len(artifact.get("source_map") or {}),
                     "current": len(source_map(source_bytes))})
    if not isinstance(query, str) or not query.strip():
        return []
    if not -1 <= threshold <= 1:
        raise ValueError("Invalid similarity threshold")
    if not 1 <= limit <= 20:
        raise ValueError("Invalid limit")
    rows = artifact.get("records")
    if not isinstance(rows, list):
        raise ValueError("Invalid semantic records")
    raw = embed([query])
    if len(raw) != 1:
        raise ValueError("Encoder query output mismatch")
    vec = _normalize_vector(list(raw[0]))
    if len(vec) != artifact.get("dimensions"):
        raise ValueError("Query embedding dimension mismatch")

    frame = _load_optional_isotropy_frame(artifact, model_id) if threshold == DEFAULT_THRESHOLD else None
    if frame is not None:
        w_vec = frame.project(vec)
        dims = len(vec)
        ranked = []
        if rows:
            try:
                import numpy as np  # type: ignore
                buf = artifact.get("_binary_vectors")
                if buf is not None and hasattr(buf, "shape") and buf.shape[0] >= len(rows) and buf.shape[1] == dims:
                    mat = buf[: len(rows)]
                else:
                    mat_rows = []
                    for row in rows:
                        candidate = store.artifact_vector(artifact, row)
                        if len(candidate) != dims:
                            raise ValueError("Stored embedding dimension mismatch")
                        mat_rows.append(candidate)
                    mat = np.asarray(mat_rows, dtype=np.float32)
                w_mat = frame.project_matrix(mat)
                scores = w_mat @ np.asarray(w_vec, dtype=np.float32)
                z_arr = (scores - frame.noise_mean) / frame.noise_std
                hits_idx = np.flatnonzero(z_arr >= min_z)
                for idx in hits_idx.tolist():
                    ranked.append((float(scores[idx]), float(z_arr[idx]), rows[idx]["record_ids"]))
            except ImportError:
                for row in rows:
                    candidate = store.artifact_vector(artifact, row)
                    if len(candidate) != dims:
                        raise ValueError("Stored embedding dimension mismatch")
                    w_cand = frame.project(candidate)
                    score = sum(float(a) * float(b) for a, b in zip(w_cand, w_vec))
                    z = frame.z_score(score)
                    if z >= min_z:
                        ranked.append((score, z, row["record_ids"]))
        ranked.sort(key=lambda item: (-item[0], item[2][0]))
        return [
            {"record_ids": list(ids), "similarity": round(score, 6), "z_score": round(z, 4)}
            for score, z, ids in ranked[:limit]
        ]

    ranked = []
    for row in rows:
        candidate = store.artifact_vector(artifact, row)
        if len(candidate) != len(vec):
            raise ValueError("Stored embedding dimension mismatch")
        score = sum(a * b for a, b in zip(candidate, vec))
        if score >= threshold:
            ranked.append((score, row["record_ids"]))
    ranked.sort(key=lambda item: (-item[0], item[1][0]))
    return [{"record_ids": list(ids), "similarity": round(score, 6)}
            for score, ids in ranked[:limit]]


def offline_encoder(model_dir):
    """Load only previously provisioned local model files; no Hub requests."""
    model_path = Path(model_dir).expanduser().resolve()
    if not model_path.is_dir():
        raise ValueError("Offline semantic model directory missing")
    # Require an actually local path. Prevent Hub IDs and remote code loading.
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    from sentence_transformers import SentenceTransformer
    model = SentenceTransformer(str(model_path), local_files_only=True,
                                trust_remote_code=False)
    def encode(texts):
        values = model.encode(texts, show_progress_bar=False,
                              normalize_embeddings=False)
        return values.tolist() if hasattr(values, "tolist") else list(values)
    return encode


def onnx_encoder(model_dir, threads=1):
    """Local INT8 ONNX path: no torch, no sentence-transformers."""
    from onnx_encoder import OnnxEncoder
    encoder = OnnxEncoder(model_dir, threads=threads)
    return encoder.encode


def resolve_encoder(choice, model_dir):
    if choice == "onnx":
        return onnx_encoder(model_dir)
    if choice == "sentence":
        return offline_encoder(model_dir)
    # auto: prefer the lightweight ONNX path when its files are present.
    # 2026-12-01 换 bge-base：Xenova 导出的 onnx 文件在 onnx/ 子目录下，
    # 原来只认根目录，会误落到 sentence-transformers（本机没装 → ModuleNotFoundError）。
    base = Path(model_dir).expanduser()
    if (base / "model_quantized.onnx").is_file() or (base / "onnx" / "model_quantized.onnx").is_file():
        return onnx_encoder(model_dir)
    return offline_encoder(model_dir)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument("--encoder", choices=("auto", "onnx", "sentence"),
                        default="auto")
    parser.add_argument("--build", action="store_true")
    # P1-86 Phase 3：默认写二进制（meta + .f32）；--format json 仅为兼容/回退。
    parser.add_argument("--format", choices=("binary", "json"), default="binary")
    parser.add_argument("--migrate", action="store_true",
                        help="Convert legacy JSON artifact to binary, keep JSON backup")
    # P1-80 W2-C.1：只对新增/内容变化的条目 embedding，其余复用上次产物里的向量。
    # 上次产物不可用或模型变了就由这里回退全量，不产出半成品。
    parser.add_argument("--incremental", action="store_true",
                        help="Reuse vectors for unchanged content")
    parser.add_argument("--query")
    parser.add_argument("--limit", type=int, default=5)
    parser.add_argument("--threshold", type=float, default=DEFAULT_THRESHOLD)
    args = parser.parse_args()
    if os.environ.get("ARGENT_TRUSTED_PRIVATE") != "1":
        parser.error("Offline semantic index requires trusted private local host")
    try:
        root = args.root.resolve()
        artifact_file = root / "memory/merged/semantic_recall.json"
        if args.migrate:
            if args.build or args.query:
                parser.error("--migrate cannot be combined with --build/--query")
            print(json.dumps(store.migrate(artifact_file)))
            return 0
        if args.model_dir is None:
            parser.error("--model-dir is required for build/query")
        index, source = read_source(root)
        model_id = model_fingerprint(args.model_dir)
        embed = resolve_encoder(args.encoder, args.model_dir)
        if args.build:
            mode = "full"
            fallback_reason = None
            result = None
            stats = {"reused": 0, "embedded": 0}
            if args.incremental:
                previous, fallback_reason = load_previous_artifact(artifact_file)
                if previous is not None:
                    incremental = build_incremental(index, source, embed,
                                                    model_id, previous)
                    # 解析出来的旧产物只留新产物里的向量引用，别再占一份结构。
                    previous = None
                    if incremental is None:
                        fallback_reason = ("previous artifact unusable "
                                           "(schema/model/shape)")
                    else:
                        result, stats = incremental
                        mode = "incremental"
            if result is None:
                result = build(index, source, embed, model_id)
                stats = {"reused": 0, "embedded": len(result["records"])}
            # Bounded derived artifact; original memory files stay immutable.
            if args.format == "json":
                payload = json.dumps(result, ensure_ascii=False).encode("utf-8")
                if len(payload) > MAX_ARTIFACT_BYTES:
                    raise ValueError("Semantic artifact over limit")
                atomic_write(artifact_file, result)
                written = {"bytes": len(payload), "meta_bytes": 0}
            else:
                written = store.write_binary(result, artifact_file)
            report = {"state": "built", "mode": mode,
                      "format": args.format,
                      "records": len(result["records"]),
                      "dimensions": result["dimensions"],
                      "reused": stats["reused"],
                      "embedded": stats["embedded"],
                      "data_bytes": written["bytes"],
                      "meta_bytes": written["meta_bytes"]}
            if fallback_reason:
                report["fallback_reason"] = fallback_reason
            print(json.dumps(report))
            return 0
        if args.incremental:
            parser.error("--incremental requires --build")
        if not args.query:
            parser.error("A query or --build is required")
        artifact = store.load_artifact(artifact_file)
        meta = {}
        result = search(artifact, source, embed, model_id, args.query,
                        limit=args.limit, threshold=args.threshold, meta=meta)
        print(json.dumps({"state": "semantic_candidates_only",
                          "results": result, "factual_answer_verified": False,
                          "index_state": "partial" if meta.get("partial") else "full",
                          "coverage": meta},
                         ensure_ascii=False))
        return 0
    except (ImportError, OSError, TypeError, ValueError, KeyError) as exc:
        print(json.dumps({"state": "unavailable",
                          "reason": type(exc).__name__,
                          "fallback": "local_verified_lexical_recall"}))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
