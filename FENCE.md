# 围栏标记规则（Fence Markers）

mdcode2run 怎么对待一个代码块，**全部由围栏开启行的 info-string 决定**。这份是
`fences.js::parseFenceInfo` 的权威规则说明——文档与代码不符时，以代码为准。

> 简版见 `README.md`「块角色词汇表」；本文是详版，含语法、冲突矩阵、消费状态与示例。

## 1. 语法

围栏开启行长这样：

```
```lang  flag1 flag2  key1=val1 key2="val with space"
```

- 三个及以上反引号 `` ` `` **或**波浪号 `~`，可缩进 0–3 空格。
- **`lang` 在最前**：小写化后用于路由语言模块；空则视为不支持。
- `lang` 之后是空格 / 制表符分隔的 token，分两类：
  - **旗标**（裸词）：`demo` / `setup` / `job`
  - **键值**：`file=` / `expect=`（断言，§4）/ `timeout=<秒>`（块级静默超时，§4）
- 值可单双引号包住（路径含空格时必须加引号）：`file="my data.csv"`。
- **未知 token 一律忽略**；但未知的 `key=value` 记入 `problems`（多半是拼错标注）。
- 值大小写**原样保留**；键名与旗标小写化后识别。
- 反引号 `` ` `` 出现在 info-string 里会截断解析（取第一个 `` ` `` 之前的内容）。

> 块正文里的 ```` ``` ```` 内容、行内 `code` 都不影响解析——`parseFences` 只认开启行的 info。

## 2. 角色（role）

`role` 是单个块的最高裁决，取值之一。判定优先级见 §6。

| role     | 含义                               | 进过期链 | 可执行 | 物化 | 进重放 |
| -------- | ---------------------------------- | -------- | ------ | ---- | ------ |
| `code`   | 普通可执行块，文档会话内跑         | ✓        | ✓      | —    | ✓      |
| `setup`  | 引导块，会话建立时自动先跑，须幂等 | —        | ✓      | —    | ✓      |
| `demo`   | 示意块，伪代码 / 终端转写          | —        | ✗      | —    | ✗      |
| `file`   | 文件块，▶ = 只把自己写盘（本地或远程，自执行） | —        | ✓      | ✓    | —      |
| `todo`   | TODO 占位块，▶ = 从学生工程回填（仅 mr project 档，见 §3） | — | ✗ | — | ✗ |
| `invalid`| 标注冲突，仅作展示，不参与任何流程 | —        | ✗      | ✗    | ✗      |

> 「进过期链」指按文档序纳入会话状态推进；`setup` 不进过期链（它在链之前自动跑），
> 但重放会跑它。`file` 块是**独立的自执行动作**：点自己的 ▶ 才写盘，不靠会话建立
> 时"路过"顺带物化整章（A 方案，见 §4）；它不进会话、不进重放。`demo` / `invalid`
> 一律不进任何执行流。
>
> `expect=` 不是角色——是挂在 `code`/`setup` 上的核对修饰（§4），冲突裁决见 §6。

唯一可执行角色集在 `index.js::RUNNABLE_ROLES = new Set(["code", "setup", "file"])`——改这里
等于改执行资格，别在别处另判。

## 3. 旗标

### `demo` —— 示意块

````
```bash demo
$ hdfs dfs -ls /            # 这是讲台演示的转写，不真的执行
```
````

不执行、不进重放。用于「我想展示这条命令长这样但不让它跑」。

### `setup` —— 引导块

````
```python setup
import pandas as pd
DATA = "/data/lesson.csv"
```
````

会话建立时**自动先跑一次**，要求幂等（重复跑结果一致）。重放链开头也会跑它。
**与 `demo` / `file` / `job` 互斥**（见 §6）。

### `job` —— 作业模式

````
```bash job
python train.py --epochs 50
```
````

`job` 是**执行模式**不是角色——块仍是 `code`，但走异步路径：立即返回句柄
（`result.job`），日志持续外发，可终止。语义见 `runners/job.js`（树杀）。

- 与 `demo` / `setup` / `file` 互斥。
- **仅本机**：远端作业（`MODE=remote` 或块内含 `[user@host ~]$` 提示符）带 `job`
  会直接报错——杀 ssh 连接是假终止，v1 不做。
- 重放**跳过作业块**（重放须幂等安全，重启作业是手动 ▶ 的事）。

### `todo` —— TODO 占位块（仅 mr project 档，TEACHING-SPEC §3.5）

````
```java todo class=WordCountMapper
（占位：请在工程中完成 WordCountMapper）
```
````

`todo` 是**独立角色**，走专用词表（不进 §4 的通用 `file=` / `expect=` 解析）：

| 参数 | 含义 |
| --- | --- |
| `class=<类名>` | 按类型声明定位工程文件（姓名包名无关） |
| `file=<相对路径>` | 按工程内相对路径定位（与 `class=` 二选一） |
| `method=<方法名>` | 可选：方法级括号配对抽取，探针失败回退整文件 |

- **仅 `scaffold: project` 档开放**：只有它有「md 之外的学生工程」这个回填源。
  body / method / class 三档的片段块、以及 mr 文档里的普通块，学生**直接在块内填写、
  块内 ▶ 执行**（`expect=` 核对），零新语法。
- ▶ 不是执行：引擎只读工程、替换块内容；工程文件变更由 `sourceHash` 比对标 stale。
- **回填的唯一目的 = 生成实验报告留存**（讲义 + 学生代码），**不参与判分**。
- `parse().blocks` 里这类块是 `fillable: true / runnable: false`，`locate()` 返回 null。
- 未知标注 / `class=` 与 `file=` 并存 / 路径逃逸 → `problems`，占位保持原样。

## 4. 键值标注

### `file=<相对路径>` —— 文件块

````
```csv file=data/sales.csv
date,amount
2026-01-01,100
```
````

- 默认物化进**文档工作目录**（见 §7），跨语言、跨章共享（shell put 的文件 java 读得到）。
- 值必须是**相对路径**：禁空、禁绝对（`/` 或 `C:\` 开头）。普通路径还禁 `..` 逃逸。
  违反记 `problems`，块降级为 `invalid`。
- 前缀 `../`（或 `..\`）表示**文档同级相对路径**：相对文档所在目录解析，其后不得再有
  `..` 或绝对路径。用于 `course/doc/讲义.md` → `course/code/源码.java` 这类落点。
  例如开栏写 `java file=../code/MiniYarnTask.java`（前后各加三反引号围栏），
  文件写到文档同级的 `code/` 下。
  越出文档同级目录（如 `../../x`）记 `problems`，块降级 `invalid`。
- **块自己点 ▶ 写盘**：`file` 块有执行按钮，点了只写它自己这一个文件，不建会话、
  不跑 setup、不带整章其它 file 块。这是独立动作，不是会话的副作用（A 方案）。
- 顺序由使用者掌握：谁读这个文件，就先点它的 file 块。判分层的 trace 只给步骤排序，
  **不驱动执行**——它不会替你点 file 块。
- 两种作用域都在**每次点 ▶ 时重写**目标文件；文档同级档适合放讲义定义的骨架，
  学生改动会被下一次点 ▶ 覆盖，别在上面做持久作答。
- 语言标记随意（`csv` / `text` 都行）——`file=` 一旦出现，块角色就是 `file`，不看语言；
  未注册语言（text/xml/csv）同样有 ▶，因为执行的是写盘而不是解释该语言。

#### `file=user@host:/abs/path` —— 远程物化

````
```python file=root@node0:/opt/dw/shop/02-datax-sync/gen_sync_jobs.py
#!/usr/bin/env python
...
```
````

- 值形如 `user@host:/abs/path`（SCP 风格，与 `scp` 的目标写法一致）时，块角色仍是 `file`，
  但落点改为**远程节点的绝对路径**（本地相对路径规则不适用）。块头直接声明"以哪个用户在哪个主机写这个文件"。
- 兼容旧写法 `@host:/abs/path` 与 `@user@host:/abs/path`，但不推荐（双@易误读）。
- 用户名解析优先级：块标注 `user@host` → 引擎配置 `shell.USER` → front-matter `user`
  → 第一个凭据键。主机同理：`user@host` → `shell.HOST` → front-matter `host`。
  密码只从 front-matter 凭据 / `shell.PASSWORD` 取，不写进块标注。
- 认证复用 `runners/ssh-conn.js::connectRemote`：**agent / 私钥免密优先**，密码回退；
  与远端 shell、hive-ssh 同一套语义。学生本地不需要 Python、不需要 `scp`、不需要 `remote_run.py`。
- 写入是 **SFTP 临时文件 + rename**：先写 `<path>.mdcode2run-<pid>-<ts>.tmp`，
  再原子替换目标，中断不会留下半截文件；写完核对字节数并回传 sha256。
- 可选 `shell.REMOTE_ALLOW_PATHS`（逗号/分号分隔或数组）限制允许写入的远程路径前缀；
  不配则不限。路径含空格用引号把整个 `file=` 值包住。
- 结果契约不变：`result.text = 已物化 user@host:/path`，失败走 `ok:false + error`。
  `parse().blocks[]` 会带 `fileScope:"remote"` 与 `remote:{user,host,path}`，宿主可据此渲染块头。

### `expect=<串>` —— 断言（执行后核对）

````
```python expect=6
1 + 2 + 3
```

```bash expect="@out/part-r-00000:hello 2"
hadoop jar wc.jar WordCount in out
```
````

三种形态，一个键：

- `expect=<串>`：输出面（stdout 与 text 合并，trim、归一换行）**包含** `<串>`
- `expect=@<相对路径>`：文档工作目录内文件**存在且非空**
- `expect=@<相对路径>:<串>`：文件存在且内容（UTF-8）**包含** `<串>`

- 核对对象是输出面而非单独 stdout：eval 族尾表达式回显落在 `result.text`（python-session
  即如此），只查 stdout 会让 `1 + 2 + 3` 挂 `expect=6` 必败。
- 不改变 role；仅 `code` / `setup` 可挂，与 `demo`/`file=`/`job` 互斥（§6）。
- 路径规则同 `file=`（相对、禁绝对、禁 `..`）——相对路径不含冒号，取第一个 `:` 分路径
  与串；盘符冒号（`@D:/…`）先于分隔判掉。
- 检查时机 = 块执行后；产物文件按文档工作目录解析（`chapterWorkdir`，同文件依赖边）。
- 失败 → `ok:false`，`expected/actual` 进结果契约；`setup` 挂它失败 → 会话建立中止
  （且 setup 签名不提交，下次重试仍重跑引导）。
- query 的 rows 结构化比对 v1 不做。
- 值含空格须加引号（§1）；值为空或 `@` 路径非法 → 记 problem，块降级 `invalid`。
- 状态：**已接线（2026-11-12）**——解析 `fences.js`、核对 `lib/expect.js::checkExpect`、
  落点三处（setup 循环 / replay 循环 / 门面单块 chokepoint）。

### `timeout=<秒>` —— 块级静默超时

````
```bash timeout=300
hadoop jar wc.jar WordCount input.txt output/
```
````

- **语义是「无输出上限」，不是总预算**：会话族每收到输出就重置看门狗——持续产出的
  长任务（编译、日志流）不被误杀；真正挂死的请求（`read` 等 stdin、死锁）照样被收走。
  一次性族（`SESSION=false` 逃生口）是进程总上限。
- 超时即销毁：请求窗口收掉、子会话终止，下次 ▶ 重建（cd/env 归零）。
- 值须为**正整数秒**；非法（空 / 非数字 / 0）记 `problems`，块不执行。
- 不参与角色裁决：`code`/`setup` 上生效；`demo`/`file=`/`job` 上写了只是不被消费
  （不降级）——job 本就不设超时。
- 优先级：块级 `timeout=` > 配置（`TIMEOUT`/`LOCAL_TIMEOUT`/`REMOTE_TIMEOUT`）> 默认 60s。
- 状态：**已接线（2026-11-30）**——解析 `fences.js`、会话编排 `session-run.js`
  （setup / 重放链 / 当前块逐块生效）、一次性执行 `runners/shell.js`。

### ~~`session=<名>`~~ / ~~`dialect=<名>`~~ / ~~`workdir=<路径>`~~ —— 已移除

三个键值标注**已按 DESIGN §12 删除**（v0.1 曾解析存档但从未接线，六门课验证零需求）。
现在写它们会记 `未知标注` problem，块降级为展示块（不执行、不物化），problems
消息会点名是哪个标注——旧文档带这些标注不会炸，只是对应块不再跑。

替代写法：

| 旧意图 | 现在怎么做 |
| --- | --- |
| ` ```sql dialect=hive ` 切方言 | 直接用直标围栏 ` ```hive ` / `hql` / `hiveql` / `sparksql` |
| ` ```python session=explore ` 具名会话 | v1 无具名会话：一篇 md 同语言就是一个会话（v2 储备） |
| ` ```bash workdir=/tmp/job1 ` 换目录 | 文档工作目录由「文档路径」派生，块内代码自己 `cd` / 用绝对路径 |

## 5. 语言标签

`lang` 小写化后路由到语言模块；每个模块有一组识别标签：

| 模块     | 默认识别标签                     | 执行原型  | 备注                                   |
| -------- | -------------------------------- | --------- | -------------------------------------- |
| python   | `python` `py`                    | eval      | 常驻解释器，同章共享命名空间           |
| java     | `jshell` `java`                  | eval      | 常驻 JShell，标本用 `java` 标注        |
| shell    | `bash` `sh` `shell`              | exec / job / tunnel | 本机 Git Bash 或 WSL；tunnel 路由靠**块内提示符**，不是 lang |
| powershell | `powershell` `pwsh` `ps1`      | exec      | 本机 Windows PowerShell / PowerShell 7；不接远端、不接 job |
| mysql    | `sql` `mysql`                    | session/query | 常驻连接，→ rows                  |
| hive     | `hive` `hql` `hiveql` `sparksql` | session/query | Thrift 常驻会话，回退 beeline      |
| file     | 任意（标注 `file=` 决定）        | write     | 点 ▶ 只写自己这一个文件，不执行语言    |

标签集可被引擎层 / 前言层配置覆盖：

```yaml
code-exec:
  java:  { LANGS: [jshell, java, scala] }   # 给 jshell 加 scala 别名
```

> 四个执行原型不是靠 lang 分的，是靠**形状**分：eval 常驻、exec 一次性、query 出行列、
> write 写文件（file 块）、job 异步、tunnel 远端。lang 只是入口，最终路由看语言模块 + 旗标 + 块内容。

### 本机 shell 的 Git Bash / WSL 选择（`shell.RUNTIME`）

`bash` / `sh` / `shell` 块在本机有两条执行路径，由引擎配置 `shell.RUNTIME` 决定：

| 值 | 行为 |
| --- | --- |
| `auto`（默认） | Git Bash 优先，找不到才回退 WSL——保护既有讲义的执行环境不漂移 |
| `git-bash` | 强制 Git Bash，找不到直接报错，不回退 |
| `wsl` | 强制 WSL（`wsl.exe [-d <distro>] -- bash -c <script>`），忽略 Git Bash |

`shell.WSL_EXE` 可钉死 wsl.exe 路径，`shell.WSL_DISTRO` 指定发行版（`wsl.exe -d`），
`shell.LOCAL_SHELL` 是两种模式都认的旧旋钮。WindowsApps 里的 `bash.exe` 是 WSL 的
0 字节存根，引擎**永不**自动选中它——要 WSL 就显式 `RUNTIME: wsl`。`job` 块走同一套规格。

## 6. 角色冲突矩阵

`parseFenceInfo` 把所有「能定角色」的标注收集进 `roles`，再按下表裁决：

| 出现的标注                    | 结果 role        | problems                          |
| ----------------------------- | ---------------- | --------------------------------- |
| （无）                        | `code`           | —                                 |
| `demo`                        | `demo`           | —                                 |
| `setup`                       | `setup`          | —                                 |
| `file=`                       | `file`           | —                                 |
| `demo` + `setup`              | `invalid`        | `角色冲突：demo + setup`          |
| `file=` + `setup`             | `invalid`        | `角色冲突：file + setup`          |
| 任意角色 + `job`              | 见下              |                                   |
| `job` 单独（仍是 code）       | `code` + `job:true` | —                              |
| `job` + `demo`/`setup`/`file` | `invalid`        | `job 与 demo/setup/file 互斥`     |
| `expect=` + `demo`/`file=`/`job` | `invalid`     | `expect 与 demo/file/job 互斥`    |
| `expect=` + `setup`           | 角色照常         | 校验引导块本身（失败中止会话建立） |
| `expect=` 值非法（空值 / `@` 路径绝对或含 `..`） | `invalid` | `expect= 须为 <串> 或 @<相对路径>` |
| `timeout=` + 任意 | 角色照常 | 运行参数，不参与角色裁决 |
| `timeout=` 值非法（空 / 非数字 / 0） | 角色照常 | `timeout= 须为正整数秒：<值>`（problems 非空 → 块不执行） |
| 未知 `key=`                   | 角色照常         | `未知标注 key=`                    |
| 重复同 `key=`                 | 用第一个         | `重复标注 key=`                    |
| `file=` 值非法                | `invalid`        | `file= 须为文档工作目录内相对路径，或文档同级相对路径 ../<路径>` |

（`session=`/`dialect=`/`workdir=` 已删除——写它们命中上一行「未知 key=」规则，
记 problem、块降级展示，见 §4。）

**`problems` 非空的块不参与执行 / 物化 / 重放，只作展示。** 这是有意为之——
拼错标注宁可静默降级，也别让讲义在讲台上炸。

## 7. 文档 = 会话边界（2026-11-23 改）

h1（`# 标题`，行首 0–3 空格）仍是教学单元，但只作**判分分片**（journal/trace 的 ch）与
UI 跟随单位；**不再是会话边界**。一篇 md 就是一个 notebook。规则：

- 同**文档**同语言共享一个会话（共享命名空间 / JVM 状态），跨章延续；换文档才换会话。
- **文档工作目录**跨语言、跨章共享，key = `文档路径`——shell put 的文件、默认 `file=`
  块点 ▶ 写出的文件、java 读的 class 文件都在同一个目录里。带 `../` 前缀的 `file=` 例外：
  它落到文档同级目录（见 §4），不参与文档沙箱隔离。
- file 块写盘不依赖会话是否建立：哪怕本文档一个 java/python 块都没跑过，点 file 块的 ▶
  照样写文件（文档工作目录按需创建）。反过来，跑 java 块**不再**顺带写出任何 file 块。
- 跨章共享：换章不换会话、不换工作目录；章只让 journal 分片与 ▶ 序号各自记在同一章里。
- 围栏**内部**的 `#` 不是标题（代码注释不算）；front-matter 里的 `#` 也不是（YAML 注释）。
- 首个 h1 之前的内容属于**隐式首章**（title 为空串），仅当其中确有围栏才保留；
  不规范文档没 h1 时整篇落进这一个隐式章，其 `chapterLine = -1`（与文档级 sentinel 同值）。

（具名会话、自定义工作目录属于 v2 储备，见 DESIGN §12——v1 唯一规则是文档 = 会话。）

## 8. 文档级默认（front-matter `code-exec:`）

不在 info-string 里、但与围栏执行强相关——讲义自包含的配置层：

```yaml
---
code-exec:
  java:   { class-path: "D:/repo/hadoop-client-3.1.3/*", JAVA_HOME: "D:/jdk-17" }
  python: { PYTHON_PATH: "D:/anaconda3/python.exe" }
  mysql:  { HOST: db.example.com, DATABASE: homework }
  hive:   { HOST: hs2.example.com, DATABASE: homework }
---
```

- 只支持映射嵌套 + 标量值，不解析 YAML 其余语法；`code-exec:` 段结束于顶层键出现。
- `hive` 前言层只认 `HOST` / `PORT` / `DATABASE` / `USER` / `JDBC_URL`；`CLIENT`（beeline
  路径）、`SSH_HOST`（远程通道）属引擎层机器配置，不写进讲义（见 README「Hive 走 SSH」）。
- **秘密（密码 / ssh 档案）永远不写这里**——只放引擎层 `createEngine({ config })`。
  这是讲义能进 git / 分享的前提。
- 优先级：fence meta（块级）> front-matter `code-exec:`（文档级）> 引擎层 config。

## 9. 示例

**好**

````
# 第三章 WordCount

```bash setup
export HADOOP_HOME=/opt/hadoop
```

```java
// jshell 会话内，第三章的所有 java 块共享状态
Path p = Paths.get("/input");
```

```csv file=input.txt
hello world
hello hadoop
```

```bash
hadoop jar wc.jar WordCount input.txt output/
```

```bash timeout=300
# 这块可能要跑几分钟：静默超时放宽到 300s（有输出就续期，不受 60s 默认限制）
hadoop jar wc.jar WordCount input.txt output-big/
```

```sql
SELECT word, COUNT(*) FROM wc GROUP BY word;
```

```python expect=6
1 + 2 + 3
```

```bash expect="@out/part-r-00000:hello 2"
hdfs dfs -cat out/part-r-00000
```
````

**坏（会降级为 invalid，仅展示）**

````
```bash demo setup              角色冲突（demo + setup）
```csv file=/abs/path.csv       file= 用了绝对路径
```bash job setup               job 与 setup 互斥
```bash demo expect=ok          expect 与 demo 互斥
```
````

**记 problem 降级展示（标注已删除，见 §4）**

````
```python session=exp    未知标注 session= → 块不执行
```sql dialect=hive      未知标注 dialect= → 用 hive 请直标 ```hive 围栏
```
```

## 10. 已知限制（与 `TODO.md` 对齐）

- 块正文里的 `[user@host ~]$` 提示符是 **shell 模块的 tunnel 路由判据**，不在
  info-string 里——写法见 `runners/shell.js::parsePromptTarget`。

## 附：解析函数清单（`fences.js`）

| 函数                  | 作用                                                        |
| --------------------- | ----------------------------------------------------------- |
| `parseFenceInfo`      | 解析单条 info-string → `{ lang, meta }`                      |
| `parseFences`         | 解析全文围栏 → `[{ lang, code, meta, line, end }]`          |
| `parseChapters`       | 按 h1 分章，把围栏归属到章                                  |
| `parseCodeExecFrontMatter` | 读 front-matter `code-exec:` → `{ config, problems }`  |
| `locateFence`         | 用 (lang, code) 在围栏列表里定位下标（会话/过期链的锚）     |
| `fullFenceCode`       | 放映态切片还原：用片段的连续行回源码找完整块                |
| `sourceFences`        | 读源码 + 解析，读不到返回 `[]`（调用方退回原样执行）        |
