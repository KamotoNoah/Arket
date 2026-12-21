// Playwright embeds the command, profile and arbitrary browser stderr in its
// error. Extract only known diagnostics and process status. Never chain the
// original error, since the test runner also prints nested causes.
export function launchFailure(cause:unknown){
  const log=cause instanceof Error?cause.message:typeof cause==="string"?cause:"";
  const reason=log.replace(/^.*<launching>.*$/gm,"");
  const code=cause instanceof Error&&"code" in cause?cause.code:undefined;
  // The launcher writes one fixed marker before refusing to execute Chromium.
  if(/arket-launch: release-refused/.test(reason))
    return "The disposable Chromium launcher refused a release configuration.";
  if(/arket-launch: invalid-profile/.test(reason))
    return "The disposable Chromium launcher requires exactly one existing profile directory.";
  if(/arket-launch: outside-profile/.test(reason))
    return "The disposable Chromium launcher refused a profile outside its temporary directory.";
  if(/arket-launch: permission-denied/.test(reason))
    return "The disposable launcher was denied permission to execute Chromium.";
  if(/Socket path too long/i.test(reason))
    return "Chromium startup failed because the socket path is too long. Use a shorter temporary directory.";
  if(/\bENAMETOOLONG\b/.test(reason)||code==="ENAMETOOLONG")
    return "A Chromium startup path exceeds the system length limit.";
  if(/Chromium sandboxing failed|No usable sandbox/i.test(reason))
    return "Chromium could not start its sandbox. Check the system sandbox configuration.";
  if(/Executable doesn't exist|spawn .*ENOENT|arket-launch: missing-browser/i.test(reason)||code==="ENOENT")
    return "Chromium was not found. Check the configured browser or run npx playwright install chromium.";
  if(/error while loading shared libraries|Host system is missing dependencies/i.test(reason))
    return "Chromium failed to load a required system library.";
  if(cause instanceof Error&&cause.name==="TimeoutError")
    return "Chromium timed out during startup.";

  // Incidental warnings from Chromium can contain "Permission denied" even
  // when startup ultimately failed because the browser crashed.
  const signal=/<process did exit: exitCode=null, signal=([^>\r\n]+)>/.exec(reason)?.[1];
  if(signal&&signal!=="null"){
    if(/^SIG(?:ABRT|SEGV|ILL|BUS|FPE|TRAP|KILL|TERM|INT|HUP|SYS|PIPE)$/.test(signal))
      return `Chromium terminated during startup (${signal}).`;
    return "Chromium terminated during startup with an unrecognized signal.";
  }
  if(/\bEACCES\b|\bEPERM\b|Permission denied/i.test(reason)||code==="EACCES"||code==="EPERM")
    return "Permission denied starting the Chromium launcher. Check executable permissions and mount restrictions.";
  const status=/<process did exit: exitCode=(\d{1,3}), signal=null>/.exec(reason)?.[1];
  if(status)return `The Chromium launcher exited during startup (exit code ${Number(status)}).`;
  if(/<launched>|Target page, context or browser has been closed/.test(reason))
    return "Chromium started but closed before the wallet connected. No exit status was reported.";
  return "Chromium launch failed before the launcher reported a process or exit status.";
}
