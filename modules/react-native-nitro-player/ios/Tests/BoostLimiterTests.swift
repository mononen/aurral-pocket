import AVFoundation
import XCTest
@testable import NitroPlayer

/// The tap's levels, and the limiter that keeps what they raise, or a Blend adds up, off full scale.
final class BoostLimiterTests: XCTestCase {
  private let limiter = BoostLimiter()

  private func start(_ boosts: [String: Double]) {
    LevelBoost.shared.setBoosts(boosts)
    LevelBoost.shared.play(trackId: "a")
    limiter.prepare(maxFrames: 4410, sampleRate: 44100)
  }

  override func tearDown() {
    LevelBoost.shared.setBoosts([:])
    LevelBoost.shared.play(trackId: nil)
  }

  /// What a constant `level` plays as, over 0.1 seconds from `sourceStart` in the item's time.
  private func play(_ level: Float, from sourceStart: Double = 10, blends: Bool = false) -> [Float] {
    var samples = [Float](repeating: level, count: 4410)
    let buffers = AudioBufferList.allocate(maximumBuffers: 1)
    defer { free(buffers.unsafeMutablePointer) }
    samples.withUnsafeMutableBytes {
      buffers[0] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32($0.count), mData: $0.baseAddress)
      limiter.process(buffers, frames: 4410, sourceStart: sourceStart, blends: blends)
    }
    return samples
  }

  func testALoudTrackIsTurnedDownUntilTheNextStarts() {
    start(["a": 0.5, "b": 0.25])
    XCTAssertEqual(play(0.8), [Float](repeating: 0.4, count: 4410))

    // The item's time counts up from below zero to where the next one starts.
    let across = play(0.8, from: -0.01)
    XCTAssertEqual(across[440], 0.4, accuracy: 0.0001)
    XCTAssertLessThan(across[445], 0.4)
    XCTAssertEqual(across[4409], 0.2, accuracy: 0.001)
  }

  func testATrackTurnedDownKeepsPeaksOverFullScaleInProportion() {
    start(["a": 0.5])
    XCTAssertEqual(play(1.2)[4409], 0.6, accuracy: 0.0001)
  }

  func testTwoTracksThatAddUpPastFullScaleAreHeldBack() {
    start([:])
    XCTAssertEqual(play(1.5)[4409], 1.5, "a track alone plays as it is")

    XCTAssertLessThanOrEqual(play(1.5, blends: true).max()!, 0.967)
  }

  func testTheHoldWearsOffAfterTheBlend() {
    start([:])
    _ = play(1.6, blends: true)
    let after = play(0.5)
    XCTAssertEqual(after[0], 0.5 * 0.6, accuracy: 0.01, "no jump where the overlap ends")
    XCTAssertGreaterThan(after[4409], after[0])
    var last = after
    for _ in 0..<20 { last = play(0.5) }
    XCTAssertEqual(last[4409], 0.5)
  }
}
