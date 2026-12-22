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
    /// The host or port is not one a browser can open (`authorityProblem`), and why.
    case badHostOrPort(given: String, why: String)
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
      case .badHostOrPort(let given, let why): return "\"\(Redact.url(given))\" cannot be used: \(why)"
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
    if let why = authorityProblem(String(s.dropFirst(schemeLength))) { return .failure(.badHostOrPort(given: given, why: why)) }
    return .success(s)
  }

  /// The ports browsers refuse to load from: the Fetch standard's "bad port" list
  /// (https://fetch.spec.whatwg.org/#bad-port), the same list as `BAD_PORTS` in the
  /// Linux agent's install-linux.sh (PR #1242).
  public static let badPorts: Set<Int> = [
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
    111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
    540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
    6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
  ]

  /// What is wrong with `host` or `host:port`, in words for the window and the log,
  /// or nil when nothing is. Meant to match the rule of the Linux agent's
  /// `server_url` on PR #1242 (scripts/kiosk/install-linux.sh): a host of letters,
  /// digits, dots and hyphens, no label starting or ending with "-", no trailing
  /// ".", a numeric last label only in four 0-255 octets; a port 1 to 65535 and not
  /// in `badPorts`. No userinfo, no IPv6 literal.
  static func authorityProblem(_ authority: String) -> String? {
    if authority.contains("@") { return "it has a user name before the host" }
    if authority.hasPrefix("[") { return "an IPv6 address is not supported; use an IPv4 address or a name" }
    let parts = authority.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count <= 2, let host = parts.first, !host.isEmpty else { return "the host and port cannot be read" }
    if host.contains("_") { return "a host with an underscore, which a browser does not open" }
    guard host.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-") }) else {
      return "the host has characters other than letters, digits, dots and hyphens"
    }
    if parts.count == 2 {
      let port = parts[1]
      guard (1...5).contains(port.count), port.allSatisfy({ $0.isASCII && $0.isNumber }), let n = Int(port),
        (1...65535).contains(n)
      else { return "a port outside 1-65535" }
      if badPorts.contains(n) { return "a port browsers block (\(n))" }
    }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    guard labels.allSatisfy({ !$0.isEmpty && $0.first != "-" && $0.last != "-" }), let last = labels.last else {
      return "the host has an empty part, or a part starting or ending with \"-\""
    }
    // A last label that is a number (decimal, or 0x hex) makes the whole host an IPv4
    // address to a browser, which refuses one that is not four 0-255 octets.
    let numeric = last.allSatisfy(\.isNumber) || (last.lowercased().hasPrefix("0x") && last.dropFirst(2).allSatisfy(\.isHexDigit))
    guard numeric else { return nil }
    let dottedQuad = labels.count == 4
      && labels.allSatisfy { label in
        label.allSatisfy(\.isNumber) && label.count <= 3 && (label.count == 1 || label.first != "0") && Int(label).map { $0 <= 255 } == true
      }
    return dottedQuad ? nil : "an IPv4 address that is not four numbers from 0 to 255"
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
