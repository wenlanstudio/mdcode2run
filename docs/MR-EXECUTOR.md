# 通用 MapReduce 执行器架构（四档提交粒度）

> 状态：**设计草案**（2026-11-12）。本轮只产出设计，未改任何产品代码。
> 关联：`wenlan/samples/mrjob/README.md`（L1 标本）、`./FRONTMATTER.md`（front-matter 与配置优先级）、
> `../FENCE.md`（通用块级 `expect=` 断言）、
> `../../wenshu-server/docs/TEACHING-SPEC.md`（断言词汇与判分姿态）、
> `../../wenlan/docs/design/course-workspace-design.md`（`code/` 章工作目录与本地判）。
>
> 目标：一份**不认识具体题目**的执行器，能验任意学生写的 MapReduce 代码，后续接进文览。
> 本文回答「四档粒度全做时，项目该怎么分模块」。

---

## 1. 两条正交轴（首要结构决策）

| 轴 | 取值 | 由谁分派 | 产物 |
|---|---|---|---|
| A · 代码粒度 `scaffold` | `body` / `method` / `class` / `project` | `scaffolds/index.js` | 一组完整 `.java` |
| B · 执行后端 `mode` | `unit` / `local` / `yarn` | `backend/index.js` | 一次运行的观测数据 |

**两轴必须独立分派，绝不写成 4×3 = 12 个分支**。`execute()` 只做一次线性编排：
`spec → 收源码 → scaffolds[spec.scaffold] → validate → workdir → build → backend[spec.mode] → observe → asserts → RunReport`。
新增一档粒度或新增一个后端，都只加一个模块，不碰其它模块。

第三条轴 `judge ∈ {local, server}` 属于教学层（TEACHING-SPEC），**不进执行器**。

`scaffold` 是**判分契约**不是讲义标注：通用引擎里片段/程序由写法表达（裸块 vs `file=`，
DESIGN §5），粒度不进围栏；只有题目按档收学生代码、需要分派织入时 scaffold 才出现。
通用块级轻量断言另见 `FENCE §4 expect=`（stdout 包含 / 文件存在 / 文件内容包含）——
本执行器的 `asserts[]` 是判分专用重型断言，两者互补不重叠。

---

## 2. 在现有引擎里的落位：不另起炉灶

`lib/index.js` 已是四层架构（Runner → 语言模块 → 编排 → 门面），并有稳定结果契约
`{ok, kind, stdout, text, error, rows?, images?, session?, job?}`、events、journal/trace、
preset 六层配置、以及 `kind:"job"` 的异步长作业契约。MapReduce 执行器应作为**新的语言族 `hadoop`**
注册进 `LANGUAGES`，复用这一切，而不是另写一套引擎。

需要新增的两处引擎能力：

1. ~~`LANGUAGES.hadoop = require("./languages/hadoop")`~~ —— **M5 修订（2026-11-13）：体裁检测取代
   lang 路由**。mr 文档的块 lang 仍是 `java`（`java map` 片段），按 lang 认族必撞 jshell——
   改为 front-matter 体裁检测：`parse()` 见 `mr-job:` 段即 `kind: "mr"`；**体裁是加法不是减法**，
   只有管线自营块（stage 片段 + job 提交块，`mrOwned`）收口到 runDocument，普通
   bash/java/tunnel 块照旧可执行——Hadoop 讲义本来就是混合体（hdfs 命令走 bash、java 基础
   走 jshell、片段归作业）。`jobSpecOf` 的 fail-closed 同步收窄到被消费块（stage/file）：
   普通块的问题（含主引擎的 `expect=`）不拦作业，各管各的辖区。
2. **门面 `runDocument(md, opts)`** —— 解决粒度错配。引擎现状是「一个围栏块 = 一次 `run(ctx)`」，
   而 mrjob 是「一篇文档 = 一个作业」。识别到 front-matter 的 `mr-job:` 段时，宿主把 ▶
   渲染成「运行整份作业」并调 `runDocument()`；块级 `run(ctx)` 仍保留给普通 jshell 块和
   未来的单块逻辑档。`runDocument` 委托 `lib/mr` 的 `runDoc`（薄门面），RunReport 原样过墙
   （宿主直接渲染 diagnostics/asserts/job），started/chunk/done 事件照发（family="hadoop"）。

`lib/mr/` 是 hadoop 族的**内部子系统**，引擎其它部分不直接引用它。

**框架族的边界（2026-11-13 裁决）**：本执行器是 **hadoop 族**的形状——scaffolds/validate/backend
的词汇（Mapper 签名、`@Override`、LocalJobRunner）不可迁移。python 系框架（PySpark/PyFlink）
**不走本执行器**：学生代码就是几行变换链，主引擎的 setup 档 + 会话 + `expect=@` 文件断言
已经覆盖；需要新执行器的是 Scala Spark 这类自带构建链的族——届时**新增平行族** `lib/spark/`
（复用 JobSpec/RunReport 骨架、runDocument 门面与断言哲学），不碰 `lib/mr/`。为此 M0 契约
守三个口子：specVersion 可升、asserts kind 集合随版本扩展（当前未知 kind 仍报 problem，
不静默）、stage 用通用命名（build/submit/assert，非 javac/beeline 之类工具名）。

---

## 3. 目录结构

```
mdcode2run/
├─ lib/
│  ├─ index.js                    # +LANGUAGES.hadoop、+runDocument 门面（其余不动）
│  ├─ languages/
│  │  ├─ java.js                 # 不动：jshell 代码块，JDK17
│  │  └─ hadoop.js               # 新增：语言族适配器（薄，只做接口翻译）
│  ├─ runners/
│  │  └─ hadoop.js               # 新增：块级入口 → mr.execute()
│  └─ mr/                        # 新增：执行器核心
│     ├─ index.js                # execute(spec, ctx)：唯一的阶段编排入口
│     ├─ spec.js                 # JobSpec 解析 / 校验 / 默认值 / 兼容旧 mr-job:
│     ├─ collect.js              # 从 md 围栏或目录收集学生源码与 fixtures
│     ├─ scaffolds/
│     │  ├─ index.js             # 注册表 + 按 scaffold 分派
│     │  ├─ skeleton.js          # 共用：类壳 / import / Driver 生成
│     │  ├─ body.js              # L1：函数体（现有 sample/mrjob/weave.js 搬入）
│     │  ├─ method.js            # L2：完整方法
│     │  ├─ class.js             # L3：完整类
│     │  ├─ project.js           # L4：完整工程
│     │  └─ remap.js             # lineMap + javac 诊断回映到学生行号
│     ├─ validate/
│     │  ├─ index.js             # 按 scaffold 选校验器
│     │  ├─ signature.js         # L2：方法名 / 形参类型 / @Override
│     │  └─ class-shape.js       # L3：类名 / extends / 泛型；L4：主类探测
│     ├─ env.js                  # 单基线环境解析、空格路径、hermetic conf
│     ├─ workdir.js              # .mdjob/ 沙箱、清理、进程树 kill
│     ├─ build.js                # javac / jar，classpath 白名单
│     ├─ backend/
│     │  ├─ index.js             # 按 mode 分派
│     │  ├─ unit.js              # A：MapContextImpl / ReduceContextImpl stub 直调
│     │  ├─ local.js             # B：java -cp 主类，LocalJobRunner（现有 submit 段）
│     │  └─ yarn.js              # C：yarn jar（预留；复用引擎 kind:"job" 契约）
│     ├─ observe.js              # stdout/stderr / counters / part-r-* / 耗时
│     ├─ asserts/
│     │  ├─ index.js             # 逐条执行 + 结果收集
│     │  ├─ match-output.js      # 主证据：真实输出比对
│     │  ├─ counter.js          # counter 断言
│     │  ├─ check-file.js        # 产物存在性
│     │  └─ static-rule.js       # 禁用 API 等（check-code 降级到此）
│     ├─ steps.js               # P1：step 单元归组（不定序）+ 按 trace 序聚 RunReport.steps
│     ├─ todo.js                # P1：TODO 占位回填 + 实验报告拼装（仅 project 档）
│     ├─ requires.js            # P1：骨架依赖前置检查（class= / file=）
│     ├─ guard.js               # P1：提前做守卫两形态 + 通过判定事实组合
│     └─ report.js              # RunReport 构造 + 诊断分类
├─ sample/mrjob/                # 降级为「L1 标本 + 回归语料」
│  ├─ cli.js                    # 改薄壳：调 lib/mr.execute()
│  └─ test.js                   # 保留为 M1 的行为回归
└─ test/
   ├─ mr-spec.test.js
   ├─ mr-scaffold-{body,method,class,project}.test.js
   ├─ mr-validate.test.js
   ├─ mr-remap.test.js
   └─ mr-e2e.test.js            # 真实 Hadoop 门控（沿用 MDX_MRRUN=1）
```

---

## 4. 三个稳定契约

### 4.1 `JobSpec`（唯一输入）

```js
{
  specVersion: 1,
  id: "wordcount-basic",
  scaffold: "body",              // body | method | class | project；缺省 body（旧讲义零迁移）
  mode: "local",                 // unit | local | yarn；缺省 local
  job: {                         // scaffold !== project 时骨架所需
    name: "WordCount",
    types: { in: [...], "map-out": [...], out: [...] },
    combine: "reduce", input: "data/bigdata.txt", output: "out/wordcount",
    jar: "wc.jar", imports: [], classpath: "",
    mainClass: "",               // 仅 project 档；可省——validate 主类探测（§5 L4）
    projectDir: ""               // 仅 project 档必填：相对讲义目录；新布局 md 在 doc/ ⇒ "../code"
  },
  sources:  [ { role: "map", code: "...", file?: "src/WordCountMapper.java" } ],
  fixtures: [ { path: "data/bigdata.txt", content: "..." } ],
  golden:   { path: "out/wordcount/part-r-00000", content: "...", compare: "sorted-lines" },
  asserts:  [ { kind: "match-output", ... }, { kind: "counter", name: "MAP_OUTPUT_RECORDS", gte: 1 } ],
  limits:   { timeoutMs: 20000, maxOutputBytes: 1048576 }
}
```

`spec.js` 负责把旧的 `mr-job:` front-matter 与 TEACHING-SPEC 的载荷围栏**归一成同一份 JobSpec**；
未知键一律报 problem，不静默忽略（沿用 mrjob 的无歧义原则）。fm 顶层的 `scaffold:` / `mode:`
直通档位与后端（缺省 body/local——旧讲义零迁移）；`job.projectDir` 声明学生工程目录
（project 档目录外置，2026-11-13 裁决：工程不进 md）。**基准是讲义所在目录 `docDir`**：
课程工作区新布局里讲义在 `{course}/doc/`、工程是同级那一个 `{course}/code/`，故写
`projectDir: ../code`（`lib/mr/index.js` 的 `path.resolve(docDir, projectDir)`）；
`fillTodos()` / `checkRequires()` 共用该基准。注意 `requires: [file=…]` 的基准是
**工程目录**（写 `file=pom.xml`），两者别混。

`types` 按 scaffold 定必填集：body/method **必填**——骨架生成的依据与签名校验的基准，学生
片段里没有类型信息可推断；class 档类型已在学生代码里，可回读弱化为可选；project 档不收。
`types.in` 默认 `LongWritable, Text`（TextInputFormat 标准位），教师真正要写的只有
`map-out`/`out` 两个题目相关的槽位。它是黑板数据流图的机器可读版，一文档声明一次。

### 4.2 `WovenSources`（适配器的统一输出，也是唯一的接缝）

```js
{
  ok: true,
  files: { "WordCountMapper.java": { code, lineMap }, ... },  // 完整源码，键 = 文件名
  jar, mainClass, input, output, classpath,
  problems: []
}
```

**刻意与现有 `sample/mrjob/weave.js` 的返回同形**——`run.js` 的编译 / jar / 提交段
只消费 `{files, jar, mainClass, input, output, classpath}`，因此搬到 `build.js` / `backend/local.js`
时可原样复制，M1 的行为回归有保障。

### 4.3 `RunReport`（唯一输出）

```js
{
  specVersion: 1, id, scaffold, mode,
  ok, stage,                    // spec|collect|scaffold|validate|build|submit|assert
  diagnostics: [ { level, kind, message, file?, line?, studentLine? } ],
  asserts: [ { kind, passed, expected, actual } ],
  job: { counters, durationMs, outputFiles, bytes, code, stdout, stderr },
  artifacts: { workdir, sources, jar, output },
  steps: [ {                       // P1：按教师录制 trace 序，不按 `<!--step-->` 文档序
    stepId, name, point, blockLines[], todoLines[], asserts[],
    executed, outputSummary: { runs, okCount, lastTs }
  } ]
}
```

`job` 的 `code/stdout/stderr` 是 local 后端的进程观测（cli 要用），M4 observe 收口时
与 counters 一并规范化；`counters` 在 M1 恒为 `{}`。

`steps` 由门面在 `runDocument` 返回前合成（读 `traceEntries()` + `parseSteps(md)`）：
顺序只来自教师录制 trace，同一 step 重复执行记进 `runs` 不复制成两条，trace 里还没
出现的 step 补位在尾部（`executed:false`）供教学层列灰锁。`executed` 只查有没有
`ok:true` 的执行记录，**不校验 hash / 不比对源码**（学生版是派生剥离版）。
`step.point` 是讲义里的分值载体，不是得分；`asserts[]` 的 step 归因由宿主传
`assertsByStep`，fm asserts 没有正文行号时一律留在报告顶层，绝不按位置硬分配。

**只报事实，不算分**。`score` / 得分 / 竞答公式全归教学层（TEACHING-SPEC §四）。
任何阶段失败都返回 RunReport（用 `stage` 指明死在哪），不抛异常——与引擎「失败走契约」铁律一致。

---

## 5. 四档适配器职责

| 档 | 学生提交 | 适配器动作 | 必做校验 | lineMap |
|---|---|---|---|---|
| `body` | ` ```java map ` 等方法体语句 | `skeleton.js` 生成类壳 + 签名 + import + Driver，片段嵌入方法体 | 片段必需且唯一、`types` 形状、角色冲突 | 逐行完整 |
| `method` | 完整 `protected void map(...)` | 生成类壳 + import + Driver，整段方法嵌入类体 | 方法名、形参类型与 `types` 一致、返回 `void`、**`@Override` 必须存在** | 方法级 |
| `class` | 完整 `public class XxxMapper extends Mapper<...>` | 校验形状，可选补 import，生成 Driver | 类名 = `{name}Mapper` / `{name}Reducer`、`extends`、泛型四元组、禁 `package` | 文件级 |
| `project` | 完整工程（含 Driver），**目录外置**：`projectDir` 相对讲义目录（新布局写 `../code`），工程不进 md | **零织入**：collectProjectDir 收 .java，文件按相对路径原样落 src/ | 主类存在（探测或 `mainClass` 显式）、路径不逃逸、输入/输出由 argv 传入 | 无（javac 诊断即学生行号，不经 remap） |

三个必须写进校验器的坑：

- **L2 签名陷阱**：学生漏写 `@Override` 且签名写错时，javac 会把它当新方法放行，
  Job 调用父类默认 `map` → 编译通过、输出为空。`signature.js` 必须显式比对，不能只靠编译器。
- **L3 类名契约**：Driver 由骨架生成时靠约定名引用 Mapper/Reducer，类名不符就装配不上。
- **L4 主类探测**：扫 `public static void main`，或由 `spec.job.mainClass` 显式声明；
  `run.js` 现有的 `java -cp ... <MainClass> <in> <out>` 传参方式天然兼容。

静态校验用轻量源码探针（正则 + 编译兜底），**不引入 Java parser**：错误定位靠 `lineMap` 回映，
最终正确性交给 javac 与真实输出。

---

## 6. 一次执行的阶段机

```
md / 目录
  → spec.js        解析 + 默认值 + 兼容旧 mr-job:
  → collect.js     收学生源码与 fixtures
  → scaffolds[]    按 scaffold 归一成 WovenSources
  → validate[]     按 scaffold 静态校验（失败早退，RunReport.stage=validate）
  → workdir.js     建 .mdjob/ 沙箱、物化 fixtures、写 hermetic core-site.xml
  → build.js       javac → jar（失败经 remap 回映成学生行号）
  → backend[]      按 mode 运行；流式日志、超时、进程树 kill
  → observe.js     采集退出码 / stdout / stderr / counters / part-r-* / 耗时
  → asserts[]      逐条执行断言（主证据 = match-output + counters）
  → report.js      RunReport
```

`observe` 与 `asserts` 分离：执行器只负责「看到什么」，判分规则是数据（`spec.asserts`）。

---

## 7. 环境与配置（复用已踩过的坑）

`env.js` 收拢 `sample/mrjob/run.js` 里已验证的全部 Windows 适配，不要在别的模块里重写：

- **单一基线（2026-11-14 用户裁决）**：JDK 17 + Hadoop 3.1.3，`HADOOP_HOME` 固定指
  `D:\bigdata\hadoop\hadoop-3.1.3`；这份发行版自带 `bin/winutils.exe` / `hadoop.dll`
  与完整 `share/hadoop`，**不再维护两个 JDK、两个 Hadoop**，也不再需要
  `MDX_WINUTILS_HOME`。`jdkOf` 读 `MDX_JDK_HOME → JAVA_HOME`，`hadoopHomeOf` 读
  `MDX_HADOOP_HOME → HADOOP_HOME`，`nativeHomeOf` 在 3.1.3 的 bin 里直接命中 winutils。
  三个 `MDX_*` 是**遗留逃生口，已规划退役**（2026-11-17）：正确入口是宿主（文览）
  设置面板把 JDK / Hadoop 路径经 `opts.jdkHome` / `opts.hadoopHome` 注入，或走通用
  java 模块的「文档 → 引擎 config → 系统变量」链；`MDX_*` 只在宿主未传 override 时
  兜底，文览面板上线后移除。日常不设。
- **环境变量刷新**：Windows 改 `JAVA_HOME` / `HADOOP_HOME` 后，已启动的进程仍读到旧值；
  标本 `ready/run.cmd` 在脚本内钉死单基线，可直接跑，不必重启宿主。
- **空格路径**：子进程环境里改写为无空格运行时路径，不改机器全局。
- **hermetic 配置**：`hadoop.tmp.dir` / staging / local 全部钉进带盘符的作业目录，
  必须写 `core-site.xml` 前置进 classpath（`-D` 对 Hadoop 配置键无效）。
- **提交方式**：绕开 `hadoop.cmd`，用 `java -cp conf;classes;jars <MainClass> in out`；
  `java.library.path` 指向原生 bin。
- **进程回收**：超时用 `taskkill /T /F` 杀整棵树；**每次运行开全新沙箱目录**
  `.mdjob/r-<时间戳>-<随机>/`（旧运行目录 best-effort 回收，保留最近 3 个）——Windows 上
  被删目录遇未释放句柄会进入 delete-pending（杀软/资源管理器/索引器读过即可能），
  只能重启恢复，「删旧建新」对重跑不成立（M5c 真机验收发现的缺陷）。
- **不让学生交 pom**：`project` 档的依赖仍由引擎白名单给，只收 `.java`（否则等于交了任意命令执行入口）。

配置优先级沿用引擎六层 `tech < course < doc(front-matter) < chapter < block < engine`；
文档层用 `code-exec.hadoop.*` 或 `mr-job:` 段，秘密只在 engine 层。

---

## 8. 与文览 / 文枢的接线

- 讲义带 `mr-job:` 段 → 体裁 `kind:"mr"`（fences.js 检测）：块级 ▶ 只对管线自营块收口，
  整份作业走 `runDocument()`；普通 bash/java 块照旧走块级 `run()`（M5 修订，见 §2）。
- 运行沙箱 = 讲义目录 `.mdjob/r-<时间戳>-<随机>/`（每次运行全新，§7）；学生工程是
  `{projectsRoot}/{course}/code/` 这**一个** Maven 工程（`code/` 下直接放 `pom.xml` /
  `src/main/java/…`，不再按工程名分目录；D12 2026-11-13 修订，见
  `course-workspace-design.md`）。讲义在 `{course}/doc/`，故 `projectDir: ../code`
  相对讲义目录解析——教学层零改动。单一工程才能让实验 1 建的骨架在实验 2+ 被
  `requires` 精确检查到。2026-11-14 评估过 `docs/{用途}/` 分子目录布局并否决：
  `badProjectDir` 的单层 `../` 是防越界安全边界（两层 `../../code` 实测被拒，
  lab/pdir-verify 沙箱），目录维持平铺（course-workspace-design D14）。
- `judge=local`（实验 / 实训，purpose 2/6）→ 按 `t_step_record` 申报；服务端只收 RunReport 摘要与
  限长证据，**不跑学生代码**。
- 结果卡回填 / 「映 · 览」投屏 / ws 实时反馈由宿主消费 RunReport；执行器不碰 DOM（引擎铁律）。
- 长作业（yarn / 班级批量）返回 `kind:"job"` 的 `{id, stop, done}`，复用 `runners/job.js` 的契约，
  不自造生命周期。

---

## 9. 改造路径（每一步都可回归，不推倒重来）

| 里程碑 | 内容 | 回归方式 |
|---|---|---|
| M0 | `spec.js` / `report.js` 契约定型，纯函数，零 Hadoop —— ✅ **2026-11-13**（`lib/mr/spec.js` + `lib/mr/report.js`；types 按档必填落地；mr-spec 13 项 + mr-report 5 项） | 单测 |
| M1 | 搬迁：`sample/mrjob` 的 parse→`scaffolds/body.js`、weave→`skeleton.js`+`remap.js`、run 的编译/提交→`build.js`+`backend/local.js`+`env.js`+`workdir.js`；`cli.js` 转薄壳 | **✅ 2026-11-13**（lib/mr/{collect,scaffolds/{skeleton,body,remap},env,workdir,build,backend/local,index}.js；标本规范化（demo 标注 + code-exec 死配置清除）；test.js 11/11 含 MDX_MRRUN=1 真实提交 a/3 b/2 c/1 + run.cmd 冒烟 + 织入产物逐字节比对） |
| M2 | 加 `method` / `class` / `project` 三档适配器 + 两个校验器 | **✅ 2026-11-13**（`scaffolds/{method,class,project,index}.js` + `validate/{signature,class-shape,index}.js`；fm 顶层 scaffold/mode 直通、projectDir 目录外置、class 档 types 回读 + Driver 省类型行、project javac 诊断不经 remap；L2 签名陷阱/L3 类名契约/L4 主类探测全在 validate 阶段拦——先于 javac，无需 JDK 即可测）|
| M3 | `backend/unit.js`（Context stub 直调） | **✅ 2026-11-13**（MdUnitDriver 与学生类同批编译：Mapper/Reducer.Context stub 直调 map/reduce，内存排序分组 + combiner 本地预聚合，落 part-r-00000；java 直启无 jar 无原生层；stub 抽象方法全集按 javac 点名闭环——32 个方法含 deprecated 缓存族；限 body/method/class 档） |
| M4 | `asserts/*` + `RunReport` | **✅ 2026-11-13**（`observe.js` counters 解析——展示名/枚举名/组名三级键；`asserts/index.js` 四 kind：match-output 走 golden（exact/sorted-lines）、counter 阈值、check-file present/absent、static-rule pattern 禁 API；失败记录照收 stage="assert"，只报事实不算分；fm 侧 asserts 走 kv 串列表、golden 走嵌套映射，`\n/\t` 转义解码） |
| M5 | 引擎接线 + 文览联调：体裁检测（`kind:"mr"`，管线自营块收口）+ `runDocument` 门面 + 文览 execService 桥/结果卡。~~languages/hadoop.js~~（M5 修订取消——体裁检测取代 lang 路由） | **M5a ✅ / M5b ✅ / M5c ✅（2026-11-13）**：a=引擎（fences isMrDoc/mrOwns + runDocument 门面 + 辖区收窄，mr-genre 7 项）；b=文览（execPanel「运行整份作业」+ RunReport 卡 + ipc run-document 通道 + mr 配置三路径，vue-tsc + 121 单测文件全绿）；c=CDP 真机验收（混合体块级收口/unit 0.4s/诊断回映「map 片段第 N 行」/断言 ✓✗/中文 i18n）+ 修 redirect：delete-pending 锁 → 每次运行独立沙箱（9c47951）并 UI 复验两次连跑均通过 |
| M6 | `backend/yarn.js` + 结果卡 / 投屏 | 真集群环境门控 |
| P1 | 教学接线**引擎侧**六项（§11）：trace 记账 / steps 按 trace 序 / todo 回填 / 提前做守卫 / 通过判定 / 骨架前置检查 | **✅ 2026-11-13 五刀 + 2026-11-14 第六刀（双源分离）**，各自本地提交；全套回归 quick 27/27、完整 29/29 全绿；`lib/mr/{steps,todo,requires,guard}.js` + `traceEntries()` / `setTeacherTrace()` / `localRuns()` / `stepsOf()` / `guardStep()` / `fillTodos()` / `labReportOf()`。文览侧执行面板（E3/E4）与文枢 `t_step_record` 未接 |

M1 之后 `sample/mrjob/` 不再是引擎，只作为「L1 标本 + 回归语料」保留。

---

## 10. 边界与风险清单

1. **两轴正交**：`scaffold` 与 `mode` 各有独立分派器，禁止在 `execute()` 里出现组合分支。
2. **RunReport 不算分**：`score` 属教学层；执行器被服务端判复用时不能携带本地计分语义。
3. **`check-code` 降级**：TEACHING-SPEC 的 loose 文本比对对 MapReduce 的多种正确写法
   （`StringTokenizer` vs `split`、变量命名、循环形式）会大量误判；只用于禁用 API 等静态规则，
   主证据是 `match-output` 的真实输出加 counters。
4. **异步作业复用 `kind:"job"`**，不要另写一套启动/终止/日志协议。
5. **四档共用同一份沙箱结构与产物布局**（`.mdjob/r-*/` 下的 src|classes|data|conf|out），
   断言里的 `path=` 相对沙箱根解析、不随 scaffold 变化，
   否则教学层要为四档写四套题面。
6. **诊断回映是 L1/L2 的核心价值**：`lineMap` 必须在适配器里如实产出，
   学生看到的应是「map 片段第 2 行」而不是 `WordCountMapper.java:13`。
7. **L2/L3 的静态校验先于编译**：编译通过不等于形状正确（签名漏 `@Override`、类名不符都是
   「编译过但跑不出结果」的典型）。

---

## 11. 教学接线 P1（2026-11-13 引擎侧落地、11-14 补双源分离；文览侧 E3/E4 待接）

判分链两端已定：**教师录制的 trace = 合法步骤序列**（可乱序可重复，如 ls→put→ls，
也是「手册跑得通」的凭证）；**project 档 TODO 块回填学生工程代码、生成实验报告留存**
（回填不参与判分——判分只对比结果，步步对比）。报告拼装、锁序展示、提交与算分归
宿主 / 教学层，引擎只报事实。

### 11.1 六项 + 双源分离（每刀独立本地提交，全套 `--quick` 回归）

| # | 项 | 实现 | 门面 | 单测 |
|---|---|---|---|---|
| 1 | `todo` 角色（仅 project 档） | `fences.js` role=todo 专用词表 + `mr/todo.js` | `fillTodos()` / `labReportOf()` | mr-todo 10 |
| 2 | mr trace 记账 | `index.js::recordDocumentRun`（章键 -1 / `src=document`）+ `trace.js` 白名单 + `planTrace` skip | `traceEntries()` / `traceOf()` | mr-trace 7 + trace +2 |
| 3 | `RunReport.steps` 按 trace 序 | `mr/steps.js`（`parseSteps` 只归组、`stepsFromTrace` 定序） | `stepsOf()` / `report.steps` | mr-steps 7 |
| 4 | 提前做守卫 | `mr/guard.js::checkAhead` | `guardStep()` | mr-guard 7 |
| 5 | 通过判定 | `mr/guard.js::stepVerdict` | `guardStep().verdict` | 同上 |
| 6 | 骨架依赖前置检查 | `mr/spec.js::normalizeRequires` + `mr/requires.js` | `runDocument` 前置 | mr-requires 8 |
| 7 | **双源分离**（验收链修正，§11.4） | 教师序列只读定序、学生记录供事实；`mr/steps.js` / `mr/guard.js` 两源拆开 | `setTeacherTrace()` / `teacherTraceOf()` / `localRuns()` | mr-dual-source 14 |

### 11.2 顺序口径（最容易搞反的一条）

- **教师录制 trace = 唯一顺序来源**；`<!--step-->` 只做步骤单元边界、`id`/`point`
  分值载体、断言与 TODO 块的归属锚点，**绝不定序**。`RunReport.steps` 的顺序来自
  `setTeacherTrace()` 装载的**只读教师序列**（n 录制序；未注入时退回 `traceEntries()`
  兼容旧行为），守卫的「第 i+1..n 步」也按这个序取后续。教师序列**不是**「做过」
  的事实来源——见 §11.4。
- trace 可乱序可重复：同一 step 的多次执行记进 `outputSummary.runs`，不复制成多条；
  trace 里未出现的 step 补位在数组尾部（`executed:false`）供教学层列灰锁。
- `executed` 与守卫都只查**学生本地执行记录**里「做过没有」的**事实**（存在性 /
  执行记录），**不校验 hash、不比对代码内容、不比对 md 文本**——学生版是派生剥离版，
  hash 必不匹配。
- `src=document`（整份作业运行）进同一条时间线但 `planTrace` 标 skip：⏮ Replay Trace
  不该把整份作业当一块重演，也不该误计 stale。

### 11.3 六项契约

1. **`todo` 角色**（**仅 project 档**）：` ```java todo class=XxxMapper ` 或
   ` ```java todo class=XxxReducer method=reduce `（方法级：括号配对探针抽取，
   失败回退整文件）；`class=` 类名匹配（姓名包名无关），也支持 `file=` 相对路径。
   ▶ = **回填**：只读学生工程、按类名/路径定位，块内容替换为学生代码；
   `fills[].sourceHash` 与上次回填比对即「工程变更标 stale」。**其余块一律无 todo**——
   body/method/class 档的 stage 片段块、mr 文档里的普通块都是学生**直接在块内填写、
   块内 ▶ 执行**（主引擎），`expect=` 核对，零新语法。报告 = 讲义 + 全部 TODO 块
   回填后的自包含 md，**仅留存不判分**。
2. **mr trace 记账**：`runDocument` 落**学生自己的** journal/trace（失败同样记，
   「跑过」是事实）：是「做过且做对」的凭据与提前做守卫形态②的事实来源。
   教师录制 trace 是另一路**只读定序序列**，不进 journal（§11.4）。
3. **RunReport.steps**：按 `<!--step-->` 单元聚合（TEACHING-SPEC §3.1：断言归属最近
   step；分值载体 id/point），按 trace 序输出
   `{stepId, name, point, blockLines[], todoLines[], asserts[], executed, outputSummary}`
   ——只报事实不算分。fm asserts 无正文行号，多 step 时不硬分配，留在 `report.asserts`
   顶层；载荷围栏落地后由宿主传 `assertsByStep` 精确归因。
4. **提前做守卫**（提交第 i 步时查第 i+1..n 步是否已被做，不允许提前）：
   ① 工程里出现第 >i 步 TODO **明确声明**的类 → 诊断拦下；`file=` 型占位（无类名
   声明）与工程里未声明的额外类只标 `suspicious` 不拦（防抄强版被 helper 类误伤）。
   ② **学生本地执行记录**（`localRuns()`，本地 journal/trace）里出现第 >i 步块的执行
      → 拦（只看存在，不看成败）。教师录制序列绝不喂给形态②（§11.4）。与**锁序**
      互补：锁序往前看，守卫往后看。
5. **通过判定**（供教学层消费的事实组合）：一步断言全过 **且** 该步块有成功执行记录。
   返回 `{assertsTotal, assertsPassed, executed, passed, reasons}`，`passed` 只是参考布尔；
   无已归因断言时 `passed=false`（防手填代码不跑就交）。引擎不写 `t_step_record`。
6. **骨架依赖前置检查**（MR project 档，TEACHING-SPEC §3.6）：实验 1 学生自建骨架；
   实验 2+ 讲义 `requires: [class=…, file=…]` 显式声明依赖，`runDoc` 在 collect 之后、
   execute 之前精确检查，缺失 → 诊断「回到实验 1 初始化骨架」，连沙箱都不建。

**project 档实战发现（2026-11-14，4-4x 部门分区手册端到端，驱动在 md-ecosystem/lab/mr-p1-e2e）**：
1. **trace 断点=手册形态问题，不是服务端缺口**：纯 todo 手册（每步只写代码+最后跑一次）
   的教师 trace 只有 `src=document` 整份条目，文枢 parseTrace 拒发（1050006010）。解法=
   手册按随做随验形态写：**至少一个可执行铺垫块**（数据确认 shell 块），教师逐块 ▶ 即产生
   步级 `src=run` 条目 → 发布过、step_order=命中序+文档序补尾（4-4x 第 1 步加 `grep -c`
   数据确认块后发布探针转绿，服务端零改动）。纯 todo 手册被拒发是护栏——强制教师把验证
   步写进手册。
2. **check-code `path=` 在姓名包名工程不可写死**（每人包不同）——project 档服务端判需要
   class= 型定位扩展（按类名解析学生文件路径），随 E4 定。
3. 配套：fm 断言多 step 不归因 → `steps[].asserts` 空、`executed=false`（document 不归属
   step）——E4 需宿主逐步策略或 `assertsByStep` 归因。
4. **引擎事实**：one-shot shell 块的 cwd 是 **docDir**（shell.js 一次执行路径；章工作目录
   仅 job 模式与 session 语言），file= 物化数据它看不见——shell 确认块读工程数据用
   `../code/...` 相对路径。

锁序（前步通过才收下一步）与分值计算（+point / -failsPoint / 豁免 3 次 / 逾期重练）
沿用 TEACHING-SPEC §四，由文枢按 `t_step_record` 执行——引擎不碰。

### 11.4 双源分离（2026-11-14 第六刀，验收链阻断修正）

**问题**：教师录制 trace 随发布物下发后若经 `traceLoad()` 合并进学生 journal，两个源
就共用 `${docPath}.trace` 同一条时间线：

| 后果 | 根因 |
|---|---|
| `steps[].executed` 恒真——教师每条都 `ok:true`，学生一步没跑步骤已全亮 | 旧 `mr/steps.js` 用同一批 entries 既定序又算「做过」 |
| 守卫形态②恒拦——教师跑过后续块，学生提交任何一步都命中「提前做」 | 旧 `mr/guard.js` 把教师记录当学生执行事实 |

**契约**：两个源各管一件事，绝不混。

| 源 | 内容 | 只回答 | 存储 |
|---|---|---|---|
| `teacherTrace` | 教师录制序列（可乱序可重复） | 合法步骤序列 / 定序 / 「后续步骤」定义 | 只读内存，由 `setTeacherTrace()` 装载；**不写 journal、不落 sidecar、不参与 Replay Trace** |
| `localRuns` | 学生自己的块级 ▶ 记录 | `executed` / `outputSummary` / 守卫形态② | journal + `${docPath}.trace`（`traceOf()` / `traceLoad()`） |

- `setTeacherTrace(jsonl | entries)`：接受发布物 JSONL 或条目数组；**不按 sidecar 头行
  `doc` 校验归属**（教师机与学生机文档绝对路径必然不同，归属由发布侧保证），版本不符
  与坏首行仍拒；`null` 清除。也可 `createEngine({ teacherTrace })` 一次注入。
- `teacherTraceOf()` 返回只读副本；`localRuns()` 过滤掉 `src=document` 的整份作业记账
  （它不归属任何 step）。
- `stepsOf()` / `guardStep()` / `runDocument().steps` 统一走 `stepSources()`；单次调用
  可用 `opts.teacherTrace` / `opts.localRuns` 临时覆盖（离线回放 / 宿主注入），不改全局。
- **兼容**：未注入教师序列时 `sequence` 与 `runs` 都退回 `traceEntries()`——旧宿主
  （journal 里本来只有自己的执行记录）行为零变化。
- **不是削弱守卫**：教师序列不参与形态②，但学生真做了后续块照样拦；
  `test/mr-dual-source.test.js` 两条用例分别钉住「不误拦」与「仍会拦」。

⚠ `traceLoad()` 是低阶接口，用于加载**自己的**执行记录；把教师 trace 走这条路径就
退回上面的错误状态。发布物下发一律用 `setTeacherTrace()`。
