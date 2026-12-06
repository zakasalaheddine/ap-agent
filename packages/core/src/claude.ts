import { bytesToBase64 } from "./hash.js";
import { buildExtractionPrompt } from "./prompt.js";
import { ProviderHttpError } from "./accounting.js";
import { ExtractionError, extractionJsonSchema, parseExtraction, PROMPT_VERSION, type Extraction } from "./schema.js";
import type { Extractor } from "./synthetic.js";

type ClaudeContent =
  | { type: "tool_use"; name: string; input: unknown }
  | { type: string; text?: string };

export function createClaudeExtractor(options: {
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
}): Extractor {
  if (!options.apiKey) {
    throw new ExtractionError("ANTHROPIC_API_KEY is empty", false);
  }
  const fetchImpl = options.fetch ?? fetch;
  return {
    name: "claude",
    model: options.model,
    async extract(input): Promise<Extraction> {
      const media = input.mediaType === "application/pdf" ? "document" : "image";
      if (media === "image" && !input.mediaType.startsWith("image/")) {
        throw new ExtractionError(`unsupported media type ${input.mediaType}`, false);
      }
      const response = await fetchImpl("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": options.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: options.model,
          max_tokens: 4096,
          temperature: 0,
          system: buildExtractionPrompt(),
          tools: [
            {
              name: "record_extraction",
              description: `Record one accounts-payable document. Prompt ${PROMPT_VERSION}.`,
              input_schema: extractionJsonSchema,
            },
          ],
          tool_choice: { type: "tool", name: "record_extraction" },
          messages: [
            {
              role: "user",
              content: [
                media === "document"
                  ? {
                      type: "document",
                      source: {
                        type: "base64",
                        media_type: "application/pdf",
                        data: bytesToBase64(input.bytes),
                      },
                    }
                  : {
                      type: "image",
                      source: {
                        type: "base64",
                        media_type: input.mediaType,
                        data: bytesToBase64(input.bytes),
                      },
                    },
                { type: "text", text: "Extract this document with the tool. Do not recompute the numbers." },
              ],
            },
          ],
        }),
      });
      if (!response.ok) {
        throw new ProviderHttpError(response.status, `anthropic request failed with ${response.status}`);
      }
      const body = (await response.json()) as { content?: ClaudeContent[] };
      const tool = body.content?.find(
        (block): block is { type: "tool_use"; name: string; input: unknown } =>
          block.type === "tool_use" && "input" in block && block.name === "record_extraction",
      );
      if (!tool) {
        throw new ExtractionError("model response had no extraction tool call", false);
      }
      return parseExtraction(tool.input);
    },
  };
}
