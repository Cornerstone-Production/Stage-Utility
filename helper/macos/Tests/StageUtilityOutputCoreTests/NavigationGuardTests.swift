import Foundation
import Testing
@testable import StageUtilityOutputCore

/// The CEF host asks before every main-frame navigation (OnBeforeBrowse) and the
/// answer is this. The host side, cef_host_mac.mm, is built against CEF by
/// build-cef-host.sh and is not unit-tested: no test here loads Chromium.
@Suite struct NavigationGuardTests {
  let enroll = URL(string: "http://192.0.2.10:8788/enroll?device=d&token=t")!

  @Test func theServersOwnPagesAreAllowed() {
    var g = NavigationGuard()
    g.appLoads(enroll)
    #expect(g.decide("http://192.0.2.10:8788/enroll?device=d&token=t") == .allow)
    // /enroll redirecting to the screen it is set up as.
    #expect(g.decide("http://192.0.2.10:8788/left-mic") == .allow)
    #expect(g.decide("HTTP://192.0.2.10:8788/x") == .allow)
  }

  /// A page's `location=`, a meta refresh, or the server's redirect, to anywhere
  /// else: cancelled, and said once per address.
  @Test func anyOtherOriginIsRefused() {
    var g = NavigationGuard()
    g.appLoads(enroll)
    #expect(g.decide("https://example.org/") == .refuse(log: true))
    #expect(g.decide("https://example.org/") == .refuse(log: false))
    #expect(g.decide("http://192.0.2.10:8789/") == .refuse(log: true))
    #expect(g.decide("https://192.0.2.10:8788/") == .refuse(log: true))
    #expect(g.decide("http://192.0.2.99:8788/") == .refuse(log: true))
    #expect(g.decide("file:///etc/passwd") == .refuse(log: true))
    #expect(g.decide("not a url") == .refuse(log: true))
    // A retry of the same server does not say it all again.
    g.appLoads(enroll)
    #expect(g.decide("https://example.org/") == .refuse(log: false))
  }

  /// A page looping over one site's pages, or through many sites, is said a
  /// bounded number of times.
  @Test func aLoopingPageCannotFillTheLog() {
    var g = NavigationGuard()
    g.appLoads(enroll)
    let sameSite = (1...100).filter { g.decide("https://example.org/?n=\($0)") == .refuse(log: true) }.count
    #expect(sameSite == 1)
    let manySites = (1...100).filter { g.decide("https://h\($0).example.org/") == .refuse(log: true) }.count
    #expect(manySites == NavigationGuard.maxSaid - 1)
  }

  @Test func theAppsOwnPagesAreAllowed() {
    var g = NavigationGuard()
    #expect(g.decide("about:blank") == .allow)
    #expect(g.decide("data:text/html;base64,PGgxPmhpPC9oMT4=") == .allow)
    #expect(g.decide(UnreachablePage.url(UnreachablePage.content(target: enroll, netError: -102, evidence: .none)).absoluteString) == .allow)
  }

  /// Before the app has loaded anything, nothing on the network is allowed.
  @Test func nothingBeforeTheFirstLoad() {
    var g = NavigationGuard()
    #expect(g.decide("http://192.0.2.10:8788/") == .refuse(log: true))
  }

  /// A server rediscovered at a new address is loaded at once; the old one is not.
  @Test func theAllowedOriginFollowsTheAppsLoads() {
    var g = NavigationGuard()
    g.appLoads(enroll)
    g.appLoads(URL(string: "data:text/html,x")!)
    #expect(g.origin == enroll)
    g.appLoads(URL(string: "http://192.0.2.20:8788/enroll?device=d&token=t")!)
    #expect(g.decide("http://192.0.2.20:8788/s") == .allow)
    #expect(g.decide("http://192.0.2.10:8788/s") == .refuse(log: true))
  }
}
