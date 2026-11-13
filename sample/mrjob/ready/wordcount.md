---
title: 词频统计 WordCount（可直接运行）
mr-job:
  name: WordCount
  types:
    in: LongWritable, Text
    map-out: Text, IntWritable
    out: Text, IntWritable
  combine: reduce
  input: data/bigdata.txt
  output: out/wordcount
  jar: wc.jar
  imports:
    - java.util.StringTokenizer
---

# 词频统计 WordCount

一份**可执行的** MapReduce 讲义。front-matter 里的 `mr-job:` 段声明作业骨架（类名、各阶段泛型、Combiner 策略、输入输出路径），正文只写各阶段的**方法体片段**。类名、泛型、import 清单、驱动 `main` 全部由引擎织入生成，正文不写它们。

## 一、要解决什么

给定任意文本，统计每个单词出现了几次。它是所有「分组 + 累加」类作业的原型：把「单词, 1」换成别的关键字和数值，骨架完全不变。

## 二、数据流

```text demo
(LongWritable, Text)  --map-->  (Text, IntWritable)  --shuffle-->  (Text, Iterable<IntWritable>)  --reduce-->  (Text, IntWritable)
 行偏移, 一行文本              单词, 计数 1                         同词的全部计数                   单词, 总次数
```

`LongWritable` 是 TextInputFormat 规定的行偏移占位，本作业用不到它。三个泛型槽位由 `mr-job.types` 按固定顺序声明；map 的输出类型同时就是 reduce 的输入类型，一致性由织入器保证，学生不必手写。

## 三、Mapper

每行调用一次 `map`，把行切成单词，每个单词发一条「单词, 1」。形参固定为 `key`、`value`、`context`，只写方法体：

```java map
Text word = new Text();
IntWritable one = new IntWritable(1);

StringTokenizer itr = new StringTokenizer(value.toString());
while (itr.hasMoreTokens()) {
    word.set(itr.nextToken());
    context.write(word, one);
}
```

`StringTokenizer` 来自 front-matter 的 `imports` 声明，织入器会把它写进生成文件的 import 清单。这里把 `word` / `one` 声明在方法体内，是因为骨架只开放方法体；真实工程应提升为类字段复用，避免每行重复创建对象——这正是「文档即作业」协议的教学边界：**约定消除样板，但替换不了性能意识**。

织入后的骨架长这样（示意块，不参与执行）：

```java demo
public class WordCountMapper extends Mapper<LongWritable, Text, Text, IntWritable> {
    @Override
    protected void map(LongWritable key, Text value, Context context) {
        // 这里就是上面那段方法体
    }
}
```

## 四、Reducer

框架把同一个 key 的所有 value 收成一组，交给一次 `reduce`。累加后只输出一次，所以 `context.write` 必须落在循环**外面**：

```java reduce
int sum = 0;
for (IntWritable val : values) {
    sum += val.get();
}
context.write(key, new IntWritable(sum));
```

若把 `write` 误写进循环，会退化成「逐条原样输出」，结果行数暴涨——这是本作业最常见的错误。

## 五、Combiner

front-matter 写了 `combine: reduce`，织入器会在驱动里生成 `setCombinerClass(WordCountReducer.class)`：map 端先做一次本地预聚合，减少 Shuffle 传输量。求和满足结合律，所以能直接复用 Reducer。换成求平均这类不满足结合律的聚合，就要写独立的 `java combine` 片段，且不能同时声明 `combine: reduce`。

## 六、输入数据

数据块会在运行前物化进作业工作目录；`mr-job.input` 的相对路径以工作目录为基准：

```file=data/bigdata.txt
hadoop mapreduce
hadoop wordcount
mapreduce is fun
hadoop hadoop
```

## 七、提交

驱动类 `WordCountMain`、作业配置（InputFormat / OutputFormat / Mapper / Reducer / Combiner / 各阶段类型）、`main` 方法全部由骨架生成：

```bash job
hadoop jar wc.jar WordCountMain data/bigdata.txt out/wordcount
```

MapReduce 规定输出目录必须不存在，引擎会在提交前自动清除上次结果，所以可以反复运行。

## 八、预期输出

单 reducer 下按 key 字典序输出，结果为 `out/wordcount/part-r-00000`：

| 单词      | 次数 |
| --------- | ---- |
| fun       | 1    |
| hadoop    | 4    |
| is        | 1    |
| mapreduce | 2    |
| wordcount | 1    |

核对关：行数 = 不同单词数；每行第二列是该词出现次数；次数总和 = 输入单词总数 9。

```bash demo
cat out/wordcount/part-r-00000
```

## 九、本机运行（教师附注）

本机环境（2026-11-14 起统一为**单基线**）：JDK 17 + Hadoop 3.1.3，`HADOOP_HOME` 固定指向
`D:\bigdata\hadoop\hadoop-3.1.3`。这份发行版自带 `bin/winutils.exe` / `hadoop.dll` 与完整
`share/hadoop`，不再需要第二个 winutils 工具包，也不再需要 `MDX_*` 覆盖。直接跑：

```bash demo
node ../cli.js wordcount.md run
```

Windows 下也可以直接双击同目录的 `run.cmd`（脚本内钉死了这两条基线，系统环境变量尚未刷新时用它）。每次运行在 `ready/.mdjob/r-<时间戳>-<随机>/` 开全新沙箱（旧目录自动回收、保留最近 3 个）：

```text demo
.mdjob/r-*/src/*.java                织入生成的三个源文件
.mdjob/r-*/classes/*.class           编译产物
.mdjob/r-*/wc.jar                    作业 jar
.mdjob/r-*/out/wordcount/part-r-00000  结果文件
```

换机器时改 `run.cmd` 里的 `JAVA_HOME` / `HADOOP_HOME` 两行即可。引擎按
`MDX_JDK_HOME → JAVA_HOME` 找 JDK、`MDX_HADOOP_HOME → HADOOP_HOME` 找完整发行版，
原生层在同一发行版的 `bin/` 里自动命中，无需 `MDX_WINUTILS_HOME`。

> 说明：本文只使用 mrjob 协议（front-matter `mr-job:` 段，加上 `java map`、`java reduce`、`file=` 围栏）。教学判分用的 `step`、`check-file`、`match-output` 等指令属于另一套 TEACHING-SPEC 语法，当前原型不解析，请勿混入本文。
