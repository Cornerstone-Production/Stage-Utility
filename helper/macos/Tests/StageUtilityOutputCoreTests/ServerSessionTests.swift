import Foundation
import Testing
@testable import StageUtilityOutputCore

/// Answers http://server.test with a 302 to http://elsewhere.test, and anything else
/// with 200, noting every host asked.
final class RedirectingStub: URLProtocol, @unchecked Sendable {
  nonisolated(unsafe) static var hostsAsked: [String] = []
  static let lock = NSLock()

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let url = request.url!
    Self.lock.withLock { Self.hostsAsked.append(url.host ?? "") }
    if url.host == "server.test" {
      let target = URL(string: "http://elsewhere.test/collect")!
      let response = HTTPURLResponse(url: url, statusCode: 302, httpVersion: "HTTP/1.1", headerFields: ["Location": target.absoluteString])!
      var next = request
      next.url = target
      client?.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response)
      // A refused redirect leaves the 302 as the answer; the load still has to end.
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocolDidFinishLoading(self)
      return
    }
    let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data("{}".utf8))
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}

/// A health post carries the output's secret in `x-device-token`. A server, or
/// whatever answers at its address, that redirects must not get the post sent on.
@Suite(.serialized) struct ServerSessionTests {
  func post() -> URLRequest {
    HealthPost.request(server: "http://server.test", deviceId: "mac.disp", token: "secret", body: Data("{}".utf8))!
  }

  /// The stub does redirect: a session that follows them asks the second host.
  @Test func theStubRedirects() async throws {
    RedirectingStub.lock.withLock { RedirectingStub.hostsAsked = [] }
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [RedirectingStub.self]
    let (_, response) = try await URLSession(configuration: config).data(for: post())
    #expect((response as? HTTPURLResponse)?.statusCode == 200)
    #expect(RedirectingStub.lock.withLock { RedirectingStub.hostsAsked } == ["server.test", "elsewhere.test"])
  }

  @Test func aRedirectIsTheAnswerNotFollowed() async throws {
    RedirectingStub.lock.withLock { RedirectingStub.hostsAsked = [] }
    let session = ServerSession.make(protocolClasses: [RedirectingStub.self])
    let (_, response) = try await session.data(for: post())
    let status = try #require((response as? HTTPURLResponse)?.statusCode)
    #expect(HealthOutcome.from(status: status) == .rejected(302))
    #expect(RedirectingStub.lock.withLock { RedirectingStub.hostsAsked } == ["server.test"])
  }

  @Test func theWholeRequestIsBounded() {
    let config = ServerSession.make().configuration
    #expect(config.timeoutIntervalForResource == ServerSession.resourceTimeout)
    #expect(config.waitsForConnectivity == false)
  }
}
