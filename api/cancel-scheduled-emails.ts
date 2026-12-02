import type { IncomingMessage, ServerResponse } from 'http';
import { cancelScheduledEmails } from '../server/resendEmail.js';

interface VercelRequest extends IncomingMessage {
  body?: unknown;
}

interface VercelResponse extends ServerResponse {
  status: (code: number) => VercelResponse;
  json: (data: unknown) => void;
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Método não permitido.' });
    return;
  }

  try {
    let parsedBody: { emailIds?: unknown } = {};
    if (typeof req.body === 'string') {
      parsedBody = JSON.parse(req.body || '{}') as { emailIds?: unknown };
    } else if (req.body && typeof req.body === 'object') {
      parsedBody = req.body as { emailIds?: unknown };
    } else {
      const raw = await readRawBody(req);
      parsedBody = raw ? (JSON.parse(raw) as { emailIds?: unknown }) : {};
    }

    const result = await cancelScheduledEmails(parsedBody?.emailIds);
    res.status(result.statusCode).json(result.body);
  } catch (err) {
    console.error('Erro em /api/cancel-scheduled-emails (Vercel):', err);
    res.status(500).json({
      error: 'Falha ao cancelar lembretes agendados no Resend.',
    });
  }
}
