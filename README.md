# MDCODE2RUN

> **⚠️ 本仓已冻结（2026-12-04）**：mdcode2run 已以 git-subtree 并入 [wenlan](https://github.com/wenlanstudio/wenlan) monorepo（`packages/mdcode2run`，历史完整保留）。**此处不再开发**——问题与提交请到 wenlan 仓。

Markdown 代码执行引擎：**块角色标注 + 文档会话（一篇 md = 一个 notebook）+ file= 本地/远程物化 + 过期链 + 重放 + 作业 + 断言**。
无头核心——**引擎不知道 DOM 的存在**，结果只经结果契约 + 事件流交付，

> 设计规范见 [`DESIGN.md`](./DESIGN.md)（两轴分离、六层配置、marker 语义、执行日志/stale、复现模式、不做清单）。README 是使用说明，DESIGN 是设计权威，二者冲突以 DESIGN 为准。
> 围栏标注规则见 [`FENCE.md`](./FENCE.md)；AI 协作规范见 [`AGENTS.md`](./AGENTS.md)。

呈现归宿主
呈现归宿主（[md2slides](../md2slides) 放映器或任意自定义宿主）。

与 md2slides 是姊妹引擎：一个管"怎么呈现"，一个管"怎么执行"，共享同一套架构铁律——
core 不知道编辑器 / 放映的存在。

## 快速开始

```bash
npm install
node bin/mdcode2run.js list   讲义.md                  # 盘点：哪些块可跑、什么角色
node bin/mdcode2run.js run    讲义.md --at 128          # 跑第 128 行所在的块（行号 1 基）
node bin/mdcode2run.js replay 讲义.md --at 360          # 从本章第一个可跑块连跑到这里
node bin/mdcode2run.js run    讲义.md --at 360 --trace  # 执行即录制到 讲义.md.trace（sidecar）
node bin/mdcode2run.js replay 讲义.md --trace          # 按录制序重演整篇（含重跑；改动块标 stale 跳过）
npm test                                                # 全套测试（真实 JDK / anaconda 自动门控）
```

作为库使用，对外入口只有一个：`require("mdcode2run")`。

```js
const { createEngine } = require("mdcode2run")

const engine = createEngine({
  config: {                               // 宿主偏好层——秘密全在这（PYTHON_PATH / JAVA_HOME / 密码 / ssh）
    java: { JAVA_HOME: "D:/jdk-17" },
    python: { PYTHON_PATH: "D:/anaconda3/python.exe" },
  },
  documentPath: "D:/课/讲义.md",           // 会话身份的锚
  documentDir: "D:/课",
})

const parsed = engine.parse(md)           // → { blocks, chapters, fm, fences }（建 UI 用）
const ctx = engine.locate(md, { line })   // → 运行上下文（不可执行 / 不支持的语言 → null）
const result = await engine.run(ctx, {
  onChunk: ({ stream, text }) => {},      // stdout/stderr 实时流
  // replay: true,                        // ⏩ 从本章开头连跑到这里
})
// result: { ok, kind, stdout, text, error, rows?, images?, session?, job?, expect? }

engine.events.on("chunk", d => {})        // started / chunk / done（EventEmitter）
engine.resetSession(ctx)                  // ⟳ 销毁会话，下次运行重建
engine.dispose()                          // 宿主关文档时回收全部常驻会话
```

**消费方注意**：常驻会话（JVM / 解释器）的 stdio 管道会撑住 Node 事件循环——长驻宿主
（编辑器）可以一直留着（10 分钟空闲自动回收）；一次性进程（CLI、构建脚本）干完活必须
显式 `engine.dispose()`，等 `process.on("exit")` 是等不到的。

## 执行原型

语言不是本质差异，执行的形状才是：

| 原型 | 形状 | 覆盖 | 语言模块 |
|---|---|---|---|
| eval | 常驻解释器，逐块喂代码，同章共享命名空间 | python、jshell/java | `languages/python.js` `languages/java.js` |
| exec | 本地 bash 或远端 ssh，一次性跑完即断 | bash/sh/shell | `languages/shell.js` |
| exec | 本机 PowerShell，一次性跑完即断（不走 ssh / job） | powershell/pwsh/ps1 | `languages/powershell.js` |
| query | SQL → 结构化行列（rows） | mysql、hive/beeline（` ```hive ` · ` ```hql ` · ` ```hiveql ` · ` ```sparksql `） | `languages/mysql.js`、`languages/hive.js` |
| job | 异步长任务：句柄 + 日志流 + 可终止（` ```bash job `） | — | shell 模块路由 |
| tunnel | 远端集群操作（`[user@host ~]$` 提示符自动路由 ssh） | hdfs / hadoop | shell 模块路由 |

## 块角色词汇表（fence info-string）

info-string 的权威规则见 [`FENCE.md`](./FENCE.md)（语法、冲突矩阵、消费状态、示例）。
下表是简版速查：

| 标注 | 名义 | 行为 |
|---|---|---|
| （无） | 代码块 | 会话内执行；按文档序进过期链 |
| `demo` | 示意块 | 不可执行，伪代码 / 终端转写 |
| `setup` | 引导块 | 会话建立时自动先跑，要求幂等 |
| `file=<相对路径\|user@host:/abs/path>` | 文件块 | 点 ▶ 自执行写盘：默认写文档工作目录；`file=../<路径>` 写文档同级目录；`file=root@node0:/opt/a.py` 经 SFTP 原子写到远程节点（块头声明执行用户，免密优先）。不建会话、不跑代码 |
| `job` | 作业模式 | 异步启动 + 日志流 + 树杀终止；与 demo/setup/file 互斥 |
| `expect=<串>` | 断言块 | 执行后核对：输出面（stdout 与 text 合并）包含；`@路径` 文件存在非空；`@路径:串` 文件内容包含。与 demo/file/job 互斥 |
| `timeout=<秒>` | 超时旋钮 | 块级**静默**超时：超过 N 秒无输出才终止（输出活动即续期，长任务不误杀）；非法值记 problem。与 demo/file/job 不冲突（不被消费） |
| `todo class=…` | TODO 占位块 | **仅 mr project 档**：独立角色，▶ = 从学生工程回填（不执行）；`file=` 定位 / `method=` 方法级抽取，见 `FENCE.md §3` |

（`session=`/`dialect=`/`workdir=` 已按 DESIGN §12 删除——六门课零需求。
写它们记 `未知标注` problem、块降级展示；SQL 方言用直标围栏 ` ```hive ` 等。）

> **mr-job 体裁**（front-matter 带 `mr-job:` 段的 MapReduce 作业文档）：`kind:"mr"`，
> stage 片段（`java map` 等）与 `bash job` 提交块由文档级 `runDocument()` 管辖（块级 ▶ 收起），
> 普通 bash/java/tunnel 块照旧可执行——见 `docs/MR-EXECUTOR.md`。
> P1 教学接线（引擎侧已落地）：`runDocument()` 落 trace、`report.steps` 按教师录制 trace
> 序、`stepsOf()` / `guardStep()` / `fillTodos()` / `labReportOf()` 供教学层消费；
> 顺序只认 trace，`<!--step-->` 只做归组锚点。**教师录制 trace 走 `setTeacherTrace()`
> 只作只读定序序列，不并入学生 journal**（`steps[].executed` 与守卫只认 `localRuns()`）
> ——见 `docs/MR-EXECUTOR.md §11.4`。

## 环境配置（preset 六层，DESIGN §4）

```
tech（技术 schema+默认） < course（课程装订） < doc（front-matter） < chapter < block < engine（秘密）
```

老师只写一个词——front-matter 里 `preset: <课程名>`，环境全到位：

```yaml
---
title: Hive 数据仓库实验
preset: hive-course        # 内置六门课：java-basic / hadoop-mr / python-data /
---                        # hive-course / linux-local / linux-remote
```

课程里引用的秘密用 `${NAME}` 占位符，真值只放引擎层 `config.secrets`：

```json
{ "secrets": { "ANACONDA": "D:/ProgramData/anaconda3/python.exe", "CLUSTER_PW": "…" } }
```

不带 preset 的文档走直配（`config.<family>` 直接生效）。三条护栏：覆盖只能盖 tech
schema 声明过的参数（白名单）、执行器按语言族硬绑（runner 锁定）、秘密参数在
course/doc 层禁写明文（只能 `${NAME}`）。自定义课程/技术经 `createEngine({ techs,
courses })` 或 CLI `--config` 里的 `techs`/`courses` 键合入内置表。

front-matter 直配仍可用（讲义自包含，可进 git；密码永远只在引擎层）：

```yaml
code-exec:
  java:  { class-path: "D:/repo/hadoop-client-3.1.3/*", JAVA_HOME: "D:/jdk-17" }
  python: { PYTHON_PATH: "D:/anaconda3/python.exe" }
  mysql: { HOST: db.example.com, DATABASE: homework }
```

引擎层配置键是普通对象（`config.java.CLASS_PATH`、`config.shell.MODE/HOST/USER/PASSWORD`…），
持久化形式由宿主决定。

### Hive 走 SSH 远程执行（本机没有 beeline）

HiveServer2 常只监听集群节点的 `localhost:10000`，本机（尤其 Windows）既没装 Hive 发行版，
也连不到那个端口。引擎层给 `config.hive.SSH_HOST` 就切到 SSH 通道：SQL 经 ssh 的 stdin
送到远端 `beeline -f /dev/stdin`，`--silent=true --outputformat=tsv2` 的结果原样回来。
此时 `HOST/PORT/DATABASE/JDBC_URL` 全按**远端视角**解释，`CLIENT` 是远端 beeline 路径。

```json
{
  "hive": {
    "SSH_HOST": "node0",
    "SSH_USER": "zhangsan",
    "CLIENT": "/opt/bigdata/hive/default/bin/beeline",
    "HOST": "localhost", "PORT": 10000,
    "DATABASE": "zjsm", "USER": "zhangsan",
    "TIMEOUT": 60000
  }
}
```

提前配好免密（`ssh zhangsan@node0` 直接可进）；`SSH_BIN` 可钉本机 ssh 绝对路径，
`SSH_PORT` / `SSH_OPTIONS`（参数数组）按需追加。SQL 只走 stdin，中文、单引号、反引号、
换行都不经 cmd → ssh → 远端 shell 的解析。Windows 上 Git Bash 版 ssh 的 MSYS 路径转换，
执行器已用 `MSYS2_ARG_CONV_EXCL` 禁掉。

`SSH_HOST` / `CLIENT`（远端路径）是机器配置，只在引擎层写，讲义 front-matter 无权指定；
讲义只需 `code-exec.hive.DATABASE` 这类与内容相关的参数。

## 目录结构

```
lib/                   引擎实现（bin 与测试之外的全部源码都在这层）
  index.js             引擎门面（parse / locate / run / replay / journalOf / traceOf / traceEntries / setTeacherTrace / teacherTraceOf / localRuns / stepsOf / guardStep / traceLoad / replayTrace / runDocument / fillTodos / labReportOf / events）
  journal.js           执行日志（全文档 ▶ 序列；result.session.seq + journalOf 供宿主渲染）
  trace.js             trace sidecar 纯函数层（JSONL 序列化/校验/重演计划；文件 I/O 在门面）
  preset.js            preset 六层解析核心（tech/course 装订 + 三护栏，纯函数）
  fences.js            块解析：info-string 词汇表 / 分章 / front-matter 子集（纯函数，可单测）
  front-matter.js      前言配置读取（code-exec.<段>.<键> → 顶层旧写法）
  sessions.js          会话注册表（懒建立 / 并发共享创建 / 死会话重建 / 空闲回收）
  chapter.js           章计划：setup/file/blocks 清单、内容指纹、file= 物化
  session-run.js       会话编排：物化 → 引导 → 过期链 → 运行/重放（语言无关）
  languages/           六个语言模块：认语言、查环境、给选项、路由 runner
  runners/             九个执行器：python(.session) / java(.session) / shell / powershell / query / hive(beeline) / job（纯 Node）
  mr/                  MR 执行器（hadoop 族，docs/MR-EXECUTOR.md）：JobSpec/RunReport 契约 +
                       collect/scaffolds/build/backend 管线（M0–M5c 全绿）+ P1 教学接线
                       （steps.js / todo.js / requires.js / guard.js，见 §11）
bin/mdcode2run.js      CLI（list / run / replay，--json 走契约）
test/                   测试套件（run-all.js 自动纳管）；测试标本在 test/fixtures/；真实 JDK / anaconda / mysql / Hive
                       按 MDX_* 门控，缺环境时对应段自动跳过
                       （可运行讲义样本已迁至 wenlan 仓 `samples/`：python / java 基础各一份
                       + MR 执行器标本；引擎行为回归见 test/mr-*.test.js，run-all 自动纳管）
TODO.md                路线图与已知问题
```

## 架构铁律

1. **引擎不知道 DOM 的存在**——document/window 零引用；呈现 = 消费者渲染结果契约。
2. **结果契约是唯一的墙**：`{ ok, kind, stdout, text, error }` 上扩展 `rows`（query）、
   `images`（图捕获）、`session`（文档会话 HUD）、`job`（作业句柄）、`expect`（断言失败时
   expected/actual）。上面三层不认识具体语言。
3. **一篇 md = 一个 notebook**（2026-11-23 改）：同文档同语言共享解释器状态（跨章延续），
   文档工作目录跨语言共享（shell put 的文件 java 读得到）；章只走判分分片（journal/trace 的 ch）。
4. **重放只有最后一块进流**——重放的意义是恢复状态，中间块的输出只会淹没观众。
5. **重放跳过作业块**——重放必须幂等安全，重启作业是手动 ▶ 的事。

## 已知边界

- CLI 的会话**不跨进程**：每条命令是新进程、新会话（文档工作目录在 tmp 稳定复用，
  file= 物化产物仍在）。跨块状态链路请用 `--replay`（一个进程内 setup → … → 目标块）。
- jshell 首次建会话（大 classpath）有秒级预热；`--timeout` 管的是单请求**静默**上限
  （超时会话作废、下次重建；有输出就续期，块级可用 `timeout=<秒>` 标注放宽）。
- 本机 `bash` 块默认走 Git Bash；`shell.RUNTIME: wsl` 切到 WSL（`wsl.exe [-d 发行版] --
  bash -c`），`auto` 在 Git Bash 缺失时才回退 WSL。WindowsApps 里的 `bash.exe` 是 WSL
  存根，引擎不会自动选中；要 WSL 就显式配 `RUNTIME: wsl`。`job` 块同源。
- 输出**默认不截断**（终端工具如实打印；2026-12-01 改）：shell 一次性、shell 会话、
  powershell 族全量回收 stdout/stderr，断言块对长输出（如 9 张表的 DataX 日志）不再
  因 2 万字符上限截尾而误判。超大输出会撑大结果卡片——宿主如需收窄，配
  `shell.MAX_OUTPUT_CHARS` / `powershell.MAX_OUTPUT_CHARS`（字符数）。
- mysql / hive 密码只放引擎层配置；前言层无权携带（讲义分享/进 git 的前提）。
- Hive 走 beeline：本地模式 `hive.CLIENT` 需指向可直接执行的 wrapper（beeline 由 Hive
  发行版提供，Hadoop 发行版不含；Windows 上 `beeline.cmd` 不能直接 spawn，要包一层可执行
  入口）。本机没有 beeline 或 HS2 只在集群节点上时，配 `hive.SSH_HOST` 走远程通道，见上节。
  spawn 不到可执行文件时返回中文诊断，不会把 `ENOENT` 原样丢给观众。
- SQL 方言用直标围栏：` ```hive `/`hql`/`hiveql`/`sparksql `（`dialect=` 标注已删除）。
- PowerShell 族只跑**本机**：不接远端 ssh、不接 `job`（异步作业原型归 bash 族）。默认先找
  PATH 上的 `pwsh`（PowerShell 7），再回退 Windows PowerShell 5.1；引擎配置
  `powershell.EXE` 可钉死解释器。Windows PowerShell 5.1 出错时会把整段命令文本回显到
  错误里，卡片上会看到引擎加的那行 UTF-8 编码前缀（不影响结论）。
