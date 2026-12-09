import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {join} from "node:path";
import {readFile} from "node:fs/promises";
import {digest} from "../src/tape/lines.js";
import {Registry} from "../src/lab/registry.js";
import {ingest} from "../src/office/intake.js";
import {supplement,verifySupplement,supplementRequest} from "../src/office/supplement.js";
import {configuration,registry,trial,temporary,put} from "./fixture.js";

const run=promisify(execFile);

// 甲台热机：原读数缺 tick=2000 的中间点，相邻的 0 与 4000 跨度 4000 > maxGap 3000。
function gapped(){
  return [
    {tick:0,mw:500,mc:21000},
    {tick:4000,mw:500,mc:21000},
    {tick:6000,mw:500,mc:21000},
    {tick:8000,mw:500,mc:21000}
  ];
}
const middle=[{tick:2000,mw:500,mc:21000}];
function request(files:string[],overrides:Record<string,unknown>={}){
  return {schema:1,name:"甲台热机补点",run:"Trial1",originalReport:null,spans:null,files,...overrides};
}

test("仪器缓存的中间点经身份与校准核验后补齐跨度，旧判断保留且结论收齐后才改变",()=>temporary(async root=>{
  const originalPath=await put(root,"original.log",trial({},gapped()));
  const cachePath=await put(root,"cache.log",trial({},middle));
  const reexportPath=await put(root,"cache-reexport.log",trial({},middle,["计量稳定"],"close","\r\n"));
  const original=await ingest(originalPath,registry(),8192);
  const before=original.ledger.result("Trial1");
  assert.equal(before.state,"needs_review");
  assert.equal(before.mwms,2_000_000);
  assert.deepEqual(before.phases.map(p=>[p.id,p.covered]),[["Warm",0],["Steady",4000]]);
  assert.ok(before.notes.some(n=>n.code==="gap"));

  const doc=await supplement(original,request([cachePath,reexportPath]),{baseDir:root});
  assert.equal(doc.collected,true);
  assert.equal(doc.complete,true);
  assert.equal(doc.original.version,1);
  assert.match(doc.original.digest,/^[a-f0-9]{64}$/);
  assert.equal(doc.original.state,"needs_review");

  assert.equal(doc.spans.length,1);
  const span=doc.spans[0];
  assert.deepEqual([span.phase,span.from,span.to,span.status],["Warm",0,4000,"filled"]);
  assert.equal(span.gap,4000);
  assert.deepEqual(span.addedTicks,[2000]);
  assert.equal(span.covered,4000);
  assert.deepEqual(span.intervals.map(i=>[i.from,i.to,i.mw]),[[0,2000,500],[2000,4000,500]]);
  assert.deepEqual(span.intervals.map(i=>[i.leftMc,i.rightMc]),[[21000,21000],[21000,21000]]);

  // 被补读数显示当时真实来源：缓存文件整文件摘要与 P 行坐标。
  assert.equal(doc.additions.length,1);
  const added=doc.additions[0];
  assert.equal(added.tick,2000);
  assert.equal(added.source.sha256,digest("P\t2000\t500\t21000"));
  assert.equal(added.source.fileSha256,digest(await readFile(cachePath)));
  assert.equal(added.source.line,3); // R、N 之后的 P 行
  assert.ok(added.source.from>=0&&added.source.to>added.source.from);

  // 同刻度同值的重复来件不再增加覆盖，只登记为重复。
  assert.equal(doc.duplicates.length,1);
  assert.equal(doc.duplicates[0].tick,2000);
  assert.equal(doc.duplicates[0].source.sha256,digest("P\t2000\t500\t21000"));
  assert.equal(doc.conflicts.length,0);
  assert.equal(doc.frozen.length,0);
  assert.equal(doc.rejected.length,0);

  // 完整收齐后才出具版本 2 的新结论。
  assert.ok(doc.revision);
  assert.equal(doc.revision!.version,2);
  assert.equal(doc.revision!.basedOn.version,1);
  assert.equal(doc.revision!.basedOn.digest,doc.original.digest);
  assert.equal(doc.revision!.state,"eligible");
  assert.equal(doc.revision!.mwms,4_000_000);
  assert.deepEqual(doc.revision!.phases.map(p=>[p.id,p.covered,p.mwms]),
    [["Warm",4000,2_000_000],["Steady",4000,2_000_000]]);

  // 旧判断与原登记结果原样保留。
  const preserved=original.ledger.result("Trial1");
  assert.equal(preserved.state,"needs_review");
  assert.equal(preserved.mwms,2_000_000);
  assert.equal(preserved.acceptedPoints,4);

  const checked=await verifySupplement(original,doc);
  assert.equal(checked.verified,true);
  assert.equal(checked.digest,doc.digest);
  const tampered=structuredClone(doc);
  tampered.revision!.mwms=1;
  await assert.rejects(verifySupplement(original,tampered),{code:"supplement_proof"});
}));

test("另一文件给出同刻度不同数值且无法确认时只冻结涉及跨度，未受影响阶段继续有效",()=>temporary(async root=>{
  const originalPath=await put(root,"original.log",trial({},gapped()));
  const good=await put(root,"cache-good.log",trial({},middle));
  const bad=await put(root,"cache-bad.log",trial({},[{tick:2000,mw:520,mc:21000}]));
  const original=await ingest(originalPath,registry(),19);
  const doc=await supplement(original,request([good,bad]),{baseDir:root});

  assert.equal(doc.complete,true);
  assert.equal(doc.spans[0].status,"frozen");
  assert.equal(doc.spans[0].intervals.length,0);
  assert.equal(doc.conflicts.length,1);
  assert.equal(doc.conflicts[0].tick,2000);
  assert.deepEqual(doc.conflicts[0].groups.map(g=>g.mw).sort((a,b)=>a-b),[500,520]);
  assert.equal(doc.frozen.length,1);
  assert.equal(doc.frozen[0].phase,"Warm");
  assert.deepEqual([doc.frozen[0].from,doc.frozen[0].to,doc.frozen[0].tick],[0,4000,2000]);
  assert.ok(doc.recalculation.notes.some(n=>n.code==="frozen_span"));

  // 冻结只影响热机缺口；稳态阶段的既有区间与电量照旧。
  assert.equal(doc.revision!.state,"needs_review");
  assert.equal(doc.revision!.mwms,2_000_000);
  assert.deepEqual(doc.revision!.phases.map(p=>[p.id,p.covered,p.mwms]),
    [["Warm",0,0],["Steady",4000,2_000_000]]);
  const checked=await verifySupplement(original,doc);
  assert.equal(checked.verified,true);
}));

test("与原试验已有刻度数值冲突时冻结该刻度相邻跨度，不用外来值改写原读数",()=>temporary(async root=>{
  const originalPath=await put(root,"original.log",trial({},gapped()));
  const other=await put(root,"other.log",trial({},[{tick:0,mw:999,mc:21000}]));
  const original=await ingest(originalPath,registry());
  const doc=await supplement(original,request([other]),{baseDir:root});
  assert.equal(doc.conflicts[0].tick,0);
  assert.deepEqual(doc.conflicts[0].groups.map(g=>g.mw).sort((a,b)=>a-b),[500,999]);
  assert.equal(doc.spans[0].status,"frozen");
  assert.deepEqual([doc.frozen[0].from,doc.frozen[0].to],[0,4000]);
  assert.equal(doc.additions.length,0);
  assert.equal(doc.revision!.state,"needs_review");
}));

test("样品或仪器身份核不上的读数不填补跨度，收齐条件不满足时不出新结论",()=>temporary(async root=>{
  const originalPath=await put(root,"original.log",trial({},gapped()));
  const wrongSample=await put(root,"wrong-sample.log",trial({specimen:"Cooler2"},middle));
  const wrongMeter=await put(root,"wrong-meter.log",trial({meter:"MeterB"},middle));
  const original=await ingest(originalPath,registry());

  const bySample=await supplement(original,request([wrongSample]),{baseDir:root});
  assert.equal(bySample.complete,false);
  assert.equal(bySample.revision,null);
  assert.equal(bySample.additions.length,0);
  assert.equal(bySample.spans[0].status,"open");
  assert.ok(bySample.rejected.some(r=>r.code==="sample_mismatch"&&r.points===1));

  const byMeter=await supplement(original,request([wrongMeter]),{baseDir:root});
  assert.equal(byMeter.complete,false);
  assert.equal(byMeter.revision,null);
  assert.ok(byMeter.rejected.some(r=>r.code==="instrument_mismatch"));
}));

test("校准在当时无效的补点读数被排除，片段格式与校准日期门同样生效",()=>temporary(async root=>{
  const config=configuration();
  config.meters[0].validUntil=10_000; // 原试验最晚绝对时刻 1000+8000=9000 仍有效
  const custom=new Registry(config);
  const originalPath=await put(root,"original.log",trial({},gapped()));
  const fragment=await put(root,"cache-fragment.log",
    Buffer.from("P\t2000\t500\t21000\nP\t9000\t500\t21000\n","utf8"));
  const original=await ingest(originalPath,custom);
  const doc=await supplement(original,request([fragment]),{baseDir:root});
  assert.equal(doc.files[0].format,"fragment");
  assert.equal(doc.complete,true);
  assert.equal(doc.revision!.state,"eligible");
  assert.deepEqual(doc.additions.map(a=>a.tick),[2000]);
  assert.ok(doc.rejected.some(r=>r.code==="calibration_date"&&r.tick===9000));
}));

test("只收到不足以拆开跨度的部分补点时保持原结论，复算底稿仍披露跨度与来源",()=>temporary(async root=>{
  const originalPath=await put(root,"original.log",trial({},gapped()));
  const partial=await put(root,"partial.log",Buffer.from("P\t100\t500\t21000\n","utf8"));
  const original=await ingest(originalPath,registry(),7);
  const doc=await supplement(original,request([partial]),{baseDir:root});
  assert.equal(doc.collected,true);
  assert.equal(doc.complete,false);
  assert.equal(doc.revision,null);
  assert.equal(doc.spans[0].status,"open");
  assert.equal(doc.spans[0].covered,100);
  assert.equal(doc.original.version,1);
  assert.ok(doc.recalculation.notes.some(n=>n.code==="gap"));
  await assert.rejects(verifySupplement(original,{...doc,digest:"0".repeat(64)}),{code:"supplement_proof"});
}));

test("补点申请必须是约定结构，且只能指向已登记试验",()=>temporary(async root=>{
  assert.throws(()=>supplementRequest({schema:2,name:"x",run:"T1",originalReport:null,spans:null,files:["a"]}),
    {code:"supplement_schema"});
  assert.throws(()=>supplementRequest({schema:1,name:"x",run:"T1",originalReport:null,spans:null,files:[]}),
    {code:"supplement_files"});
  const originalPath=await put(root,"original.log",trial());
  const original=await ingest(originalPath,registry());
  await assert.rejects(supplement(original,request(["/nonexistent/cache.log"])),{code:"supplement_file"});
  await assert.rejects(supplement(original,request(["/nonexistent/cache.log"],{run:"Ghost"})),{code:"run_unknown"});
}));

test("CLI supplement 受理片段并保存单据，supplement-verify 逐字节复算",()=>temporary(async root=>{
  const config=await put(root,"registry.json",JSON.stringify(configuration()));
  const originalPath=await put(root,"original.log",trial({},gapped()));
  const cachePath=await put(root,"cache.log",Buffer.from("P\t2000\t500\t21000\n","utf8"));
  const requestPath=await put(root,"request.json",JSON.stringify(request([cachePath])));
  const casePath=join(root,"case.json");
  const child=await run(process.execPath,[
    "dist/src/cli.js","supplement","--registry",config,"--input",originalPath,
    "--request",requestPath,"--output",casePath,"--chunk","7"
  ]);
  const doc=JSON.parse(child.stdout) as Awaited<ReturnType<typeof supplement>>;
  assert.equal(doc.complete,true);
  assert.equal(doc.revision?.state,"eligible");
  assert.equal(doc.additions[0].source.fileSha256,digest(await readFile(cachePath)));
  const checked=JSON.parse((await run(process.execPath,[
    "dist/src/cli.js","supplement-verify","--registry",config,"--input",originalPath,
    "--request",requestPath,"--case",casePath
  ])).stdout);
  assert.equal(checked.verified,true);
  assert.equal(checked.digest,doc.digest);
  assert.equal(checked.state,"eligible");
}));
