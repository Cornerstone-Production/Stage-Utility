import Foundation

/// Where an output's browser may go: the origin of the server the app last sent it
/// to, and the app's own `data:` pages (`UnreachablePage`, `LatencyPage`). Anything
/// else in the main frame is cancelled, whether the page asked for it (`location=`, a
/// link, a meta refresh) or the server's answer redirected there, so a page that
/// carries hostile operator or Planning Center text cannot send the output to another
/// site. It does not make plain HTTP safe: a man in the middle can still rewrite the
/// server's own page, which this allows.
///
/// The allowed origin follows the app's own loads, so a server rediscovered at a new
/// address is loaded at once.
public struct NavigationGuard: Equatable {
  public enum Decision: Equatable {
    case allow
    /// Cancelled. `log` the first time an address's origin is refused while the
    /// allowed origin stays the same, up to `maxSaid` of them, so a page or a retry
    /// looping cannot fill the log.
    case refuse(log: Bool)
  }

  /// What to do about one main-frame navigation the browser host asks about.
  public struct Verdict {
    /// Let it go ahead; false cancels it.
    public var allow: Bool
    /// A `[cef]` error line to write, or nil.
    public var log: String?
    /// A refused redirect: the load it ended, as a failure for the loader to report
    /// and retry (after the host's callback returns), so the output does not stay on
    /// a cancelled load with nothing on screen.
    public var failedLoad: NSError?
  }

  /// net::ERR_BLOCKED_BY_CLIENT, in Chromium's net_error_list.h.
  public static let blockedCode = -20

  /// The browser host's `navigating` event, decided: `label` names the output in
  /// the log line.
  public mutating func navigating(to url: String, isRedirect: Bool, label: String) -> Verdict {
    guard case .refuse(let log) = decide(url) else { return Verdict(allow: true) }
    var line: String?
    if log {
      let allowed = origin.map { Redact.url($0.absoluteString) } ?? "none yet"
      let what = isRedirect ? "a redirect to" : "the page's move to"
      line = "\(label): cancelled \(what) \(Redact.url(url)): an output goes only to its server (\(allowed)) and its own pages"
    }
    let failure = isRedirect
      ? PageLoadTracker.navigationError(code: Self.blockedCode, text: "the server redirected away from itself", url: url) : nil
    return Verdict(allow: false, log: line, failedLoad: failure)
  }

  public private(set) var origin: URL?
  private var refused: Set<String> = []

  public init() {}

  /// The app is sending the browser to `url`. An http(s) address becomes the allowed
  /// origin; one of the app's `data:` pages leaves it as it was, so the retry that
  /// follows is let through.
  public mutating func appLoads(_ url: URL) {
    guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return }
    if let origin, Self.sameOrigin(origin, url) { return }
    origin = url
    refused = []
  }

  /// A main-frame navigation to `url`, as Chromium reports it.
  public mutating func decide(_ url: String) -> Decision {
    if allows(url) { return .allow }
    guard refused.count < Self.maxSaid else { return .refuse(log: false) }
    return .refuse(log: refused.insert(Self.originText(url)).inserted)
  }

  /// The most refused origins said per allowed origin: a page cycling through
  /// addresses cannot fill the log, or this set.
  public static let maxSaid = 16

  /// What a refusal is said once for: scheme, host and port, so a page looping
  /// over one site's paths or queries is one line.
  private static func originText(_ url: String) -> String {
    guard let u = URL(string: url), let scheme = u.scheme?.lowercased() else { return String(url.prefix(64)) }
    return "\(scheme)://\(u.host?.lowercased() ?? "")\(u.port.map { ":\($0)" } ?? "")"
  }

  public func allows(_ url: String) -> Bool {
    if url == "about:blank" || url.lowercased().hasPrefix("data:") { return true }
    guard let target = URL(string: url), let origin else { return false }
    return Self.sameOrigin(target, origin)
  }

  /// Scheme, host and port, with 80 and 443 for a port left out.
  public static func sameOrigin(_ a: URL, _ b: URL) -> Bool {
    guard let sa = a.scheme?.lowercased(), let sb = b.scheme?.lowercased(), sa == sb,
      let ha = a.host?.lowercased(), let hb = b.host?.lowercased(), ha == hb
    else { return false }
    let defaultPort = sa == "https" ? 443 : 80
    return (a.port ?? defaultPort) == (b.port ?? defaultPort)
  }
}
