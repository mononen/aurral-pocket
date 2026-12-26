//
//  BlendMix.swift
//  NitroPlayer
//
//  The rendered overlap of a Blend, and the mixing of it into the outgoing track as it plays.
//  Pure: no AVFoundation types.
//

import Foundation

final class BlendMix {
  /// Where the low band ends, in Hz.
  private static let lowCutoff: Double = 145

  /// How far the one-pole filter that splits off the low band moves per frame.
  static func lowBandStep(sampleRate: Double) -> Float {
    Float(1 - exp(-2 * Double.pi * lowCutoff / sampleRate))
  }

  /// Per frame of the overlap: the outgoing track's high-band gain, its low-band gain, and the gain
  /// of its original, against its stems.
  struct Outgoing {
    var gain: [Float]
    var low: [Float]
    var rest: [Float]
    /// What the stems add to or take from the original.
    var stems: (left: [Float], right: [Float])?
  }

  let sampleRate: Double
  /// Where the overlap starts and how long it is, in the outgoing track's frames.
  let startFrame: Int64
  let frames: Int
  /// Where the outgoing item starts in its track: past 0 for a handoff item.
  let itemStartFrame: Int64

  private let step: Float
  private let gain: UnsafeMutablePointer<Float>
  private let low: UnsafeMutablePointer<Float>
  private let rest: UnsafeMutablePointer<Float>
  private let stemsLeft: UnsafeMutablePointer<Float>?
  private let stemsRight: UnsafeMutablePointer<Float>?
  /// The incoming track, stretched and leveled.
  private let incomingLeft: UnsafeMutablePointer<Float>
  private let incomingRight: UnsafeMutablePointer<Float>

  // The render thread's own state.
  private var expectedNext = Int64.min
  private var primed = false
  private var lowLeft: Float = 0
  private var lowRight: Float = 0

  init(
    sampleRate: Double, startFrame: Int64, itemStartFrame: Int64, outgoing: Outgoing,
    incoming: (left: [Float], right: [Float])
  ) {
    self.sampleRate = sampleRate
    self.startFrame = startFrame
    self.itemStartFrame = itemStartFrame
    frames = outgoing.gain.count
    step = BlendMix.lowBandStep(sampleRate: sampleRate)
    gain = BlendMix.copy(outgoing.gain)
    low = BlendMix.copy(outgoing.low)
    rest = BlendMix.copy(outgoing.rest)
    stemsLeft = (outgoing.stems?.left).map(BlendMix.copy)
    stemsRight = (outgoing.stems?.right).map(BlendMix.copy)
    incomingLeft = BlendMix.copy(incoming.left)
    incomingRight = BlendMix.copy(incoming.right)
  }

  private static func copy(_ values: [Float]) -> UnsafeMutablePointer<Float> {
    let pointer = UnsafeMutablePointer<Float>.allocate(capacity: max(1, values.count))
    values.withUnsafeBufferPointer { source in
      if let base = source.baseAddress { pointer.initialize(from: base, count: values.count) }
    }
    return pointer
  }

  deinit {
    gain.deallocate()
    low.deallocate()
    rest.deallocate()
    stemsLeft?.deallocate()
    stemsRight?.deallocate()
    incomingLeft.deallocate()
    incomingRight.deallocate()
  }

  /// Mixes a buffer of the outgoing item in place, where it falls in the overlap. `sourceFrame` is
  /// where the buffer starts in the item's own time. Each channel's samples are `stride` apart.
  /// Called on the audio render thread: nothing here allocates or waits.
  func mix(
    left: UnsafeMutablePointer<Float>, right: UnsafeMutablePointer<Float>?, stride: Int, count: Int,
    sourceFrame: Int64
  ) {
    // Near the item's end the tap's time counts up from below zero to the next item's start (see
    // BoostLimiter), and the next item starts where this one is cut.
    let start = sourceFrame < 0 ? startFrame + Int64(frames) + sourceFrame : sourceFrame + itemStartFrame
    let first = Int(max(0, min(Int64(count), startFrame - start)))
    let offset = Int(max(0, start + Int64(first) - startFrame))
    let mixed = min(count - first, frames - offset)
    // Buffer times come as fractions of a second and round, so one frame of drift is no seek.
    let drift = start &- expectedNext
    if drift > 1 || drift < -1 { primed = false }
    expectedNext = start + Int64(count)
    guard mixed > 0 else { return }

    var lowLeft = self.lowLeft
    var lowRight = self.lowRight
    if !primed {
      let at = first * stride
      lowLeft = left[at] * rest[offset] + (stemsLeft?[offset] ?? 0)
      if let right { lowRight = right[at] * rest[offset] + (stemsRight?[offset] ?? 0) }
      primed = true
    }
    for i in 0..<mixed {
      let n = offset + i
      let at = (first + i) * stride
      let l = left[at] * rest[n] + (stemsLeft?[n] ?? 0)
      lowLeft += step * (l - lowLeft)
      left[at] = (l - lowLeft) * gain[n] + lowLeft * low[n] + incomingLeft[n]
      guard let right else { continue }
      let r = right[at] * rest[n] + (stemsRight?[n] ?? 0)
      lowRight += step * (r - lowRight)
      right[at] = (r - lowRight) * gain[n] + lowRight * low[n] + incomingRight[n]
    }
    self.lowLeft = lowLeft
    self.lowRight = lowRight
  }
}
