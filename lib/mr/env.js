"use strict"
/**
 * env——MR 执行器的环境解析与 hermetic 配置（MR-EXECUTOR §3/§7）。
 *
 * 职责边界：收拢原型 run.js 已验证的全部 Windows 适配——JDK/Hadoop 环境解析
 * （单基线：JDK 17 + Hadoop 3.1.3，winutils 就在这份发行版的 bin 里）、
 * classpath 展开、hermetic core-site.xml。解析顺序与存在性探针是保真点，勿调整。
 *
 * 单一目录模型（2026-11-19）：面板只让填 JDK 与 Python，Hadoop 路径走系统
 * HADOOP_HOME（学习场景无多版本需求），winutils 的 bin 由用户合并进 Hadoop 的
 * bin——故原生层锚点恒等于 hadoopHome/bin，不再有独立的 winutilsHome 候选链。
 * MDX_JDK_HOME / MDX_HADOOP_HOME 是**本机测试逃生口**（jenkins/jdk8 系统等），
 * 不是面板字段；宿主面板经 opts.jdkHome 注入，Hadoop 无 override。
 */
const fs = require("fs")
const path = require("path")

const WIN = process.platform === "win32"
const CP_SEP = WIN ? ";" : ":"

// JDK：override（面板注入）→ MDX_JDK_HOME（本机测试逃生口）→ JAVA_HOME；单基线为 JDK 17。
// 值可写 JDK 根目录，也可写 bin 目录。
const jdkOf = override => {
  const home = String(override ?? process.env.MDX_JDK_HOME ?? process.env.JAVA_HOME ?? "").trim()
  if (!home) return null
  const bin = /[\\/]bin$/.test(home) ? home : path.join(home, "bin")
  const exe = name => path.join(bin, WIN ? `${name}.exe` : name)
  return fs.existsSync(exe("javac")) ? { bin, javac: exe("javac"), jar: exe("jar"), home } : null
}

// hadoop：override（引擎 API 兼容，面板不传）→ MDX_HADOOP_HOME（本机测试逃生口）
//   → HADOOP_HOME（系统变量，常规入口）。必须是完整发行版（share/hadoop 下有客户端 jar）。
//   面板层不再设置 Hadoop 路径：学习场景无多版本需求，统一走系统 HADOOP_HOME。
const hadoopHomeOf = override => {
  for (const candidate of [override, process.env.MDX_HADOOP_HOME, process.env.HADOOP_HOME]) {
    const home = String(candidate ?? "").trim()
    if (home && fs.existsSync(path.join(home, "share", "hadoop", "common"))) return home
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

module.exports = { WIN, CP_SEP, jdkOf, hadoopHomeOf, expandCpEntry, classPathOf, hermeticConf }
