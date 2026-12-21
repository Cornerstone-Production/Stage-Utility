import Foundation

/// The server's answer to a probe: `{stageUtility:"server",v:1,serverId,name,url,claimed}`
/// (`encodeReply` in kiosk-discovery.ts).
public struct DiscoveryReply: Equatable {
  public var serverId: String
  public var name: String
  public var url: String
  /// Whether this output is set up on the server that answered. Nil from a server
  /// older than the field. See `OutputBinding`.
  public var claimed: Bool?

  public init(serverId: String, name: String, url: String, claimed: Bool? = nil) {
    self.serverId = serverId
    self.name = name
    self.url = url
    self.claimed = claimed
  }

  /// Parse a datagram, or nil when it is not a reply we can use. Never throws:
  /// anything on the LAN can send to the port a probe came from.
  ///
  /// The url must pass `EnrollURL.check` (http or https, a usable host and port, no
  /// path), because it is loaded in a browser. One longer than the server's `maxURL`
  /// is refused rather than cut, since a cut address is a different address. The
  /// serverId goes into every later probe, so it is held to `isServerId`.
  public static func parse(_ data: Data) -> DiscoveryReply? {
    if data.count > Probe.maxDatagram { return nil }
    guard
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      obj["stageUtility"] as? String == "server",
      (obj["v"] as? NSNumber)?.intValue == 1,
      let serverId = obj["serverId"] as? String, isServerId(serverId),
      let url = nonEmpty(obj["url"], max: Probe.maxURL, truncate: false),
      EnrollURL.normalise(server: url) != nil
    else { return nil }
    return DiscoveryReply(
      serverId: serverId, name: nonEmpty(printable(obj["name"]), max: Probe.maxString) ?? serverId, url: url,
      claimed: claimedFlag(obj["claimed"]))
  }

  /// What a server's id can be: the server mints a UUID (`randomUUID` in
  /// remote-server.ts), and this is meant to match the Linux agent's wider rule on
  /// PR #1242 (scripts/kiosk/install-linux.sh, `server_id`): 1 to 128 letters, digits, ".",
  /// "_" and "-". Refused rather than clipped when longer, since a cut id is a
  /// different id.
  public static func isServerId(_ s: String) -> Bool {
    (1...Probe.maxString).contains(s.utf8.count)
      && s.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || "._-".unicodeScalars.contains($0)) }
  }

  /// `v` as a string with its control (Cc) and format (Cf: bidi overrides,
  /// zero-width) characters removed. The name is shown in the window and written to
  /// the log: a newline would forge a log line, a bidi override would reorder it.
  static func printable(_ v: Any?) -> String? {
    guard let s = v as? String else { return nil }
    var out = String.UnicodeScalarView()
    for c in s.unicodeScalars where ![.control, .format].contains(c.properties.generalCategory) { out.append(c) }
    return String(out)
  }

  /// A JSON true or false, and nothing else: JSONSerialization hands back 0 and 1
  /// as the same NSNumber type as a boolean, and a number is not an answer.
  private static func claimedFlag(_ v: Any?) -> Bool? {
    guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
  }

  private static func nonEmpty(_ v: Any?, max: Int, truncate: Bool = true) -> String? {
    guard let s = v as? String, !s.isEmpty else { return nil }
    // UTF-16 units, as the server's JavaScript counts them.
    if s.utf16.count > max { return truncate ? s.clippedUTF16(to: max) : nil }
    return s
  }
}
