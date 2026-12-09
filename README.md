# 家电耗能试验复核站

使用完全合成的仪表和协议，复核两个连续阶段的采样覆盖及耗能，区分可接受、超限、待复核与作废试验。项目不是实际产品认证标准。

## 运行

Node.js 22，先准备锁定依赖。编译使用 `npm run build`，验证使用 `npm test` 和 `npm run acceptance`。运行 `node dist/src/cli.js --help` 可查看入口。登记和来件合成例子见 tests/fixture.ts，`convert` 将结构化数组生成正式来件，`intake` 查询收件与错误，`test` 查看各阶段，`publish` 和 `verify` 签发与复算。每行使用 UTF-8、LF 或 CRLF，字段以制表符分隔，单行上限 4096 字节，文件上限 32 MiB。

- R：试验号、台位、样机、协议、仪表、开始绝对毫秒、台位试验序号。
- P：从试验开始的毫秒、原始毫瓦、千分之一摄氏度。
- N：备注文字。
- C 或 V：试验号、P 行个数、R/P/N 行正文逐条以 LF 规范化后计算的 SHA-256。C 办结，V 作废。没有完整结束行的试验不登记。

每台位从序号 1 起连贯登记，同试验号的相同语义转为重复收件，不重复累计。每个阶段的电量按有效相邻两点间的左端校准功率及实际区间长度累计。温度区间两端都须满足，不能跨越无效读数或超出最大采样间隔。功率与校准使用整数毫瓦，电量为毫瓦乘以毫秒。所有计算按当前合成协议，不使用现实法定限值。原文范围是原始文件中从零计的半开区间。报告依赖签发时的登记和原文件，复算使用同一份材料。摘要用于数据一致性检查，不是身份签名。

## 补点办理（指向原试验，保留旧判断）

原试验因相邻采样跨度超过协议 `maxGap`（或端点温度不满足）而处于 `needs_review` 时，值班员可用原仪器缓存的中间片段办理补点，不必重读整个旧试验。

- 申请文件（`supplementRequest`，严格字段）：`{schema:1,name,run,originalReport:null|{version,digest},spans:null|[{phase,from,to}],files:[片段路径...]}`。`run` 指向已登记的原试验；`files` 是缓存片段或对照文件，路径相对申请文件目录或为绝对路径。片段可以是正式 R/P/N/C 来件，也可以是只含 `P`（可含 `N`）的裸缓存片段；两种形式都保留每行的字节坐标与 SHA-256。
- 入口：`node dist/src/cli.js supplement --registry 登记.json --input 原来件.log --request 补点申请.json [--cache 片段.log] [--other 对照文件.log] [--output 补点单据.json]`；`supplement-verify --request 申请.json --case 单据.json` 逐字节复算。库入口为 `src/office/supplement.ts` 的 `supplement(input,request)` 与 `verifySupplement(input,case)`（`reviewSupplement`、`handleSupplement`、`processSupplement`、`publishSupplement` 等同义别名；CLI 另有 `backfill`/`backfill-verify` 同义命令；`src/lab/supplement.ts` 重新导出）。
- 准入门：补点读数必须与原试验同号且台位、样机（样品身份）、协议、仪表（原仪器）、开始绝对日期、台位序号一致；读数绝对时刻 `started+tick` 必须落在该仪表登记的校准有效期内。不满足的事务或读数记入 `rejected`，不参与合并。
- 裁决：同刻度所有读数数值一致时，若原试验已有该刻度则外来同值点只记 `duplicates`，覆盖不增加；若原试验缺该刻度，则取最早来源的读数作为 `additions`，其余同值点记重复。同刻度出现不同数值且无法确认取舍时记 `conflicts`，该刻度不并入复算，只把受其影响、以相邻确认读数（或阶段边界）为界的跨度记为 `frozen`（附 `frozen_span` 备注），不冻结无关阶段。
- 复算：合并后的读数走与正式受理完全相同的 `evaluatePoints`（校准、隔无效点、`maxGap` 与两端温度规则），输出 `spans`（被补跨度及其 `filled/frozen/open` 状态、有效区间、两端温度、依据来源）、`recalculation`（各阶段区间、电量、备注与状态）以及每条补点的 `SourceRef`（文件摘要、行号、字节范围、行摘要——当时真实来源）和 `original`（原报告/旧判断的版本号与摘要、原来件摘要、原状态与电量）。
- 收齐闸门：所有申请来件完整解析且每个被补跨度都有 `filled` 或 `frozen` 处置时 `complete=true`，单据才含版本 `version:2` 的 `revision`（其 `basedOn` 指向 `original` 版本与摘要），当前复核结论才允许改变；否则 `revision=null`，原 `Result` 与旧判断原样保留，只给出复算底稿。冲突冻结也算一种完整处置：结论可更新为仍需复核，但仅相关跨度不计覆盖，未受影响阶段（如稳态段）继续按原规则有效。
- 单据含自身 `digest`（对除摘要外的规范 JSON 取 SHA-256）；`supplement-verify` 用同一份原登记、原来件与补点材料重算并比对，篡改任意数值或来源都会以 `supplement_proof` 拒绝。补点复算直接使用已受理原试验的解析结果与来源坐标，不需要再次读取所有旧来件正文。
