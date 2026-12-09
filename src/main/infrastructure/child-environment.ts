/** OCR, gh and the read-only Python index have no reason to inherit model credentials. */
export function childEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(source).filter(([key]) => !/^(?:LANGSMITH|LANGCHAIN|DEEPSEEK|OPENAI)_/i.test(key)),
  );
}
