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

/// What the browser host's `navigating` event (OnBeforeBrowse) gets back, with the
/// log line and the loader's failure: everything CEFSurfaces does with it but call.
@Suite struct NavigationVerdictTests {
  let enroll = URL(string: "http://192.0.2.10:8788/enroll?device=d&token=t")!

  @Test func theServersRedirectToItsScreenGoesAhead() {
    var g = NavigationGuard()
    g.appLoads(enroll)
    let v = g.navigating(to: "http://192.0.2.10:8788/left-mic?device=d", isRedirect: true, label: "Display 2")
    #expect(v.allow && v.log == nil && v.failedLoad == nil)
  }

  /// A 302 from the server to another origin: cancelled, logged without the token,
  /// and handed to the loader as a failed load so the output retries its server.
  @Test func aRedirectElsewhereIsAFailedLoad() throws {
    var g = NavigationGuard()
    g.appLoads(enroll)
    let v = g.navigating(to: "http://203.0.113.5/collect?token=secret", isRedirect: true, label: "Display 2")
    #expect(!v.allow)
    let line = try #require(v.log)
    #expect(line.hasPrefix("Display 2: cancelled a redirect to http://203.0.113.5/collect"))
    #expect(!line.contains("secret"))
    #expect(v.failedLoad?.code == NavigationGuard.blockedCode)
    // Said once; the next is cancelled quietly but still fails the load.
    let again = g.navigating(to: "http://203.0.113.5/collect", isRedirect: true, label: "Display 2")
    #expect(!again.allow && again.log == nil && again.failedLoad != nil)
  }

  /// A page setting `location=` elsewhere: cancelled and logged, but the page it was
  /// on stays, so it is not a failed load.
  @Test func aPagesOwnMoveElsewhereIsCancelledOnly() {
    var g = NavigationGuard()
    g.appLoads(enroll)
    let v = g.navigating(to: "https://example.org/", isRedirect: false, label: "SDI 1")
    #expect(!v.allow)
    #expect(v.log?.hasPrefix("SDI 1: cancelled the page's move to https://example.org/") == true)
    #expect(v.failedLoad == nil)
  }

  /// Port 80 written out and left out are one origin, either way round.
  @Test func port80WrittenOrNotIsOneOrigin() {
    var g = NavigationGuard()
    g.appLoads(URL(string: "http://booth.local:80/enroll")!)
    #expect(g.navigating(to: "http://booth.local/left", isRedirect: true, label: "x").allow)
    var h = NavigationGuard()
    h.appLoads(URL(string: "http://booth.local/enroll")!)
    #expect(h.navigating(to: "http://booth.local:80/left", isRedirect: false, label: "x").allow)
    #expect(!h.navigating(to: "http://booth.local:8788/left", isRedirect: false, label: "x").allow)
  }
}
