"""Audit paired benchmark predictions; bootstrap by document to retain correlated edits."""
import json
import random
import re
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path
from statistics import mean

root = Path("evals/benchmarks")
result = {}
def edits(src, dst):
    a,b = [re.findall(r"\w+|[^\w\s]", s.casefold()) for s in (src,dst)]
    return {(i,j,tuple(b[k:l])) for op,i,j,k,l in SequenceMatcher(None,a,b,autojunk=False).get_opcodes() if op!="equal"}

for file in sorted(root.glob("flywheel-edit-*-full.json")):
    run = json.loads(file.read_text(encoding="utf8"))
    rows = run["rows"]
    arms = {a: sorted((r for r in rows if r["arm"]==a),key=lambda r:r["i"]) for a in ("off","on")}
    groups=defaultdict(list)
    counts={a:[0,0,0] for a in arms}
    for left,right in zip(arms["off"],arms["on"],strict=True):
        assert (left["doc"],left["source"],left["reference"])==(right["doc"],right["source"],right["reference"])
        groups[left["doc"]].append(right["score"]-left["score"])
        for r in [left,right]:
            actual=edits(r["source"],r["prediction"])
            gold=edits(r["source"],r["reference"])
            count=counts[r["arm"]]
            count[0]+=len(actual & gold)
            count[1]+=len(actual)
            count[2]+=len(gold)
    rng=random.Random(42)
    groups=list(groups.values())
    boot=sorted(mean(v for g in rng.choices(groups,k=len(groups)) for v in g) for _ in range(5000))
    result[run["model"]]={"docCount":len(groups),"pairedRougeDeltaCI95":[boot[124],boot[4874]],"editCounts":counts,
                         "microEditF1":{a:2*c[0]/(c[1]+c[2]) for a,c in counts.items()}}
(root/"flywheel-edit-audit.json").write_text(json.dumps(result,indent=2),encoding="utf8")
print(result)
