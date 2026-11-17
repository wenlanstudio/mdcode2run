"use strict"
/**
 * env——MR 执行器的环境解析与 hermetic 配置（MR-EXECUTOR §3/§7）。
 *
 * 职责边界：收拢原型 run.js 已验证的全部 Windows 适配——JDK/Hadoop 环境解析
 * （2026-11-14 起单基线：JDK 17 + Hadoop 3.1.3，winutils 就在这份发行版的 bin 里）、
 * classpath 展开、hermetic core-site.xml。解析顺序与存在性探针是保真点，勿调整。
 * 三个 MDX_* override 是**遗留逃生口，已规划退役**：正确入口是宿主（文览）从
 * 设置面板把 JDK / Hadoop 路径经 opts.jdkHome / opts.hadoopHome 注入（env.js 的
 * override 首参），或走通用 java 模块的「文档 → 引擎 config → 系统变量」链。MDX_*
 * 只在宿主未传 override 时兜底，待文览面板上线后移除；日常无需设置。
 */
const fs = require("fs")
const path = require("path")

const WIN = process.platform === "win32"
const CP_SEP = WIN ? ";" : ":"

// JDK：MDX_JDK_HOME → JAVA_HOME（值可写 JDK 根目录，也可写 bin 目录）；单基线为 JDK 17
const jdkOf = override => {
  const home = String(override ?? process.env.MDX_JDK_HOME ?? process.env.JAVA_HOME ?? "").trim()
  if (!home) return null
  const bin = /[\\/]bin$/.test(home) ? home : path.join(home, "bin")
  const exe = name => path.join(bin, WIN ? `${name}.exe` : name)
  return fs.existsSync(exe("javac")) ? { bin, javac: exe("javac"), jar: exe("jar"), home } : null
}

// hadoop：MDX_HADOOP_HOME → HADOOP_HOME；必须是完整发行版（share/hadoop 下有客户端 jar）
//   —— 单基线固定 3.1.3；MDX_HADOOP_HOME 只在 HADOOP_HOME 未指向完整发行版时才需要
const hadoopHomeOf = override => {
  for (const candidate of [override, process.env.MDX_HADOOP_HOME, process.env.HADOOP_HOME]) {
    const home = String(candidate ?? "").trim()
    if (home && fs.existsSync(path.join(home, "share", "hadoop", "common"))) return home
  }
  return null
}

// 原生层（winutils.exe + hadoop.dll 所在的 bin）：单基线下就是 3.1.3 自己的 bin，
// HADOOP_HOME / jarHome 都能命中；仍保留多候选解析以兼容宿主 override 与旧机器。
// 解析：显式 override（宿主配置层）→ MDX_WINUTILS_HOME → 带着 winutils 的 HADOOP_HOME → jar 目录自己。
const nativeHomeOf = (override, jarHome) => {
  for (const candidate of [override, process.env.MDX_WINUTILS_HOME, process.env.HADOOP_HOME, jarHome]) {
    const home = String(candidate ?? "").trim()
    if (home && fs.existsSync(path.join(home, "bin", WIN ? "winutils.exe" : "winutils"))) return home
  }
  return null
}

// javac classpath：job.classpath（分号分隔，支持 dir/*）优先，否则发行版客户端 jar 全集
const expandCpEntry = entry => {
  const p = entry.trim()
  if (!p) return []
  if (p.endsWith("*")) {
    const dir = p.slice(0, -1)
    try {
      return fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(".jar")).sort().map(f => path.join(dir, f))
    } catch { return [] }
  }
  return [p]
}

const classPathOf = (fmCp, hadoopHome) => {
  if (String(fmCp ?? "").trim()) {
    return String(fmCp).split(CP_SEP).flatMap(expandCpEntry).join(CP_SEP)
  }
  if (!hadoopHome) return ""
  const subs = ["common", "common/lib", "hdfs", "hdfs/lib", "mapreduce", "mapreduce/lib", "yarn", "yarn/lib"]
  const jars = []
  for (const sub of subs) {
    const dir = path.join(hadoopHome, "share", "hadoop", ...sub.split("/"))
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f.toLowerCase().endsWith(".jar")) jars.push(path.join(dir, f))
      }
    } catch { /* 发行版缺子目录不致命 */ }
  }
  return jars.join(CP_SEP)
}

/**
 * 本地跑的 hermetic 配置：默认的 /tmp、/tmp/hadoop/mapred/staging 这类无盘符路径
 * 在 Windows 原生层（winutils/hadoop.dll）上 mkdirs 直接失败——全部钉进作业工作目录
 * （带盘符）。走 classpath 上的 core-site.xml：-D 系统属性对 Hadoop 配置键无效。
 */
const hermeticConf = workdir => {
  const W = workdir.split(path.sep).join("/")
  fs.writeFileSync(path.join(workdir, "conf", "core-site.xml"), `<?xml version="1.0"?>
<configuration>
  <property><name>hadoop.tmp.dir</name><value>${W}/tmp</value></property>
  <property><name>mapreduce.jobtracker.staging.root.dir</name><value>${W}/staging</value></property>
  <property><name>mapreduce.cluster.local.dir</name><value>${W}/local</value></property>
  <property><name>yarn.app.mapreduce.am.staging-dir</name><value>${W}/staging</value></property>
</configuration>
`, "utf8")
}

module.exports = { WIN, CP_SEP, jdkOf, hadoopHomeOf, nativeHomeOf, expandCpEntry, classPathOf, hermeticConf }
