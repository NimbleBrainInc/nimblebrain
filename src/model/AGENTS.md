# Model providers

- **`@ai-sdk/google` drops an error Gemini sends inside the stream** (vercel/ai#24318), so a failed call would end as a silent success; `google-stream-error.ts`, wrapped on every `google:` model in `registry.ts`, raises it as a provider stream error until the provider does, and its canary test fails once the middleware can be deleted.
- **Cloudflare Workers AI's gpt-oss models refuse two OpenAI-valid message shapes** that `@ai-sdk/openai-compatible` sends: a user message as an array of text parts, and a tool-calling assistant message with `content: null`. `cloudflare-request-body.ts`, the cloudflare provider's `transformRequestBody` in `registry.ts`, sends a string and `""` instead, for every Cloudflare model (the others take either form).
