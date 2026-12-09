const KEY = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';

export function encodeInp(input) {
  const s = String(input === undefined || input === null ? '' : input);
  let output = '';
  let i = 0;
  while (i < s.length) {
    const chr1 = s.charCodeAt(i++);
    const chr2 = s.charCodeAt(i++);
    const chr3 = s.charCodeAt(i++);
    const enc1 = chr1 >> 2;
    const enc2 = ((chr1 & 3) << 4) | (chr2 >> 4);
    let enc3 = ((chr2 & 15) << 2) | (chr3 >> 6);
    let enc4 = chr3 & 63;
    if (isNaN(chr2)) { enc3 = 64; enc4 = 64; }
    else if (isNaN(chr3)) { enc4 = 64; }
    output = output + KEY.charAt(enc1) + KEY.charAt(enc2) + KEY.charAt(enc3) + KEY.charAt(enc4);
  }
  return output;
}

export function buildEncoded(account, password) {
  return encodeInp(account) + '%%%' + encodeInp(password);
}

export default { encodeInp, buildEncoded };
