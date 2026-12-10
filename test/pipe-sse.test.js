import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pipeSseToClient } from '../src/providers/adapter.js';

describe('pipeSseToClient mid-stream failure', () => {
  it('ends the client with an error event and does not throw for splice', async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n',
    ];

    const upstreamBody = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(chunks[0]));
        controller.error(new Error('socket reset'));
      },
    });

    const written = [];
    const clientRes = {
      write(buf) {
        written.push(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf));
      },
      end() {
        written.push('__END__');
      },
    };

    const fakeResponse = { body: upstreamBody };
    const { midStreamError } = await pipeSseToClient(fakeResponse, clientRes);

    assert.ok(midStreamError);
    const joined = written.join('');
    assert.match(joined, /upstream_error/);
    assert.ok(written.includes('__END__'));
    // No second provider content (would look like beta:) — only error path
    assert.doesNotMatch(joined, /beta:/);
  });

  it('stamps the first chunk before the rest of the stream finishes', async () => {
    const encoder = new TextEncoder();
    let releaseSecond = () => {};
    const secondChunk = new Promise((resolve) => {
      releaseSecond = resolve;
    });
    const upstreamBody = new ReadableStream({
      async start(controller) {
        controller.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'),
        );
        await secondChunk;
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const clientRes = {
      write() {},
      end() {},
    };
    const pending = pipeSseToClient({ body: upstreamBody }, clientRes);
    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseSecond();
    const { firstByteAt } = await pending;
    assert.equal(typeof firstByteAt, 'number');
    assert.ok(Date.now() - firstByteAt >= 30);
  });
});
