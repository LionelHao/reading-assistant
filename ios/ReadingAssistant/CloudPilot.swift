import SwiftUI
import CryptoKit
import CoreData
import PDFKit
import UniformTypeIdentifiers

extension Notification.Name { static let pilotTurnSaved = Self("reading.pilotTurnSaved") }

struct PilotEnvelope: Codable {
    let passage: Passage
    let turn: String
    let session: String
    let fromMac: Bool
}

struct PilotEvent: Codable {
    let version: Int
    let document, id, session, author, created, question, answer: String
    let page: Int // One-based on the wire.
    let quote: String
}

enum PilotFiles {
    struct Marker: Codable, Equatable { let version: Int; let document: String }
    static let bookID = UUID(uuidString: "080BD394-7436-4975-B6CA-EA0E61A66570")!
    static let pdfName = "云盘试读.pdf"
    static func marker() throws -> Marker {
        guard let url = Bundle.main.url(forResource: "pilot-v1", withExtension: "json") else {
            throw ReadingError.message("缺少试点标识。")
        }
        return try JSONDecoder().decode(Marker.self, from: Data(contentsOf: url))
    }
    static func fingerprint(_ data: Data) -> String {
        var hash = SHA256()
        hash.update(data: Data("pdf\0".utf8))
        hash.update(data: data)
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
    static func read(_ file: URL, limit: Int = 2_000_000) throws -> Data {
        let fm = FileManager.default
        if fm.isUbiquitousItem(at: file),
           try file.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey]).ubiquitousItemDownloadingStatus == .notDownloaded {
            try fm.startDownloadingUbiquitousItem(at: file)
            throw ReadingError.message("等待 iCloud 下载文件，将自动重试。")
        }
        var coordination: NSError?
        var result: Result<Data, Error>?
        NSFileCoordinator().coordinate(readingItemAt: file, options: [], error: &coordination) { url in
            result = Result {
                let info = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
                guard info.isRegularFile == true, let size = info.fileSize, size <= limit else {
                    throw ReadingError.message("试点文件大小或类型不符。")
                }
                return try Data(contentsOf: url)
            }
        }
        if let coordination { throw coordination }
        guard let result else { throw ReadingError.message("无法读取 iCloud 文件。") }
        return try result.get()
    }

    static func put(_ data: Data, at file: URL) throws {
        var coordination: NSError?
        var failure: Error?
        NSFileCoordinator().coordinate(writingItemAt: file, options: [], error: &coordination) { url in
            do {
                // An interrupted attempt or a concurrent replay has the same immutable ID.
                if !FileManager.default.fileExists(atPath: url.path) { try data.write(to: url, options: .atomic) }
            } catch { failure = error }
        }
        if let coordination { throw coordination }
        if let failure { throw failure }
    }

    static func exchange(in folder: URL, document: Marker, original: URL?, outgoing: [PilotEvent]) throws -> [PilotEvent] {
        guard try JSONDecoder().decode(Marker.self, from: read(folder.appending(path: "pilot-v1.json"))) == document
        else { throw ReadingError.message("请选择 iCloud 云盘中的「阅读助理同步试点」文件夹。") }
        guard let original else { return [] }
        let names = try FileManager.default.contentsOfDirectory(atPath: folder.path)
        for name in names where name.hasPrefix(".") && name.hasSuffix(".icloud") {
            let leaf = String(name.dropFirst().dropLast(7))
            if leaf == pdfName || UUID(uuidString: String(leaf.dropLast(5))) != nil {
                try? FileManager.default.startDownloadingUbiquitousItem(at: folder.appending(path: leaf))
            }
        }
        let remote = folder.appending(path: pdfName)
        if names.contains(pdfName) || names.contains("." + pdfName + ".icloud") {
            guard try fingerprint(read(remote)) == document.document else { throw ReadingError.message("云盘 PDF 与试点版本不符。") }
        } else {
            let bytes = try Data(contentsOf: original)
            guard fingerprint(bytes) == document.document else { throw ReadingError.message("试点原件校验失败。") }
            try put(bytes, at: remote)
        }
        let existing = Set(names)
        for event in outgoing where !existing.contains(event.id + ".json") {
            try put(JSONEncoder().encode(event), at: folder.appending(path: event.id + ".json"))
        }
        var events: [PilotEvent] = []
        for name in names where name.hasSuffix(".json") && UUID(uuidString: String(name.dropLast(5))) != nil {
            let event = try JSONDecoder().decode(PilotEvent.self, from: read(folder.appending(path: name)))
            guard event.version == 1, event.document == document.document, event.id + ".json" == name,
                  UUID(uuidString: event.session) != nil, ["iphone", "mac"].contains(event.author),
                  event.page > 0, !event.quote.isEmpty, event.quote.utf16.count <= 4000,
                  !event.question.isEmpty, !event.answer.isEmpty else { throw ReadingError.message("云盘试点记录无效。") }
            events.append(event)
        }
        return events
    }

    static func uploadConfirmed(in folder: URL, outgoing: [PilotEvent]) throws -> Bool {
        for name in [pdfName] + outgoing.map({ $0.id + ".json" }) {
            let values = try folder.appending(path: name).resourceValues(forKeys: [.ubiquitousItemIsUploadedKey, .ubiquitousItemUploadingErrorKey])
            if let error = values.ubiquitousItemUploadingError { throw error }
            if values.ubiquitousItemIsUploaded != true { return false }
        }
        return true
    }

    static func resolve(_ event: PilotEvent, in pdf: PDFDocument) throws -> Passage {
        try resolve(pageNumber: event.page, quote: event.quote, in: pdf)
    }

    static func resolve(pageNumber: Int, quote: String, in pdf: PDFDocument) throws -> Passage {
        guard pageNumber > 0, pageNumber <= pdf.pageCount, let page = pdf.page(at: pageNumber - 1), let text = page.string else { throw ReadingError.message("引用页不存在。") }
        // PDFKit and PDF.js can insert different whitespace. Keep a UTF-16 map to the original page.
        func fold(_ char: Character) -> String {
            if char.isWhitespace { return "" }
            return String(char).precomposedStringWithCompatibilityMapping.map { ",.。、".contains($0) ? "." : String($0) }.joined()
        }
        var starts: [Int] = [], ends: [Int] = [], chars = "", offset = 0
        for char in text {
            let end = offset + String(char).utf16.count
            let normalized = fold(char)
            chars += normalized
            starts.append(contentsOf: repeatElement(offset, count: normalized.utf16.count))
            ends.append(contentsOf: repeatElement(end, count: normalized.utf16.count))
            offset = end
        }
        let needle = quote.map(fold).joined()
        let source = chars as NSString
        let range = source.range(of: needle)
        guard !needle.isEmpty, range.location != NSNotFound, range == source.range(of: needle, options: .backwards)
        else { throw ReadingError.message("选区不能唯一定位，请在试读 PDF 中选择完整句子。") }
        let start = starts[range.location]
        let span = NSRange(location: start, length: ends[NSMaxRange(range) - 1] - start)
        return Passage(kind: .pdf, spans: [.init(page: pageNumber - 1, range: span)], quote: quote)
    }
}
