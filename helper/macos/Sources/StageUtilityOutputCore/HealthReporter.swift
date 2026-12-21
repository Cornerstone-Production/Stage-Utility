import Foundation

/// How the server answered one health post, and what it said about the output's
/// switch: nil when the answer had none (a server older than the switch, or a post
/// that was not accepted).
public struct HealthReply: Equatable {
  public var outcome: HealthOutcome
  public var enabled: Bool?

  public init(outcome: HealthOutcome, enabled: Bool? = nil) {
    self.outcome = outcome
    self.enabled = enabled
  }
}

/// The helper's requests to its server: health posts, which carry an output's
/// secret in `x-device-token`, and the screens list.
///
/// Through a session of its own, never `URLSession.shared`, which follows
/// redirects: a 3xx from anything answering at the server's address would send the
/// request, header and all, wherever it names. A redirect is never followed here:
/// the 3xx is the answer (`HealthOutcome.rejected`). A request's `timeoutInterval` is
/// the longest gap between bytes, so `timeoutIntervalForResource` bounds the whole
/// request: a server dribbling a byte every few seconds cannot hold one open.
public struct HealthReporter {
  public static let resourceTimeout: TimeInterval = 10
  public static let shared = HealthReporter()

  let session: URLSession

  /// `protocolClasses` is for tests, to answer without a network. The session is
  /// always made here, so no caller can hand in one that follows redirects.
  public init(protocolClasses: [AnyClass]? = nil) {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForResource = Self.resourceTimeout
    config.waitsForConnectivity = false
    if let protocolClasses { config.protocolClasses = protocolClasses }
    session = URLSession(configuration: config, delegate: RefuseRedirects(), delegateQueue: nil)
  }

  /// Post one sample and say what came back. What an answer means is
  /// `HealthOutcome.from(status:)`.
  public func post(_ request: URLRequest) async -> HealthReply {
    do {
      let (data, response) = try await session.data(for: request)
      guard let http = response as? HTTPURLResponse else { return HealthReply(outcome: .rejected(0)) }
      let outcome = HealthOutcome.from(status: http.statusCode)
      return HealthReply(outcome: outcome, enabled: outcome == .accepted ? OutputSwitch.answer(in: data) : nil)
    } catch {
      return HealthReply(outcome: .unreachable(error.localizedDescription))
    }
  }

  /// The server's screens, from `GET /api/outputs`: names, and the rotation each
  /// carries. Throws why it could not be read; the caller decides what to say.
  public func screens(server: String) async throws -> [ScreenRecord] {
    guard let base = EnrollURL.normalise(server: server), let url = URL(string: "\(base)/api/outputs") else {
      throw ScreenList.ReadError.notAList
    }
    var request = URLRequest(url: url, timeoutInterval: 5)
    request.cachePolicy = .reloadIgnoringLocalCacheData
    let (data, response) = try await session.data(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    return try ScreenList.parse(status: status, body: data).get()
  }
}

private final class RefuseRedirects: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
