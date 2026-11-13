"use strict"
/**
 * env——MR 执行器的环境解析与 hermetic 配置（MR-EXECUTOR §3/§7）。
 *
 * 职责边界：收拢原型 run.js 已验证的全部 Windows 适配——双 JDK（JDK17 jshell 与
 * JDK8 编译提交各读各的）、jar 发行版与 winutils 原生层**分离**（3.1.0 winutils +
 * 3.1.3 jar 是课程机常态）、classpath 展开、hermetic core-site.xml。解析顺序与
 * 存在性探针是保真点，勿调整。
 */
const fs = require("fs")
const path = require("path")

const WIN = process.platform === "win32"
const CP_SEP = WIN ? ";" : ":"

// JDK：MDX_JDK_HOME → JAVA_HOME（值可写 JDK 根目录，也可写 bin 目录）
const jdkOf = override => {
  const home = String(override ?? process.env.MDX_JDK_HOME ?? process.env.JAVA_HOME ?? "").trim()
  if (!home) return null
  const bin = /[\\/]bin$/.test(home) ? home : path.join(home, "bin")
  const exe = name => path.join(bin, WIN ? `${name}.exe` : name)
  return fs.existsSync(exe("javac")) ? { bin, javac: exe("javac"), jar: exe("jar"), home } : null
}

// hadoop：MDX_HADOOP_HOME → HADOOP_HOME；必须是完整发行版（share/hadoop 下有客户端 jar）
const hadoopHomeOf = override => {
  for (const candidate of [override, process.env.MDX_HADOOP_HOME, process.env.HADOOP_HOME]) {
    const home = String(candidate ?? "").trim()
    if (home && fs.existsSync(path.join(home, "share", "hadoop", "common"))) return home
  }
  return null
}

// 原生层（winutils.exe + hadoop.dll 所在的 bin）：与 jar 的目录**不是一回事**——
// 课程机的常见组合就是「3.1.0 的 winutils 工具包 + 3.1.3 的发行版 jar」。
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
