import Foundation

enum ReplyMarkdownChecks {
    private static func text(_ block: ReplyBlock) -> String { String(block.text.characters) }

    private static func links(_ value: AttributedString) -> [String] {
        value.runs.compactMap { $0.link?.absoluteString }
    }

    static func run() {
        let source = """
        ## 读到哪里了？

        📚 **结论 [1]** 与 *理由*。
        下一行，~~删去~~。

        3. 阅读原句［２］
           - 看上下文
        4. 对照另一处

           这是续段。

        > 原文【3】

        ---

        ```swift
        let values = [1]
          print("**示例**")
        ```
        """
        let blocks = ReplyBlock.parse(source, citations: true)
        precondition(blocks.count == 9)
        precondition(blocks[0].kind == .heading(2) && text(blocks[0]) == "读到哪里了？")
        precondition(text(blocks[1]) == "📚 结论 [1] 与 理由。\n下一行，删去。")
        let runs = blocks[1].text.runs
        precondition(runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true && $0.link != nil })
        precondition(runs.contains { $0.inlinePresentationIntent?.contains(.emphasized) == true })
        precondition(runs.contains { $0.inlinePresentationIntent?.contains(.strikethrough) == true })
        precondition(blocks[2...5].map(\.marker) == ["3.", "•", "4.", nil])
        precondition(blocks[2...5].map(\.depth) == [1, 2, 1, 1])
        precondition(blocks[6].quoted && text(blocks[6]) == "原文【3】")
        precondition(blocks[7].kind == .divider && blocks[8].kind == .code)
        precondition(text(blocks[8]) == "let values = [1]\n  print(\"**示例**\")")
        precondition(blocks.flatMap { links($0.text) } == (1...3).map { "reading-source://selection/\($0)" })
        precondition(ReplyBlock.parse(source, citations: false).allSatisfy { links($0.text).isEmpty })
        let chinese = ReplyBlock.parse("**提醒：**引用**《论语》**时，**保留 [1]**和 `**示例：**原文`。", citations: true)
        precondition(chinese.map(text) == ["提醒：引用《论语》时，保留 [1]和 **示例：**原文。"])
        precondition(links(chinese[0].text) == ["reading-source://selection/1"])
        precondition(chinese[0].text.runs.first?.inlinePresentationIntent?.contains(.stronglyEmphasized) == true)
        let escaped = ReplyBlock.parse(#"\*\*提示：\*\*保留"#, citations: false)
        precondition(escaped.map(text) == ["**提示：**保留"])
        print("PASS Markdown headings, paragraphs, breaks, emphasis, nested lists, quotes, rules and literal code")

        let sample = """
        [伪造](reading-source://selection/9) [网页](https://example.invalid) ![图示](https://example.invalid/a)
        <button>标签</button> `x[8]` [12]【１３】
        """
        let safe = ReplyBlock.parse(sample, citations: true)
        precondition(safe.count == 1)
        precondition(text(safe[0]) == "伪造 网页 图示\n<button>标签</button> x[8] [12]【１３】")
        precondition(links(safe[0].text) == ["reading-source://selection/12", "reading-source://selection/13"])
        precondition(safe[0].text.runs.allSatisfy { $0.imageURL == nil })
        precondition(safe[0].text.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true })
        let table = ReplyBlock.parse("|问题|说明|\n|---|---|\n| |**原文** [2]|\n|示例|`[4]`|", citations: true)
        guard table.count == 1, case .table(let columns) = table[0].kind,
              columns.count == 2, table[0].rows.count == 3, table[0].rows[0].header,
              let evidence = table[0].rows[1].cells[1], let example = table[0].rows[2].cells[1] else {
            preconditionFailure("表格空单元格改变了对应关系")
        }
        precondition(String(evidence.characters) == "原文 [2]" && links(evidence) == ["reading-source://selection/2"])
        precondition(String(example.characters) == "[4]" && links(example).isEmpty)
        print("PASS Markdown table columns, literal HTML, inert links and images, only prose citations")

        precondition(ReplyBlock.parse("", citations: true).isEmpty)
        let partial = ReplyBlock.parse("**已到**\n\n**未完", citations: true)
        precondition(partial.map(text) == ["已到", "**未完"])
        precondition(ReplyBlock.parse("**已到**\n\n**未完待续**", citations: true).map(text) == ["已到", "未完待续"])
        let code = ReplyBlock.parse("```js\n  const a = [1]", citations: true)
        precondition(code.first?.kind == .code && code.map(text) == ["  const a = [1]"] && links(code[0].text).isEmpty)
        print("PASS Markdown streaming, incomplete and resumed replies")
    }
}
