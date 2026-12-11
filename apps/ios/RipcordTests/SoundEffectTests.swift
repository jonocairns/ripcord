import AVFoundation
import XCTest

@testable import Ripcord

final class SoundEffectTests: XCTestCase {
  func testEveryCueDecodesFromTheAppBundle() throws {
    for sound in SoundEffect.allCases {
      let url = try XCTUnwrap(sound.assetURL, "Missing bundled cue: \(sound)")
      let player = try AVAudioPlayer(contentsOf: url)
      XCTAssertGreaterThan(player.duration, 0, "Empty bundled cue: \(sound)")
    }
  }
}
