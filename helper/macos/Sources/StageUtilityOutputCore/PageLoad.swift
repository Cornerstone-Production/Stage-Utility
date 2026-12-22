import Foundation

/// What a browser's navigation events add up to: how many loads have failed in a
/// row, which of them to retry and when, and when a load that follows a failure is
/// the page being back.
///
/// The browser reports events; this decides. A 5xx is a failed load even though the
/// browser finishes it (the error page is a page), so a navigation that got a 5xx
/// answer must not then count as loaded when the browser says it finished. Nor may
/// one that failed after it committed: Chromium reports that failure and then
/// finishes the same navigation.
public struct PageLoadTracker: Equatable {
  /// Consecutive failures since the last good load (0 when the page is up).
  public private(set) var failures = 0
  /// The navigation in flight got a 5xx answer. Its page is an error page: it is
  /// neither a load that succeeded nor a screen to classify.
  public private(set) var responseFailed = false
  /// The navigation in flight failed and was counted. Its finishing, if the browser
  /// reports one, is the end of that failure, not a load.
  public private(set) var failedInFlight = false
  /// The helper's own page for a failed load is up (`UnreachablePage`), until the
  /// next load starts. What the browser reports about it is not the server's page:
  /// it neither commits a screen nor ends the run of failures.
  public private(set) var showingFailurePage = false
  /// A load of the server's page has started and has neither finished nor failed.
  /// Reloading it now would abort it, and an abort counts as nothing
  /// (`navigationFailed`), so a load that was going to fail never would.
  public private(set) var loading = false
  /// The reason last written to the log in this run of failures.
  private var loggedReason: String?
  /// When the current run of failures began; nil while the page is up.
  public private(set) var failingSince: Date?
  /// The failure page has said where to turn on Local Network access in this run.
  private var localNetworkHintLogged = false

  public struct Failure: Equatable {
    public var failures: Int
    public var reason: String
    /// Seconds until the reload.
    public var delay: TimeInterval
    /// Whether to log it: the first failure of a run, or one whose reason differs
    /// from the last logged. A retry that fails the same way is not a new line.
    public var log: Bool
  }

  public enum Outcome: Equatable {
    case none
    /// Count it, say it, and reload after `delay`.
    case failed(Failure)
    /// The page loaded. `afterFailures` is the run it ended (0 when there was none).
    case loaded(afterFailures: Int)
  }

  public init() {}

  /// A new address was asked for: nothing from the old one carries over.
  public mutating func reset() {
    failures = 0
    endRun()
    loadStarted()
  }

  private mutating func endRun() {
    loggedReason = nil
    failingSince = nil
    localNetworkHintLogged = false
  }

  /// A load (or a reload) begins.
  public mutating func loadStarted() {
    loading = true
    responseFailed = false
    failedInFlight = false
    showingFailurePage = false
  }

  /// Whether a page that committed at `url` is one to report: not a 5xx's, and not
  /// the helper's own failure page, even when its commit arrives after a reload has
  /// begun (a `data:` address is never the server's).
  public func reportsCommit(of url: URL) -> Bool { !responseFailed && !showingFailurePage && url.scheme != "data" }

  /// A navigation failed: what it counts as, and whether the helper's failure page
  /// replaces it on the screen. Every Chromium net error is replaced, whether or not
  /// it counts as a new failure (the one after a 5xx does not), because the browser
  /// host has hidden Chromium's own error page and shows the browser again only when
  /// a page commits. Not when the failure page itself failed: that would loop.
  public mutating func failed(_ error: NSError) -> (outcome: Outcome, showFailurePage: Bool) {
    let wasShowing = showingFailurePage
    let outcome = navigationFailed(error)
    let show = error.domain == Self.netErrorDomain && !wasShowing
    if show { showingFailurePage = true }
    return (outcome, show)
  }

  /// The failure page says where to turn on Local Network access: true the first
  /// time in a run of failures, so it is logged once (the failure's own line may
  /// already have been written without it).
  public mutating func localNetworkHintShown() -> Bool {
    if localNetworkHintLogged { return false }
    localNetworkHintLogged = true
    return true
  }

  /// The main frame's response arrived with this HTTP status.
  public mutating func responded(status: Int) -> Outcome {
    guard status >= 500 else { return .none }
    responseFailed = true
    return fail("server answered \(status)")
  }

  /// The browser finished the navigation.
  public mutating func finished() -> Outcome {
    if showingFailurePage { return .none }
    if responseFailed || failedInFlight {
      // Already counted when the 5xx or the failure arrived.
      responseFailed = false
      failedInFlight = false
      return .none
    }
    loading = false
    let ended = failures
    failures = 0
    endRun()
    return .loaded(afterFailures: ended)
  }

  /// The navigation failed, before or after it committed.
  public mutating func navigationFailed(_ error: NSError) -> Outcome {
    // Our own load() interrupting one in flight.
    if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return .none }
    if showingFailurePage { return .none }
    if responseFailed {
      // The 5xx that began it was counted; its failing is the same failure.
      responseFailed = false
      return .none
    }
    failedInFlight = true
    return fail(error.localizedDescription)
  }

  public mutating func processTerminated() -> Outcome { fail("the page's renderer process ended") }

  /// What a browser reports when a navigation fails, as `navigationFailed` reads it:
  /// the engine's own words for the error, and where the page was going, by its
  /// scheme, host and path only. The address an output loads carries its token
  /// (`EnrollURL`), and this reason is written to the log (`Redact`).
  public static func navigationError(code: Int, text: String, url: String) -> NSError {
    // net::ERR_ABORTED: our own load replacing one in flight, not the server failing.
    if code == abortedCode { return NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled) }
    return NSError(
      domain: netErrorDomain, code: code, userInfo: [NSLocalizedDescriptionKey: "\(text) loading \(Redact.url(url))"])
  }

  /// The domain of a Chromium net error from `navigationError`.
  public static let netErrorDomain = "net"

  /// net::ERR_ABORTED, in Chromium's net_error_list.h.
  public static let abortedCode = -3

  private mutating func fail(_ reason: String) -> Outcome {
    loading = false
    failures += 1
    if failures == 1 { failingSince = Date() }
    let log = reason != loggedReason
    if log { loggedReason = reason }
    return .failed(
      Failure(failures: failures, reason: reason, delay: Backoff.reloadDelay(failures: failures), log: log))
  }
}
