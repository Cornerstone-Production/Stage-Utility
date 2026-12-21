import Foundation

/// Where the helper's files live.
public struct HelperPaths: Equatable {
  /// The installer's directory: `device-id`, `server`, `token`. Read, never written
  /// (the helper has no right to write there).
  public var systemDir: URL
  /// The helper's own: `outputs.json`, and a `generated-device-id` it made when the
  /// installer never wrote one.
  public var userDir: URL
  /// The LaunchAgent `install-macos.sh` writes, system-wide, to start the helper at
  /// every login. Only whether it exists is read (`LoginItem`).
  public var launchAgent: URL
  /// Both folders come from `STAGE_UTILITY_OUTPUT_STATE_DIR`: a test or development
  /// copy, which must leave everything outside that folder alone (`LoginItem`).
  public var isOverridden = false

  public static let overrideVariable = "STAGE_UTILITY_OUTPUT_STATE_DIR"
  /// The agent's file name: `HELPER_PLIST` in scripts/kiosk/install-macos.sh.
  public static let launchAgentName = "com.stageutility.output.plist"

  public init(
    systemDir: URL, userDir: URL,
    launchAgent: URL = URL(fileURLWithPath: "/Library/LaunchAgents").appendingPathComponent(HelperPaths.launchAgentName)
  ) {
    self.systemDir = systemDir
    self.userDir = userDir
    self.launchAgent = launchAgent
  }

  /// `STAGE_UTILITY_OUTPUT_STATE_DIR`, when set and not empty, replaces BOTH
  /// directories, and the agent is looked for in its `LaunchAgents/`, for tests and
  /// development: nothing then reads or writes the real ones.
  public static func resolve(environment: [String: String], home: URL) -> HelperPaths {
    if let override = environment[overrideVariable], !override.isEmpty {
      let dir = URL(fileURLWithPath: override, isDirectory: true)
      var paths = HelperPaths(
        systemDir: dir, userDir: dir,
        launchAgent: dir.appendingPathComponent("LaunchAgents").appendingPathComponent(launchAgentName))
      paths.isOverridden = true
      return paths
    }
    return HelperPaths(
      systemDir: URL(fileURLWithPath: "/Library/Application Support/StageUtility", isDirectory: true),
      userDir: home.appendingPathComponent("Library/Application Support/StageUtilityOutput", isDirectory: true))
  }
}

/// The Mac-level facts the installer leaves behind.
public struct MacIdentity: Equatable {
  public enum Source: Equatable {
    /// Read from the installer's `device-id`.
    case installer
    /// Made by the helper because there is no `device-id` in the system folder.
    case generated
  }

  /// The helper's own file, named differently from the installer's `device-id` so
  /// the two stay distinguishable when one folder holds both (the state-dir
  /// override).
  public static let generatedFileName = "generated-device-id"

  public var deviceId: String
  public var source: Source
  /// From the `server` file. When present, discovery is skipped.
  public var server: String?
  /// Set when the `server` file named an address that cannot be used, and why
  /// (`EnrollURL.Refusal`). Then nothing is looked for: see `serverSource`.
  public var serverProblem: String?

  /// How every output finds its server.
  public enum ServerSource: Equatable {
    /// No `server` file: broadcast probes, and the server that answers.
    case discovery
    /// The `server` file's address, loaded at once, and its host, probed by unicast.
    case file(server: String, probeHost: String?)
    /// A `server` file the helper refuses, and why. Fails closed: no probe and no
    /// page, until the file is fixed and the helper restarted (it reads the file
    /// only at launch). Falling back to discovery would let any host on the network
    /// answer an output whose operator meant to name its server.
    case refused(String)
  }

  public var serverSource: ServerSource {
    if let serverProblem { return .refused(serverProblem) }
    if let server { return .file(server: server, probeHost: EnrollURL.host(of: server)) }
    return .discovery
  }
  /// The installer's Mac-level token: the secret a Chrome kiosk on this Mac was
  /// bound with. Only an output that takes over that kiosk's identity sends it
  /// (`KioskMigration`); every other output has its own.
  public var installerToken: String?
  /// `migrated-from-kiosk` exists in the system folder: `install-macos.sh` replaced a
  /// Chrome kiosk on this Mac with the helper, and left it to say so.
  public var migratedFromKiosk = false
  /// Set when a generated id could not be saved: the id works for this run, and a
  /// restart would mint another and orphan every binding.
  public var saveError: String?

  /// Set when a file that exists could not be read: the id or the server file. The
  /// helper does not write over it.
  public var readProblem: String?

  /// What is on disk, or nil when the Mac has no device id yet. Writes nothing.
  public static func stored(paths: HelperPaths) -> MacIdentity? {
    let r = read(paths)
    return r.hasDeviceId ? r.mac : nil
  }

  /// The id this Mac goes by, made and saved on first run when the installer never
  /// wrote one.
  public static func load(paths: HelperPaths, makeId: () -> String = { UUID().uuidString.lowercased() }) -> MacIdentity {
    var r = read(paths)
    if r.hasDeviceId { return r.mac }
    let id = makeId()
    var failure: String?
    if let blocked = r.generatedUnreadable {
      // A saved id exists and cannot be read. Making a new one and saving it would
      // orphan every binding made under the old; use a temporary one and say so.
      failure = "the saved device id could not be read (\(blocked)), so this run uses a temporary one and does not save it"
    } else {
      do {
        try PrivateFiles.makeDirectory(paths.userDir)
        try PrivateFiles.write(Data(id.utf8), to: paths.userDir.appendingPathComponent(MacIdentity.generatedFileName))
      } catch {
        failure = "could not save a new device id to \(paths.userDir.path): \(error.localizedDescription)"
      }
    }
    r.mac.deviceId = id
    r.mac.saveError = failure
    return r.mac
  }

  /// A file as text: nil when missing or empty. An unreadable one is reported to
  /// `problem` and is nil too.
  private static func text(_ dir: URL, _ name: String, problem: inout String?) -> String? {
    switch FileRead.read(dir.appendingPathComponent(name)) {
    case .missing: return nil
    case .unreadable(let why):
      problem = "\(name) could not be read (\(why))"
      return nil
    case .data(let data):
      guard let s = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
      return s
    }
  }

  /// What the folders say about this Mac. Without a device id (`hasDeviceId` false:
  /// none from the installer, none saved by the helper) `mac` has an empty one, and
  /// `generatedUnreadable` says why when a saved id exists and could not be read.
  private static func read(_ paths: HelperPaths) -> (mac: MacIdentity, hasDeviceId: Bool, generatedUnreadable: String?) {
    var problem: String?
    var server: String?
    var serverProblem: String?
    if let text = text(paths.systemDir, "server", problem: &problem) {
      switch EnrollURL.check(server: text) {
      case .success(let address): server = address
      case .failure(let refusal): serverProblem = "the server file: \(refusal)"
      }
    }
    let token = text(paths.systemDir, "token", problem: &problem)
    var mac = MacIdentity(
      deviceId: "", source: .generated, server: server, serverProblem: serverProblem, installerToken: token, saveError: nil,
      readProblem: nil)
    mac.migratedFromKiosk = FileManager.default.fileExists(
      atPath: paths.systemDir.appendingPathComponent(KioskMigration.markerFileName).path)
    if let id = text(paths.systemDir, "device-id", problem: &problem) {
      mac.deviceId = id
      mac.source = .installer
      mac.readProblem = problem
      return (mac, true, nil)
    }
    // Not from the installer. A previous run may already have made one.
    var generatedProblem: String?
    if let id = text(paths.userDir, MacIdentity.generatedFileName, problem: &generatedProblem) {
      mac.deviceId = id
      mac.readProblem = problem
      return (mac, true, nil)
    }
    mac.readProblem = problem ?? generatedProblem
    return (mac, false, generatedProblem)
  }
}
