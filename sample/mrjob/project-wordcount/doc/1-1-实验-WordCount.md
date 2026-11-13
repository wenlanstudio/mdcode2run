---
title: 词频统计 WordCount（Maven 工程 · 姓名包名）
mr-job:
  name: WordCount
  scaffold: project
  mode: local
  projectDir: ../code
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

# 词频统计（Maven 工程 · 姓名包名）

学生工程就是课程目录下那一个 `code/`（Maven 结构，`pom.xml` / `src/main/java/…`
直接在下），包名用自己的姓名拼音 `com.zhangsan.hadoop`。本讲义在 `doc/`，故写
`projectDir: ../code`——基准是**讲义所在目录**，解析到同级 `code/`。讲义写
`mainClass: WordCountMain`（**简名，不带包**）——包名人人不同，写全名就只对一个人
成立；引擎按类名匹配并补上包名。同机残留多个包时会报「入口歧义」点名，不静默挑一个。

```text demo
课程目录/
├─ doc/
│  └─ 1-1-实验-WordCount.md   ← 本讲义（判分器）；projectDir 基准在此
└─ code/                      ← 单个 Maven 工程（IDEA 打开这一层；pom 归 IDE）
   └─ src/main/java/com/zhangsan/hadoop/
      ├─ WordCountMapper.java
      ├─ WordCountReducer.java
      └─ WordCountMain.java
```

## 约定

1. **包名 = `com.{姓名拼音}.{技术}`**：全班类名可以相同（`WordCountMapper`），
   包名区分人；学期累加时不会互相覆盖。
2. **讲义写简名 `mainClass: WordCountMain`**：包名因人而异；简名按类名匹配、自动补包名，同机残留多个包时点名歧义。
3. **只收 `.java`**：`pom.xml` 给 IDE 用，引擎用自己的 classpath 白名单编译提交。
4. **输入输出走 argv**：引擎提交时把 `input` / `output` 作为 `args[0]` / `args[1]`。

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

核对关：`match-output`（按行排序后与 golden 一致）与 `check-file`（产物存在）。
编译错误会按**工程内相对路径 + 学生行号**报出，例如
`com/zhangsan/hadoop/WordCountReducer.java:12: error: cannot find symbol`。
