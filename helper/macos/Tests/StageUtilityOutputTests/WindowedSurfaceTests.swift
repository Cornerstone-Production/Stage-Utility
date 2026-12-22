import AppKit
import StageUtilityCEFHostAPI
import Testing
@testable import StageUtilityOutput

/// A display output's browser is made on its first load (a windowed browser is a
/// child of a view already in its window), so whether it could be made is known
/// only then. The host here is a fake C table; nothing is drawn.
@MainActor
@Suite struct WindowedSurfaceTests {
  /// What the fake host's `create_windowed` returns next: nil is a browser
  /// Chromium could not make.
  nonisolated(unsafe) static var nextBrowser: OpaquePointer?

  static let api: UnsafeMutablePointer<su_cef_api> = {
    let api = UnsafeMutablePointer<su_cef_api>.allocate(capacity: 1)
    api.initialize(to: su_cef_api())
    api.pointee.create_windowed = { _, _, _ in WindowedSurfaceTests.nextBrowser }
    api.pointee.load = { _, _ in }
    api.pointee.close = { _ in }
    return api
  }()

  /// A browser that could not be made is a problem the output reports, said when
  /// the load finds it, and gone once a later load makes one.
  @Test func aBrowserThatCannotBeMadeIsAProblemUntilOneIs() {
    let surface = CEFWindowedSurface(api: Self.api, label: "Display 1", size: CGSize(width: 64, height: 36))
    var changes = 0
    surface.onProblemsChange = { changes += 1 }
    #expect(surface.problems == [])

    Self.nextBrowser = nil
    surface.load(URL(string: "http://server.invalid/display")!)
    #expect(surface.problems == ["Chromium could not make a browser in the window for Display 1."])
    #expect(changes == 1)

    Self.nextBrowser = OpaquePointer(bitPattern: 0x10)
    surface.reload()
    #expect(surface.problems == [])
    #expect(changes == 2)

    // The browser is made once: later loads go to it, and say nothing new.
    surface.reload()
    #expect(changes == 2)
    surface.stop()
  }
}
