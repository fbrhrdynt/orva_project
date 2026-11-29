// Minimal MIME parser for inbound email (no dependency): headers with
// RFC 2047 encoded words, multipart bodies, base64 / quoted-printable,
// common charsets. Returns the best text body plus metadata.

function decodeCharset(buf, charset = 'utf-8') {
  const cs = String(charset || 'utf-8').toLowerCase().replace(/^"|"$/g, '');
  try { return new TextDecoder(cs === 'latin1' ? 'iso-8859-1' : cs).decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}

function qpDecode(str) {
  const s = str.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(...Buffer.from(s[i], 'latin1'));
  }
  return Buffer.from(bytes);
}

/** Decode RFC 2047 encoded words in a header value. */
export function decodeWords(v) {
  return String(v || '').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=(\s+(?==\?))?/g, (_, cs, enc, text) => {
    const buf = enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : qpDecode(text.replace(/_/g, ' '));
    return decodeCharset(buf, cs);
  });
}

function parseHeaders(block) {
  const headers = {};
  const unfolded = block.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':'); if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(); const v = line.slice(i + 1).trim();
    headers[k] = headers[k] ? `${headers[k]}, ${v}` : v;
  }
  return headers;
}
function param(value, name) {
  const m = String(value || '').match(new RegExp(`${name}\\s*=\\s*("([^"]*)"|[^;\\s]+)`, 'i'));
  return m ? (m[2] ?? m[1]) : null;
}

function parsePart(raw) {
  const sep = raw.search(/\r?\n\r?\n/);
  const head = sep < 0 ? raw : raw.slice(0, sep);
  const body = sep < 0 ? '' : raw.slice(sep).replace(/^\r?\n\r?\n/, '');
  const headers = parseHeaders(head);
  const ctype = (headers['content-type'] || 'text/plain').split(';')[0].trim().toLowerCase();
  const disposition = (headers['content-disposition'] || '').toLowerCase();
  if (ctype.startsWith('multipart/')) {
    const boundary = param(headers['content-type'], 'boundary');
    if (!boundary) return { headers, parts: [] };
    const chunks = body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?\\s*\\r?\\n?`));
    return { headers, parts: chunks.filter((c) => c.trim() && c.trim() !== '--').map(parsePart) };
  }
  const enc = (headers['content-transfer-encoding'] || '7bit').toLowerCase();
  const buf = enc === 'base64' ? Buffer.from(body.replace(/\s+/g, ''), 'base64') : enc === 'quoted-printable' ? qpDecode(body) : Buffer.from(body, 'latin1');
  const attachment = disposition.startsWith('attachment') || (!ctype.startsWith('text/') && !ctype.startsWith('multipart/'));
  return { headers, ctype, attachment, filename: decodeWords(param(headers['content-disposition'], 'filename') || param(headers['content-type'], 'name') || ''), text: attachment ? null : decodeCharset(buf, param(headers['content-type'], 'charset') || 'utf-8'), size: buf.length };
}

function walk(p, out) {
  if (p.parts) { for (const c of p.parts) walk(c, out); return; }
  if (p.attachment) out.attachments.push({ filename: p.filename, type: p.ctype, size: p.size });
  else if (p.ctype === 'text/plain' && out.text === null) out.text = p.text;
  else if (p.ctype === 'text/html' && out.html === null) out.html = p.text;
}

export function htmlToText(html) {
  return String(html || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n').trim();
}

/** Parse a raw RFC 822 message (string, latin1-safe) into { from, subject, messageId, inReplyTo, references, text, attachments }. */
export function parseMessage(raw) {
  const root = parsePart(String(raw));
  const out = { text: null, html: null, attachments: [] };
  walk(root, out);
  const h = root.headers;
  const fromRaw = decodeWords(h.from || '');
  const email = (fromRaw.match(/<([^>]+)>/) || fromRaw.match(/([^\s<>"]+@[^\s<>"]+)/) || [])[1] || '';
  const name = fromRaw.replace(/<[^>]*>/, '').replace(/"/g, '').trim();
  return {
    from: { email: email.toLowerCase(), name: name && name !== email ? name : '' },
    to: decodeWords(h.to || ''), subject: decodeWords(h.subject || '').trim(),
    messageId: (h['message-id'] || '').trim(), inReplyTo: (h['in-reply-to'] || '').trim(), references: (h.references || '').trim(),
    date: h.date || '', autoSubmitted: /auto-(replied|generated)/i.test(h['auto-submitted'] || '') || /bulk|junk|list/i.test(h.precedence || ''),
    text: (out.text ?? htmlToText(out.html)).replace(/\r\n/g, '\n'), attachments: out.attachments,
  };
}

/** Strip quoted history from a reply: keep only the new text above the quote. */
export function stripQuoted(text) {
  const lines = String(text || '').split('\n'); const keep = [];
  for (const line of lines) {
    const l = line.trim();
    if (/^(On|Pada|Le|Am)\b.+(wrote|menulis|a écrit|schrieb):?$/i.test(l)) break;
    if (/^-{2,}\s*(Original Message|Pesan Asli|Forwarded)/i.test(l)) break;
    if (/^_{5,}$/.test(l) || /^From:\s/i.test(l) || /^Dari:\s/i.test(l)) break;
    if (/^--\s*$/.test(line) && keep.length) break;
    if (l.startsWith('>')) continue;
    keep.push(line);
  }
  return keep.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
