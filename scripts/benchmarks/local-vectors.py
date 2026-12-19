"""Cache local MiniLM embeddings for the public BEIR corpus and sampled query IDs."""
import hashlib
import json
import subprocess
from pathlib import Path
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

root = Path("evals/benchmarks")
cache = root / "data"
revision = "751bff37182d3f1213fa05d7196b954e230abad9"
for remote, local, digest in [
    ("tokenizer.json", "minilm-tokenizer.json", "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0"),
    ("onnx/model_quantized.onnx", "minilm.onnx", "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1"),
]:
    path = cache / local
    if not path.exists():
        part = path.with_suffix(".part")
        subprocess.run(["curl", "-fLsS", "--max-time", "240", "--retry", "2",
                        f"https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/{revision}/{remote}", "-o", str(part)], check=True)
        part.replace(path)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Model cache SHA-256 mismatch: {local}")

def load(name):
    return json.loads((cache / (name+".json")).read_text(encoding="utf8"))

corpus = load("corpus")
texts = [r["title"]+" "+r["text"] for r in corpus]
queries = {name: {str(r["_id"]): r["text"] for r in load(name)} for name in ["queries","fiqa"]}
reference = json.loads((root/"retrieval-configured-lexical-full.json").read_text(encoding="utf8"))
rows = [r for r in reference["rows"] if r["arm"] == "R2"]
texts += [queries["fiqa" if r["source"]=="FiQA" else "queries"][str(r["id"])] for r in rows]
tokenizer = Tokenizer.from_file(str(cache/"minilm-tokenizer.json"))
tokenizer.enable_truncation(max_length=256)
tokenizer.enable_padding(pad_id=0, pad_token="[PAD]")
options = ort.SessionOptions()
options.intra_op_num_threads = 4
session = ort.InferenceSession(str(cache/"minilm.onnx"), sess_options=options, providers=["CPUExecutionProvider"])
target=cache/"minilm.f32"
with target.with_suffix(".part").open("wb") as stream:
    for start in range(0,len(texts),16):
        batch = tokenizer.encode_batch(texts[start:start+16])
        values={key: np.array([getattr(b, attr) for b in batch], dtype=np.int64)
                for key,attr in [("input_ids","ids"),("attention_mask","attention_mask"),("token_type_ids","type_ids")]}
        result = session.run(None,{p.name:values[p.name] for p in session.get_inputs()})[0]
        mask = values["attention_mask"][:,:,None]
        pooled = (result*mask).sum(axis=1)/mask.sum(axis=1)
        assert pooled.shape==(len(batch),384) and np.isfinite(pooled).all()
        stream.write((pooled/np.linalg.norm(pooled,axis=1,keepdims=True)).astype("<f4").tobytes())
target.with_suffix(".part").replace(target)
(cache/"minilm-ids.json").write_text(json.dumps([str(r["_id"]) for r in corpus]+[r["source"]+"/"+str(r["id"]) for r in rows]),encoding="utf8")
