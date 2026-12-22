import Foundation
import Testing
@testable import StageUtilityOutputCore

/// The frame-by-frame cases (a late picture repeats, a stalled host drops the slots
/// it skipped, two pictures in one slot send the newer once) are counted by the
/// shim's scheduler, and tested there: OutputPortTests and UYVYConverterTests.
@Suite struct CardHealthSampleTests {
  /// In the server's units (output-health.ts): fps is slots sent per second,
  /// repeated is a PERCENT of the window's slots, dropped is a TOTAL since the
  /// output opened.
  @Test func aSampleIsInTheServersUnits() {
    #expect(
      HealthSample.card(sent: 81, repeated: 9, droppedSinceOpened: 2, seconds: 2)
        == HealthSample(fps: 40.5, repeated: 100 * 9 / 81, dropped: 2))
    #expect(
      HealthSample.card(sent: 2, repeated: 1, droppedSinceOpened: 3, seconds: 1)
        == HealthSample(fps: 2, repeated: 50, dropped: 3))
  }

  /// A window with nothing sent is 0 fps and 0% repeated, not a division by zero,
  /// and still carries the total.
  @Test func anEmptyWindowKeepsTheTotal() {
    #expect(
      HealthSample.card(sent: 0, repeated: 0, droppedSinceOpened: 3, seconds: 1)
        == HealthSample(fps: 0, repeated: 0, dropped: 3))
    #expect(HealthSample.card(sent: 5, repeated: 0, droppedSinceOpened: 0, seconds: 0).fps == 0)
  }
}

@Suite struct CardWatchTests {
  /// Before the page has drawn, every frame repeats because there is nothing to
  /// send yet: not falling behind, and not a stalled page.
  @Test func nothingIsJudgedBeforeThePageFirstDraws() {
    var w = CardWatch()
    for _ in 0..<(CardWatch.noPictureSeconds - 1) { #expect(w.second(sent: 60, repeated: 60, dropped: 0) == []) }
    #expect(!w.drawing)
    // The second it first draws in is mostly the wait for it.
    #expect(w.second(sent: 60, repeated: 50, dropped: 0) == [])
    #expect(w.drawing)
    #expect(w.second(sent: 60, repeated: 3, dropped: 0) == [.fellBehind(repeated: 3, dropped: 0)])
  }

  /// A page that never hands over a picture leaves the card sending its black
  /// pre-roll at a full frame rate, and its loader saw a page that loaded, so nothing
  /// else reloads it. Reported after `noPictureSeconds` of sending, and again on the
  /// stall's backoff while it stays undrawn; the output is silent until a picture
  /// comes, which ends the run. Seconds with nothing sent (the port lost) do not count.
  @Test func aPageThatNeverDrawsIsReloadedOnABackoffUntilItDraws() {
    var w = CardWatch()
    var events: [CardWatch.Event] = []
    for n in 0..<101 {
      events += w.second(sent: n == 3 ? 0 : 60, repeated: n == 3 ? 0 : 60, dropped: 0)
    }
    #expect(
      events == [
        .silent(.neverDrawn, seconds: 10, attempt: 1, retryIn: 5),
        .silent(.neverDrawn, seconds: 15, attempt: 2, retryIn: 5),
        .silent(.neverDrawn, seconds: 20, attempt: 3, retryIn: 8),
        .silent(.neverDrawn, seconds: 28, attempt: 4, retryIn: 16),
        .silent(.neverDrawn, seconds: 44, attempt: 5, retryIn: 30),
        .silent(.neverDrawn, seconds: 74, attempt: 6, retryIn: 30),
      ])
    #expect(w.silence == .neverDrawn)
    #expect(w.second(sent: 60, repeated: 59, dropped: 0) == [.drawingAgain])
    #expect(w.silence == nil)
    #expect(w.drawing)
    // Drawing now: a later silence is a stall, on its own schedule from the start.
    var after: [CardWatch.Event] = []
    for _ in 0..<12 {
      after += w.second(sent: 60, repeated: 60, dropped: 0).filter {
        if case .silent = $0 { return true } else { return false }
      }
    }
    #expect(
      after == [.silent(.stopped, seconds: 5, attempt: 1, retryIn: 5), .silent(.stopped, seconds: 10, attempt: 2, retryIn: 5)])
  }

  /// A stalled page is silent too, until it draws again.
  @Test func aStalledPageIsSilentUntilItDrawsAgain() {
    var w = CardWatch()
    _ = w.second(sent: 60, repeated: 0, dropped: 0)
    for _ in 0..<CardWatch.stallSeconds { _ = w.second(sent: 60, repeated: 60, dropped: 0) }
    #expect(w.silence == .stopped)
    #expect(w.second(sent: 60, repeated: 0, dropped: 0) == [.drawingAgain])
    #expect(w.silence == nil)
  }

  @Test func aDroppedSlotFallsBehindAndCleanSecondsCatchUp() {
    var w = CardWatch()
    _ = w.second(sent: 60, repeated: 0, dropped: 0)
    #expect(w.second(sent: 60, repeated: 0, dropped: 1) == [.fellBehind(repeated: 0, dropped: 1)])
    for _ in 1..<LagWatch.recoverySeconds { #expect(w.second(sent: 60, repeated: 0, dropped: 0) == []) }
    #expect(w.second(sent: 60, repeated: 0, dropped: 0) == [.caughtUp(afterSeconds: LagWatch.recoverySeconds + 1)])
  }

  /// A stalled page is reloaded on the second that reaches the stall, and again
  /// while it stays silent, backing off (`Backoff.reloadDelay`, never under
  /// `stallSeconds`) to every `reloadCap`: not every second, and not only once.
  @Test func aStallIsRetriedWithABackoffWhileItStaysSilent() {
    var w = CardWatch()
    _ = w.second(sent: 60, repeated: 0, dropped: 0)
    var stalls: [CardWatch.Event] = []
    for _ in 0..<100 {
      stalls += w.second(sent: 60, repeated: 60, dropped: 0).filter { if case .silent(.stopped, _, _, _) = $0 { return true } else { return false } }
    }
    #expect(
      stalls == [
        .silent(.stopped, seconds: 5, attempt: 1, retryIn: 5),
        .silent(.stopped, seconds: 10, attempt: 2, retryIn: 5),
        .silent(.stopped, seconds: 15, attempt: 3, retryIn: 8),
        .silent(.stopped, seconds: 23, attempt: 4, retryIn: 16),
        .silent(.stopped, seconds: 39, attempt: 5, retryIn: 30),
        .silent(.stopped, seconds: 69, attempt: 6, retryIn: 30),
        .silent(.stopped, seconds: 99, attempt: 7, retryIn: 30),
      ])
    #expect(w.silence == .stopped)
  }

  /// A page that draws again ends the retries, and its next stall starts the
  /// schedule over at the first attempt. Seconds with nothing sent do not count.
  @Test func drawingAgainEndsTheRetries() {
    var w = CardWatch()
    _ = w.second(sent: 60, repeated: 0, dropped: 0)
    func stalls(_ seconds: Int, nothingSentAt: Int = -1) -> [CardWatch.Event] {
      (0..<seconds).flatMap { n in
        let sent = n == nothingSentAt ? 0 : 60
        return w.second(sent: sent, repeated: sent, dropped: 0).filter {
          if case .silent(.stopped, _, _, _) = $0 { return true } else { return false }
        }
      }
    }
    #expect(stalls(12) == [.silent(.stopped, seconds: 5, attempt: 1, retryIn: 5), .silent(.stopped, seconds: 10, attempt: 2, retryIn: 5)])
    #expect(w.second(sent: 60, repeated: 59, dropped: 0).contains(.drawingAgain))
    #expect(w.silence == nil)
    #expect(
      stalls(24, nothingSentAt: 2) == [
        .silent(.stopped, seconds: 5, attempt: 1, retryIn: 5), .silent(.stopped, seconds: 10, attempt: 2, retryIn: 5),
        .silent(.stopped, seconds: 15, attempt: 3, retryIn: 8), .silent(.stopped, seconds: 23, attempt: 4, retryIn: 16),
      ])
  }

  @Test func eachReloadIsItsOwnLogLine() {
    #expect(
      StatusText.silentLine(label: "SDI 1", .stopped, seconds: 23, attempt: 4, retryIn: 16, reloading: true)
        == "SDI 1: the page has drawn no new picture for 23 s; reloading it (attempt 4), again in 16 s if it stays silent, backing off to every 30 s")
    #expect(
      StatusText.silentLine(label: "SDI 1", .neverDrawn, seconds: 10, attempt: 1, retryIn: 5, reloading: true)
        == "SDI 1: the page has drawn no picture in 10 s of sending; reloading it (attempt 1), again in 5 s if it stays silent, backing off to every 30 s")
    #expect(
      StatusText.silentLine(label: "SDI 1", .neverDrawn, seconds: 15, attempt: 2, retryIn: 5, reloading: false)
        == "SDI 1: the page has drawn no picture in 15 s of sending; its load is still under way, so it is left to finish (attempt 2), again in 5 s if it stays silent, backing off to every 30 s")
  }

  /// One new picture ends the run, so a page that draws now and then is never
  /// reloaded for it.
  @Test func aNewPictureEndsTheRunOfSilentSeconds() {
    var w = CardWatch()
    _ = w.second(sent: 60, repeated: 0, dropped: 0)
    var events: [CardWatch.Event] = []
    for n in 0..<(CardWatch.stallSeconds * 4) {
      let fresh = n % (CardWatch.stallSeconds - 1) == 0 ? 1 : 0
      events += w.second(sent: 60, repeated: 60 - fresh, dropped: 0)
    }
    #expect(!events.contains { if case .silent(.stopped, _, _, _) = $0 { return true } else { return false } })
  }

  /// A second in which the clock sent nothing (a port closed or lost) says nothing
  /// about the page.
  @Test func aSecondWithNothingSentIsNotSilence() {
    var w = CardWatch()
    _ = w.second(sent: 60, repeated: 0, dropped: 0)
    for _ in 0..<(CardWatch.stallSeconds * 2) { #expect(w.second(sent: 0, repeated: 0, dropped: 0) == []) }
  }
}

@Suite struct LagWatchTests {
  @Test func cleanSecondsSayNothing() {
    var w = LagWatch()
    for _ in 0..<10 { #expect(w.second(sent: 60, repeated: 0, dropped: 0) == .none) }
  }

  /// The server's line, `repeated >= 5` percent (output-health.ts), at the rates a
  /// screen may be set to: the fewest repeats in a second that are late at each.
  /// Fewer is jitter. A count fixed at 3 for 59.94 let 2 in 24 frames (8%) through at
  /// 23.98, where the server called the same window struggling.
  @Test func lateIsTheServersFivePercentAtEveryRate() {
    let fewestLate = [24: 2, 25: 2, 30: 2, 50: 3, 60: 3]
    for (fps, repeats) in fewestLate.sorted(by: { $0.key < $1.key }) {
      #expect(LagWatch.late(repeated: repeats, of: fps), "\(repeats) of \(fps)")
      #expect(!LagWatch.late(repeated: repeats - 1, of: fps), "\(repeats - 1) of \(fps)")
      var w = LagWatch()
      #expect(w.second(sent: fps, repeated: repeats - 1, dropped: 0) == .none)
      #expect(w.second(sent: fps, repeated: repeats, dropped: 0) == .fellBehind(repeated: repeats, dropped: 0))
    }
    #expect(!LagWatch.late(repeated: 0, of: 0))
  }

  @Test func theFirstBadSecondFallsBehindOnce() {
    var w = LagWatch()
    #expect(w.second(sent: 60, repeated: 3, dropped: 0) == .fellBehind(repeated: 3, dropped: 0))
    #expect(w.second(sent: 60, repeated: 9, dropped: 1) == .none)
    var d = LagWatch()
    #expect(d.second(sent: 60, repeated: 0, dropped: 1) == .fellBehind(repeated: 0, dropped: 1))
  }

  @Test func itCatchesUpAfterEnoughGoodSecondsInARow() {
    var w = LagWatch()
    _ = w.second(sent: 60, repeated: 5, dropped: 0)
    for _ in 1..<LagWatch.recoverySeconds { #expect(w.second(sent: 60, repeated: 1, dropped: 0) == .none) }
    #expect(w.second(sent: 60, repeated: 0, dropped: 0) == .caughtUp(afterSeconds: LagWatch.recoverySeconds + 1))
    #expect(!w.isBehind)
  }

  /// A stutter inside the recovery window starts the clean count over, without a
  /// second "fell behind" line.
  @Test func aStutterWhileBehindRestartsTheCleanCount() {
    var w = LagWatch()
    _ = w.second(sent: 60, repeated: 4, dropped: 0)
    for _ in 0..<(LagWatch.recoverySeconds - 1) { _ = w.second(sent: 60, repeated: 0, dropped: 0) }
    #expect(w.second(sent: 60, repeated: 0, dropped: 1) == .none)
    for _ in 0..<(LagWatch.recoverySeconds - 1) { #expect(w.second(sent: 60, repeated: 0, dropped: 0) == .none) }
    #expect(w.second(sent: 60, repeated: 0, dropped: 0) == .caughtUp(afterSeconds: 2 * LagWatch.recoverySeconds + 1))
  }
}
