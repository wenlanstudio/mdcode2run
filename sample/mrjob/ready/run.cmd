@echo off
rem Run the WordCount lecture on this machine.
rem Single baseline (2026-11-14): JDK 17 + Hadoop 3.1.3; winutils/hadoop.dll
rem ship inside that distribution, so no second JDK or winutils tree is needed.
rem These two lines are pinned on purpose: a host started before the machine
rem variables were changed still carries the old JAVA_HOME / HADOOP_HOME.
setlocal
set "JAVA_HOME=D:\Program Files\Java\jdk-17.0.20.1"
set "HADOOP_HOME=D:\bigdata\hadoop\hadoop-3.1.3"
rem Clear build artifacts here (native cmd) so repeat runs do not depend on
rem the executor's own fs.rmSync cleanup, which some hosts intercept.
if exist "%~dp0.mdjob" rmdir /s /q "%~dp0.mdjob"
node "%~dp0..\cli.js" "%~dp0wordcount.md" run %*
set "rc=%errorlevel%"
endlocal & exit /b %rc%
