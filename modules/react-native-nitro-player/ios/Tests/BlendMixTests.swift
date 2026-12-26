import XCTest
@testable import NitroPlayer

/// The tap mixes the rendered overlap into the outgoing track by where each buffer falls in it.
final class BlendMixTests: XCTestCase {
  /// An overlap of 100 frames, from frame 1000 of its track on. The outgoing track fades from 1 to
  /// 0 in both bands, and the incoming one is a constant 0.25.
  private func overlap(itemStartFrame: Int64 = 0, stems: Float? = nil) -> BlendMix {
    let fade = (0..<100).map { 1 - Float($0) / 100 }
    let incoming = [Float](repeating: 0.25, count: 100)
    let stem = stems.map { [Float](repeating: $0, count: 100) }
    return BlendMix(
      sampleRate: 44100, startFrame: 1000, itemStartFrame: itemStartFrame,
      outgoing: BlendMix.Outgoing(
        gain: fade, low: fade, rest: [Float](repeating: 1, count: 100), stems: stem.map { (left: $0, right: $0) }),
      incoming: (left: incoming, right: incoming))
  }

  /// What a constant 0.5 plays as, in buffers that start at `starts` of the item's own time.
  private func play(_ mix: BlendMix, from starts: [Int64], count: Int) -> [Float] {
    starts.flatMap { start in
      var left = [Float](repeating: 0.5, count: count)
      var right = left
      left.withUnsafeMutableBufferPointer { l in
        right.withUnsafeMutableBufferPointer { r in
          mix.mix(left: l.baseAddress!, right: r.baseAddress!, stride: 1, count: count, sourceFrame: start)
        }
      }
      XCTAssertEqual(left, right)
      return left
    }
  }

  private func assertMixed(_ samples: ArraySlice<Float>, from frame: Int, level: Float = 0.5, line: UInt = #line) {
    for (offset, sample) in samples.enumerated() {
      let expected = level * (1 - Float(frame + offset) / 100) + 0.25
      XCTAssertEqual(sample, expected, accuracy: 0.0001, "frame \(frame + offset)", line: line)
    }
  }

  func testOnlyTheOverlapIsMixed() {
    let played = play(overlap(), from: [940, 1000, 1060], count: 60)
    XCTAssertEqual(Array(played[..<60]), [Float](repeating: 0.5, count: 60))
    assertMixed(played[60..<160], from: 0)
    XCTAssertEqual(Array(played[160...]), [Float](repeating: 0.5, count: 20))
  }

  func testAnItemThatStartsPartwayInCountsFromItsTracksStart() {
    assertMixed(play(overlap(itemStartFrame: 700), from: [300], count: 100)[...], from: 0)
  }

  /// Near its end the item's time counts up from below zero to the next item's start.
  func testTheLastFramesCountBackFromTheEnd() {
    let played = play(overlap(), from: [1000, -50], count: 50)
    assertMixed(played[...], from: 0)
  }

  func testStemsAddToTheOriginal() {
    assertMixed(play(overlap(stems: -0.5), from: [1000], count: 100)[...], from: 0, level: 0)
  }

  func testInterleavedChannelsAreMixedApart() {
    var samples = [Float](repeating: 0, count: 200)
    for frame in 0..<100 { samples[frame * 2] = 0.5 }
    samples.withUnsafeMutableBufferPointer {
      overlap().mix(left: $0.baseAddress!, right: $0.baseAddress! + 1, stride: 2, count: 100, sourceFrame: 1000)
    }
    assertMixed(stride(from: 0, to: 200, by: 2).map { samples[$0] }[...], from: 0)
    assertMixed(stride(from: 1, to: 200, by: 2).map { samples[$0] }[...], from: 0, level: 0)
  }
}

final class BlendPlanTests: XCTestCase {
  private func plan(_ change: (inout [String: Any]) -> Void = { _ in }) throws -> BlendPlan {
    var recipe: [String: Any] = [
      "kind": "blend", "outgoingStartSec": 100, "outgoingEndSec": 130, "incomingStartSec": 5,
      "incomingEndSec": 36, "durationSec": 30, "switchAtSec": 15, "rateSteps": [[0, 1.05], [20, 1]],
      "usesStems": false, "automation": ["incoming.gain": [[0, 0], [10, 1]]],
    ]
    change(&recipe)
    let json: [String: Any] = [
      "outgoingId": "a", "incomingId": "b", "incomingLevelScale": 0.8, "files": ["incoming": "/b.flac"],
      "recipe": recipe,
    ]
    return try JSONDecoder().decode(BlendPlan.self, from: JSONSerialization.data(withJSONObject: json))
  }

  func testAPlanTheEngineCannotRenderIsRefused() throws {
    XCTAssertTrue(try plan().isUsable)
    XCTAssertFalse(try plan { $0["kind"] = "gapless" }.isUsable)
    XCTAssertFalse(try plan { $0["outgoingEndSec"] = 100 }.isUsable)
    XCTAssertFalse(try plan { $0["outgoingEndSec"] = 400 }.isUsable, "longer than is rendered")
    XCTAssertFalse(try plan { $0["outgoingStartSec"] = 1e15; $0["outgoingEndSec"] = 1e15 + 30 }.isUsable)
    XCTAssertFalse(try plan { $0["incomingStartSec"] = 1e15; $0["incomingEndSec"] = 1e15 + 31 }.isUsable)
    XCTAssertFalse(try plan { $0["rateSteps"] = [[0, 1], [1e15, 1]] }.isUsable)
    XCTAssertFalse(try plan { $0["rateSteps"] = [[Double]]() }.isUsable)
    XCTAssertFalse(try plan { $0["rateSteps"] = [[0, 0]] }.isUsable)
    XCTAssertFalse(try plan { $0["automation"] = ["incoming.gain": [[0]]] }.isUsable)
  }

  func testAnOverlapPastTheOutgoingTracksEndDoesNotFit() throws {
    let overlap = try plan()
    XCTAssertTrue(overlap.fits(outgoingDuration: 200))
    XCTAssertTrue(overlap.fits(outgoingDuration: 129.95), "a rounded length")
    XCTAssertFalse(overlap.fits(outgoingDuration: 129))
    XCTAssertFalse(overlap.fits(outgoingDuration: .nan), "not known yet")
  }

  func testACurveHoldsItsEndsAndRunsStraightBetweenPoints() {
    var curve = BlendCurve([[2, 0], [4, 1], [4, 0.5], [6, 0.5]])
    XCTAssertEqual([0, 2, 3, 4, 5, 9].map { curve.value(at: $0) }, [0, 0, 0.5, 0.5, 0.5, 0.5])
    var none = BlendCurve(nil)
    XCTAssertEqual(none.value(at: 3), 1)
  }

  func testTheClockFollowsTheRateSteps() {
    // 10 seconds at double speed take the incoming track 20 seconds in, and then it plays at 1.
    var clock = BlendClock(startSec: 30, steps: [(wall: 0, rate: 2), (wall: 10, rate: 1)])
    XCTAssertEqual([28, 30, 40, 50, 55].map { clock.wall(forSource: $0) }, [-1, 0, 5, 10, 15])
  }
}
