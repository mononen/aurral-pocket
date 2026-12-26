//
//  BlendPlan.swift
//  NitroPlayer
//
//  What the app sends to arm a Blend, and the reading of its curves. Pure: no AVFoundation types.
//

import Foundation

struct BlendPlan: Decodable {
  let outgoingId: String
  let incomingId: String
  let recipe: Recipe
  /// The incoming track's level against the outgoing one's, which the player's volume is set for.
  let incomingLevelScale: Double
  let files: Files

  struct Recipe: Decodable {
    let kind: String
    let outgoingStartSec: Double
    let outgoingEndSec: Double
    let incomingStartSec: Double
    let incomingEndSec: Double
    let durationSec: Double
    /// `[time, rate]` pairs: the incoming track's rate from each time of the overlap on.
    let rateSteps: [[Double]]
    let usesStems: Bool
    /// `[time, gain]` points by layer, such as `outgoing.low`.
    let automation: [String: [[Double]]]
  }

  /// Local paths.
  struct Files: Decodable {
    let incoming: String
    let outgoingVocals: String?
    let outgoingDrums: String?
    let incomingVocals: String?
    let incomingDrums: String?

    var all: [String] {
      [incoming] + [outgoingVocals, outgoingDrums, incomingVocals, incomingDrums].compactMap { $0 }
    }
  }

  /// The longest overlap that is rendered, in seconds: the planner's 64 beats, at 40 a minute.
  private static let maxOverlap: Double = 96
  /// Past any track's end, in seconds. Frame counts of times this far still fit.
  private static let maxTime: Double = 86_400

  var isUsable: Bool {
    let numbers = [
      recipe.outgoingStartSec, recipe.outgoingEndSec, recipe.incomingStartSec, recipe.incomingEndSec,
      recipe.durationSec, incomingLevelScale,
    ]
    guard recipe.kind != "gapless", numbers.allSatisfy({ $0.isFinite && $0 <= Self.maxTime }),
      incomingLevelScale > 0
    else { return false }
    guard recipe.outgoingStartSec >= 0, recipe.outgoingEndSec > recipe.outgoingStartSec,
      recipe.outgoingEndSec - recipe.outgoingStartSec <= Self.maxOverlap
    else { return false }
    guard recipe.incomingStartSec >= 0, recipe.incomingEndSec > recipe.incomingStartSec,
      recipe.incomingEndSec - recipe.incomingStartSec <= 1.1 * Self.maxOverlap
    else { return false }
    guard recipe.rateSteps.first?.first == 0 else { return false }
    for step in recipe.rateSteps {
      guard step.count == 2, (0...Self.maxOverlap).contains(step[0]), (0.5...2).contains(step[1])
      else { return false }
    }
    for point in recipe.automation.values.joined() {
      guard point.count == 2, point.allSatisfy(\.isFinite) else { return false }
    }
    return true
  }

  /// Whether the overlap lies inside an outgoing track of `duration` seconds, NaN when unknown.
  /// Past its end the player would move on before the overlap is over, or before it starts.
  func fits(outgoingDuration duration: Double) -> Bool {
    recipe.outgoingEndSec <= duration + 0.1
  }
}

/// A piecewise-linear gain over time, 1 when it has no points. Read with times that never go
/// backwards, so it moves along its points instead of searching them.
struct BlendCurve {
  private let points: [[Double]]
  private var cursor = 0

  init(_ points: [[Double]]?) {
    self.points = points ?? []
  }

  mutating func value(at time: Double) -> Double {
    guard let first = points.first else { return 1 }
    if time <= first[0] { return first[1] }
    while cursor + 1 < points.count && points[cursor + 1][0] <= time { cursor += 1 }
    let from = points[cursor]
    guard cursor + 1 < points.count else { return from[1] }
    let to = points[cursor + 1]
    return from[1] + (to[1] - from[1]) * (time - from[0]) / (to[0] - from[0])
  }
}

/// Where the incoming track is, in the overlap's time, at a given source time.
struct BlendClock {
  private let steps: [(wall: Double, rate: Double)]
  private var sourceAt: [Double] = []
  private var cursor = 0

  init(startSec: Double, steps: [(wall: Double, rate: Double)]) {
    self.steps = steps
    var source = startSec
    for (k, step) in steps.enumerated() {
      sourceAt.append(source)
      if k + 1 < steps.count { source += step.rate * (steps[k + 1].wall - step.wall) }
    }
  }

  /// Source times must not go backwards between calls.
  mutating func wall(forSource source: Double) -> Double {
    while cursor + 1 < steps.count && source >= sourceAt[cursor + 1] { cursor += 1 }
    return steps[cursor].wall + (source - sourceAt[cursor]) / steps[cursor].rate
  }
}
