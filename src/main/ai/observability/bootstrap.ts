// LangChain checks these variables even without an explicit callback. Set an
// actual value before loading the framework so loadEnvFile cannot re-enable it.
for (const prefix of ['LANGCHAIN', 'LANGSMITH']) {
  for (const key of ['TRACING', 'TRACING_V2', 'VERBOSE', 'DEBUG', 'OTEL_ENABLED']) {
    process.env[`${prefix}_${key}`] = 'false';
  }
}
