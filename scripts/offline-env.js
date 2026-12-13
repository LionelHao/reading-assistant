// Unit tests supply synthetic credentials and mock transport when needed.
delete process.env.READING_LANGSMITH_MODE;
for (const key of [
  'LANGSMITH_AGENT_ID',
  'LANGSMITH_AGENT_ENVIRONMENT',
  'LANGSMITH_PROJECT',
  'LANGCHAIN_PROJECT',
  'LANGCHAIN_SESSION',
])
  delete process.env[key];
process.env.READING_LANGSMITH_METRICS = '0';
delete process.env.LANGSMITH_API_KEY;
delete process.env.DEEPSEEK_API_KEY;
delete process.env.DEEPSEEK_SEARCH_API_KEY;
