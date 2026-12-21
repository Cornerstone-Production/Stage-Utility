import Foundation
import Testing
@testable import StageUtilityOutputCore

@Suite struct EnrollURLTests {
  @Test func buildsTheEnrollUrl() {
    let url = EnrollURL.make(server: "http://192.0.2.10:8788", deviceId: "mac.disp", token: "abc123")
    #expect(url?.absoluteString == "http://192.0.2.10:8788/enroll?device=mac.disp&token=abc123")
  }

  @Test func dropsTrailingSlashesAndWhitespace() {
    let url = EnrollURL.make(server: " http://host:8788//\n", deviceId: "d", token: "t")
    #expect(url?.absoluteString == "http://host:8788/enroll?device=d&token=t")
  }

  /// A server file written by hand says "host:8788", not a URL.
  @Test func assumesHttpWhenThereIsNoScheme() {
    #expect(EnrollURL.make(server: "booth.local:8788", deviceId: "d", token: "t")?.absoluteString
      == "http://booth.local:8788/enroll?device=d&token=t")
    #expect(EnrollURL.make(server: "https://su.example", deviceId: "d", token: "t")?.absoluteString
      == "https://su.example/enroll?device=d&token=t")
  }

  @Test func escapesWhatWouldBreakTheQuery() {
    let url = EnrollURL.make(server: "http://h:2", deviceId: "a b&c+d", token: "t=1")
    #expect(url?.absoluteString == "http://h:2/enroll?device=a%20b%26c%2Bd&token=t%3D1")
  }

  @Test func refusesAnEmptyServer() {
    #expect(EnrollURL.make(server: "  \n", deviceId: "d", token: "t") == nil)
    #expect(EnrollURL.normalise(server: "") == nil)
  }

  @Test func hostIsWhatAProbeIsSentTo() {
    #expect(EnrollURL.host(of: "booth.local:8788") == "booth.local")
    #expect(EnrollURL.host(of: "http://192.0.2.10:8788/") == "192.0.2.10")
    #expect(EnrollURL.host(of: "http://192.0.2.10:8788/su") == nil)
  }

  @Test func displayAddressIsHostAndPort() {
    #expect(EnrollURL.displayAddress("http://192.0.2.10:8788/") == "192.0.2.10:8788")
    #expect(EnrollURL.displayAddress("https://su.example") == "su.example")
  }

  /// The server redirects /enroll to "/<screen>" and its pages load "/assets/...":
  /// all root-relative, so under a prefix they leave it. Refused, with what to use.
  @Test func refusesAServerAddressWithAPath() {
    #expect(EnrollURL.normalise(server: "http://192.0.2.10:8788/su") == nil)
    #expect(EnrollURL.make(server: "192.0.2.10:8788/su/", deviceId: "d", token: "t") == nil)
    #expect(EnrollURL.normalise(server: "http://192.0.2.10:8788/?x=1") == nil)
    guard case .failure(let refusal) = EnrollURL.check(server: "http://192.0.2.10:8788/su") else {
      Issue.record("accepted a prefixed address")
      return
    }
    #expect(refusal == .notAtTheRoot(given: "http://192.0.2.10:8788/su", use: "http://192.0.2.10:8788"))
    #expect(refusal.description.contains(#"use "http://192.0.2.10:8788""#))
  }

  @Test func aBareSlashIsNotAPath() {
    #expect(EnrollURL.normalise(server: "http://192.0.2.10:8788/") == "http://192.0.2.10:8788")
  }

  @Test func saysWhyAnAddressIsRefused() {
    #expect(EnrollURL.check(server: "  ") == .failure(.empty))
    #expect(EnrollURL.check(server: "http://") == .failure(.noHost("http://")))
  }
}

/// The `server` file goes through `EnrollURL.check` alone, and what it names is
/// loaded in Chromium: the same rule as a discovery reply's url.
@Suite struct ServerFileShapeTests {
  @Test func refusesASchemeOtherThanHttp() {
    for given in ["file://localhost", "ftp://h", "x://h", "javascript://h", "FILE:///etc"] {
      guard case .failure(let refusal) = EnrollURL.check(server: given) else {
        Issue.record("accepted \(given)")
        continue
      }
      #expect(refusal == .notHTTP(given: given))
    }
    #expect(EnrollURL.check(server: "HTTPS://su.example") == .success("HTTPS://su.example"))
  }

  @Test func refusesABadHostOrPort() {
    #expect(EnrollURL.check(server: "http://h:0") == .failure(.badHostOrPort(given: "http://h:0", why: "a port outside 1-65535")))
    #expect(EnrollURL.check(server: "user@h:8788") == .failure(.badHostOrPort(given: "user@h:8788", why: "it has a user name before the host")))
    #expect(EnrollURL.normalise(server: "h:70000") == nil)
    #expect(EnrollURL.normalise(server: "999.0.0.1") == nil)
    #expect(EnrollURL.normalise(server: "booth.local:8788") == "http://booth.local:8788")
  }
}

/// A refused server file says what is wrong with it, in the window and the log.
@Suite struct ServerFileReasonTests {
  func why(_ given: String) -> String? {
    guard case .failure(.badHostOrPort(_, let why)) = EnrollURL.check(server: given) else { return nil }
    return why
  }

  @Test func namesWhatIsWrong() {
    #expect(why("http://booth_mac:8788")?.contains("a host with an underscore") == true)
    #expect(why("http://[fe80::1]:8788")?.contains("an IPv6 address") == true)
    #expect(why("http://h:70000") == "a port outside 1-65535")
    #expect(why("http://h:6667") == "a port browsers block (6667)")
    #expect(why("http://300.1.1.1:8788")?.contains("IPv4") == true)
    #expect(EnrollURL.check(server: "http://h:6667").failureDescription?.contains("a port browsers block") == true)
  }

  /// The Fetch standard's bad ports, as the Linux agent refuses them (PR #1242).
  @Test func refusesAPortBrowsersBlock() {
    #expect(EnrollURL.normalise(server: "http://192.0.2.10:6667") == nil)
    #expect(EnrollURL.normalise(server: "192.0.2.10:10080") == nil)
    #expect(EnrollURL.normalise(server: "http://192.0.2.10:8788") != nil)
  }
}

extension Result where Failure == EnrollURL.Refusal {
  var failureDescription: String? {
    if case .failure(let r) = self { return r.description }
    return nil
  }
}
