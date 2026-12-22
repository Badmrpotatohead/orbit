'use strict';

const CLOSED_PIPE_CODES = new Set(['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END']);

function isClosedPipeError(error) {
  return CLOSED_PIPE_CODES.has(String(error?.code || ''));
}

function createSafeWriter(stream, options = {}) {
  let writable = Boolean(stream && typeof stream.write === 'function');
  let lastError = null;

  const handleError = (error) => {
    lastError = error || null;
    writable = false;
    if (isClosedPipeError(error)) {
      options.onClosed?.(error);
      return false;
    }
    options.onError?.(error);
    return false;
  };

  stream?.on?.('error', handleError);

  return {
    write(value) {
      if (!writable || stream.destroyed === true || stream.writableEnded === true) return false;
      try {
        stream.write(String(value), (error) => {
          if (error) handleError(error);
        });
        return writable;
      } catch (error) {
        return handleError(error);
      }
    },
    isWritable() {
      return writable;
    },
    lastError() {
      return lastError;
    },
    dispose() {
      stream?.off?.('error', handleError);
    },
  };
}

module.exports = { createSafeWriter, isClosedPipeError };
