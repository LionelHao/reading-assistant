// Runs against Apple's UIKit, PDFKit and Vision via Mac Catalyst on Apple silicon.
import Foundation
import UIKit
import CoreData
import PDFKit
import JavaScriptCore

@main struct ReaderChecks {
    // The independent phone mode starts fresh. Check that its offline contract
    // also handles callers that supply a previous turn.
    static func checkScopedHistory() throws {
        guard let runtime = JSContext() else { throw ReadingError.message("无法启动检索范围检查。") }
        let script = URL(fileURLWithPath: "../src/shared/reading-rag.cjs")
        runtime.evaluateScript(try String(contentsOf: script, encoding: .utf8))
        let core = runtime.objectForKeyedSubscript("ReadingRAG")
        let asset = try PromptCatalog.answerAsset()
        let history = [["question": "旧问题哨兵", "reply": "旧回答哨兵"]]
        for (question, restricted) in [("只查书架中的赫拉利", true), ("仅查项目知识库", true),
                                       ("只根据当前文章回答", true), ("那他还写过什么？", false)] {
            let request: [String: Any] = ["question": question, "history": history,
                                          "document": "doc", "title": "测试原文"]
            guard let answer = core?.invokeMethod("prepare", withArguments: [request, [], [], asset]),
                  runtime.exception == nil,
                  let messages = answer.forProperty("messages")?.toArray() as? [[String: String]] else {
                throw ReadingError.message("读取检索范围检查结果失败。")
            }
            let contents = messages.compactMap { $0["content"] }
            precondition(contents.contains("旧问题哨兵") == !restricted)
            precondition(contents.contains("旧回答哨兵") == !restricted)
            precondition(messages.count == (restricted ? 2 : 4))
        }
        print("PASS scoped requests isolate prior questions and replies, ordinary follow-ups retain both")
    }

    @MainActor private static func testLocalRemoval() async throws {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let root = URL.temporaryDirectory.appending(path: suite)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let db = try ShelfDatabase.container(at: root.appending(path: "shelf.sqlite")).viewContext
        let pilot = CloudShelf(defaults: defaults)
        let id = UUID(), replacement = UUID()
        defer {
            for local in [id, replacement] { try? FileManager.default.removeItem(at: Documents.directory(local)) }
        }
        let file = root.appending(path: "fixture.txt")
        try "本机书籍示例".write(to: file, atomically: true, encoding: .utf8)

        func book(_ id: UUID) throws -> (Book, String) {
            _ = try Documents.importFile(file, id: id)
            let content = try ShelfFiles.contentID(.init(id: id, pdf: false))
            let row = Book(context: db)
            row.id = id
            row.title = "示例"
            row.isPDF = false
            row.page = 0
            row.added = .now
            try pilot.saveBook(row, digest: content, in: db)
            return (row, content)
        }
        let (before, digest) = try book(id)
        let turn = Discussion(context: db)
        turn.bookID = id
        turn.created = .now
        turn.question = "旧问题"
        turn.answer = "旧回复"
        turn.completed = true
        turn.passageData = Data()
        try db.save()
        defaults.set(2, forKey: ReaderPosition.key(id))
        try await pilot.removeFromPhone(before, db: db, exclude: false)
        precondition(ShelfFiles.removedBooks(in: defaults)[digest] == "示例")
        precondition(defaults.stringArray(forKey: ShelfFiles.excludedKey) == nil)
        precondition(!FileManager.default.fileExists(atPath: Documents.directory(id).path))
        precondition(defaults.object(forKey: ReaderPosition.key(id)) == nil && !turn.isDeleted)
        let (after, restored) = try book(replacement)
        precondition(restored == digest && turn.bookID == after.id && turn.answer == "旧回复")
        precondition(ShelfFiles.removedBooks(in: defaults).isEmpty)
        print("PASS 101 local removal preserves discussions, clears position and relinks exact reimports")
    }

    @MainActor static func main() async throws {
        try checkScopedHistory()
        ReplyMarkdownChecks.run()
        try UniversalReaderChecks.run()
        try await testLocalRemoval()
        try await SharedDiscussionChecks.run()
        let testPrompt = try PromptCatalog.render("portable.test")
        let sample = Passage(kind: .text, spans: [.init(page: 0, range: NSRange(location: 0, length: 1))],
                             quote: "🌲{{question}}", preceding: "前文", following: "后文")
        let fallback = try ModelClient.fallbackMessages(question: testPrompt, passage: sample)
        precondition(fallback.count == 2 && fallback[1]["content"]?.contains(sample.quote) == true)
        precondition(fallback[1]["content"]?.hasSuffix("后文") == true)
        print("PASS bundled prompt catalog, fallback interpolation and literal placeholders in excerpts")
        if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--shelf-roundtrip" {
            try await shelfRoundTrip(URL(fileURLWithPath: CommandLine.arguments[2])); return
        }
        if CommandLine.arguments.count >= 4, ["--pilot-send", "--pilot-receive"].contains(CommandLine.arguments[1]) {
            try await pilotRoundTrip()
            return
        }
        let fm = FileManager.default
        let temp = fm.temporaryDirectory.appending(path: UUID().uuidString)
        try fm.createDirectory(at: temp, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: temp) }
        let textID = UUID(), pdfID = UUID(), scanID = UUID()
        defer { for id in [textID, pdfID, scanID] { try? fm.removeItem(at: Documents.directory(id)) } }
        let txt = temp.appending(path: "书.txt")
        let original = String(repeating: "第一段📚\n", count: 810) + "重复。这里。重复。"
        try original.write(to: txt, atomically: true, encoding: .utf8)
        let txtIsPDF = try Documents.importFile(txt, id: textID)
        precondition(!txtIsPDF)
        let pages = Documents.sections(try String(contentsOf: Documents.directory(textID).appending(path: "reader.txt"), encoding: .utf8))
        precondition(pages.count > 1 && pages.joined() == original)
        let across = NSRange(location: pages[0].utf16.count - 1, length: 6)
        let quote = (original as NSString).substring(with: across)
        let reference = CloudReference(text: quote, start: across.location, end: NSMaxRange(across))
        let excerpt = ShelfFiles.locate(reference, local: textID, pdf: false)!
        precondition(excerpt.spans.count == 2 && ShelfFiles.range(of: excerpt, in: original) == across)
        precondition(ShelfFiles.locate(CloudReference(text: quote), local: textID, pdf: false) == nil)
        print("PASS multi-section TXT references round-trip exact UTF-16 offsets without guessing ambiguous matches")
        let section = pages.last! as NSString
        let range = section.range(of: "重复。", options: .backwards)
        let selected = Passage(kind: .text, spans: [.init(page: pages.count - 1, range: range)], quote: section.substring(with: range))
        precondition(selected.spans[0].range.location != section.range(of: "重复。").location)
        var captured: Passage?
        let textPage = TextPageView(text: section as String, page: pages.count - 1, kind: .text,
                                    jump: nil) { captured = $0 }
        let nativeText = UITextView()
        nativeText.text = section as String
        nativeText.selectedRange = range
        textPage.makeCoordinator().textViewDidChangeSelection(nativeText)
        precondition(captured?.spans == selected.spans && captured?.quote == selected.quote)
        precondition(captured?.preceding?.hasSuffix("这里。") == true)
        let chinese = try Documents.decodeText(Data([0xd6, 0xd0, 0xce, 0xc4]))
        precondition(chinese == "中文")
        print("PASS UTF-8 / GB18030 import, Unicode pagination and duplicate TXT selection")

        let pdf = temp.appending(path: "book.pdf")
        let size = CGRect(x: 0, y: 0, width: 480, height: 240)
        try UIGraphicsPDFRenderer(bounds: size).writePDF(to: pdf) { ctx in
            for _ in 0..<2 {
                ctx.beginPage()
                ("同一段文字。 Test source." as NSString).draw(at: CGPoint(x: 30, y: 60),
                                             withAttributes: [.font: UIFont.systemFont(ofSize: 22)])
            }
        }
        let pdfImported = try Documents.importFile(pdf, id: pdfID)
        precondition(pdfImported)
        let doc = PDFDocument(url: Documents.original(pdfID, pdf: true))!
        let page = doc.page(at: 1)!
        let target = (page.string! as NSString).range(of: "Test source")
        let passage = Passage(kind: .pdf, spans: [.init(page: 1, range: target)], quote: "Test source")
        let encoded = try JSONEncoder().encode(passage)
        let decoded = try JSONDecoder().decode(Passage.self, from: encoded)
        let restored = decoded.pdfSelection(in: doc)
        precondition(restored.pages.first === page && restored.string == passage.quote && !restored.bounds(for: page).isEmpty)
        let nativePDF = PDFView()
        nativePDF.document = doc
        nativePDF.setCurrentSelection(restored, animate: false)
        let pdfReader = PDFReaderView(document: doc, page: 1, jump: nil,
                                      onSelect: { captured = $0 }, onPage: { _ in })
        pdfReader.makeCoordinator().selected(Notification(name: .PDFViewSelectionChanged, object: nativePDF))
        precondition(captured?.spans == passage.spans && captured?.quote == passage.quote)

        // Reload saved anchors with no active text selection, including a multi-page discussion
        // and a transient citation that should leave the saved marks intact.
        let first = Passage.Span(page: 0, range: target)
        let both = Passage(kind: .pdf, spans: [first] + passage.spans, quote: passage.quote)
        let invalid = Passage(kind: .pdf, spans: [.init(page: 1, range: NSRange(location: NSNotFound, length: 2))], quote: "")
        nativePDF.clearSelection()
        let marks = PDFReaderView(document: doc, page: 1, jump: nil, passages: [passage, both, invalid, selected],
                                  onSelect: { _ in }, onPage: { _ in }).makeCoordinator()
        marks.applyHighlights(to: nativePDF)
        precondition(nativePDF.currentSelection == nil && nativePDF.highlightedSelections?.count == 2)
        precondition(nativePDF.highlightedSelections?[0].pages.first === page)
        precondition(nativePDF.highlightedSelections?[1].pages.count == 2)
        marks.parent = PDFReaderView(document: doc, page: 0, jump: SourceJump(passage: Passage(kind: .pdf, spans: [first], quote: passage.quote)),
                                     passages: [both], onSelect: { _ in }, onPage: { _ in })
        marks.applyHighlights(to: nativePDF)
        precondition(nativePDF.highlightedSelections?.count == 2 && nativePDF.highlightedSelections?.first?.pages.count == 2)
        marks.parent = pdfReader
        marks.applyHighlights(to: nativePDF)
        precondition(nativePDF.highlightedSelections?.isEmpty != false)
        print("PASS saved PDF highlights without an active selection, multi-page ranges, citation and removal")

        let scan = temp.appending(path: "scan.pdf")
        let bitmap = UIGraphicsImageRenderer(bounds: size).image { ctx in
            UIColor.white.setFill(); ctx.fill(size)
            ("READING NOTES" as NSString).draw(at: CGPoint(x: 25, y: 65),
                withAttributes: [.font: UIFont.boldSystemFont(ofSize: 32), .foregroundColor: UIColor.black])
        }
        try UIGraphicsPDFRenderer(bounds: size).writePDF(to: scan) { ctx in ctx.beginPage(); bitmap.draw(in: size) }
        _ = try Documents.importFile(scan, id: scanID)
        let ocr = try Documents.recognizePage(id: scanID, index: 0)
        precondition(ocr.localizedCaseInsensitiveContains("READING"))
        let legacyScan = Passage(kind: .pdf, spans: [.init(page: 0, range: NSRange(location: 0, length: 7))],
                                 quote: "READING")
        let scanDoc = PDFDocument(url: scan)!
        var scanRef = CloudReference(kind: "library", text: "READING NOTES（识别摘录）", page: 1,
                                     evidenceID: String(repeating: "a", count: 64))
        guard let pageOnly = ShelfFiles.locate(scanRef, local: scanID, pdf: true) else {
            fatalError("扫描 PDF 应可打开引用页")
        }
        precondition(pageOnly.kind == .pdf && pageOnly.page == 0 && pageOnly.quote == scanRef.text)
        precondition(pageOnly.spans.count == 1 && pageOnly.spans[0].range.length == 0)
        precondition(pageOnly.pdfSelection(in: scanDoc).pages.isEmpty)
        for invalidPage in [0, scanDoc.pageCount + 1] {
            scanRef.page = invalidPage
            precondition(ShelfFiles.locate(scanRef, local: scanID, pdf: true) == nil)
        }
        let recovered = try ScannedMarks.recover(legacyScan, in: scanDoc)!
        precondition(recovered.count == 1 && recovered[0].page == 0)
        let bounds = recovered[0].bounds
        // The scan was drawn at (25,65) in UIKit's top-left coordinate system.
        precondition(bounds.minX < 45 && bounds.maxX < 225 && bounds.contains(CGPoint(x: 85, y: size.height - 84)))
        var savedScan = legacyScan
        savedScan.regions = recovered
        let stored = try JSONEncoder().encode(savedScan)
        let restoredScan = try JSONDecoder().decode(Passage.self, from: stored)
        let scanReader = PDFReaderView(document: scanDoc, page: 0, jump: nil, passages: [restoredScan],
                                       onSelect: { _ in }, onPage: { _ in }).makeCoordinator()
        let scanView = PDFView()
        scanView.document = scanDoc
        scanReader.applyHighlights(to: scanView)
        precondition(scanDoc.page(at: 0)!.annotations.contains { $0.type == "Highlight" && $0.bounds == bounds })
        scanReader.clearAnnotations()
        precondition(scanDoc.page(at: 0)!.annotations.isEmpty)
        print("PASS PDF import, exact citation, verified scan page without text, invalid page rejection, OCR and persisted highlight geometry")

        let store = temp.appending(path: "shelf.sqlite")
        try autoreleasepool {
            let db = try ShelfDatabase.container(at: store)
            let book = Book(context: db.viewContext)
            book.id = textID; book.title = "书"; book.page = 1; book.isPDF = false; book.added = .now
            let chat = Discussion(context: db.viewContext)
            chat.bookID = book.id; chat.created = .now; chat.passageData = try JSONEncoder().encode(selected)
            chat.question = "问题"; chat.answer = "已收到的部分"; chat.completed = false
            try db.viewContext.save()
        }
        let reopened = try ShelfDatabase.container(at: store)
        let histories = try reopened.viewContext.fetch(NSFetchRequest<Discussion>(entityName: "Discussion"))
        precondition(histories.count == 1 && histories[0].passage == selected && !histories[0].completed)
        precondition(histories[0].answer == "已收到的部分")
        print("PASS durable discussion, interrupted answer and historical citation")

        if CommandLine.arguments.contains("--live") {
            let env = ProcessInfo.processInfo.environment
            let settings = ModelSettings(baseURL: env["DEEPSEEK_BASE_URL"] ?? "https://api.deepseek.com",
                                         model: env["DEEPSEEK_MODEL"] ?? "deepseek-flash", key: env["DEEPSEEK_API_KEY"] ?? "")
            var reply = ""
            try await ModelClient.stream(settings: settings, question: "请逐字复述摘录。", passage: passage) { reply += $0 }
            precondition(reply.localizedCaseInsensitiveContains("Test source"))
            print("PASS live model: streamed answer grounded in synthetic PDF excerpt")
        }
    }

    @MainActor static func shelfRoundTrip(_ folder: URL) async throws {
        let fm = FileManager.default
        let onlyPhone = UUID()
        try fm.createDirectory(at: Documents.directory(onlyPhone), withIntermediateDirectories:true)
        defer { try? fm.removeItem(at:Documents.directory(onlyPhone)) }
        try Data("手机独有书".utf8).write(to:Documents.original(onlyPhone,pdf:false))
        let own = ShelfFiles.Local(id:onlyPhone,pdf:false)
        let temp = folder.deletingLastPathComponent()
        let projects = temp.appending(path:"offline-projects.json")
        let first = try ShelfFiles.exchange(folder:folder,locals:[own],outgoing:[:],known:[],excluded:[],projectFile:projects)
        defer { for item in first.downloads { try? fm.removeItem(at:Documents.directory(item.id)) } }
        precondition(first.errors.isEmpty && first.downloads.count == 4 && first.events.count == 3)
        let epub = first.downloads.first { $0.book.kind == "epub" }!
        let epubBody = try EpubSnapshot.read(epub.id)
        precondition(epubBody.chapters.map(\.title) == ["清晨", "黄昏"] && epubBody.images.count == 1)
        precondition(epubBody.text.hasSuffix("黄昏\n\n云雀归巢。") && !epubBody.text.contains("fetch"))
        precondition(first.access.formats[epub.book.id] == "epub" && ShelfMetadata.read(epub.id).byline == "林青")
        let standalone = try ShelfFiles.marks(epub.id)
        precondition(standalone.count == 1 && standalone.first?.anchor.text == "清晨")
        let damaged = temp.appending(path: "damaged")
        try fm.createDirectory(at: damaged, withIntermediateDirectories: true)
        let local = Documents.directory(epub.id)
        let layout = epubBody.layout["blocks"] as? [[String: Any]]
        guard layout?.filter({ $0["code"] != nil }).count == 2 else {
            throw ReadingError.message("EPUB 代码行没有送到移动阅读器。")
        }
        try fm.copyItem(at: local.appending(path: "original.epub"), to: damaged.appending(path: "original.epub"))
        try Data("bad".utf8).write(to: damaged.appending(path: "epub-v1.json"))
        do {
            _ = try ShelfFiles.download(epub.book, from: damaged)
            preconditionFailure("损坏的快照不能入架")
        } catch {
            let intact = try EpubSnapshot.read(epub.id)
            precondition(intact.text == epubBody.text)
        }
        print("PASS EPUB original, chapters, bitmap, corrupt snapshot and retrieval isolation")
        let text = first.downloads.first { $0.book.kind == "txt" }!
        let ref = first.events.first { $0.document == text.book.id }!.turn.sources[0]
        precondition(ShelfFiles.locate(ref,local:text.id,pdf:false)?.quote == "第一段原文。")
        let key = UUID().uuidString.lowercased()
        struct Expected: Decodable {
            let question: String
            let messages: [[String:String]]
            let prompt: PromptCatalog.Version
            let sources: [CloudReference]
        }
        let expected = try JSONDecoder().decode([Expected].self,from:Data(contentsOf:temp.appending(path:"expected.json")))
        let origin = OfflineRAG.LocalBook(id:text.id,title:text.book.title,pdf:false)
        let books = first.downloads.map { OfflineRAG.LocalBook(id:$0.id,title:$0.book.title,pdf:$0.book.pdf) }
        let passage = Passage(kind:.text,spans:[.init(page:0,range:NSRange(location:0,length:6))],quote:"第一段原文。")
        try await personalRAGChecks(first, origin, books, passage, projects, phone: onlyPhone)
        let unavailable = temp.appending(path:"disconnected-cloud")
        try fm.moveItem(at:folder,to:unavailable)
        var contexts:[OfflineRAG.AnswerContext] = []
        for entry in expected {
            let context = try OfflineRAG.prepare(question:entry.question,origin:origin,passage:passage,books:books,
                script:URL(fileURLWithPath:"../src/shared/reading-rag.cjs"),projectFile:projects)
            guard context.messages == entry.messages, context.prompt == entry.prompt, context.sources == entry.sources else {
                throw ReadingError.message("跨端提示词、消息或证据不一致，用例 \(contexts.count + 1)")
            }
            contexts.append(context)
        }
        precondition(contexts[0].sources.first?.page == 1 && contexts[0].sources.first?.document != text.book.id)
        precondition(contexts[1].sources.first?.locator == "L9-L11")
        precondition(contexts[3].sources.allSatisfy { $0.document == text.book.id })
        precondition(contexts[4].sources.count == 1 && contexts[4].sources[0].text == passage.quote)
        precondition(contexts[5].sources.allSatisfy { $0.kind == "project" })
        precondition(contexts[6].sources.allSatisfy { $0.kind == "library" })
        for context in [contexts[7], contexts[8]] {
            precondition(context.messages.count == 2)
            precondition(context.sources.count == 1 && context.sources[0].text == passage.quote)
        }
        let article = first.downloads.first { $0.book.kind == "web" }!
        let articleReferences = first.events.first { $0.document == article.book.id }!.turn.sources
        let source = articleReferences[0]
        let online = articleReferences.first { $0.kind == "web" }!
        precondition(online.number == 4 && online.document == nil && online.sourceStart == 5 &&
            online.title == "示例观测站" && online.url == "https://example.org/observation" &&
            online.text == "公开观测站示例摘录。")
        let webPassage = ShelfFiles.locate(source,local:article.id,pdf:false)!
        let body = try ArticleSnapshot.read(article.id)
        let meta = try ArticleSnapshot.metadata(article.id)
        precondition(contexts[2].sources.first?.document == article.book.id)
        precondition(body.html.contains("data:image/png") && body.text.contains(webPassage.quote) && webPassage.kind == .web)
        precondition(meta.byline == "作者" && meta.sourceURL?.host == "example.org")
        try fm.moveItem(at:unavailable,to:folder)
        print("PASS identical Node / JavaScriptCore evidence and model messages with cloud disconnected, including project file and lines")
        let data = CloudTurn(id:key,question:"来自手机的测试问题",reply:"回执 [1]",state:"complete",
            createdAt:Date().formatted(Date.ISO8601FormatStyle(includingFractionalSeconds:true)),sources:contexts[0].sources)
        let event = CloudEvent(version:1,document:text.book.id,session:key,author:"iphone",anchor:ref,turn:data,passage:nil)
        let locals = [own] + first.downloads.map { ShelfFiles.Local(id:$0.id,pdf:$0.book.pdf) }
        let webKey = UUID().uuidString.lowercased()
        let webTurn = CloudTurn(id:webKey,question:"来自手机的文章讨论",reply:"文章回答 [1]，公开观测来源 [4]。",state:"complete",
            createdAt:data.createdAt,sources:[source,online])
        let webEvent = CloudEvent(version:1,document:article.book.id,session:webKey,author:"iphone",anchor:source,turn:webTurn,passage:webPassage)
        // Simulate an already-downloaded pre-096 book. Preserve reader.txt and all marks.
        let snapshotFile = local.appending(path: "epub-v1.json")
        let readerFile = local.appending(path: "reader.txt")
        let readerBytes = try Data(contentsOf: readerFile)
        guard var old = try JSONSerialization.jsonObject(with: Data(contentsOf: snapshotFile)) as? [String: Any],
              var oldParts = old["blocks"] as? [[String: Any]]
        else { throw ReadingError.message("EPUB 测试快照缺少段落。") }
        for i in oldParts.indices { oldParts[i].removeValue(forKey: "code") }
        old["blocks"] = oldParts
        let oldBytes = try JSONSerialization.data(withJSONObject: old)
        try oldBytes.write(to: snapshotFile)
        let oldMeta = EpubMetadata(digest: String(repeating: "0", count: 64), size: Int64(oldBytes.count), byline: "林青")
        try JSONEncoder().encode(oldMeta).write(to: EpubSnapshot.metadataFile(epub.id))
        do {
            try EpubSnapshot.refreshLayout(epub.book, from: damaged, id: epub.id)
            preconditionFailure("损坏的排版不能覆盖已下载的书")
        } catch {
            let intact = try Data(contentsOf: snapshotFile)
            precondition(intact == oldBytes)
        }
        let second = try ShelfFiles.exchange(folder:folder,locals:locals,outgoing:[text.id:[event],onlyPhone:[event],article.id:[webEvent]],
            known:Set(first.events.map { $0.turn.id } + [key,webKey]),excluded:[],projectFile:projects)
        precondition(second.errors.isEmpty && second.downloads.isEmpty && second.events.isEmpty)
        let restoredLayout = try EpubSnapshot.read(epub.id).layout["blocks"] as? [[String: Any]]
        let unchanged = try Data(contentsOf: readerFile)
        precondition(restoredLayout?.filter({ $0["code"] != nil }).count == 2 && unchanged == readerBytes)
        print("PASS EPUB code layout refresh for existing copy, original offsets unchanged")
        let epubFiles = try ShelfFiles.list(folder.appending(path: "books-v1/" + epub.book.id))
        let previousID = first.events.first { $0.document == epub.book.id }!.turn.id
        precondition(epubFiles == ["original.epub", "epub-v1.json", "rag-v1.json", previousID + ".json"])
        // Remove the last local row through the same operation as the shelf menu.
        let db = try ShelfDatabase.container(at:folder.deletingLastPathComponent().appending(path:"removal.sqlite")).viewContext
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let synced = Discussion(context: db)
        synced.bookID = text.id; synced.created = .now; synced.completed = true
        synced.question = data.question; synced.answer = data.reply
        synced.passageData = try JSONEncoder().encode(SavedTurn(turn: key, session: key, fromMac: false, passage: passage))
        let legacy = Discussion(context: db)
        legacy.bookID = text.id; legacy.created = .now; legacy.completed = false
        legacy.question = "另一条讨论"; legacy.answer = ""; legacy.passageData = try JSONEncoder().encode(passage)
        try db.save()
        try ShelfFiles.removeDiscussion(synced, in: db, defaults: defaults)
        db.reset()
        let remaining = try db.fetch(NSFetchRequest<Discussion>(entityName: "Discussion"))
        precondition(remaining.count == 1 && remaining[0].passage == passage && remaining[0].question == "另一条讨论")
        let removed = ShelfFiles.removedTurns(in: UserDefaults(suiteName: suite)!)
        precondition(removed == [key])
        let replay = try ShelfFiles.exchange(folder: folder, locals: locals, outgoing: [:], known: removed,
                                             excluded: [], projectFile: projects)
        precondition(replay.errors.isEmpty && Set(replay.events.map { $0.turn.id }) == Set(first.events.map { $0.turn.id } + [webKey]))
        try ShelfFiles.removeDiscussion(remaining[0], in: db, defaults: defaults)
        let countAfterRemoval = try db.count(for: NSFetchRequest<Discussion>(entityName: "Discussion"))
        precondition(countAfterRemoval == 0 && ShelfFiles.removedTurns(in: defaults) == removed)
        print("PASS delete a synced discussion, replay cloud history, preserve a second discussion at the same passage, and delete legacy history")

        let book = Book(context:db)
        book.id = onlyPhone; book.title = "手机独有书"; book.added = .now; book.page = 0; book.isPDF = false
        let chat = Discussion(context:db)
        chat.bookID = onlyPhone; chat.created = .now; chat.question = "问题"; chat.answer = "回答"
        chat.completed = true; chat.passageData = Data()
        try db.save()
        let stable = book.objectID
        let hash = try ShelfFiles.contentID(own)
        try await CloudShelf(defaults: defaults).removeFromPhone(book, db:db)
        let bookCount = try db.count(for:NSFetchRequest<Book>(entityName:"Book"))
        let chatCount = try db.count(for:NSFetchRequest<Discussion>(entityName:"Discussion"))
        precondition(bookCount == 0 && chatCount == 0 && !fm.fileExists(atPath:Documents.directory(onlyPhone).path))
        precondition(book.objectID == stable && defaults.stringArray(forKey:ShelfFiles.excludedKey)!.contains(hash))
        print("PASS offline article HTML, image, byline, original link, RAG, two-way discussion and quote offsets")
        print("PASS last book removal, local original removal, history removal, exclusion and stable SwiftUI row identity")
        print("PASS native downloads PDF/TXT and resolves the desktop citation; only catalogued turns leave the phone")
        try await twoMobileReaders(folder, phoneDB: db, first: first, passage: passage, independent: hash)
    }

    @MainActor static func twoMobileReaders(_ folder: URL, phoneDB: NSManagedObjectContext,
                                             first: ShelfFiles.Changes, passage: Passage, independent: String) async throws {
        let fm = FileManager.default
        let temp = folder.deletingLastPathComponent()
        let phoneSuite = UUID().uuidString, tabletSuite = UUID().uuidString
        let phoneDefaults = UserDefaults(suiteName: phoneSuite)!, tabletDefaults = UserDefaults(suiteName: tabletSuite)!
        defer {
            phoneDefaults.removePersistentDomain(forName: phoneSuite)
            tabletDefaults.removePersistentDomain(forName: tabletSuite)
        }
        let previous = Data("previous-bookmark".utf8)
        tabletDefaults.set(previous, forKey: ShelfFiles.bookmarkKey)
        let phone = CloudShelf(defaults: phoneDefaults), tablet = CloudShelf(defaults: tabletDefaults)
        precondition(!phone.connected && tablet.connected)
        let wrong = temp.appending(path: "wrong")
        let root = wrong.appending(path: "books-v1")
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        let text = first.downloads.first { $0.book.kind == "txt" }!
        let tabletProjects = temp.appending(path: "tablet-projects.json")
        for file in [".catalog.json.icloud", "catalog.json"] {
            try Data(#"{"version":2,"books":[]}"#.utf8).write(to: root.appending(path: file))
            do {
                _ = try ShelfFiles.exchange(folder: wrong, locals: [], outgoing: [:], known: [],
                                            excluded: [text.book.id], projectFile: tabletProjects)
                preconditionFailure("Incomplete or unsupported catalog accepted")
            } catch {
                precondition(!fm.fileExists(atPath: root.appending(path: "excluded").path))
            }
            do {
                try await tablet.connect(wrong)
                preconditionFailure("Invalid folder replaced the saved bookmark")
            } catch {
                precondition(tablet.connected && tabletDefaults.data(forKey: ShelfFiles.bookmarkKey) == previous)
            }
        }
        // Reuse the isolated directory to exercise shared exclusions without modifying the Mac fixture.
        let catalog = ShelfFiles.Catalog(version: 1, books: [text.book])
        try JSONEncoder().encode(catalog).write(to: root.appending(path: "catalog.json"))
        let hidden = try ShelfFiles.exchange(folder: wrong, locals: [], outgoing: [:], known: [],
                                             excluded: [], projectFile: tabletProjects, localRemovals: [text.book.id])
        let untouched = try ShelfFiles.list(root.appending(path: "excluded"))
        precondition(hidden.downloads.isEmpty && untouched.isEmpty && hidden.access.permitsLocal(text.book.id))
        print("PASS 101 local eviction does not publish an exclusion or remove access")
        let blocked = try ShelfFiles.exchange(folder: wrong, locals: [], outgoing: [:], known: [],
                                              excluded: [text.book.id, independent], projectFile: tabletProjects)
        let other = try ShelfFiles.exchange(folder: wrong, locals: [], outgoing: [:], known: [],
                                            excluded: [], projectFile: tabletProjects)
        let markers = try ShelfFiles.list(root.appending(path: "excluded"))
        precondition(markers == [text.book.id + ".json"] && blocked.errors.isEmpty && other.errors.isEmpty)
        precondition(other.catalogCount == 0 && other.downloads.isEmpty && !other.access.permitsLocal(text.book.id))
        print("PASS pending/invalid catalog preserves bookmark, shared exclusions skip independent imports")

        // Core Data must see only one entity definition per managed class in this process.
        let model = phoneDB.persistentStoreCoordinator!.managedObjectModel
        let tabletStore = NSPersistentStoreCoordinator(managedObjectModel: model)
        _ = try tabletStore.addPersistentStore(type: .sqlite, at: temp.appending(path: "tablet.sqlite"))
        let tabletDB = NSManagedObjectContext(concurrencyType: .mainQueueConcurrencyType)
        tabletDB.persistentStoreCoordinator = tabletStore
        // Give the existing phone its own files so the new tablet must download and verify all originals.
        var phoneChanges = first
        phoneChanges.downloads = []
        for item in first.downloads {
            let copy = UUID()
            try fm.moveItem(at: Documents.directory(item.id), to: Documents.directory(copy))
            phoneChanges.downloads.append(.init(book: item.book, id: copy))
            phoneChanges.localIDs[item.book.id] = copy
        }
        try phone.apply(phoneChanges, known: [], in: phoneDB)
        let books = NSFetchRequest<Book>(entityName: "Book")
        let phoneBooks = try phoneDB.fetch(books)
        phoneBooks.first { $0.isPDF }!.page = 1
        try phoneDB.save()
        let incoming = try ShelfFiles.exchange(folder: folder, locals: [], outgoing: [:], known: [],
                                               excluded: [], projectFile: tabletProjects)
        precondition(incoming.errors.isEmpty && incoming.downloads.count == 4 && incoming.events.count == 5)
        precondition(incoming.events.contains { $0.author == "iphone" && $0.passage?.kind == .web })
        try tablet.apply(incoming, known: [], in: tabletDB)
        let tabletBooks = try tabletDB.fetch(books)
        precondition(tabletBooks.count == 4 && tabletBooks.filter(\.isEpub).count == 1 && tabletBooks.allSatisfy { $0.page == 0 })
        let restored = try tabletDB.fetch(NSFetchRequest<Discussion>(entityName: "Discussion"))
        precondition(restored.first { $0.question == "EPUB 问题" }?.passage?.quote == "一片银杏叶。")
        print("PASS EPUB imported discussion restores its exact selection alongside a standalone highlight")
        let (relay, imported) = try tablet.snapshot(tabletDB, books: tabletBooks)
        precondition(relay.isEmpty && imported == Set(incoming.events.map { $0.turn.id }))
        for localOnly in [false, true] {
            let key = UUID().uuidString.lowercased()
            let row = Discussion(context: tabletDB)
            row.bookID = text.id; row.created = .now; row.completed = true
            row.question = localOnly ? "平板私有轮次" : "来自平板的测试问题"
            row.answer = "平板回执 [1]"
            row.passageData = try JSONEncoder().encode(SavedTurn(turn: key, session: key, fromMac: false,
                                                                  passage: passage, localOnly: localOnly))
        }
        try tabletDB.save()
        let (send, known) = try tablet.snapshot(tabletDB, books: tabletBooks)
        precondition(send.count == 1 && send[text.id]?.map(\.turn.question) == ["来自平板的测试问题"])
        let sent = try ShelfFiles.exchange(folder: folder, locals: tabletBooks.map { .init(id: $0.id, pdf: $0.isPDF) },
                                           outgoing: send, known: known, excluded: [], projectFile: tabletProjects)
        precondition(sent.errors.isEmpty && sent.events.isEmpty && sent.downloads.isEmpty)
        let locals = phoneBooks.map { ShelfFiles.Local(id: $0.id, pdf: $0.isPDF) }
        let (outgoing, seen) = try phone.snapshot(phoneDB, books: phoneBooks)
        let received = try ShelfFiles.exchange(folder: folder, locals: locals, outgoing: outgoing, known: seen,
                                               excluded: [], projectFile: temp.appending(path: "offline-projects.json"))
        precondition(received.errors.isEmpty && received.downloads.isEmpty)
        precondition(received.events.contains { $0.turn.question == "来自平板的测试问题" && $0.passage == passage })
        try phone.apply(received, known: seen, in: phoneDB)
        let (resend, all) = try phone.snapshot(phoneDB, books: phoneBooks)
        precondition(resend.isEmpty && all.count == 6 && phoneBooks.first { $0.isPDF }?.page == 1)
        let replay = try ShelfFiles.exchange(folder: folder, locals: locals, outgoing: resend, known: all,
                                             excluded: [], projectFile: temp.appending(path: "offline-projects.json"))
        precondition(replay.errors.isEmpty && replay.events.isEmpty && replay.downloads.isEmpty)
        print("PASS independent phone/tablet stores share a Mac catalog without relaying received or private turns")
    }

    @MainActor static func pilotRoundTrip() async throws {
        let args = CommandLine.arguments
        let folder = URL(fileURLWithPath: args[2], isDirectory: true)
        let sample = URL(fileURLWithPath: args[3], isDirectory: true)
        let marker = try JSONDecoder().decode(PilotFiles.Marker.self, from: Data(contentsOf: sample.appending(path: "pilot-v1.json")))
        let original = sample.appending(path: PilotFiles.pdfName)
        let pdf = PDFDocument(url: original)!
        let quote = "晨雾散去后，河面露出了三座石桥。"
        let passage = try PilotFiles.resolve(pageNumber: 1, quote: quote, in: pdf)
        if args[1] == "--pilot-send" {
            let key = UUID().uuidString.lowercased()
            let question = "河面露出了几座石桥？请用 [1] 引用原文。"
            var answer = "河面露出了三座石桥 [1]。"
            if args.contains("--live") {
                let env = ProcessInfo.processInfo.environment
                let settings = ModelSettings(baseURL: env["DEEPSEEK_BASE_URL"] ?? "https://api.deepseek.com",
                                             model: env["DEEPSEEK_MODEL"] ?? "deepseek-flash", key: env["DEEPSEEK_API_KEY"] ?? "")
                answer = ""
                try await ModelClient.stream(settings: settings, question: question, passage: passage) { answer += $0 }
            }
            precondition(answer.contains("[1]") && (answer.contains("三") || answer.contains("3")))
            let event = PilotEvent(version: 1, document: marker.document, id: key, session: key, author: "iphone",
                                   created: "2026-01-01T00:00:00.000Z", question: question, answer: answer, page: 1, quote: quote)
            _ = try PilotFiles.exchange(in: folder, document: marker, original: original, outgoing: [event])
            _ = try PilotFiles.exchange(in: folder, document: marker, original: original, outgoing: [event])
            print("PASS Swift exported the original PDF and replayed the same turn")
        } else {
            let events = try PilotFiles.exchange(in: folder, document: marker, original: original, outgoing: [])
            precondition(events.count == 2 && Set(events.map(\.author)) == ["mac", "iphone"] && Set(events.map(\.session)).count == 1)
            for event in events {
                let selection = try PilotFiles.resolve(event, in: pdf).pdfSelection(in: pdf)
                precondition(selection.pages.first === pdf.page(at: 0) && selection.string?.filter { !$0.isWhitespace } == quote)
                precondition(event.answer.contains("[1]"))
            }
            print("PASS Swift re-read both replies and PDFKit selected the original sentence for both citations")
        }
    }
}
