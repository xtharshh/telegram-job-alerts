/**
 * Shared, runtime-agnostic errors. This file must stay dependency-free so it
 * can be imported by both the Node worker and the Cloudflare Worker.
 */
export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedUrlError';
  }
}
