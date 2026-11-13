---
title: 词频统计 WordCount（完整工程档）
mr-job:
  name: WordCount
  scaffold: project
  mode: local
  projectDir: student-src
  mainClass: WordCountMain
  input: data/bigdata.txt
  output: out/wordcount
  golden:
    path: out/wordcount/part-r-00000
    content: "a\t3\nb\t2\nc\t1"
    compare: sorted-lines
  asserts:
    - kind=match-output
    - kind=check-file path=out/wordcount/part-r-00000
---

# 词频统计（完整工程写法）

**`scaffold: project`：工程不进 md。** 讲义只写题面、输入与核对关；学生代码放在
文档旁的工程目录里（`mr-job.projectDir` 指向它），引擎扫该目录收全部 `.java`，
零织入——不生成类壳、不改一个字，直接编译、打包、提交。

```text demo
wc-project/
├─ wordcount.md          ← 本文（题面 + 断言）
└─ student-src/          ← 学生工程（只收 .java）
   ├─ WordCountMapper.java
   ├─ WordCountReducer.java
   └─ WordCountMain.java
```

## 三个约定

1. **只收 `.java`**：资源/配置不进工程目录（输入数据请用 `file=` 块，引擎会物化到工作目录）。
2. **入口两道可选**：不写 `mainClass` 时引擎扫 `public static void main` 探测（恰一个才通过，
   多个会点名）；写了就按声明核对。
3. **输入输出走 argv**：引擎提交时把 `input` / `output` 作为 `args[0]` / `args[1]` 传给主类，
   驱动里直接 `new Path(args[0])` 即可，不要再写死路径。

> 本档**只能用 `mode: local`**（unit 需要引擎自备的 stub 驱动，project 档学生自带驱动，
> 无 stub 可织）。纯逻辑题想秒级跑，请改用 `scaffold: body/class` + `mode: unit`。

## 学生工程（示意）

```java demo
public class WordCountMapper extends Mapper<LongWritable, Text, Text, IntWritable> {
    private final Text word = new Text();
    private final IntWritable one = new IntWritable(1);

    @Override
    protected void map(LongWritable key, Text value, Context context)
            throws IOException, InterruptedException {
        for (String w : value.toString().split("\\s+")) {
            if (w.isEmpty()) continue;
            word.set(w);
            context.write(word, one);
        }
    }
}
```

驱动负责装配与路径（`args[0]` 输入、`args[1]` 输出）：

```java demo
Configuration conf = new Configuration();
Job job = Job.getInstance(conf, "wordcount");
job.setMapperClass(WordCountMapper.class);
job.setReducerClass(WordCountReducer.class);
job.setCombinerClass(WordCountReducer.class);
FileInputFormat.setInputPaths(job, new Path(args[0]));
FileOutputFormat.setOutputPath(job, new Path(args[1]));
System.exit(job.waitForCompletion(true) ? 0 : 1);
```

## 输入数据

```file=data/bigdata.txt
a
a b
a b c
```

## 预期输出

```text demo
a	3
b	2
c	1
```

核对关：`match-output`（按行排序后与 golden 一致）与 `check-file`（产物存在）都应打 ✓。
引擎还会核对 `mainClass` 存在、类名与声明一致、javac 通过——错误按**学生文件行号**直接报出
（project 档零织入，不需要行号回映）。
