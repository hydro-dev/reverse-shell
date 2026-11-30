// Persistent audit log: every noteworthy event and raw traffic chunk is appended
// as one JSON line per record under logs/, rotated daily. Operators can ship these
// files to whatever long-term store they use; nothing here is rotated away.
import fs from 'fs';
import path from 'path';

const LOG_DIR = process.env.AUDIT_LOG_DIR ?? path.join(__dirname, 'logs');
try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch {}

const streams = new Map<string, fs.WriteStream>();

function streamFor(name: string): fs.WriteStream {
    const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD, UTC
    const file = path.join(LOG_DIR, `${date}-${name}.jsonl`);
    let s = streams.get(name);
    if ((s as any)?.auditPath !== file) {
        try { s?.end(); } catch {}
        s = fs.createWriteStream(file, { flags: 'a' });
        (s as any).auditPath = file;
        s.on('error', () => {});
        streams.set(name, s);
    }
    return s;
}

export interface AuditFields {
    [k: string]: unknown;
}

// `kind` selects the file (events | shell | web | tunnel). Anything JSON-serializable
// in fields lands on the line; secrets are the caller's responsibility.
export function audit(kind: string, event: string, fields: AuditFields = {}) {
    try {
        streamFor(kind).write(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + '\n');
    } catch {}
}
