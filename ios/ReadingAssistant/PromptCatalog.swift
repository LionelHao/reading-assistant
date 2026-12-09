import CryptoKit
import Foundation

/// The app and the standalone checks both bundle the manifest and the portable Markdown folder.
/// Desktop-only templates are never needed to read a book or contact the configured model.
enum PromptCatalog {
    struct Version: Decodable, Equatable {
        let id: String
        let version: Int
        let sha256: String
    }

    private struct Entry: Decodable {
        let id, file, sha256: String
        let version: Int
        let variables: [String]
    }

    private struct Manifest: Decodable {
        let schemaVersion: Int
        let prompts: [Entry]
    }

    private static let entries: Result<[Entry], Error> = Result {
        guard let url = Bundle.main.url(forResource: "manifest", withExtension: "json") else {
            throw ReadingError.message("缺少阅读提示词清单。")
        }
        let manifest = try JSONDecoder().decode(Manifest.self, from: Data(contentsOf: url))
        guard manifest.schemaVersion == 1 else { throw ReadingError.message("无法读取此版本的提示词清单。") }
        return manifest.prompts.filter { $0.id.hasPrefix("portable.") }
    }

    private static func template(_ id: String) throws -> (Entry, String) {
        guard let entry = try entries.get().first(where: { $0.id == id }),
              entry.file == id.replacingOccurrences(of: ".", with: "/") + ".md",
              let url = Bundle.main.url(forResource: String(id.dropFirst("portable.".count)),
                                        withExtension: "md", subdirectory: "portable") else {
            throw ReadingError.message("缺少本地阅读提示词。")
        }
        var text = try String(contentsOf: url, encoding: .utf8).replacingOccurrences(of: "\r\n", with: "\n")
        if text.hasSuffix("\n") { text.removeLast() }
        let digest = SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
        guard digest == entry.sha256, entry.version > 0 else {
            throw ReadingError.message("本地阅读提示词与版本清单不一致。")
        }
        return (entry, text)
    }

    static func answerAsset() throws -> [String: Any] {
        let (entry, text) = try template("portable.answer")
        return ["id": entry.id, "version": entry.version, "sha256": entry.sha256, "text": text]
    }

    static func render(_ id: String, _ variables: [String: String] = [:]) throws -> String {
        let (entry, text) = try template(id)
        guard Set(entry.variables) == Set(variables.keys) else {
            throw ReadingError.message("阅读提示词的变量不匹配。")
        }
        let pattern = try NSRegularExpression(pattern: #"\{\{([a-z][a-zA-Z0-9_]*)\}\}"#)
        let result = NSMutableString(string: text)
        let placeholders = pattern.matches(in: text, range: NSRange(location: 0, length: result.length))
        // Match only the original template. Book text may itself contain template syntax.
        for placeholder in placeholders.reversed() {
            let name = (text as NSString).substring(with: placeholder.range(at: 1))
            guard let value = variables[name] else { throw ReadingError.message("阅读提示词缺少变量。") }
            result.replaceCharacters(in: placeholder.range, with: value)
        }
        return result as String
    }
}
