"use strict"
/**
 * backend/unit——unit 模式后端（M3，MR-EXECUTOR §5/§6）：Context stub 直调 map/reduce。
 *
 * 不经 Hadoop 运行时、不碰 winutils：生成 MdUnitDriver（带两类 Context stub）与学生类
 * 一起编译，直调 mapper.map / reducer.reduce（protected，经反射），map 输出在内存里
 * 排序分组（combiner 若声明先做本地预聚合）再喂 reduce，落 part-r-00000。
 * 简化语义（教学定位）：单分区、键全序分组；counter 全 no-op。
 * 限 body/method/class 档——project 档学生自带 Driver，unit 模式无 stub 对象可织。
 */
const path = require("path")
const { CP_SEP } = require("../env")
const { runProc, rmRf } = require("../workdir")
const { listOutputFiles } = require("../observe")
const { ioImports } = require("../scaffolds/skeleton")

/** combiner 类名（与 body/method/class 适配器同一套约定）。 */
const combinerClassOf = (spec, w) => {
  const roles = new Set((spec.sources ?? []).map(s => s.role))
  if (spec.job?.combine === "reduce") return `${w.name}Reducer`
  if (roles.has("combine")) return `${w.name}Combiner`
  return null
}

/**
 * 生成 unit 驱动。stub 不带 @Override：多写的同名方法只是无害新方法，
 * 少写的抽象方法 javac 会点名——模板靠 javac 迭代到闭环。
 */
const unitDriver = (spec, w) => {
  // types 优先 spec 声明；class 档未声明时用织入器回读出的那份（weaveClass 回传）
  const t = spec.job?.types ?? w.types
  if (!t) return null                       // 无类型可用（validate 通常已拦）→ 调用方报诊断
  const [in0, in1] = t.in
  const [mo0, mo1] = t["map-out"]
  const [out0, out1] = t.out
  const mapperCls = `${w.name}Mapper`
  const reducerCls = `${w.name}Reducer`
  const combiner = combinerClassOf(spec, w)
  const code = `// 本文件由 mdcode2run unit 后端生成——Context stub 直调 map/reduce，不要手改。
import java.io.File;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;
import org.apache.hadoop.conf.Configuration;
${ioImports([[in0, in1], [mo0, mo1], [out0, out1]]).join("\n")}
import org.apache.hadoop.io.WritableComparable;
import org.apache.hadoop.io.WritableUtils;
import org.apache.hadoop.mapreduce.Counter;
import org.apache.hadoop.mapreduce.InputSplit;
import org.apache.hadoop.mapreduce.Mapper;
import org.apache.hadoop.mapreduce.OutputCommitter;
import org.apache.hadoop.mapreduce.Reducer;
import org.apache.hadoop.mapreduce.TaskAttemptID;

public class MdUnitDriver {

    // 真实 Hadoop 的 context.write 会把键值**序列化**：作者复用类字段对象
    // （private final Text word = new Text()，逐次 set 再 write）是标准写法。stub
    // 若直接存引用，后写会覆盖先写（词全变成最后一个）——按序列化语义深拷贝。
    static final Configuration CONF = new Configuration();

    static <T extends org.apache.hadoop.io.Writable> T cloneWritable(T w) {
        return w == null ? null : WritableUtils.clone(w, CONF);
    }

    static Counter counter() {
        return (Counter) Proxy.newProxyInstance(MdUnitDriver.class.getClassLoader(), new Class[]{Counter.class},
            (p, m, a) -> {
                Class<?> rt = m.getReturnType();
                if (rt == long.class) return 0L;
                if (rt == int.class) return 0;
                if (rt == float.class) return 0f;
                if (rt == boolean.class) return false;
                if (rt == String.class) return m.getName();
                return null;
            });
    }

    static class MapCtx extends Mapper<${in0}, ${in1}, ${mo0}, ${mo1}>.Context {
        final List<Object[]> out = new ArrayList<>();
        ${in0} curKey; ${in1} curValue;
        MapCtx(Mapper<${in0}, ${in1}, ${mo0}, ${mo1}> outer) { outer.super(); }
        public InputSplit getInputSplit() { return null; }
        public boolean nextKeyValue() { return false; }
        public ${in0} getCurrentKey() { return curKey; }
        public ${in1} getCurrentValue() { return curValue; }
        public void write(${mo0} k, ${mo1} v) { out.add(new Object[]{cloneWritable(k), cloneWritable(v)}); }
        public OutputCommitter getOutputCommitter() { return null; }
        public TaskAttemptID getTaskAttemptID() { return null; }
        public Configuration getConfiguration() { return new Configuration(); }
        public void setStatus(String s) { }
        public String getStatus() { return ""; }
        public float getProgress() { return 0f; }
        public void progress() { }
        public Counter getCounter(Enum<?> e) { return counter(); }
        public Counter getCounter(String g, String n) { return counter(); }
        public String getJobName() { return "unit"; }
        public org.apache.hadoop.mapreduce.JobID getJobID() { return new org.apache.hadoop.mapreduce.JobID("unit", 0); }
        public boolean getProfileEnabled() { return false; }
        public String getProfileParams() { return ""; }
        public Configuration.IntegerRanges getProfileTaskRange(boolean maps) { return null; }
        public String getUser() { return "unit"; }
        public org.apache.hadoop.security.Credentials getCredentials() { return null; }
        public int getMaxMapAttempts() { return 1; }
        public int getMaxReduceAttempts() { return 1; }
        public boolean getSymlink() { return false; }
        public org.apache.hadoop.fs.Path getWorkingDirectory() { return null; }
        public String[] getFileTimestamps() { return new String[0]; }
        public String[] getArchiveTimestamps() { return new String[0]; }
        public org.apache.hadoop.fs.Path[] getFileClassPaths() { return new org.apache.hadoop.fs.Path[0]; }
        public org.apache.hadoop.fs.Path[] getLocalCacheFiles() { return new org.apache.hadoop.fs.Path[0]; }
        public java.net.URI[] getCacheFiles() { return new java.net.URI[0]; }
        public java.net.URI[] getCacheArchives() { return new java.net.URI[0]; }
        public boolean getJobSetupCleanupNeeded() { return false; }
        public boolean getTaskCleanupNeeded() { return false; }
        public int getNumReduceTasks() { return 1; }
        public Class<? extends org.apache.hadoop.mapreduce.InputFormat<?, ?>> getInputFormatClass() { return null; }
        public Class<? extends org.apache.hadoop.mapreduce.Mapper<?, ?, ?, ?>> getMapperClass() { return null; }
        public Class<? extends org.apache.hadoop.mapreduce.OutputFormat<?, ?>> getOutputFormatClass() { return null; }
        public Class<? extends org.apache.hadoop.mapreduce.Partitioner<?, ?>> getPartitionerClass() { return null; }
        public Class<? extends org.apache.hadoop.mapreduce.Reducer<?, ?, ?, ?>> getCombinerClass() { return null; }
        public Class<? extends org.apache.hadoop.mapreduce.Reducer<?, ?, ?, ?>> getReducerClass() { return null; }
        public Class<?> getMapOutputKeyClass() { return null; }
        public Class<?> getMapOutputValueClass() { return null; }
        public Class<?> getOutputKeyClass() { return null; }
        public Class<?> getOutputValueClass() { return null; }
        public String getJar() { return null; }
        public org.apache.hadoop.io.RawComparator<?> getCombinerKeyGroupingComparator() { return null; }
        public org.apache.hadoop.io.RawComparator<?> getGroupingComparator() { return null; }
        public org.apache.hadoop.io.RawComparator<?> getSortComparator() { return null; }
        public org.apache.hadoop.fs.Path[] getArchiveClassPaths() { return new org.apache.hadoop.fs.Path[0]; }
        public org.apache.hadoop.fs.Path[] getLocalCacheArchives() { return new org.apache.hadoop.fs.Path[0]; }
    }

    static class ReduceCtx extends Reducer<${mo0}, ${mo1}, ${out0}, ${out1}>.Context {
        final List<Object[]> out = new ArrayList<>();
        ${mo0} curKey; List<${mo1}> curValues;
        ReduceCtx(Reducer<${mo0}, ${mo1}, ${out0}, ${out1}> outer) { outer.super(); }
        public boolean nextKey() { return false; }
        public boolean nextKeyAndValue() { return false; }
        public boolean nextKeyValue() { return false; }
        public ${mo0} getCurrentKey() { return curKey; }
        public ${mo1} getCurrentValue() { return null; }
        public Iterable<${mo1}> getValues() { return curValues; }
        public void write(${out0} k, ${out1} v) { out.add(new Object[]{cloneWritable(k), cloneWritable(v)}); }
        public OutputCommitter getOutputCommitter() { return null; }
        public TaskAttemptID getTaskAttemptID() { return null; }
        public Configuration getConfiguration() { return new Configuration(); }
        public void setStatus(String s) { }
        public String getStatus() { return ""; }
        public float getProgress() { return 0f; }
        public void progress() { }
        public Counter getCounter(Enum<?> e) { return counter(); }
        public Counter getCounter(String g, String n) { return counter(); }
        public String getJobName() { return "unit"; }
        public org.apache.hadoop.mapreduce.JobID getJobID() { return new org.apache.hadoop.mapreduce.JobID("unit", 0); }
        public boolean getProfileEnabled() { return false; }
        public String getProfileParams() { return ""; }
        public Configuration.IntegerRanges getProfileTaskRange(boolean maps) { return null; }
        public String getUser() { return "unit"; }
        public org.apache.hadoop.security.Credentials getCredentials() { return null; }
        public int getMaxMapAttempts() { return 1; }
        public int getMaxReduceAttempts() { return 1; }
        public boolean getSymlink() { return false; }
        public org.apache.hadoop.fs.Path getWorkingDirectory() { return null; }
        public String[] getFileTimestamps() { return new String[0]; }
        public String[] getArchiveTimestamps() { return new String[0]; }
        public org.apache.hadoop.fs.Path[] getFileClassPaths() { return new org.apache.hadoop.fs.Path[0]; }
        public org.apache.hadoop.fs.Path[] getLocalCacheFiles() { return new org.apache.hadoop.fs.Path[0]; }
        public java.net.URI[] getCacheFiles() { return new java.net.URI[0]; }
        public java.net.URI[] getCacheArchives() { return new java.net.URI[0]; }
        public boolean getJobSetupCleanupNeeded() { return false; }
        public boolean getTaskCleanupNeeded() { return false; }
        public int getNumReduceTasks() { return 1; }
        public Class<? extends org.apache.hadoop.mapreduce.InputFormat<?, ?>> getInputFormatClass() { return null; }
        public Class<? extends org.apache.hadoop.mapreduce.Mapper<?, ?, ?, ?>> getMapperClass() { return null; }
        public Class<? extends org.apache.hadoop.mapreduce.OutputFormat<?, ?>> getOutputFormatClass() { return null; }
        public Class<? extends org.apache.hadoop.mapreduce.Partitioner<?, ?>> getPartitionerClass() { return null; }
        public Class<? extends org.apache.hadoop.mapreduce.Reducer<?, ?, ?, ?>> getCombinerClass() { return null; }
        public Class<? extends org.apache.hadoop.mapreduce.Reducer<?, ?, ?, ?>> getReducerClass() { return null; }
        public Class<?> getMapOutputKeyClass() { return null; }
        public Class<?> getMapOutputValueClass() { return null; }
        public Class<?> getOutputKeyClass() { return null; }
        public Class<?> getOutputValueClass() { return null; }
        public String getJar() { return null; }
        public org.apache.hadoop.io.RawComparator<?> getCombinerKeyGroupingComparator() { return null; }
        public org.apache.hadoop.io.RawComparator<?> getGroupingComparator() { return null; }
        public org.apache.hadoop.io.RawComparator<?> getSortComparator() { return null; }
        public org.apache.hadoop.fs.Path[] getArchiveClassPaths() { return new org.apache.hadoop.fs.Path[0]; }
        public org.apache.hadoop.fs.Path[] getLocalCacheArchives() { return new org.apache.hadoop.fs.Path[0]; }
    }

    static void sortGroup(List<Object[]> pairs) {
        pairs.sort((a, b) -> ((WritableComparable) a[0]).compareTo((WritableComparable) b[0]));
    }

    public static void main(String[] args) throws Exception {
        File in = new File(args[0]);
        File outDir = new File(args[1]);
        byte[] data = java.nio.file.Files.readAllBytes(in.toPath());
        Class<?> mapCtxCls = Class.forName("org.apache.hadoop.mapreduce.Mapper$Context");
        Class<?> redCtxCls = Class.forName("org.apache.hadoop.mapreduce.Reducer$Context");

        // map：逐行（TextInputFormat 语义：key = 行首字节偏移）
        List<Object[]> mapOut = new ArrayList<>();
        Mapper<${in0}, ${in1}, ${mo0}, ${mo1}> mapper = new ${mapperCls}();
        MapCtx mctx = new MapCtx(mapper);
        {
            Method mapM = mapper.getClass().getDeclaredMethod("map", ${in0}.class, ${in1}.class, mapCtxCls);
            mapM.setAccessible(true);
            long off = 0;
            int start = 0;
            for (int i = 0; i <= data.length; i++) {
                if (i == data.length || data[i] == '\\n') {
                    int end = i;
                    if (end > start && data[end - 1] == '\\r') end--;
                    if (i < data.length || end > start) {
                        mctx.curKey = new LongWritable(off);
                        mctx.curValue = new Text(new String(data, start, end - start, "UTF-8"));
                        mapM.invoke(mapper, mctx.curKey, mctx.curValue, mctx);
                    }
                    off += (i - start) + 1;
                    start = i + 1;
                }
            }
            mapOut = mctx.out;
        }

        // combiner：声明了才做本地预聚合（单分区简化）
        ${combiner ? `
        sortGroup(mapOut);
        List<Object[]> combined = new ArrayList<>();
        {
            Reducer<${mo0}, ${mo1}, ${out0}, ${out1}> comb = new ${combiner}();
            Method redM = comb.getClass().getDeclaredMethod("reduce", ${mo0}.class, Iterable.class, redCtxCls);
            redM.setAccessible(true);
            ReduceCtx cctx = new ReduceCtx(comb);
            int i = 0;
            while (i < mapOut.size()) {
                Object key = mapOut.get(i)[0];
                List<${mo1}> vals = new ArrayList<>();
                int j = i;
                while (j < mapOut.size() && ((WritableComparable) key).compareTo(mapOut.get(j)[0]) == 0) { vals.add((${mo1}) mapOut.get(j)[1]); j++; }
                cctx.curKey = (${mo0}) key;
                cctx.curValues = vals;
                redM.invoke(comb, cctx.curKey, cctx.curValues, cctx);
                i = j;
            }
            combined = cctx.out;
        }
        mapOut = combined;` : ""}

        // reduce：排序分组（WritableComparable 全序）后逐组直调
        sortGroup(mapOut);
        Reducer<${mo0}, ${mo1}, ${out0}, ${out1}> reducer = new ${reducerCls}();
        ReduceCtx octx = new ReduceCtx(reducer);
        {
            Method redM = reducer.getClass().getDeclaredMethod("reduce", ${mo0}.class, Iterable.class, redCtxCls);
            redM.setAccessible(true);
            int i = 0;
            while (i < mapOut.size()) {
                Object key = mapOut.get(i)[0];
                List<${mo1}> vals = new ArrayList<>();
                int j = i;
                while (j < mapOut.size() && ((WritableComparable) key).compareTo(mapOut.get(j)[0]) == 0) { vals.add((${mo1}) mapOut.get(j)[1]); j++; }
                octx.curKey = (${mo0}) key;
                octx.curValues = vals;
                redM.invoke(reducer, octx.curKey, octx.curValues, octx);
                i = j;
            }
        }

        outDir.mkdirs();
        try (java.io.PrintWriter pw = new java.io.PrintWriter(new java.io.OutputStreamWriter(
                new java.io.FileOutputStream(new File(outDir, "part-r-00000")), "UTF-8"))) {
            for (Object[] p : octx.out) pw.println(p[0] + "\\t" + p[1]);
        }
    }
}
`
  return { name: "MdUnitDriver.java", code }
}

/**
 * unit 提交：java -cp classes MdUnitDriver <input> <outDir>（无 jar、无 conf、无原生层）。
 * @returns {{code, stdout, stderr, outDir, outputFiles, bytes, durationMs}}
 */
const runUnit = async (w, { workdir, jdk, cp, timeoutMs, onChunk, onStage }) => {
  const started = Date.now()
  const outDir = path.join(workdir, w.output)
  if (require("fs").existsSync(outDir)) {
    rmRf(outDir)
    onStage?.("clean", { path: outDir })
  }
  const input = path.join(workdir, w.input)
  const classes = path.join(workdir, "classes")
  const s = await runProc(path.join(jdk.bin, process.platform === "win32" ? "java.exe" : "java"),
    ["-cp", [classes, cp].join(CP_SEP), "MdUnitDriver", input, outDir],
    { cwd: workdir, timeoutMs: timeoutMs ?? 60000, onChunk })
  const { files, bytes } = listOutputFiles(outDir)
  return { code: s.code, stdout: s.stdout, stderr: s.stderr, outDir, outputFiles: files, bytes, durationMs: Date.now() - started }
}

module.exports = { unitDriver, runUnit, combinerClassOf }
