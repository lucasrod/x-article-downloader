import Foundation
import Vision

// Lee una imagen con Vision: texto (en orden de lectura) y etiquetas de lo que se ve.
// Uso: vision-ocr <imagen>  ->  {"text": "...", "labels": ["chart", ...]}

guard CommandLine.arguments.count == 2 else {
    FileHandle.standardError.write("Uso: vision-ocr <imagen>\n".data(using: .utf8)!)
    exit(2)
}

let text = VNRecognizeTextRequest()
text.recognitionLevel = .accurate
text.usesLanguageCorrection = true
text.automaticallyDetectsLanguage = true
text.recognitionLanguages = ["es-ES", "en-US", "pt-BR"]
let labels = VNClassifyImageRequest()

do {
    let handler = VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[1]))
    try handler.perform([text, labels])
    let lines = (text.results ?? []).compactMap { $0.topCandidates(1).first?.string }
    let seen = (labels.results ?? [])
        .filter { $0.hasMinimumPrecision(0.7, forRecall: 0.1) }
        .prefix(6)
        .map { $0.identifier }
    let output: [String: Any] = ["text": lines.joined(separator: "\n"), "labels": Array(seen)]
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: output))
} catch {
    FileHandle.standardError.write("\(error.localizedDescription)\n".data(using: .utf8)!)
    exit(1)
}
