import {resolve,isAbsolute} from "node:path";
import {LineReader,Problem,check,digest,maxFile,type Line,type Source} from "../tape/lines.js";
import {decimal,hex,key,label,list,number,object,unique} from "../tape/fields.js";
import {Batches,type Header,type Point,type Transaction} from "../tape/transactions.js";
import {calibrate} from "../lab/calibration.js";
import {evaluatePoints,type Result} from "../lab/ledger.js";
import {type Assignment} from "../lab/registry.js";
import {same,safeOpen,type Ingested} from "./intake.js";

/**
 * 补点办理（指向原试验的采样补全）。
 *
 * 原试验的登记结果保持不变（旧判断）；补点材料只用于生成一份可复算的
 * 补点单据。只有与原试验同号、同台位、同样机、同协议、同仪表且开跑日期
 * 一致、读数时刻校准有效的读数才能并入；同刻度同值重复不增加覆盖；同刻度
 * 异值且无法确认时只冻结涉及的跨度。补点全部收齐且每个被补跨度都有处置
 * （补齐或冻结）后，才出具版本递增的复核结论。
 */

export interface SupplementOriginalRef {
  version:number;
  digest:string;
  tapeSha256:string;
  bytes:number;
  state:Result["state"];
  mwms:number|null;
}

export interface SupplementSpanRequest {
  phase:string;
  from:number;
  to:number;
}

export interface SupplementRequest {
  schema:1;
  name:string;
  run:string;
  originalReport:{version:number;digest:string}|null;
  spans:SupplementSpanRequest[];
  files:string[];
}

export function supplementRequest(raw:unknown):SupplementRequest{
  const row=object(raw,["schema","name","run","originalReport","spans","files"]);
  check(row.schema===1,"supplement_schema",0,"补点申请版本须为 1");
  const name=label(row.name,0,120);
  const run=key(row.run);
  let originalReport:SupplementRequest["originalReport"]=null;
  if(row.originalReport!==null){
    const ref=object(row.originalReport,["version","digest"]);
    originalReport={version:number(ref.version,1,9999),digest:hex(ref.digest,0)};
  }
  const spans=row.spans===null?[]:list(row.spans,64).map(rawSpan=>{
    const item=object(rawSpan,["phase","from","to"]);
    const from=number(item.from,0,86_400_000);
    return {phase:key(item.phase),from,to:number(item.to,from+1,86_400_000)};
  });
  const files=list(row.files,64).map(value=>{
    check(typeof value==="string"&&value.trim().length>0&&value.length<=1024,
      "supplement_file",0,"补点来件路径须为非空文字");
    return value;
  });
  check(files.length>0,"supplement_files",0,"补点申请至少登记一个仪器缓存或对照来件");
  unique(files,value=>value,"supplement_file_repeat");
  return {schema:1,name,run,originalReport,spans,files};
}

export interface FileFailure {
  code:string;
  at:number;
  message:string;
}

interface ExcerptFile {
  entry:string;
  resolved:string;
  sha256:string;
  bytes:number;
  format:"tape"|"fragment"|null;
  transactions:Transaction[];
  fragment:Point[];
  error:FileFailure|null;
}

export interface SupplementFileReceipt {
  file:string;
  sha256:string;
  bytes:number;
  format:"tape"|"fragment"|null;
  transactions:number;
  points:number;
  error:FileFailure|null;
}

interface Observation {
  order:number;
  tick:number;
  mw:number;
  mc:number;
  source:Source;
  fileSha256:string;
  fileBytes:number;
  file:string;
  origin:"original"|"supplement";
}

interface RejectedView {
  scope:"transaction"|"point";
  file:string;
  run?:string;
  tick?:number;
  code:string;
  message:string;
  points:number;
}

export interface SourceRef {
  file:string;
  fileSha256:string;
  line:number;
  from:number;
  to:number;
  bodyTo:number;
  sha256:string;
}

export interface AdditionView {
  tick:number;
  mw:number;
  mc:number;
  source:SourceRef;
}

export interface DuplicateView {
  tick:number;
  mw:number;
  mc:number;
  source:SourceRef;
}

export interface ConflictGroup {
  mw:number;
  mc:number;
  readings:SourceRef[];
}

export interface ConflictView {
  tick:number;
  groups:ConflictGroup[];
}

export interface FrozenSpanView {
  phase:string;
  from:number;
  to:number;
  tick:number;
  reason:"same_tick_conflict";
  conflict:ConflictView;
}

export interface SpanIntervalView {
  from:number;
  to:number;
  mw:number;
  mc:number;
  leftMc:number|null;
  rightMc:number|null;
  intervalMwms:number;
  source:SourceRef;
}

export interface SupplementSpanView {
  phase:string;
  from:number;
  to:number;
  status:"filled"|"frozen"|"open";
  gap:number|null;
  left:{tick:number;source:SourceRef}|null;
  right:{tick:number;source:SourceRef}|null;
  addedTicks:number[];
  covered:number;
  required:number;
  intervals:SpanIntervalView[];
  noteCodes:string[];
}

export interface RecalculationView {
  state:Result["state"];
  mwms:number|null;
  rawPoints:number;
  acceptedPoints:number;
  phases:Result["phases"];
  notes:Result["notes"];
}

export interface RevisionView {
  schema:1;
  kind:"supplement_revision";
  version:2;
  run:string;
  basedOn:{version:number;digest:string};
  complete:true;
  state:Result["state"];
  mwms:number|null;
  acceptedPoints:number;
  phases:Array<{id:string;from:number;to:number;covered:number;mwms:number;cap:number}>;
  spans:SupplementSpanView[];
  frozen:FrozenSpanView[];
  notes:Result["notes"];
  digest:string;
}

export interface SupplementCase {
  schema:1;
  kind:"supplement_case";
  name:string;
  run:string;
  lab:string;
  registry:string;
  request:SupplementRequest;
  original:SupplementOriginalRef;
  files:SupplementFileReceipt[];
  spans:SupplementSpanView[];
  additions:AdditionView[];
  duplicates:DuplicateView[];
  conflicts:ConflictView[];
  frozen:FrozenSpanView[];
  rejected:RejectedView[];
  collected:boolean;
  complete:boolean;
  recalculation:RecalculationView;
  revision:RevisionView|null;
  digest:string;
}

export interface SupplementOptions {
  /** 申请 JSON 所在目录，用于解析申请中登记的相对路径 */
  baseDir?:string;
  /** CLI 以 --cache/--other 直接追加的片段路径 */
  extraFiles?:string[];
}

function failure(error:unknown):FileFailure{
  if(error instanceof Problem) return {code:error.code,at:error.at,message:error.message};
  return {code:"supplement_read",at:0,message:error instanceof Error?error.message:String(error)};
}

function toSourceRef(file:string,fileSha256:string,fileBytes:number,source:Source):SourceRef{
  return {file,fileSha256,line:source.line,from:source.from,to:source.to,bodyTo:source.bodyTo,sha256:source.sha256};
}

async function readExcerpt(entry:string,baseDir:string):Promise<ExcerptFile>{
  const resolved=isAbsolute(entry)?entry:resolve(baseDir,entry);
  let handle;
  try{
    handle=await safeOpen(resolved);
  }catch(error){
    if((error as NodeJS.ErrnoException).code==="ENOENT"){
      throw new Problem("supplement_file",0,"补点来件不存在："+entry);
    }
    throw error;
  }
  try{
    const before=await handle.stat();
    check(before.isFile()&&before.size<=maxFile,"supplement_size",0,"补点来件须为不超过容量的普通文件");
    const data=Buffer.alloc(before.size+1);
    let position=0;
    while(position<data.length){
      const {bytesRead}=await handle.read(data,position,data.length-position,position);
      if(!bytesRead) break;
      position+=bytesRead;
    }
    const after=await handle.stat();
    check(same(before,after,position),"supplement_changed",position,"读取补点来件期间文件发生变化");
    const buffer=data.subarray(0,position);
    const fileSha256=digest(buffer);
    const file:ExcerptFile={entry,resolved,sha256:fileSha256,bytes:position,format:null,transactions:[],fragment:[],error:null};

    const lines:Line[]=[];
    const reader=new LineReader();
    try{
      reader.push(buffer,line=>lines.push(line));
      reader.finish();
    }catch(error){
      file.error=failure(error);
      return file;
    }
    if(!lines.length){
      file.error={code:"empty_line",at:0,message:"补点来件没有任何记录"};
      return file;
    }
    const firstType=lines[0].body.split("\t")[0];
    if(firstType==="R"){
      const transactions:Transaction[]=[];
      const batches=new Batches(value=>transactions.push(value));
      try{
        for(const line of lines) batches.push(line);
        batches.finish(reader.position);
      }catch(error){
        file.error=failure(error);
        return file;
      }
      file.format="tape";
      file.transactions=transactions;
      return file;
    }
    if(firstType==="P"||firstType==="N"){
      const points:Point[]=[];
      try{
        for(const line of lines){
          const columns=line.body.split("\t");
          const [type,...data]=columns;
          if(type==="N"){
            check(columns.length===2,"columns",line.from,"备注行字段数量错误");
            continue;
          }
          check(type==="P","record_type",line.from,"缓存片段只允许 P 读数与 N 备注");
          check(columns.length===4,"columns",line.from,"记录字段数量错误");
          const [tickText,mwText,mcText]=data;
          const tick=decimal(tickText,0,86_400_000,line.from);
          const mw=decimal(mwText,0,2_000_000,line.from);
          const mc=decimal(mcText,-60_000,130_000,line.from);
          check(!points.length||tick>points.at(-1)!.tick,"point_sequence",line.from,"缓存片段刻度必须递增");
          points.push({tick,mw,mc,source:{from:line.from,to:line.to,bodyTo:line.bodyTo,line:line.line,sha256:line.sha256}});
        }
        check(points.length>0,"supplement_empty",lines[0].from,"缓存片段没有可补的读数");
      }catch(error){
        file.error=failure(error);
        return file;
      }
      file.format="fragment";
      file.fragment=points;
      return file;
    }
    file.error={code:"record_type",at:lines[0].from,message:"无法识别的补点来件开头："+firstType};
    return file;
  }finally{
    await handle.close();
  }
}

function headerIdentityCode(tx:Transaction,anchor:Header):string|null{
  const h=tx.header;
  if(h.run!==anchor.run) return "run_mismatch";
  if(h.bench!==anchor.bench) return "bench_mismatch";
  if(h.specimen!==anchor.specimen) return "sample_mismatch";
  if(h.protocol!==anchor.protocol) return "protocol_mismatch";
  if(h.meter!==anchor.meter) return "instrument_mismatch";
  if(h.started!==anchor.started) return "instrument_date";
  if(h.seq!==anchor.seq) return "sequence_mismatch";
  return null;
}

function calibrationDateCode(point:Point,anchor:Header,device:Assignment["device"]):string|null{
  const absolute=anchor.started+point.tick;
  if(absolute<device.validFrom||absolute>=device.validUntil) return "calibration_date";
  return null;
}

function phaseClips(lo:number,hi:number,method:Assignment["method"]){
  const clips:Array<{phase:string;from:number;to:number}>=[];
  let index=0;
  while(index<method.phases.length&&method.phases[index].to<=lo) index++;
  for(;index<method.phases.length&&method.phases[index].from<hi;index++){
    const from=Math.max(lo,method.phases[index].from);
    const to=Math.min(hi,method.phases[index].to);
    if(to>from) clips.push({phase:method.phases[index].id,from,to});
  }
  return clips;
}

function originalJudgment(input:Ingested,result:Result,cited:SupplementRequest["originalReport"]):SupplementOriginalRef{
  if(cited) return {version:cited.version,digest:cited.digest,tapeSha256:input.sha256,bytes:input.bytes,
    state:result.state,mwms:result.mwms};
  const basis=JSON.stringify({
    schema:"meter-review-judgment/v1",
    lab:input.ledger.registry.lab,
    registry:input.ledger.registry.fingerprint,
    tape:{bytes:input.bytes,sha256:input.sha256},
    run:result.header.run,
    header:result.header,
    state:result.state,
    mwms:result.mwms,
    phases:result.phases,
    notes:result.notes
  });
  return {version:1,digest:digest(basis),tapeSha256:input.sha256,bytes:input.bytes,
    state:result.state,mwms:result.mwms};
}

interface TickDecision {
  tick:number;
  kind:"base"|"added"|"conflict";
  value?:{mw:number;mc:number};
  chosen?:Observation;
  base?:Observation;
  duplicates:Observation[];
  conflict?:ConflictView;
}

/**
 * 办理一次补点：读取并核验片段、裁决同刻度读数、合并复算、判定收齐状态，
 * 生成带摘要的补点单据。原 Ingested 及其 Result 不会被修改。
 */
export async function supplement(input:Ingested,rawRequest:unknown,options:SupplementOptions={}):Promise<SupplementCase>{
  check(!input.error,"input_partial",input.parsed,"残缺的原来件不能办理补点");
  const request=supplementRequest(rawRequest);
  const result=input.ledger.result(request.run);
  check(result.state!=="void","supplement_void",0,"作废试验不能办理补点");
  const registry=input.ledger.registry;
  const assignment=registry.authenticate(result.header);
  const {method,device}=assignment;
  const baseDir=options.baseDir??process.cwd();
  const entries=[...request.files,...(options.extraFiles??[])];
  const uniqueEntries=[...new Set(entries)];

  const files:ExcerptFile[]=[];
  for(const entry of uniqueEntries) files.push(await readExcerpt(entry,baseDir));

  const rejected:RejectedView[]=[];
  const observations:Observation[]=[];
  let order=0;
  for(const point of result.points){
    observations.push({order:order++,tick:point.tick,mw:point.mw,mc:point.mc,source:point.source,
      fileSha256:input.sha256,fileBytes:input.bytes,file:"<original>",origin:"original"});
  }
  for(const file of files){
    if(file.error) continue;
    const acceptPoint=(point:Point,run?:string)=>{
      const dateCode=calibrationDateCode(point,result.header,device);
      if(dateCode){
        rejected.push({scope:"point",file:file.entry,run,tick:point.tick,code:dateCode,
          message:"读数时刻不在原仪器校准有效期内",points:1});
        return;
      }
      observations.push({order:order++,tick:point.tick,mw:point.mw,mc:point.mc,source:point.source,
        fileSha256:file.sha256,fileBytes:file.bytes,file:file.entry,origin:"supplement"});
    };
    if(file.format==="fragment"){
      for(const point of file.fragment) acceptPoint(point);
      continue;
    }
    for(const tx of file.transactions){
      const identityCode=headerIdentityCode(tx,result.header);
      if(identityCode){
        rejected.push({scope:"transaction",file:file.entry,run:tx.header.run,code:identityCode,
          message:"补点来件与原试验的仪器日期或样品身份核不上",points:tx.points.length});
        continue;
      }
      for(const point of tx.points) acceptPoint(point,tx.header.run);
    }
  }

  const byTick=new Map<number,{base?:Observation;candidates:Observation[]}>();
  for(const obs of observations){
    const bucket=byTick.get(obs.tick)??{candidates:[]};
    if(obs.origin==="original") bucket.base=obs;
    else bucket.candidates.push(obs);
    byTick.set(obs.tick,bucket);
  }

  const decisions=new Map<number,TickDecision>();
  const additions:AdditionView[]=[];
  const duplicates:DuplicateView[]=[];
  const conflicts:ConflictView[]=[];

  for(const [tick,bucket] of [...byTick.entries()].sort((a,b)=>a[0]-b[0])){
    const all=[...(bucket.base?[bucket.base]:[]),...bucket.candidates];
    const signatures=new Map<string,{mw:number;mc:number;readings:SourceRef[]}>();
    for(const obs of all){
      const key=obs.mw+"|"+obs.mc;
      const group=signatures.get(key)??{mw:obs.mw,mc:obs.mc,readings:[]};
      group.readings.push(toSourceRef(obs.file,obs.fileSha256,obs.fileBytes,obs.source));
      signatures.set(key,group);
    }
    if(signatures.size>1){
      const conflict:ConflictView={tick,groups:[...signatures.values()].sort((a,b)=>
        a.readings[0].fileSha256<b.readings[0].fileSha256?-1:1)};
      conflicts.push(conflict);
      decisions.set(tick,{tick,kind:"conflict",duplicates:[],conflict});
      continue;
    }
    const value=[...signatures.values()][0];
    if(bucket.base){
      const dupes=bucket.candidates;
      for(const obs of dupes){
        duplicates.push({tick,mw:obs.mw,mc:obs.mc,
          source:toSourceRef(obs.file,obs.fileSha256,obs.fileBytes,obs.source)});
      }
      decisions.set(tick,{tick,kind:"base",value:{mw:value.mw,mc:value.mc},base:bucket.base,duplicates:dupes});
      continue;
    }
    const chosen=bucket.candidates.reduce((a,b)=>a.order<=b.order?a:b);
    const dupes=bucket.candidates.filter(obs=>obs.order!==chosen.order);
    additions.push({tick,mw:chosen.mw,mc:chosen.mc,
      source:toSourceRef(chosen.file,chosen.fileSha256,chosen.fileBytes,chosen.source)});
    for(const obs of dupes){
      duplicates.push({tick,mw:obs.mw,mc:obs.mc,
        source:toSourceRef(obs.file,obs.fileSha256,obs.fileBytes,obs.source)});
    }
    decisions.set(tick,{tick,kind:"added",value:{mw:chosen.mw,mc:chosen.mc},chosen,duplicates:dupes});
  }

  const merged:Point[]=[];
  const provenance=new Map<Source,SourceRef>();
  const originalRefFor=(source:Source):SourceRef=>
    toSourceRef("<original>",input.sha256,input.bytes,source);
  for(const point of result.points){
    if(decisions.get(point.tick)?.kind==="conflict") continue;
    merged.push({tick:point.tick,mw:point.mw,mc:point.mc,source:point.source});
    provenance.set(point.source,originalRefFor(point.source));
  }
  for(const decision of decisions.values()){
    if(decision.kind!=="added"||!decision.chosen) continue;
    const chosen=decision.chosen;
    const mergedPoint:Point={tick:decision.tick,mw:chosen.mw,mc:chosen.mc,source:chosen.source};
    merged.push(mergedPoint);
    provenance.set(chosen.source,toSourceRef(chosen.file,chosen.fileSha256,chosen.fileBytes,chosen.source));
  }
  merged.sort((a,b)=>a.tick-b.tick);

  const evaluation=evaluatePoints(result.header,merged,registry);

  const confirmedTicks=merged.map(point=>point.tick).sort((a,b)=>a-b);
  const frozen:FrozenSpanView[]=[];
  for(const conflict of conflicts){
    const tick=conflict.tick;
    const leftTick=confirmedTicks.filter(t=>t<tick).at(-1);
    const rightTick=confirmedTicks.filter(t=>t>tick)[0];
    const lo=leftTick??method.phases[0].from;
    const hi=rightTick??method.phases.at(-1)!.to;
    for(const clip of phaseClips(lo,hi,method)){
      frozen.push({...clip,tick,reason:"same_tick_conflict",conflict});
    }
  }

  // 被补跨度：申请指定时以申请为准，否则取原试验校准后相邻读数中超过 maxGap 的对。
  interface Seed extends SupplementSpanRequest {
    gap:number|null;
    leftTick:number|null;rightTick:number|null;
    leftSource:Source|null;rightSource:Source|null;
  }
  let seeds:Seed[]=[];
  if(request.spans.length){
    for(const requested of request.spans){
      const phase=method.phases.find(p=>p.id===requested.phase);
      check(phase&&phase.from<=requested.from&&requested.to<=phase.to,
        "supplement_span",0,"申请的被补跨度不在协议阶段内");
      seeds.push({...requested,gap:null,leftTick:null,rightTick:null,leftSource:null,rightSource:null});
    }
  }else{
    const originalCal=calibrate({header:result.header,points:result.points},assignment);
    const values=originalCal.values;
    for(let i=1;i<values.length;i++){
      const lhs=values[i-1];
      const rhs=values[i];
      if(rhs.tick-lhs.tick<=method.maxGap) continue;
      for(const clip of phaseClips(lhs.tick,rhs.tick,method)){
        seeds.push({...clip,gap:rhs.tick-lhs.tick,leftTick:lhs.tick,rightTick:rhs.tick,
          leftSource:lhs.source,rightSource:rhs.source});
      }
    }
  }

  const mcAt=(tick:number):number|null=>merged.find(p=>p.tick===tick)?.mc??null;
  const spanViews:SupplementSpanView[]=seeds.map(seed=>{
    const phaseResult=evaluation.phases.find(p=>p.id===seed.phase);
    check(phaseResult,"supplement_phase",0,"复算结果缺少阶段 "+seed.phase);
    const intervals:SpanIntervalView[]=phaseResult.intervals
      .filter(row=>row.from<seed.to&&row.to>seed.from)
      .map(row=>({from:row.from,to:row.to,mw:row.mw,mc:row.mc,
        leftMc:mcAt(row.from),rightMc:mcAt(row.to),intervalMwms:row.intervalMwms,
        source:provenance.get(row.source)??toSourceRef("<merged>",input.sha256,input.bytes,row.source)}));
    const covered=intervals.reduce((total,row)=>{
      const a=Math.max(row.from,seed.from);
      const b=Math.min(row.to,seed.to);
      return total+Math.max(0,b-a);
    },0);
    const required=seed.to-seed.from;
    const frozenHere=frozen.some(f=>f.phase===seed.phase&&f.from<seed.to&&f.to>seed.from);
    const status:SupplementSpanView["status"]=frozenHere?"frozen":covered>=required?"filled":"open";
    const noteCodes=[...new Set(evaluation.notes
      .filter(note=>note.tick!==null&&note.tick>=seed.from&&note.tick<=seed.to)
      .map(note=>note.code))];
    const addedTicks=additions.filter(a=>a.tick>=seed.from&&a.tick<=seed.to).map(a=>a.tick)
      .sort((a,b)=>a-b);
    const refOf=(source:Source|null)=>source?toSourceRef("<original>",input.sha256,input.bytes,source):null;
    return {phase:seed.phase,from:seed.from,to:seed.to,status,gap:seed.gap,
      left:seed.leftSource?{tick:seed.leftTick!,source:refOf(seed.leftSource)!}:null,
      right:seed.rightSource?{tick:seed.rightTick!,source:refOf(seed.rightSource)!}:null,
      addedTicks,covered,required,intervals,noteCodes};
  });

  const freezeNotes:Result["notes"]=frozen.map(item=>({
    code:"frozen_span",at:item.conflict.groups[0]?.readings[0]?.from??0,tick:item.tick,
    message:"同刻度存在不同数值且无法确认，相关跨度只冻结不计量"}));
  const notes=[...evaluation.notes,...freezeNotes];
  const state:Result["state"]=notes.some(note=>note.code!=="total_limit"&&note.code!=="phase_limit")?
    "needs_review":notes.length?"over_limit":"eligible";
  const recalculation:RecalculationView={state,mwms:evaluation.mwms,rawPoints:evaluation.rawPoints,
    acceptedPoints:evaluation.acceptedPoints,phases:evaluation.phases,notes};

  const collected=files.length>0&&files.every(file=>file.error===null);
  const complete=collected&&spanViews.every(span=>span.status==="filled"||span.status==="frozen");
  const original=originalJudgment(input,result,request.originalReport);

  let revision:RevisionView|null=null;
  if(complete){
    const body={schema:1 as const,kind:"supplement_revision" as const,version:2 as const,
      run:request.run,name:request.name,basedOn:{version:original.version,digest:original.digest},
      complete:true as const,state,mwms:evaluation.mwms,acceptedPoints:evaluation.acceptedPoints,
      phases:evaluation.phases.map(p=>({id:p.id,from:p.from,to:p.to,covered:p.covered,
        mwms:p.mwms,cap:p.cap})),
      spans:spanViews,frozen,notes};
    revision={...body,digest:digest(JSON.stringify(body))};
  }

  const fileViews:SupplementFileReceipt[]=files.map(file=>({file:file.entry,sha256:file.sha256,
    bytes:file.bytes,format:file.format,transactions:file.transactions.length,
    points:file.format==="fragment"?file.fragment.length:file.transactions.reduce((n,tx)=>n+tx.points.length,0),
    error:file.error}));

  const body={schema:1 as const,kind:"supplement_case" as const,name:request.name,run:request.run,
    lab:registry.lab,registry:registry.fingerprint,request,original,files:fileViews,spans:spanViews,
    additions,duplicates,conflicts,frozen,rejected,collected,complete,recalculation,revision};
  return {...body,digest:digest(JSON.stringify(body))};
}

const caseKeys=["schema","kind","name","run","lab","registry","request","original","files","spans",
  "additions","duplicates","conflicts","frozen","rejected","collected","complete","recalculation",
  "revision","digest"];

export async function verifySupplement(input:Ingested,rawCase:unknown,rawRequest?:unknown,
  options:SupplementOptions={}):Promise<{verified:true;run:string;complete:boolean;state:Result["state"];digest:string}>{
  const saved=object(rawCase,caseKeys);
  check(saved.schema===1&&saved.kind==="supplement_case","supplement_case",0,"不是补点复算单据");
  const rebuilt=await supplement(input,rawRequest??saved.request,options);
  check(rebuilt.digest===saved.digest,"supplement_proof",0,"补点单据摘要不能由原登记与补点材料复算");
  check(JSON.stringify(rebuilt)===JSON.stringify(rawCase),"supplement_proof",0,"补点复算结果与已签单据不一致");
  return {verified:true,run:rebuilt.run,complete:rebuilt.complete,
    state:rebuilt.revision?.state??rebuilt.recalculation.state,digest:rebuilt.digest};
}

// 同一办理流程的语义别名，便于按“复核/受理/签发补点”等不同入口调用。
export const reviewSupplement=supplement;
export const handleSupplement=supplement;
export const processSupplement=supplement;
export const assessSupplement=supplement;
export const publishSupplement=supplement;
export const verifySupplementCase=verifySupplement;
