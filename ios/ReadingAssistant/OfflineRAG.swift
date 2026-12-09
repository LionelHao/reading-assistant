import Foundation
import CryptoKit
import JavaScriptCore
import PDFKit

enum OfflineRAG {
    struct LocalBook {
        let id: UUID
        let title: String
        let pdf: Bool
    }
    struct Request: Codable {
        let question, document, title: String
        let anchor: CloudReference
        let endPage: Int?
    }
    struct AnswerContext: Decodable {
        let sources: [CloudReference]
        let messages: [[String:String]]
        let prompt: PromptCatalog.Version
    }
    private struct BookData: Codable {
        let id, title, kind: String
        let pages: [String]
    }
    static let projects = URL.applicationSupportDirectory.appending(path:"project-rag-v1.json")
    static func bookFile(_ id: UUID) -> URL { Documents.directory(id).appending(path:"rag-v1.json") }

    static func receive(_ remote: URL, into local: URL, digest: String) throws {
        let stamp = local.appendingPathExtension("sha256")
        let fm = FileManager.default
        if fm.fileExists(atPath:local.path), (try? String(contentsOf:stamp, encoding:.utf8)) == digest { return }
        let bytes = try PilotFiles.read(remote, limit:128 * 1024 * 1024)
        let hash = SHA256.hash(data:bytes).map { String(format:"%02x",$0) }.joined()
        guard hash == digest else { throw ReadingError.message("检索资料版本尚未就绪。") }
        try bytes.write(to:local, options:.atomic)
        try digest.write(to:stamp, atomically:true, encoding:.utf8)
    }

    private static func localData(_ book: LocalBook, key: String) throws -> Data {
        let cache = bookFile(book.id)
        if FileManager.default.fileExists(atPath:cache.path) { return try Data(contentsOf:cache) }
        // Locally imported books are searchable without connecting to the shared folder.
        let fallback = Documents.directory(book.id).appending(path:"local-rag-v1.json")
        if FileManager.default.fileExists(atPath:fallback.path) { return try Data(contentsOf:fallback) }
        let pages: [String]
        if book.pdf {
            guard let doc = PDFDocument(url:Documents.original(book.id,pdf:true)) else { throw ReadingError.message("无法建立 PDF 检索资料。") }
            pages = (0..<doc.pageCount).map { i in
                let text = doc.page(at:i)?.string ?? ""
                if !text.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty { return text }
                return (try? String(contentsOf:Documents.directory(book.id).appending(path:"ocr-\(i).txt"),encoding:.utf8)) ?? ""
            }
        } else {
            pages = [try String(contentsOf:Documents.directory(book.id).appending(path:"reader.txt"),encoding:.utf8)]
        }
        let data = try JSONEncoder().encode(BookData(id:key,title:book.title,kind:book.pdf ? "pdf" : FileManager.default.fileExists(atPath:ArticleSnapshot.metadataFile(book.id).path) ? "web" : "txt",pages:pages))
        try data.write(to:fallback,options:.atomic)
        return data
    }

    static func prepare(question: String, origin: LocalBook, passage: Passage, books:[LocalBook],
                        script: URL? = nil, projectFile: URL = projects) throws -> AnswerContext {
        guard let script = script ?? Bundle.main.url(forResource:"reading-rag",withExtension:"cjs"),
              let context = JSContext() else { throw ReadingError.message("缺少本地检索组件。") }
        context.evaluateScript(try String(contentsOf:script,encoding:.utf8))
        guard let core = context.objectForKeyedSubscript("ReadingRAG"), !core.isUndefined,
              let json = context.objectForKeyedSubscript("JSON") else { throw ReadingError.message("无法启动本地检索。") }
        func parse(_ data: Data) throws -> JSValue {
            guard let string = String(data:data,encoding:.utf8),
                  let value = json.invokeMethod("parse",withArguments:[string]), context.exception == nil else {
                throw ReadingError.message("无法读取本地检索资料。")
            }
            return value
        }
        let originID = try ShelfFiles.contentID(.init(id:origin.id,pdf:origin.pdf))
        guard let mode = core.invokeMethod("scope",withArguments:[question])?.toString(),
              context.exception == nil, ["selection","current","other","shelf","projects","all"].contains(mode) else {
            throw ReadingError.message("无法确定本次提问的检索范围。")
        }
        var anchor = CloudReference(text:passage.quote, scope:"selection", page:origin.pdf ? passage.page+1 : nil,
            sourceStart:0,sourcePrefix:passage.preceding,sourceSuffix:passage.following,pilotCitation:true)
        if !origin.pdf, let span = passage.spans.first {
            let text = try String(contentsOf:Documents.directory(origin.id).appending(path:"reader.txt"),encoding:.utf8)
            anchor.start = Documents.sections(text).prefix(span.page).reduce(0){ $0 + $1.utf16.count } + span.range.location
            anchor.end = anchor.start.map { $0 + span.range.length }
        }
        let endPage = origin.pdf ? passage.spans.last.map { $0.page + 1 } : nil
        let input = try parse(JSONEncoder().encode(Request(question:question,document:originID,title:origin.title,anchor:anchor,endPage:endPage)))
        let jsBooks = JSValue(newArrayIn:context)!
        for book in books where mode != "projects" && mode != "selection" &&
            (mode != "current" || book.id == origin.id) && (mode != "other" || book.id != origin.id) {
            let key = try ShelfFiles.contentID(.init(id:book.id,pdf:book.pdf))
            let data = try localData(book,key:key)
            _ = jsBooks.invokeMethod("push",withArguments:[try parse(data)])
        }
        var projectRows = JSValue(newArrayIn:context)!
        if mode == "projects" || mode == "all", FileManager.default.fileExists(atPath:projectFile.path) {
            let data = try parse(Data(contentsOf:projectFile))
            if let rows = data.objectForKeyedSubscript("rows") { projectRows = rows }
        }
        let prompt = try PromptCatalog.answerAsset()
        guard let answer = core.invokeMethod("prepare",withArguments:[input,jsBooks,projectRows,prompt]),
              context.exception == nil, let encoded = json.invokeMethod("stringify",withArguments:[answer])?.toString() else {
            throw ReadingError.message("本地检索失败。")
        }
        return try JSONDecoder().decode(AnswerContext.self,from:Data(encoded.utf8))
    }
}
