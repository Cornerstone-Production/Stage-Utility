import Foundation

/// The one URLSession the helper talks to its server with: health posts, which
/// carry an output's secret in `x-device-token`, and the screens list.
///
/// `URLSession.shared` follows redirects, so a 3xx from anything answering at the
/// server's address would send the request, header and all, wherever it names. A redirect is never followed here: the 3xx is
/// the answer (`HealthOutcome.rejected`). A request's `timeoutInterval` is the
/// longest gap between bytes, so `timeoutIntervalForResource` bounds the whole
/// request: a server dribbling a byte every few seconds cannot hold one open.
public enum ServerSession {
  public static let resourceTimeout: TimeInterval = 10

  public static let shared = make()

  /// `protocolClasses` is for tests, to answer without a network.
  public static func make(protocolClasses: [AnyClass]? = nil) -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForResource = resourceTimeout
    config.waitsForConnectivity = false
    if let protocolClasses { config.protocolClasses = protocolClasses }
    return URLSession(configuration: config, delegate: RefuseRedirects(), delegateQueue: nil)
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
