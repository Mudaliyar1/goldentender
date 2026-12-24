import { pipeline } from 'node:stream/promises';

export const responseClosed = res => Boolean(res.destroyed || res.writableEnded || res.req?.aborted);
export const isClosedStreamError = error => [
  'ERR_STREAM_UNABLE_TO_PIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED', 'ECONNRESET', 'ABORT_ERR',
].includes(error?.code);

// A client can disconnect while remote media is being opened.
export async function pipeToResponse(stream, res) {
  if (responseClosed(res)) {
    stream.destroy();
    return;
  }
  try {
    await pipeline(stream, res);
  } catch (error) {
    if (responseClosed(res) && isClosedStreamError(error)) return;
    throw error;
  }
}
