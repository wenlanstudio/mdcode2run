@echo off
rem Run the WordCount lecture on this machine.
rem HADOOP_HOME points at the 3.1.0 winutils-only tree, so the executor
rem needs MDX_HADOOP_HOME to find the full 3.1.3 distribution jars.
setlocal
if not defined MDX_JDK_HOME set "MDX_JDK_HOME=D:\Program Files\Java\jdk1.8.0_471"
if not defined MDX_HADOOP_HOME set "MDX_HADOOP_HOME=D:\bigdata\hadoop\hadoop-3.1.3"
if not defined MDX_WINUTILS_HOME set "MDX_WINUTILS_HOME=D:\bigdata\hadoop\hadoop-3.1.0"
rem Clear build artifacts here (native cmd) so repeat runs do not depend on
rem the executor's own fs.rmSync cleanup, which some hosts intercept.
if exist "%~dp0.mdjob" rmdir /s /q "%~dp0.mdjob"
node "%~dp0..\cli.js" "%~dp0wordcount.md" run %*
set "rc=%errorlevel%"
endlocal & exit /b %rc%
