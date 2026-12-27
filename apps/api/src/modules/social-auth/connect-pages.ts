/**
 * Small server-rendered pages for the last step of connecting a social account.
 *
 * The provider sends people back here in their own browser, which is not signed in to Auto Post, so
 * the page itself has to say which Izzi account is about to receive the connection.
 */
export const PLATFORM_LABELS: Record<string, string> = {
  facebook: 'Facebook',
  youtube: 'YouTube',
  tiktok: 'TikTok',
};

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f8fafc;color:#0f172a;font:16px/1.6 system-ui,sans-serif}
main{box-sizing:border-box;width:min(440px,92vw);padding:32px;background:#fff;border:1px solid #e2e8f0;border-radius:12px}
h1{margin:0 0 12px;font-size:22px;line-height:1.3}
p{margin:0 0 16px}
ul{margin:0 0 16px;padding-left:20px}
button{width:100%;padding:12px;border:0;border-radius:8px;background:#4f46e5;color:#fff;font:600 16px system-ui,sans-serif;cursor:pointer}
button:focus-visible{outline:3px solid #a5b4fc;outline-offset:2px}
.note{margin:16px 0 0;color:#475569;font-size:14px}
</style>
</head>
<body><main>
<h1>${escapeHtml(title)}</h1>
${body}
</main></body>
</html>`;
}

export function confirmPage(input: {
  platform: string;
  account: string;
  code: string;
  state: string;
}): string {
  const label = PLATFORM_LABELS[input.platform];
  return page(
    `Kết nối ${label} với Auto Post?`,
    `<p>Tài khoản Izzi <strong>${escapeHtml(input.account)}</strong> sẽ đăng bài được lên các trang hoặc kênh ${label} bạn vừa chọn.</p>
<form method="post" action="${input.platform}/confirm">
<input type="hidden" name="code" value="${escapeHtml(input.code)}">
<input type="hidden" name="state" value="${escapeHtml(input.state)}">
<button type="submit">Kết nối</button>
</form>
<p class="note">Nếu đây không phải tài khoản Izzi của bạn, hãy đóng trang này. Chưa có gì được kết nối.</p>`,
  );
}

export function connectedPage(platform: string, names: string[]): string {
  return page(
    `Đã kết nối ${PLATFORM_LABELS[platform]}`,
    `<ul>${names.map((name) => `<li>${escapeHtml(name)}</li>`).join('')}</ul>
<p>Bạn có thể đóng trang này và quay lại Izzi AI.</p>`,
  );
}

export function failedPage(message: string): string {
  return page(
    'Bạn chưa kết nối được',
    `<p>${escapeHtml(message)}</p>
<p>Hãy quay lại Izzi AI và bấm kết nối lại.</p>`,
  );
}
