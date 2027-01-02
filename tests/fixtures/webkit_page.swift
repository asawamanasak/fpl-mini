// Opens pages in WebKit, the engine of Safari, and runs a check in each. Used by tests/verify_mobile.mjs.
// In:  JSON on stdin: [{ "url", "width", "height", "script" }]  (script = body of an async function)
// Out: one JSON line per page: { "value" } or { "error" }
import AppKit
import WebKit

let onlyThisComputer = """
[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}},
 {"trigger":{"url-filter":"^http://127\\\\.0\\\\.0\\\\.1"},"action":{"type":"ignore-previous-rules"}}]
"""
let collectErrors = """
window.__errors = [];
window.requestAnimationFrame = (run) => setTimeout(() => run(performance.now()), 16); // WebKit draws no frames for a window that is not on the screen
window.cancelAnimationFrame = clearTimeout;
addEventListener('error', (e) => { if (e.message) __errors.push(e.message); });
addEventListener('unhandledrejection', (e) => __errors.push('Unhandled: ' + (e.reason && e.reason.message || e.reason)));
const consoleError = console.error;
console.error = (...a) => { __errors.push(a.map(String).join(' ')); consoleError(...a); };
"""

final class Loader: NSObject, WKNavigationDelegate {
  var done: CheckedContinuation<Void, Error>?
  func webView(_ w: WKWebView, didFinish n: WKNavigation!) { done?.resume(); done = nil }
  func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { done?.resume(throwing: e); done = nil }
  func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { done?.resume(throwing: e); done = nil }
}

@MainActor func run() async throws {
  let jobs = try JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile()) as! [[String: Any]]
  let rules = try await WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "local", encodedContentRuleList: onlyThisComputer)!
  for job in jobs {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.userContentController.add(rules)
    config.userContentController.addUserScript(WKUserScript(source: collectErrors, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    let size = NSRect(x: 0, y: 0, width: job["width"] as! Int, height: job["height"] as! Int)
    let web = WKWebView(frame: size, configuration: config)
    web.customUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
    let window = NSWindow(contentRect: size, styleMask: .borderless, backing: .buffered, defer: false)
    window.contentView = web
    let loader = Loader()
    web.navigationDelegate = loader
    var out: [String: Any]
    do {
      try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
        loader.done = c
        web.load(URLRequest(url: URL(string: job["url"] as! String)!))
      }
      out = ["value": try await web.callAsyncJavaScript(job["script"] as! String, arguments: [:], in: nil, contentWorld: .page) ?? NSNull()]
    } catch {
      out = ["error": "\(error)"]
    }
    print(String(data: try JSONSerialization.data(withJSONObject: out), encoding: .utf8)!)
    fflush(stdout)
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
Task { @MainActor in
  do { try await run(); exit(0) } catch { fputs("\(error)\n", stderr); exit(1) }
}
app.run()
