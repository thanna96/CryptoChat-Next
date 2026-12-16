import type { MailMessage } from './context.ts';

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The development mail page. Loopback only. Codes appear here and nowhere else. */
export function mailPage(messages: MailMessage[]) {
  const rows = messages
    .map(
      (m) =>
        `<tr><td>${escape(new Date(m.at * 1000).toISOString().replace('T', ' ').slice(0, 19))}</td>` +
        `<td>${escape(m.to)}</td><td class="code">${escape(m.code)}</td></tr>`,
    )
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="5">
<title>Development mail</title>
<style>
body { font-family: system-ui, sans-serif; max-width: 44rem; margin: 2rem auto; padding: 0 1rem; }
table { border-collapse: collapse; width: 100%; } td, th { text-align: left; padding: .5rem; border-bottom: 1px solid #ccc; }
.code { font: 600 1.25rem ui-monospace, monospace; letter-spacing: .1em; }
</style></head><body>
<h1>Development mail</h1>
<p>Sign-in codes for this local build. Nothing is sent. The page refreshes every five seconds.</p>
${messages.length ? `<table><thead><tr><th>Time (UTC)</th><th>To</th><th>Code</th></tr></thead><tbody>${rows}</tbody></table>` : '<p>No messages yet.</p>'}
</body></html>`;
}
