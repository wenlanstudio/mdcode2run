# DESIGN

mdcode2run 的设计规范。权威来源——README/TODO/FENCE 的设计叙事与此冲突时，以此为准。

> 现状代码（v0.1）与本文有差距：执行日志、stale、preset、chapter 层配置尚未实现。
> 差距清单见 §13。

## 1. 设计前提

一份 md = 一份可运行讲义 / 实训报告。mdcode2run 是**混合语言编程工具**：老师在 md 里写代码块、调试实验手册、产出可复现的报告。不是数据科学笔记本，不是放映器——是引擎，呈现归宿主（wenlan 编辑态、md2slides 放映态）。

## 2. 两轴分离

设计的根本动作：把"每块都不同的"和"整份讲义相同的"分开。

```
环境轴  WHERE：在什么环境、用什么跑        → 六层配置（§4），整份讲义声明一次
块轴    HOW：  这块干什么                  → marker（§5），每块才要想
```

两轴正交。环境轴不碰 marker，块轴不碰环境（除罕见 override escape）。

## 3. 概念体系

| 概念 | 定义 |
|---|---|
| fence 围栏 | 一个 ``` 代码块整体 |
| body 块正文 | 围栏里的代码——被执行的对象（"程序"） |
| info-string 标注串 | 围栏开启行 lang 后面的全部内容（"调度信息"） |
| lang 语言标签 | 标注串首位，选执行器 |
| marker 标注 | info-string 里 lang 之后的旗标与键值（不含 lang） |
| expect 断言 | 执行块的核对条件，`expect=` 标注（§5.1）——不改变 role |
| role 角色 | 由 marker 组合**推导**的调用形态：run/demo/setup/file（invalid 为错误态） |
| family 语言族 | 执行后端：python/java/shell/powershell/mysql/hive |
| prototype 执行原型 | 按形状分：eval/exec/query/job/tunnel（不按 lang 硬分） |
| chapter 章 | h1 围出的教学单元 = 判分片（journal / trace 的 ch） + UI 跟随单位；**不是**会话边界（2026-11-23 改） |
| session 会话 | 一篇 md 一个 notebook：同文档同 family 共享的常驻状态（命名空间 / JVM），跨章延续 |
| document workdir 文档工作目录 | 全文档跨语言共享的物化目录，key = 文档路径 |
| result contract 结果契约 | `{ok,kind,stdout,text,error,…}` 引擎与宿主之间的墙 |
| host 宿主 | 消费引擎的呈现方 |
| execution log 执行日志 | runtime 录制的 ▶ 序列（§7） |
| trace | 已保存的执行日志，用于复现 |
| stale | 块的源码/依赖变了、输出可能过时的标记 |

两条铁律（正交性）：
1. **lang 选执行器（family），role 定调用形态**——两个维度，别混。
2. **prototype 按"形状"分，不按 lang 分**——bash 能走 exec/job/tunnel 三态，取决于旗标与块内容。

## 4. 环境轴：六层配置

借鉴 org-babel 验证多年的覆盖链，按"高层覆盖低层"合并：

```
tech(语言 schema+默认) < course(装订) < doc(preset+front-matter)
  < chapter(h1 子树覆盖, 可选) < block(fence override:, 罕见)
  < engine(秘密, 正交轴)
```

| 层 | 内容 | 可被覆盖 |
|---|---|---|
| tech | runner + 参数 schema + 默认值 | ✓ |
| course | 选 tech + 覆盖参数 + 引入 `${SECRET}` | ✓ |
| doc | front-matter：`preset: <课程名>` + 可选 override | ✓ |
| chapter | h1 子树级覆盖（本章 hive 换 DB 等，罕见） | ✓ |
| block | fence `override:key=val`（单块 one-off，极罕见） | 顶层 |
| engine | `${...}` 占位符的真值（密码/ssh 档案） | 独立轴，不被覆盖 |

**合并语义**：按 tech 分组浅合并——上层只盖它点名的键，不替换整张参数表。course 盖 `shell.MODE` 不必重述 `shell.runner`。

**三条护栏**（覆盖自由不等于乱盖）：

1. **白名单**：上层只能盖 tech schema 声明过的参数；盖不存在的键报错。防拼错静默生效。
2. **runner 锁定**：用哪个执行器是 tech 的类型契约，不可覆盖。不能让 shell 跑成 jshell。
3. **秘密参数禁字面量**：tech schema 标 `secret:true` 的参数，上层覆盖时只能写 `${...}` 占位符，不能写字面值。保证"秘密只进 engine"即使覆盖时也不破。

**为什么 tech 也带默认值**：默认值就是给上层盖的。`tech:shell = {defaults:{MODE:local}}`，`course:linux` 不盖走默认 local，`course:hadoop-mr` 盖 `MODE:remote`。一个 tech 出多用法靠覆盖不靠复制。

**preset 解析流向**：

```
doc front-matter preset: hadoop-mr
  → course 装订（java:{CLASS_PATH:...} + shell:{MODE:remote, HOST:${CLUSTER_HOST}}）
  → tech schema 查 runner + 校验参数白名单
  → chapter/block override 合并（如有）
  → engine 填 ${...} 真值
  → 最终执行配置
```

任何一层缺失有明确报错（"course 引用未定义的 tech:spark" / "engine 缺 ${CLUSTER_PW}"）。

## 5. 块轴：marker 语义

老师要记的全部行内词汇：

```
形式：    (无)=run | demo
关系：    setup | file=path | job
核对：    expect=<串> | expect=@<路径> | expect=@<路径>:<串>（§5.1）
运行：    timeout=<秒>（块级静默超时，§5.2）
覆盖：    override:key=val（罕见，复用 §4 的覆盖语义）
内部参数： （v1 空——见 §12）
```

**role 推导**（不是写的，是引擎算的）：

| 出现标注 | role | 行为 |
|---|---|---|
| （无） | run | 执行，进过期链 |
| `setup` | setup | 引导，会话建立时自动先跑，须幂等 |
| `demo` | demo | 仅展示，不执行 |
| `file=path` | file | 自执行块：点 ▶ 只写自己到文档工作目录；`file=../path` 写文档同级目录（course/doc → course/code）。不建会话、不进重放 |
| `job`（叠 run） | run + job 模式 | 异步：句柄 + 日志流 + 可终止 |
| `expect=` | role 不变 | 执行后核对（仅 code/setup 可挂） |
| `timeout=` | role 不变 | 块级静默超时（秒），§5.2 |
| `override:` | role 不变 | 仅覆盖环境参数 |

**冲突矩阵**（marker 组合的裁决）：

| 组合 | 结果 | 理由 |
|---|---|---|
| `demo` + `setup` | invalid | 示意块不跑、引导块要跑，互斥 |
| `file=` + 任意执行旗标 | invalid | 文件块不执行 |
| `job` + `demo`/`setup`/`file` | invalid | job 是 run 的模式修饰 |
| `expect=` + `demo`/`file=`/`job` | invalid | 不执行或异步的块没有可同步核对的对象 |
| `expect=` + `setup` | role 不变（仍 setup） | 校验引导块本身 |
| `timeout=` + 任意 | role 不变 | 运行参数，不参与角色裁决；值非法记 problem（须正整数秒） |
| `override:` + 任意 | role 不变 | 仅调参 |

`invalid` 是错误态，不进用户词汇；problems 非空的块仅展示，不执行/不物化/不进重放——拼错标注宁可静默降级，不让讲义在讲台上炸。

**执行原型全靠推断**（老师零负担）：

| 原型 | 判据 |
|---|---|
| eval | lang=python/java → 常驻会话 |
| exec | lang=bash/sh，无 job，块内无 `[user@host ~]$` |
| tunnel | lang=bash，块内含 `[user@host ~]$` 提示符 |
| job | `job` 旗标 |
| query | lang=sql/hive/hql… → rows；具体 DB 由 course/preset 定 |

输出类型（表/图/文本）由 runner 自动捕获，不加 `output=` 参数。

**粒度不是轴**：块是片段还是完整程序，由写法表达——裸块 = 会话语义（正文=语句序列），`file=` + bash 编排 = 程序语义；执行通道由原型路由。L0–L4 之类的内容形态标注不需要（§12）。粒度只在判分层以契约形态出现（MR 执行器的 scaffold 轴，`docs/MR-EXECUTOR.md`），不进讲义围栏。

## 5.1 断言（expect=）

执行块的核对条件，不改变 role。三种形态，一个键：

```
expect=<串>                  输出面（stdout 与 text 合并，trim、归一换行）包含 <串>
expect=@<相对路径>            文档工作目录内文件存在且非空
expect=@<相对路径>:<串>       文件存在且内容（UTF-8）包含 <串>
```

- 核对对象是「输出面」而非单独 stdout：eval 族解释器的尾表达式回显落在 `result.text`（python-session 即如此）——只查 stdout 会让 `1 + 2 + 3` 挂 `expect=6` 必败。
- 路径规则复用 `file=` 校验（相对、禁绝对、禁 `..`）——相对路径永不含冒号，`@` 与 `:` 分隔无歧义；盘符冒号（`@D:/…`）先于分隔判掉。
- 检查时机 = 块执行完毕后；产物文件按 §8 的运行时副作用捕获定位（文档工作目录），零新机制。
- 语义统一「包含」，宽容优先（jshell 回显噪音无害）；query 的 rows 结构化比对 v1 不做，判分层按用途定基线。
- `setup` 挂 `expect=` 失败 → 会话建立中止（引导校验不过，后续跑没有意义）。
- 失败 → `ok:false` + `expected/actual` 进结果契约（§9），宿主渲染 ✓/✗；Replay Trace 首败即停语义不变。
- MR 文本产物也可走 cat 回读：`hdfs dfs -cat` 块挂 `expect=<串>`，断言落在学生可见的块上，且该块在过期链上（产物变即 stale）。`@path` 留给二进制产物与不想多写一块的场景。
- 判分场景的重型断言（counter / golden 文件比对）归 MR 执行器的 `JobSpec.asserts`（`docs/MR-EXECUTOR.md`）；`expect=` 只做讲义内轻量核对，两者不重叠。

## 5.2 块级超时（timeout=，2026-11-30 新增）

执行块的静默超时上限（秒），不改变 role：

- **语义是「无输出上限」，不是总预算**：会话族（bash/powershell 常驻会话）每收到输出就重置看门狗——持续产出的长任务（编译、日志流）不被误杀；真正挂死的请求（`read` 等 stdin、死锁、无输出卡死）照样被收走。一次性族（exec 路径）则是进程总上限（进程级没有"活动"信号可比会话流更可靠）。
- **超时即销毁会话**：请求窗口收掉、子会话终止，下次 ▶ 重建（cd/env 归零）——与既有超时语义同口径。
- 落点：解析 `fences.js`（值须正整数秒，非法记 problem → 块不执行）、会话编排 `session-run.js`（setup / 重放链 / 当前块逐块取 `meta.timeout`）、一次性执行 `languages/shell.js → runners/shell.js`（收窄 LOCAL/REMOTE_TIMEOUT）。优先级：块级 `timeout=` > 配置（`TIMEOUT`/`LOCAL_TIMEOUT`/`REMOTE_TIMEOUT`）> 默认 60s。
- 与 `demo`/`file=`/`job` 不冲突：这三类块不进执行流，`timeout=` 写了只是不被消费（不降级）——job 的长任务语义本就不设超时。

## 6. 执行模型

**命令式，不是反应式。** 文档序 = 规范执行序（过期链）。文档 = 会话边界 + 重放范围 + 工作目录范围（2026-11-23 起）；章（h1）退化为判分/UI 跟随单位。

**为什么不要反应式（决定性）**：反应式（marimo 路线）靠静态分析每个 cell 定义/引用的全局变量建 DAG。混合语言下跨块状态走**文件**——`hdfs dfs -put out.csv` 产出文件是运行时副作用，静态分析跨语言无解；marimo 自己都承认不追踪 mutation。所以反应式 DAG 对混合语言是死路，不是取舍。mdcode2run 走命令式 + 可见性（执行日志 + stale）代替自动反应。

**跨语言状态共享 = 文件总线**（不是变量）：

```
Chapter（h1）
  ├─ session: python（eval，持久命名空间）
  ├─ session: java（eval，持久 JVM）
  ├─ session: shell（exec，逐块）
  └─ workdir: ./<doc>#<chapter>/      ← 跨语言共享
        file= 块物化到这里
        运行时副作用（hdfs -put 产物）落这里
        任意 family 从这里读
```

同语言共享会话状态（变量/JVM，全文档）；跨语言共享文档工作目录（文件）。这是混合语言的唯一语言无关方案——java/bash/hive/sql 之间没有"变量"可共享。

**文档工作目录**：key = `文档路径`，跨语言、跨章共享。默认 `file=` 物化的、运行时副作用产出的、任意 family 读取的，都在此目录。跨文档天然隔离（换文档 = 换会话 = 换目录）；同文档跨章不再隔离（一篇 md 就是一个 notebook）。`file=../…` 是显式例外：相对文档所在目录落盘，供学生工程读取/修改，不进沙箱隔离与文件依赖快照。**章只走判分线**：journal 分片键 = `文档路径#章行号`，trace 的 `ch` 取章行号，供按章跟随/判分/steps 定序。

## 7. 执行日志与复现

**执行日志 = runtime 录制的 ▶ 序列**（不声明，不进 md）。每次 ▶ 记一条：

```
执行日志（per session）
#1  block@L12 (python)  a=1
#2  block@L20 (python)  print(a) → 1
#3  block@L28 (python)  a+=1
#4  block@L20 (python)  print(a) → 2    ← 重跑同一块，新序号
```

执行序号 `#N` 是日志位置，宿主显示成 `▶ ran #4`——老师据此知道当前状态来自哪几跑，不靠猜。

**"再次运行 step2"怎么实现**：老师回到 step2 块直接点 ▶ 再跑一次。块本来在文档里，不复制代码、不留空围栏、不声明队列。重跑自然进日志。

**两种复现模式**：

| 模式 | 路径 | 用途 |
|---|---|---|
| Run All | 文档序，每块一次 | 默认；多数手册够用 |
| Replay Trace | 日志完整序列（含重跑） | 忠实复现"改后再看"的演示过程 |

重跑型手册（step3 改 a 后重跑 step2 看变化）：Run All 漏掉重跑所见的状态，Replay Trace 才忠实。

**trace 住哪：sidecar，不进 md**。md 正文始终干净。trace 存 `lec3.md.trace`（同目录伴生；front-matter 最多放一句 `exec.trace:` 指针，指认位置而非替身——front-matter 是人写的声明，trace 是机器记的事实，生命周期相反，混放会让每次 ▶ 都回写 md）。老师跑通一遍→存 trace→随讲义分发（发布物，学生端只作**只读定序序列**）；进不进 git 由老师定（进 = 复现可复核，不进 = 只当源码）。**学生的 `${docPath}.trace` 只记自己点过的 ▶，与教师发布物不是同一个文件**——见下面的双源分离。

**trace 实现（v2 已落地，2026-11-23）**：journal（内存）的持久化镜像，三层职责：

| 层 | 职责 | 位置 |
|---|---|---|
| serialize / parse / plan | 纯函数：JSONL 序列化、加载校验（版本+文档归属，坏行计数不致命）、重演计划（hash 一致→run，变了→stale） | `trace.js`（零 I/O） |
| journal.all / merge | 全视图导出、按 n 判重合并（append-only，永不覆盖） | `journal.js` |
| traceOf / traceLoad / replayTrace / traceEntries | 文件读写、`createEngine({tracePath})` 自动加载+自动追加、按录制序重演、扁平执行记录视图（**学生自己的**） | 引擎门面 |
| setTeacherTrace / teacherTraceOf / localRuns | 教师录制序列只读定序（不进 journal）、学生执行事实视图（MR-EXECUTOR §11.4 双源分离） | 引擎门面 |

JSONL 格式：首行头 `{v:2, doc}`，之后每行一条 `{n, family, line, hash, ok, ts, src}`——追加即写一行、git diff 友好、坏了只坏一行。`src` 标执行来源（run / replay / trace / document），重演产生的执行也记账（journal = 全部真实 ▶），宿主可按 src 过滤显示。只认 v2；v1（带 `ch`、n 按章重置）直接拒载——项目未上线，架构不向已废弃的不合理文档妥协。

**双源分离（P1，MR-EXECUTOR §11.4）**：`${docPath}.trace` 只存**学生自己的**执行记录；教师录制 trace 是发布物下发的只读定序序列，走 `setTeacherTrace()` 常驻内存，绝不 merge 进 journal、也不写 sidecar（学生端不按发布物头行的 `doc` 校验归属——教师机路径必然不同）。混用会让 `steps[].executed` 恒真、提前做守卫形态②恒拦。`traceLoad()` 只用于加载自己的执行记录。

**P1 教学接线（2026-11-13）**：整份 mr-job 文档运行（`runDocument`）也记一条（
`src=document`、`hash=整篇 md`），与块级 ▶ 共用同一条时间线；`planTrace` 对 document
标 `skip`——⏮ Replay Trace 不该把整份作业当一块重演，也不该误计 stale。门面
`traceEntries()`：扁平 `[{n, ...entry}]` 按 n **录制序**（不是墙钟时间线，真时间线按
`ts` 重排），供 `RunReport.steps`、提前做守卫形态②与通过判定读事实。教学层的步骤顺序
仍以教师录制 trace 为准，见 `docs/MR-EXECUTOR.md §11`。

**Replay Trace 语义**：逐条定位当前 md 的块，hash 一致照跑、变了标 stale 跳过（`onMismatch:"stop"` 改中止——默认宽容：老师微调讲义后重演，「还能跑的都跑，变了的告诉我」）；首次执行失败即停（失败后状态已分叉，续跑是假复现）。会话与 journal 均全文档单桶——一篇 md = 一个 notebook，重演在同一会话里累积变量。**单写者**：一个 trace 文件同一时刻归一个 engine 实例。

## 8. 失效传播（stale）

改了块源码，哪些块输出可能过时？stale 标记向宿主提供可见性，**不自动重跑**（讲台要可控，改一下全本自动炸是 marimo 的麻烦，我们避掉）。

**两类依赖边**：

1. **文件依赖边**（跨语言精确）：块产出文件（`file=` 声明 + 运行时副作用捕获）→ 消费该文件的块。文件变 → 消费者 stale。
2. **会话内顺序边**（同语言保守）：同文档同 family 内（跨章），块改了 → 全篇该 family 后续块 stale。保守（不追踪 mutation，同 marimo 的限制），但安全。

传播规则：源码改 → 该块日志条目 stale → 沿两类边向前传播 → 宿主打 stale 角标。

`file=` 在此第二次发力：不只是物化指令，还是**产出声明**——引擎据此建文件依赖图。

## 9. 引擎/宿主契约

**引擎无头**：document/window 零引用。结果契约是唯一墙：

```
run(ctx) → { ok, kind, stdout, text, error, rows?, images?, session?, job?, expect? }
events:  started {family,line} / chunk {stream,text} / done {ok,duration,error?}

断言失败：`ok:false` 且 `expect:{target, expected, actual}`（target = stdout | @path）——宿主据此渲染 ✓/✗ 与差异。
```

引擎额外输出（供宿主渲染，非契约）：
- 执行日志（序号、块、时间戳、结果引用）
- stale 状态（哪些块过时）
- 文件依赖图（产出/消费清单）

宿主负责：▶ 按钮、结果浮层、执行序号显示、stale 角标、文件依赖图可视化、cell chrome。

## 10. 配置三层 vs 六层

本文将历史"配置三层（fence meta > front-matter > engine config）"扩展为六层（§4），对齐 org-babel。原三层的语义被吸收：
- fence meta → block 层（marker + override:）
- front-matter → doc 层 + chapter 层
- engine config → engine 层（秘密）

秘密仍只进 engine 层，讲义可进 git 的前提不变。

## 11. 课程验证

六门常用课程，看每块实际用到什么 marker：

| 课程 | preset | 每块典型 marker | 用到的全部 marker |
|---|---|---|---|
| Java基础 | java-basic | （无）/ `setup` | setup |
| MapReduce | hadoop-mr | （无）/ `job` / `setup`（编译） | job, setup |
| matplotlib 可视化 | python-data | （无）/ `setup`（import） | setup |
| Python基础 | python-basic | （无）/ `demo` | demo |
| Hive数据仓库 | hive-course | （无）/ `setup`（USE DB） | setup |
| Linux基础 | linux-local / linux-remote | （无）/ `demo`（终端转写） | demo |

六门课加起来只用 setup / demo / job；file= 偶尔（数据文件）；session=/dialect=/workdir= 一门都没用上——实证它们是冗余维度，删除有据。

> `expect=` 为 2026-11-12 新增并实现（§5.1），上表是删除冗余维度时的实证快照；课程级断言实证随讲义接入补。

**preset 菜单示例**（引擎侧维护，每门课配一次）：

```
tech:java    = { runner: jshell-session, params:{JAVA_HOME, CLASS_PATH}, defaults:{} }
tech:python  = { runner: python-session,  params:{PYTHON_PATH}, defaults:{} }
tech:shell   = { runner: shell,           params:{MODE,HOST,USER,PASSWORD}, defaults:{MODE:local} }
tech:hive    = { runner: beeline,         params:{CLIENT,HOST,DB,USER,PASSWORD}, secrets:{USER,PASSWORD} }

course:java-basic   = { java: {} }
course:hadoop-mr    = { java:{CLASS_PATH:"hadoop-client/*"}, shell:{MODE:remote, HOST:"${CLUSTER_HOST}", USER:"${CLUSTER_USER}", PASSWORD:"${CLUSTER_PW}"} }
course:python-data  = { python:{PYTHON_PATH:"${ANACONDA}"} }
course:hive-course  = { hive:{DB:homework}, shell:{MODE:remote, HOST:"${CLUSTER_HOST}", ...} }
course:linux-local  = { shell:{} }                        # 走 tech 默认 MODE:local
course:linux-remote = { shell:{MODE:remote, HOST:"${LAB_HOST}", ...} }
```

tech 是 4 个 schema，course 是 6 个薄装订，engine 一份秘密。集群换 IP 只改 engine 一处，所有课程跟切。

## 12. 不做的事（宁缺毋滥）

每条都有据，不是遗漏：

| 不做 | 理由 |
|---|---|
| 反应式 DAG（marimo） | 跨语言静态分析无解（§6 决定性） |
| 粒度轴（L0–L4 内容形态标注） | 片段/程序由写法表达（裸块 vs `file=`），通道由原型路由（§5）——再加轴是同一件事两张身份证 |
| `:var` 值注入（org-babel） | 跨语言靠文件总线、同语言靠 session 共享，:var 冗余 |
| `:cache`（org-babel） | 比所需重；展示型 stale 不用 hash 比对 |
| `call=`/`name=` marker | 空围栏在正文里丑；重跑靠执行日志（§7） |
| `session=`/`dialect=`/`workdir=` | 已删除（2026-11-03，§13）——六门课零需求（§11） |
| 显式执行队列声明 | 用下标脆弱；用名字又冗余；日志录制即队列（§7） |
| auto-run 依赖 | 与讲台手动 ▶ 控制冲突 |
| unique 变量约束 | 无 DAG 就不需要；老师该能跨块重用变量名 |
| 内部参数（v1） | 六门课未找到一个必须在 fence 表达的内部参数；开通用 param 系统必回"参数太多"老路 |
| `<<noweb>>` 代码展开（org-babel） | 讲义块基本自包含；"共享 preamble"场景留 v2 |
| `:tangle` 提取源码（org-babel） | "实训报告→可运行项目"留 v2，与 `file=` 物化不同义 |

## 13. 与现状的差距

诚实标注 DESIGN（目标）与 v0.1 代码的差距，供重构排期：

| 项 | DESIGN | v0.1 现状 |
|---|---|---|
| `session=`/`dialect=`/`workdir=` | **已删除（2026-11-03）**：解析层移除，写它们记未知标注 problem、块安全降级 |
| preset（tech/course/doc/engine） | 六层配置 | **tech/course/doc/engine 四层已实现（2026-11-04，`preset.js`）**；chapter/block override 留位（复用同一 apply 语义） |
| chapter 层配置 | 有（h1 子树覆盖） | 无 |
| `override:` fence escape | 有 | 无 |
| 执行日志 + 序号 | 有 | **已实现（2026-11-04，`journal.js`；2026-11-23 改全文档单桶）**：全文档 ▶ 序列（n 全文档递增，无章分片），`result.session.seq` + `engine.journalOf()` |
| stale 传播 | 有（文件依赖 + 会话内顺序） | **已实现 v1（2026-11-04）**：顺序边（内容指纹，跨章全文档）+ 文件边（文档工作目录快照，源码提到即消费，保守多报） |
| trace sidecar | 有 | **已实现（2026-11-04，`trace.js` + 门面 tracePath/traceOf/traceLoad/replayTrace）**；引擎级接线（自动加载/追加/重演循环）暂由真机冒烟覆盖，CI 自动化待补 |
| `expect=` 断言 | 有（§5.1） | **已实现（2026-11-12，`lib/expect.js` + 解析/会话/门面三处落点）**；query rows 比对 v1 不做（判分层） |
| `timeout=` 块级超时 | 有（§5.2） | **已实现（2026-11-30，静默看门狗 + 解析/会话/一次性三处落点）** |
| marker `call=`/`name=` | 不做（已论证） | 无（一致） |
| sessions.js 并发/回收缺陷 | 须修 | **已修（2026-11-03）** |

重构顺序建议：~~先修 sessions.js 缺陷~~（✅ 2026-11-03）→ ~~删 session/dialect/workdir~~（✅ 2026-11-03）→ ~~加 preset 六层~~（✅ 2026-11-04，tech/course/doc/engine 四层 + 三护栏，chapter/block 留位）→ ~~执行日志/stale~~（✅ 2026-11-04，journal.js + 文件依赖边 v1）→ ~~trace sidecar~~（✅ 2026-11-04，trace.js + replayTrace）。目标态全部落地；剩余：chapter/block override、trace 引擎级 CI 覆盖。
