// SlideScan Phase 3: orientation evidence from macOS Vision (built in, no dependencies).
//
// Reads image paths (straightened analysis images from SlideScan's cache, never
// originals), one per line on stdin, and writes one JSON object per line on stdout.
// It only reads its inputs and never writes files.
//
// Orientation keys are EXIF / CGImagePropertyOrientation codes: evidence under "3"
// means "the picture looks right when the scan is turned 180°".
import AppKit
import Foundation
import ImageIO
import Vision

let rotations: [CGImagePropertyOrientation] = [.up, .right, .down, .left]
let allEight: [CGImagePropertyOrientation] = [.up, .upMirrored, .down, .downMirrored, .leftMirrored, .right, .rightMirrored, .left]

func load(_ path: String) -> CGImage? {
  guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
  return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

let latin = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
let speller = NSSpellChecker.shared
func isWord(_ w: String) -> Bool {
  let range = speller.checkSpelling(of: w, startingAt: 0, language: "en", wrap: false, inSpellDocumentWithTag: 0, wordCount: nil)
  return range.location == NSNotFound
}

func round3(_ v: Double) -> Double { (v * 1000).rounded() / 1000 }

while let line = readLine() {
  let path = line.trimmingCharacters(in: .whitespaces)
  if path.isEmpty { continue }
  let started = Date()
  var out: [String: Any] = ["path": path]
  guard let image = load(path) else {
    out["error"] = "cannot read image"
    print(String(data: try! JSONSerialization.data(withJSONObject: out), encoding: .utf8)!)
    fflush(stdout)
    continue
  }

  var classify: [String: Any] = [:]
  var faces: [String: Any] = [:]
  for o in rotations {
    let c = VNClassifyImageRequest()
    let f = VNDetectFaceRectanglesRequest()
    try? VNImageRequestHandler(cgImage: image, orientation: o).perform([c, f])
    let top = (c.results ?? []).sorted { $0.confidence > $1.confidence }.prefix(5)
    classify[String(o.rawValue)] = top.map { [$0.identifier, round3(Double($0.confidence))] }
    faces[String(o.rawValue)] = (f.results ?? []).filter { $0.confidence >= 0.5 }.map { face -> [String: Double] in
      ["c": round3(Double(face.confidence)), "roll": round3((face.roll?.doubleValue ?? 0) * 180 / .pi), "size": round3(Double(face.boundingBox.width))]
    }
  }

  var text: [String: Any] = [:]
  for o in allEight {
    let t = VNRecognizeTextRequest()
    t.recognitionLevel = .accurate
    t.usesLanguageCorrection = false
    try? VNImageRequestHandler(cgImage: image, orientation: o).perform([t])
    var words: [String] = []
    var letters = 0
    var confSum = 0.0
    for obs in t.results ?? [] {
      guard let cand = obs.topCandidates(1).first, cand.confidence >= 0.3 else { continue }
      // English words in Latin letters only: misreads of rotated or mirrored text often come out as Cyrillic.
      for w in cand.string.components(separatedBy: latin.inverted) where w.count >= 3 {
        if isWord(w) { words.append(w); letters += w.count; confSum += Double(cand.confidence) * Double(w.count) }
      }
    }
    if letters > 0 { text[String(o.rawValue)] = ["words": Array(words.prefix(8)), "letters": letters, "conf": round3(confSum / Double(letters))] }
  }

  let h = VNDetectHorizonRequest()
  try? VNImageRequestHandler(cgImage: image, orientation: .up).perform([h])
  out["classify"] = classify
  out["faces"] = faces
  out["text"] = text
  out["horizon"] = h.results?.first.map { round3(Double($0.angle) * 180 / .pi) } ?? NSNull()
  out["ms"] = Int(Date().timeIntervalSince(started) * 1000)
  print(String(data: try! JSONSerialization.data(withJSONObject: out), encoding: .utf8)!)
  fflush(stdout)
}
