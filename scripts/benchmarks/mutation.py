"""Measure historical regression-suite sensitivity to seeded relational operator mutants."""
import argparse
import io
import json
from pathlib import Path
import random
import subprocess
import tempfile
from zipfile import ZipFile

root = Path.cwd()
dest = root / "evals/benchmarks"
cli = root / "node_modules/vitest/vitest.mjs"
parser = argparse.ArgumentParser()
parser.add_argument("--limit", type=int, default=48)
n = parser.parse_args().limit
rev = "b1bd225"
paths = ["packages/shared/src/types/layout.ts","packages/shared/src/patches.ts","apps/web/src/layout/paginate.ts","apps/server/src/llm/draft-blocks.ts"]
archive = subprocess.check_output(["git","archive","--format=zip",rev,"packages/shared/src","apps/web/src","apps/server/src","vitest.config.ts","package.json"])
ast = """
const ts=require('typescript'), fs=require('fs');
const source=fs.readFileSync(process.argv[1],'utf8');
const file=ts.createSourceFile('x.ts',source,ts.ScriptTarget.Latest,true);
const swap={'<':'<=','<=':'<','>':'>=','>=':'>','===':'!==','!==':'==='};
const result=[];
function walk(n){
 if(ts.isForStatement(n)||ts.isWhileStatement(n)||ts.isDoStatement(n)){
   walk(n.statement);return;
 }
 if(ts.isBinaryExpression(n)){
   const op=n.operatorToken, old=op.getText(file);
   if(swap[old])result.push([Buffer.byteLength(source.slice(0,op.getStart(file))),old,swap[old]]);
 }
 ts.forEachChild(n,walk);
}
walk(file); console.log(JSON.stringify(result));
"""
with tempfile.TemporaryDirectory(dir=dest/"data") as tmp:
    base=Path(tmp)
    ZipFile(io.BytesIO(archive)).extractall(base)
    def run():
        p=subprocess.run(["node",str(cli),"run","--reporter=json"],cwd=base,capture_output=True,encoding="utf8",errors="replace",timeout=45)
        if not p.stdout.strip().startswith("{"):
            raise RuntimeError(p.stderr[-1000:])
        report=json.loads(p.stdout)
        if report["numTotalTests"]!=23 or (p.returncode and not report["numFailedTests"]):
            raise RuntimeError(str(report.get("testResults"))[:1200])
        return report["numFailedTests"]
    assert run()==0
    mutants=[]
    for name in paths:
        ops=json.loads(subprocess.check_output(["node","-e",ast,str(base/name)],cwd=root))
        mutants.extend([[name,*op] for op in ops])
    random.Random(42).shuffle(mutants)
    rows=[]
    for name,offset,old,new in mutants[:n]:
        path=base/name
        original=path.read_bytes()
        assert original[offset:offset+len(old)]==old.encode()
        path.write_bytes(original[:offset]+new.encode()+original[offset+len(old):])
        try:
            failed=run()
        finally:
            path.write_bytes(original)
        rows.append(dict(path=name,byteOffset=offset,old=old,new=new,failedTests=failed))
suiteBefore=subprocess.check_output(["git","ls-tree","-r","--name-only","47a8cc4"],encoding="utf8")
assert not any(name.endswith(".spec.ts") for name in suiteBefore.splitlines())
result=dict(seed=42,revision=rev,pool=len(mutants),tested=len(rows),beforeKilled=0,afterKilled=sum(r["failedTests"]>0 for r in rows),rows=rows)
(dest/("mutation-"+("full" if n==48 else "limit"+str(n))+".json")).write_text(json.dumps(result,indent=2),encoding="utf8")
print(result["tested"],result["afterKilled"])
