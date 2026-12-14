/**
 * The browsers' push services. A push address is given to the server by the
 * browser, and the server then posts to it: taken on trust, any https address
 * would do, and a signed-in person could point the server at a service inside
 * its own network. Only these hosts are accepted, and only these are sent to.
 *
 *   Chrome, Edge (new), Opera, Samsung, Brave: fcm.googleapis.com
 *   Firefox:  updates.push.services.mozilla.com
 *   Safari:   web.push.apple.com
 *   Edge (old), Windows: *.notify.windows.com
 */
const EXACT = ['fcm.googleapis.com', 'android.googleapis.com', 'web.push.apple.com'];
const SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];

export const isPushServiceUrl = (raw: string): boolean => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false;
  const host = url.hostname.toLowerCase();
  return EXACT.includes(host) || SUFFIXES.some((s) => host.endsWith(s));
};
