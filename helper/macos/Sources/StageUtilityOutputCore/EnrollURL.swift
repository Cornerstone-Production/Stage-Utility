import Foundation

/// The one URL an output ever loads: `<server>/enroll?device=<id>&token=<token>`.
/// The server redirects it to the screen's display once claimed and shows the
/// holding screen until then.
public enum EnrollURL {
  /// Why an address cannot be used.
  public enum Refusal: Error, Equatable, CustomStringConvertible {
    case empty
    case noHost(String)
    /// Not http or https: anything else (file:, ftp:, a custom scheme) is not a
    /// Stage Utility server, and the address is loaded in a browser.
    case notHTTP(given: String)
    /// The host or port is not one a browser can open: a host of letters, digits,
    /// dots and hyphens that does not end in "." (one whose last label is a number
    /// is four 0-255 octets), and a port from 1 to 65535. No userinfo, no IPv6.
    case badHostOrPort(given: String)
    /// The address has a path, a query or a fragment. Stage Utility is served from
    /// the root of its address: the redirect from /enroll to a screen, and every
    /// asset a screen loads, start with "/", so under a prefix they leave it. The
    /// helper therefore refuses a prefix rather than load a page that half works.
    case notAtTheRoot(given: String, use: String)

    public var description: String {
      switch self {
      case .empty: return "the server address is empty"
      case .noHost(let given): return "\"\(Redact.url(given))\" has no host"
      case .notHTTP(let given): return "\"\(Redact.url(given))\" is not an http:// or https:// address"
      case .badHostOrPort(let given):
        return "\"\(Redact.url(given))\" does not have a usable host and port (a port is 1 to 65535)"
      case .notAtTheRoot(let given, let use):
        return "\"\(Redact.url(given))\" has a path. Stage Utility has to be served from the root of its address, because its "
          + "redirects and assets start at \"/\"; use \"\(use)\""
      }
    }
  }

  /// A server address as typed into the `server` file or heard in a reply:
  /// surrounding whitespace dropped, "http://" assumed when there is no scheme,
  /// trailing slashes removed. Refused, with the reason, when nothing usable is
  /// left, it is not http or https, its host or port is not one a browser opens, or
  /// it carries a path. Both doors, the file and a reply, go through here.
  public static func check(server: String) -> Result<String, Refusal> {
    let given = server.trimmingCharacters(in: .whitespacesAndNewlines)
    if given.isEmpty { return .failure(.empty) }
    var s = given
    if !s.contains("://") { s = "http://" + s }
    guard let separator = s.range(of: "://"), case let scheme = s[..<separator.lowerBound].lowercased(),
      scheme == "http" || scheme == "https"
    else { return .failure(.notHTTP(given: given)) }
    let schemeLength = scheme.count + 3
    while s.hasSuffix("/"), s.count > schemeLength { s.removeLast() }
    guard let url = URL(string: s), let host = url.host, !host.isEmpty else { return .failure(.noHost(given)) }
    if !url.path.isEmpty || url.query != nil || url.fragment != nil {
      let port = url.port.map { ":\($0)" } ?? ""
      return .failure(.notAtTheRoot(given: given, use: "\(scheme)://\(host)\(port)"))
    }
    // Read from the text, not from URL: its host and port let userinfo, brackets and
    // an out-of-range port through, or come back nil for more than one reason.
    guard usableAuthority(String(s.dropFirst(schemeLength))) else { return .failure(.badHostOrPort(given: given)) }
    return .success(s)
  }

  /// `host` or `host:port`, as `badHostOrPort` describes, and no label starting or
  /// ending with "-". The same rule as the Linux
  /// agent's `server_url` (scripts/kiosk/install-linux.sh).
  static func usableAuthority(_ authority: String) -> Bool {
    let parts = authority.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count <= 2, let host = parts.first, !host.isEmpty, !host.hasSuffix("."), !host.hasPrefix("."),
      host.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-") })
    else { return false }
    if parts.count == 2 {
      let port = parts[1]
      guard (1...5).contains(port.count), port.allSatisfy({ $0.isASCII && $0.isNumber }), let n = Int(port),
        (1...65535).contains(n)
      else { return false }
    }
    // A last label that is a number (decimal, or 0x hex) makes the whole host an IPv4
    // address to a browser, which refuses one that is not four 0-255 octets.
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    guard labels.allSatisfy({ !$0.isEmpty && $0.first != "-" && $0.last != "-" }), let last = labels.last else { return false }
    let numeric = last.allSatisfy(\.isNumber) || (last.lowercased().hasPrefix("0x") && last.dropFirst(2).allSatisfy(\.isHexDigit))
    guard numeric else { return true }
    return labels.count == 4
      && labels.allSatisfy { label in
        label.allSatisfy(\.isNumber) && label.count <= 3 && (label.count == 1 || label.first != "0") && Int(label).map { $0 <= 255 } == true
      }
  }

  /// `check`, without the reason: nil when the address cannot be used.
  public static func normalise(server: String) -> String? {
    if case .success(let s) = check(server: server) { return s }
    return nil
  }

  public static func make(server: String, deviceId: String, token: String) -> URL? {
    guard let base = normalise(server: server) else { return nil }
    return URL(string: "\(base)/enroll?device=\(encode(deviceId))&token=\(encode(token))")
  }

  /// RFC 3986 unreserved characters pass; everything else is escaped. Stricter
  /// than URLComponents, which leaves "&" and "+" alone inside a query value.
  static func encode(_ s: String) -> String {
    var out = ""
    for byte in s.utf8 {
      let c = Character(UnicodeScalar(byte))
      if c.isASCII, c.isLetter || c.isNumber || c == "-" || c == "." || c == "_" || c == "~" {
        out.append(c)
      } else {
        out += String(format: "%%%02X", byte)
      }
    }
    return out
  }

  /// The host of a usable server address, for sending it a probe.
  public static func host(of server: String) -> String? {
    normalise(server: server).flatMap { URL(string: $0)?.host }
  }

  /// The server's address as a person reads it: `host:port`, no scheme.
  public static func displayAddress(_ server: String) -> String {
    guard let base = normalise(server: server), let url = URL(string: base), let host = url.host else { return server }
    if let port = url.port { return "\(host):\(port)" }
    return host
  }
}
