import type { IncomingMessage, ServerResponse } from 'http';

let cachedAppPromise: Promise<any> | null = null;

function sendJsonError(res: ServerResponse, statusCode: number, code: string, message: string) {
  if (res.headersSent || res.writableEnded) return;
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(
    JSON.stringify({
      success: false,
      code,
      error: code,
      message,
    })
  );
}

async function loadExpressApp() {
  if (!cachedAppPromise) {
    cachedAppPromise = import('../server.js')
      .then((mod) => mod.default || mod.app)
      .catch((err) => {
        cachedAppPromise = null;
        throw err;
      });
  }
  return cachedAppPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const app = await loadExpressApp();
    if (typeof app !== 'function') {
      console.error('[Vercel API] Express app export is not a callable function.');
      sendJsonError(res, 500, 'SERVER_ERROR', 'Unable to complete login right now. Please try again.');
      return;
    }

    await new Promise<void>((resolve) => {
      const done = () => resolve();
      res.once('finish', done);
      res.once('close', done);
      try {
        app(req, res, (err: any) => {
          if (err) {
            console.error('[Vercel API] Express invocation error:', err?.message || err);
            sendJsonError(res, 500, 'SERVER_ERROR', 'Unable to complete login right now. Please try again.');
          }
          resolve();
        });
      } catch (syncErr: any) {
        console.error('[Vercel API] Synchronous handler exception:', syncErr?.message || syncErr);
        sendJsonError(res, 500, 'SERVER_ERROR', 'Unable to complete login right now. Please try again.');
        resolve();
      }
    });
  } catch (bootstrapErr: any) {
    console.error('[Vercel API] Serverless bootstrap error:', bootstrapErr?.stack || bootstrapErr?.message || bootstrapErr);
    sendJsonError(res, 500, 'SERVER_ERROR', 'Service temporarily unavailable. Please try again.');
  }
}
