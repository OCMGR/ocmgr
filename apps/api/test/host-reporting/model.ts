import { createServer } from 'node:http';

// Only a real Hermes turn advertising our inert fixture tool can ask for a decision.
// Auxiliary model requests (titles, discovery) and OpenClaw never get tool calls.
export function localModel() {
  let reject = false;
  let decision: string | undefined;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const m = JSON.parse(body || '{}');
    if (reject) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          error: { message: 'Test model rejected this request', type: 'invalid_request_error' },
        }),
      );
      return;
    }
    const base = {
      id: 'chatcmpl-test',
      created: Math.floor(Date.now() / 1000),
      model: m.model || 'test',
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    };
    const ask =
      decision &&
      m.tools?.some((t: { function?: { name: string } }) => t.function?.name === 'review_draft') &&
      m.messages.at(-1)?.role !== 'tool';
    const reply = ask
      ? {
          role: 'assistant',
          tool_calls: [
            {
              ...(m.stream ? { index: 0 } : {}),
              id: 'review1',
              type: 'function',
              function: { name: 'review_draft', arguments: JSON.stringify({ kind: decision }) },
            },
          ],
        }
      : { role: 'assistant', content: 'Test welcome drafted.' };
    if (ask) decision = undefined;
    const reason = ask ? 'tool_calls' : 'stop';
    if (m.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [
        { index: 0, delta: reply, finish_reason: null },
        { index: 0, delta: {}, finish_reason: reason },
      ])
        res.write(
          'data: ' +
            JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [choice] }) +
            '\n\n',
        );
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [{ index: 0, message: reply, finish_reason: reason }],
        }),
      );
    }
  });
  return {
    server,
    rejectRequests: (value: boolean) => {
      reject = value;
    },
    ask: (kind: string) => {
      decision = kind;
    },
  };
}
