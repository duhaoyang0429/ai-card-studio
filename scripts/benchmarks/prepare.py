"""Fetch pinned public inputs. Run from repository root with pyarrow installed."""
import hashlib
import json
import subprocess
from pathlib import Path
import pyarrow.parquet as pq

data = Path("evals/benchmarks/data")
data.mkdir(parents=True, exist_ok=True)
expected = json.loads((data.parent / "sources.json").read_text(encoding="utf8"))
for name, source in expected.items():
    path = data / name
    if not path.exists():
        temp = path.with_suffix(".part")
        subprocess.run(["curl", "-fLsS", "--retry", "3", "--max-time", "180", source["url"], "-o", str(temp)], check=True)
        temp.replace(path)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != expected[name]["sha256"]:
        raise ValueError(f"{path} does not match pinned SHA-256; remove the cached file and retry")
    if name.endswith(".parquet"):
        rows = pq.read_table(path).to_pylist()
        path.with_suffix(".json").write_text(json.dumps(rows, ensure_ascii=False), encoding="utf8")
