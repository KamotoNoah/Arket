// The test shell observes the title locally, even after the proxy is cut.
// Keep the first error so a secondary failure cannot hide its cause.
(() => {
  let reported = false;
  function report(error, phase = "page") {
    if (reported) return;
    const detail = (phase + ": " + String(error?.message ?? error))
      .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").slice(0, 768);
    document.title = "ARKET_ROUTE_ERROR " + detail;
    reported = true;
  }
  window.reportRouteError = report;
  window.addEventListener("error", event => {
    if (event.target === window) report(event.message, "script");
    else if (event.target?.tagName === "SCRIPT") report(event.target.src, "script load");
  }, true);
  window.addEventListener("unhandledrejection", event => report(event.reason, "promise"));
})();
