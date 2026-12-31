/** A synthetic nine-table HTML-only receipt shaped like a real one. No private content and no real address. */
export const receiptPictures = ['https://images.example.org/logo.png', 'https://images.example.org/banner.png?v=2',
  'https://images.example.org/seal.png'] as const;
export const receiptDownload = 'https://receipts.example.org/r/synthetic?token=abc%2Bdef&lang=en';

const styles = `<!--
  body { margin: 0; padding: 0; background-color: #f4f4f4; -webkit-text-size-adjust: 100%; font-family: Helvetica, Arial, sans-serif; }
  @import url("https://fonts.example.org/css?family=Shop");
  @font-face { font-family: 'Shop'; src: url(https://fonts.example.org/shop.woff2); }
  table { border-collapse: collapse; }
  .wrapper { background: #f4f4f4 url(https://images.example.org/pattern.png) repeat; }
  .container { width: 700px; max-width: 700px; margin: 0 auto; table-layout: fixed; background-color: #ffffff; }
  .pad { padding: 24px 40px; }
  .column { width: 50%; vertical-align: top; }
  .button, a.button:hover { background-color: #1a73e8; border-radius: 6px; color: #ffffff !important; }
  h1 { font-size: 26px; line-height: 32px; margin: 0 0 12px; }
  ${Array.from({ length: 30 }, (_, i) => `.row-${i} td { border-bottom: 1px solid #eeeeee; padding: 8px 0; }`).join('\n  ')}
  @media screen and (max-width: 700px) {
    .container { width: 100% !important; max-width: 100% !important; table-layout: auto !important; }
    .pad { padding-left: 16px !important; padding-right: 16px !important; }
    .column { display: block !important; width: 100% !important; }
    .button { display: block !important; text-align: center !important; }
  }
  @media only screen and (max-device-width: 480px) { h1 { font-size: 22px !important; } }
-->`;

const rows = Array.from({ length: 3 }, (_, i) => `<tr class="row-${i}"><td>Item ${i + 1}</td><td align="right">DKK ${(i + 1) * 100},00</td></tr>`).join('');
const container = (content: string) => `<table class="container" width="700" align="center" cellpadding="0" cellspacing="0" role="presentation">${content}</table>`;
const band = (content: string) => `<tr><td align="center"><table width="100%" cellpadding="0" cellspacing="0" role="presentation"><tr><td align="center">${container(content)}</td></tr></table></td></tr>`;

export const receiptHtml = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Receipt</title>
<link rel="stylesheet" href="https://styles.example.org/mail.css">
<style type="text/css">${styles}</style></head>
<body style="margin:0; padding:0; background-color:#f4f4f4">
<div style="display:none; max-height:0; overflow:hidden; mso-hide:all">Your receipt preheader</div>
<table class="wrapper" width="100%" cellpadding="0" cellspacing="0" border="0">
${band(`<tr><td class="pad"><img src="${receiptPictures[0]}" width="30%" alt="Synthetic Shop logo"></td></tr>`)}
${band(`<tr><td><img src="${receiptPictures[1]}" width="700" alt="Thank you" style="width: 100%; max-width: 700px; height: auto;"></td></tr>`)}
${band(`<tr><td class="pad"><h1>Thank you for your purchase</h1>
<table width="100%" cellpadding="0" cellspacing="0">${rows}</table>
<p><a class="button" href="${receiptDownload.replaceAll('&', '&amp;')}" onclick="track()" style="display:inline-block; padding:14px 28px; background-color:#1a73e8; color:#ffffff; text-decoration:none; font-weight:bold">Download receipt</a></p>
<script>steal()</script><form action="https://forms.example.org"><input value="card"><button>Send</button></form>
<a href="javascript:alert(1)">Unsafe</a></td></tr>`)}
<tr><td align="center">${container(`<tr><td class="column pad"><img src="${receiptPictures[2]}" width="120" alt="Secure payment"></td><td class="column pad" style="font-size:12px; min-width:600px">Questions? <a href="mailto:help@example.org">Contact us</a></td></tr>`)}</td></tr>
</table></body></html>`;

/** Sizes a narrow view must keep: a logo, a short banner, a spacer, a large and a fluid picture, and fixed widths. */
export const sizingHtml = `<!DOCTYPE html><html><head><style>.hero { max-width: 700px; } .card { color: #222222; }</style></head>
<body style="margin:0; background-color:#f4f4f4">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table width="400" cellpadding="0" cellspacing="0" class="card">
<tr><td><img src="${receiptPictures[0]}" width="400" height="80" alt="Logo"></td></tr>
<tr><td><img src="${receiptPictures[1]}" width="400" height="30" alt="Banner"></td></tr></table>
</td></tr></table>
<table width="100%" cellpadding="0" cellspacing="0"><tr><td width="640"><img src="${receiptPictures[2]}" width="600" height="1" alt=""></td></tr></table>
<table align="center" cellpadding="0" cellspacing="0"><tr><td><div style="width:640px; padding:0 20px">A fixed block inside tables without a width.</div></td></tr></table>
<div style="width:500px !important"><img class="hero" src="${receiptPictures[1]}" width="700" height="200" alt="Large"></div>
<img src="${receiptPictures[0]}" width="600" height="200" style="width:100%; max-width:400px; height:auto" alt="Fluid">
</body></html>`;
