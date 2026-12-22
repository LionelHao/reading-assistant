import Foundation
import CoreFoundation
import PDFKit
import Vision
import CoreData

enum ReadingError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case .message(let text): return text }
    }
}

// Offsets use UTF-16 so UIKit selections survive a round trip through storage.
struct Passage: Codable, Equatable {
    enum Kind: String, Codable { case text, pdf, recognized, web }
    struct Span: Codable, Equatable {
        var page: Int
        var range: NSRange
    }
    struct Region: Codable, Equatable {
        let page: Int
        let bounds: CGRect
    }
    var kind: Kind
    var spans: [Span]
    var quote: String
    var preceding: String?
    var following: String?
    var regions: [Region]?
    // Display metadata stays in the personal archive. Existing SavedTurn and
    // CloudEvent payloads retain their original keys and never include mark IDs.
    enum CodingKeys: String, CodingKey { case kind, spans, quote, preceding, following, regions }
    var highlightID, highlightHex: String?
    var unmarked: Passage {
        var result = self
        result.highlightID = nil
        result.highlightHex = nil
        return result
    }
    var page: Int { spans.first?.page ?? 0 }
    var label: String { kind == .web ? "网页原文" : kind == .text ? "第 \(page + 1) 节" : "第 \(page + 1) 页" }

    mutating func includeNeighbors(firstText: String, lastText: String) {
        if let first = spans.first, let range = Range(first.range, in: firstText) {
            preceding = String(firstText[..<range.lowerBound].suffix(200))
        }
        if let last = spans.last, let range = Range(last.range, in: lastText) {
            following = String(lastText[range.upperBound...].prefix(200))
        }
    }
}

@objc(Book)
final class Book: NSManagedObject, Identifiable {
    @NSManaged var id: UUID
    @NSManaged var title: String
    @NSManaged var isPDF: Bool
    var isWeb: Bool { !isPDF && FileManager.default.fileExists(atPath:ArticleSnapshot.metadataFile(id).path) }
    var isEpub: Bool { !isPDF && EpubSnapshot.exists(id) }
    var formatLabel: String { isPDF ? "PDF" : isWeb ? "网页文章" : isEpub ? "EPUB" : "TXT" }
    @NSManaged var added: Date
    @NSManaged var page: Int64
}

@objc(Discussion)
final class Discussion: NSManagedObject, Identifiable {
    @NSManaged var bookID: UUID
    @NSManaged var created: Date
    @NSManaged var passageData: Data
    @NSManaged var question: String
    @NSManaged var answer: String
    @NSManaged var completed: Bool

    var passage: Passage? {
        if let legacy = try? JSONDecoder().decode(Passage.self, from: passageData) { return legacy }
        return (try? JSONDecoder().decode(SavedTurn.self, from: passageData))?.passage
    }
}

enum ShelfDatabase {
    static func container(at store: URL? = nil) throws -> NSPersistentContainer {
        let model = NSManagedObjectModel()
        model.entities = [
            entity(Book.self, fields: [("id", .UUIDAttributeType), ("title", .stringAttributeType),
                ("isPDF", .booleanAttributeType), ("added", .dateAttributeType), ("page", .integer64AttributeType)]),
            entity(Discussion.self, fields: [("bookID", .UUIDAttributeType), ("created", .dateAttributeType),
                ("passageData", .binaryDataAttributeType), ("question", .stringAttributeType),
                ("answer", .stringAttributeType), ("completed", .booleanAttributeType)])
        ]
        let container = NSPersistentContainer(name: "ReadingShelf", managedObjectModel: model)
        if let store { container.persistentStoreDescriptions = [NSPersistentStoreDescription(url: store)] }
        container.persistentStoreDescriptions.first?.shouldAddStoreAsynchronously = false
        var failure: Error?
        container.loadPersistentStores { _, error in failure = error }
        if let failure { throw failure }
        return container
    }

    private static func entity(_ type: NSManagedObject.Type, fields: [(String, NSAttributeType)]) -> NSEntityDescription {
        let entity = NSEntityDescription()
        entity.name = String(describing: type)
        entity.managedObjectClassName = NSStringFromClass(type)
        entity.properties = fields.map { name, type in
            let field = NSAttributeDescription()
            field.name = name
            field.attributeType = type
            field.isOptional = false
            return field
        }
        return entity
    }
}

enum Documents {
    static func directory(_ id: UUID) -> URL {
        #if READER_CHECKS
        // Keep standalone fixtures inside the disposable build directory, even if a check crashes.
        Bundle.main.bundleURL.appending(path: "Shelf").appending(path: id.uuidString)
        #else
        URL.applicationSupportDirectory.appending(path: "Shelf").appending(path: id.uuidString)
        #endif
    }

    static func original(_ id: UUID, pdf: Bool) -> URL {
        directory(id).appending(path: pdf ? "original.pdf" : "original.txt")
    }

    static func decodeText(_ data: Data) throws -> String {
        if data.starts(with: [0xff, 0xfe]) || data.starts(with: [0xfe, 0xff]),
           let value = String(data:data, encoding:.utf16), !value.contains("\0"), !value.isEmpty { return value }
        let gb = CFStringConvertEncodingToNSStringEncoding(
            CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))
        guard let value = String(data: data, encoding: .utf8)
                ?? String(data: data, encoding: String.Encoding(rawValue: gb)),
              !value.contains("\0"), !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { throw ReadingError.message("TXT 为空或编码不受支持，请使用 UTF-8 或 GB18030。") }
        return value.hasPrefix("\u{feff}") ? String(value.dropFirst()) : value
    }

    // Keep grapheme clusters intact and prefer a line break near each boundary.
    static func sections(_ text: String) -> [String] {
        var pages: [String] = []
        var start = text.startIndex
        while start < text.endIndex {
            var end = text.index(start, offsetBy: 3000, limitedBy: text.endIndex) ?? text.endIndex
            if end < text.endIndex {
                let nearEnd = text.index(end, offsetBy: -500)
                if let newline = text[nearEnd..<end].lastIndex(where: \.isNewline) {
                    end = text.index(after: newline)
                }
            }
            pages.append(String(text[start..<end]))
            start = end
        }
        return pages
    }

    static func importFile(_ url: URL, id: UUID) throws -> Bool {
        let ext = url.pathExtension.lowercased()
        guard ["pdf", "txt"].contains(ext) else { throw ReadingError.message("请选择 TXT 或 PDF 文件。") }
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let pdf = ext == "pdf"
        let target = original(id, pdf: pdf)
        try FileManager.default.createDirectory(at: directory(id), withIntermediateDirectories: true)
        do {
            // Coordinate the copy with Files providers (including iCloud Drive).
            var coordinationError: NSError?
            var result: Result<Void, Error>?
            NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { source in
                result = Result { try FileManager.default.copyItem(at: source, to: target) }
            }
            if let coordinationError { throw coordinationError }
            guard let result else { throw ReadingError.message("文件尚未下载，请在“文件”中下载后重试。") }
            try result.get()
            if pdf {
                guard let document = PDFDocument(url: target), !document.isLocked, document.pageCount > 0
                else { throw ReadingError.message("PDF 已加密、损坏或没有可读页面。") }
            } else {
                let text = try decodeText(Data(contentsOf: target, options: .mappedIfSafe))
                try text.write(to: directory(id).appending(path: "reader.txt"), atomically: true, encoding: .utf8)
            }
            return pdf
        } catch {
            try? FileManager.default.removeItem(at: directory(id))
            throw error
        }
    }

    static func recognizePage(id: UUID, index: Int) throws -> String {
        let cache = directory(id).appending(path: "ocr-\(index).txt")
        if let cached = try? String(contentsOf: cache, encoding: .utf8) { return cached }
        guard let document = PDFDocument(url: original(id, pdf: true)), let page = document.page(at: index) else {
            throw ReadingError.message("无法打开 PDF 页面。")
        }
        defer { withExtendedLifetime(document) {} }
        let box = page.bounds(for: .cropBox)
        guard box.width > 0, box.height > 0 else { throw ReadingError.message("页面尺寸无效。") }
        let ratio = 1800 / max(box.width, box.height)
        guard let image = page.thumbnail(of: CGSize(width: box.width * ratio, height: box.height * ratio),
                                         for: .cropBox).cgImage else {
            throw ReadingError.message("无法生成页面图像。")
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
        try VNImageRequestHandler(cgImage: image).perform([request])
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        guard !text.isEmpty else { throw ReadingError.message("本页没有识别出文字。") }
        try text.write(to: cache, atomically: true, encoding: .utf8)
        return text
    }
}
